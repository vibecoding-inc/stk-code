// Slash command and autocomplete handlers for `/timetrial`.

import { json_response } from "../../lib/http.mjs";
import {
  DEFAULT_DIFFICULTY,
  DEFAULT_LAPS,
  MAX_LAPS,
  MIN_LAPS,
  autocomplete_tracks,
  get_track,
} from "../../lib/tracks.mjs";
import { query_verified_leaderboard } from "../../db/member-verification.mjs";
import { query_scope_leaderboard } from "../../domains/time-trials/queries.mjs";
import {
  build_challenge_components,
  build_challenge_embed,
} from "../../domains/time-trials/ui.mjs";
import {
  INTERACTION_TOKEN_TTL_MS,
  RESPONSE_TYPE,
  ephemeral_reply,
  get_option,
  is_user_install_only,
  resolve_podium_image_for_interaction,
} from "../helpers.mjs";

export function handleTimeTrialAutocomplete(data) {
  let focused = Array.isArray(data.options)
    ? data.options.find((o) => o && o.focused)
    : null;
  let query = focused && focused.name === "track" ? focused.value : "";
  return json_response({
    type: RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
    data: {choices: autocomplete_tracks(query)},
  });
}

export async function handleTimeTrialCommand({
  request,
  env,
  ctx,
  interaction,
  data,
  user,
  scope,
  now,
  podium_wait_ms,
  verify_wait_ms,
  fetch_impl,
}) {
  let track_id = get_option(data.options, "track");
  let track = get_track(track_id);
  if (!track) {
    return ephemeral_reply(
      `Unknown track \`${String(track_id || "")}\`. Please select a track from autocomplete.`
    );
  }

  let raw_laps = get_option(data.options, "laps");
  let laps = raw_laps === undefined ? DEFAULT_LAPS : Math.max(MIN_LAPS, Math.min(MAX_LAPS, Math.round(Number(raw_laps))));
  let raw_diff = get_option(data.options, "difficulty");
  let difficulty = raw_diff === undefined ? DEFAULT_DIFFICULTY : Math.max(0, Math.min(3, Math.round(Number(raw_diff))));
  let reverse = Boolean(get_option(data.options, "reverse"));

  let challenge_id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);

  let challenge = {
    challenge_id,
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    channel_id: scope.channel_id,
    message_id: null,
    track: track.id,
    difficulty,
    laps,
    reverse: reverse ? 1 : 0,
    created_by: user.user_id,
    created_at: now,
    interaction_token: interaction.token || null,
    token_expires_at: interaction.token ? now + INTERACTION_TOKEN_TTL_MS : 0,
  };

  await env.TIME_TRIALS_DB
    .prepare(
      `INSERT INTO challenges (
         challenge_id, scope_type, scope_id, channel_id, message_id,
         track, difficulty, laps, reverse, created_by, created_at,
         interaction_token, token_expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .bind(
      challenge.challenge_id,
      challenge.scope_type,
      challenge.scope_id,
      challenge.channel_id,
      challenge.message_id,
      challenge.track,
      challenge.difficulty,
      challenge.laps,
      challenge.reverse,
      challenge.created_by,
      challenge.created_at,
      challenge.interaction_token,
      challenge.token_expires_at
    )
    .run();

  let leaderboard = await query_verified_leaderboard({
    env,
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    wait_ms: verify_wait_ms,
    skip_verify: is_user_install_only(interaction),
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      query_scope_leaderboard(env.TIME_TRIALS_DB, {
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        track: track.id,
        difficulty,
        laps,
        reverse,
        limit: 10,
      }),
  });

  let public_origin = new URL(request.url).origin;
  let components = build_challenge_components(challenge_id, {
    has_runs: leaderboard.total_players > 0,
  });
  let podium_image_url = await resolve_podium_image_for_interaction({
    env,
    ctx,
    challenge,
    leaderboard,
    public_origin,
    interaction_token: interaction.token,
    components,
    podium_wait_ms,
    fetch_impl,
  });

  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [build_challenge_embed(challenge, leaderboard, {podium_image_url})],
      components,
    },
  });
}
