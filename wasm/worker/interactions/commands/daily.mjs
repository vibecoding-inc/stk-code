// Slash command handler for `/daily`.

import { json_response } from "../../lib/http.mjs";
import { query_verified_leaderboard } from "../../db/member-verification.mjs";
import {
  generate_daily_challenge,
  resolve_day_input,
} from "../../domains/daily/schedule.mjs";
import { query_daily_scope_leaderboard } from "../../domains/time-trials/queries.mjs";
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

export async function handleDailyCommand({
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
  let raw_day = get_option(data.options, "day");
  let resolved = resolve_day_input(raw_day, now);
  if (resolved.error || !resolved.day_key) {
    return ephemeral_reply(resolved.error || "Invalid day.");
  }

  let daily_cfg = await generate_daily_challenge(resolved.day_key);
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
      query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        day_key: resolved.day_key,
        limit: 10,
      }),
  });

  let challenge;
  let components;
  let embed_options = {};

  if (resolved.is_today) {
    let challenge_id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
    challenge = {
      challenge_id,
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      channel_id: scope.channel_id,
      message_id: null,
      track: daily_cfg.track,
      difficulty: daily_cfg.difficulty,
      laps: daily_cfg.laps,
      reverse: daily_cfg.reverse ? 1 : 0,
      created_by: user.user_id,
      created_at: now,
      interaction_token: interaction.token || null,
      token_expires_at: interaction.token ? now + INTERACTION_TOKEN_TTL_MS : 0,
      challenge_type: "daily",
      day_key: daily_cfg.day_key,
      kart_rule_type: daily_cfg.kart_rule_type,
      kart_rule_value: daily_cfg.kart_rule_value,
    };

    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO challenges (
           challenge_id, scope_type, scope_id, channel_id, message_id,
           track, difficulty, laps, reverse, created_by, created_at,
           interaction_token, token_expires_at,
           challenge_type, day_key, kart_rule_type, kart_rule_value
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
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
        challenge.token_expires_at,
        challenge.challenge_type,
        challenge.day_key,
        challenge.kart_rule_type,
        challenge.kart_rule_value
      )
      .run();

    components = build_challenge_components(challenge_id, {
      is_daily: true,
      day_key: daily_cfg.day_key,
      has_runs: leaderboard.total_players > 0,
    });
  }
  else {
    challenge = {
      challenge_id: `daily-${daily_cfg.day_key}`,
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      channel_id: scope.channel_id,
      track: daily_cfg.track,
      difficulty: daily_cfg.difficulty,
      laps: daily_cfg.laps,
      reverse: daily_cfg.reverse ? 1 : 0,
      challenge_type: "daily",
      day_key: daily_cfg.day_key,
      kart_rule_type: daily_cfg.kart_rule_type,
      kart_rule_value: daily_cfg.kart_rule_value,
    };
    embed_options = {is_final: true};
    components = build_challenge_components(challenge.challenge_id, {
      is_daily: true,
      day_key: daily_cfg.day_key,
      read_only: true,
      has_runs: leaderboard.total_players > 0,
    });
  }

  let public_origin = new URL(request.url).origin;
  let podium_image_url = await resolve_podium_image_for_interaction({
    env,
    ctx,
    challenge,
    leaderboard,
    public_origin,
    interaction_token: interaction.token,
    components,
    embed_options,
    podium_wait_ms,
    fetch_impl,
  });

  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [
        build_challenge_embed(challenge, leaderboard, {
          ...embed_options,
          podium_image_url,
        }),
      ],
      components,
    },
  });
}
