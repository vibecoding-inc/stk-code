// Message component handlers for Time Trial & Daily challenge buttons:
//   - `tt:daily_results:<day_key>` -> ephemeral past/yesterday Daily results embed
//   - `tt:play:<challenge_id>`     -> LAUNCH_ACTIVITY into play mode
//   - `tt:watch:<challenge_id>`    -> LAUNCH_ACTIVITY into watch-best replay mode
//   - `tt:watch_daily:<day_key>`   -> LAUNCH_ACTIVITY into Daily winning-run replay mode

import { json_response } from "../../lib/http.mjs";
import { ensure_scope_member, upsert_user } from "../../db/users.mjs";
import { query_verified_leaderboard } from "../../db/member-verification.mjs";
import {
  generate_daily_challenge,
  get_daily_window_ms,
  get_vienna_day_key,
  is_daily_challenge,
  is_valid_day_key,
} from "../../domains/daily/schedule.mjs";
import {
  query_daily_scope_leaderboard,
  query_scope_leaderboard,
} from "../../domains/time-trials/queries.mjs";
import {
  build_challenge_components,
  build_challenge_embed,
} from "../../domains/time-trials/ui.mjs";
import {
  INTERACTION_TOKEN_TTL_MS,
  PENDING_LAUNCH_TTL_MS,
  RESPONSE_TYPE,
  ephemeral_reply,
  get_interaction_scope,
  get_interaction_user,
  is_user_install_only,
  resolve_podium_image_for_interaction,
} from "../helpers.mjs";

export async function handleDailyResultsComponent({
  request,
  env,
  ctx,
  interaction,
  day_key,
  now,
  podium_wait_ms,
  verify_wait_ms,
  fetch_impl,
}) {
  let today = get_vienna_day_key(now);
  if (!is_valid_day_key(day_key) || day_key > today) {
    return ephemeral_reply("Invalid Daily results date.");
  }
  if (!env.TIME_TRIALS_DB) {
    return ephemeral_reply("Time Trials database is not configured yet.");
  }
  let user = get_interaction_user(interaction);
  let scope = get_interaction_scope(interaction);
  if (!user || !scope) {
    return ephemeral_reply("Could not determine Discord user or channel context.");
  }

  await upsert_user(env.TIME_TRIALS_DB, user, now);
  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    user_id: user.user_id,
    guild_nick: user.guild_nick,
    guild_avatar: user.guild_avatar,
    update_guild_profile: scope.scope_type === "guild",
  }, now);

  let daily_cfg = await generate_daily_challenge(day_key);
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
        day_key,
        limit: 10,
      }),
  });

  let virtual_challenge = {
    challenge_id: `daily-${day_key}`,
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    channel_id: scope.channel_id,
    track: daily_cfg.track,
    difficulty: daily_cfg.difficulty,
    laps: daily_cfg.laps,
    reverse: daily_cfg.reverse ? 1 : 0,
    challenge_type: "daily",
    day_key,
    kart_rule_type: daily_cfg.kart_rule_type,
    kart_rule_value: daily_cfg.kart_rule_value,
  };
  let is_final = day_key < today;
  let public_origin = new URL(request.url).origin;
  let result_components = build_challenge_components(virtual_challenge.challenge_id, {
    is_daily: true,
    day_key,
    read_only: true,
    has_runs: leaderboard.total_players > 0,
  });
  let podium_image_url = await resolve_podium_image_for_interaction({
    env,
    ctx,
    challenge: virtual_challenge,
    leaderboard,
    public_origin,
    interaction_token: interaction.token,
    components: result_components,
    embed_options: {is_final},
    podium_wait_ms,
    fetch_impl,
  });

  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [
        build_challenge_embed(virtual_challenge, leaderboard, {
          is_final,
          podium_image_url,
        }),
      ],
      components: result_components,
      flags: 64, // Ephemeral
    },
  });
}

export async function handleChallengeLaunchComponent({
  env,
  ctx,
  interaction,
  custom_id,
  now,
  verify_wait_ms,
  fetch_impl,
}) {
  let is_play = custom_id.startsWith("tt:play:");
  let is_watch = custom_id.startsWith("tt:watch:");
  let is_watch_daily = custom_id.startsWith("tt:watch_daily:");

  if (!is_play && !is_watch && !is_watch_daily) {
    return ephemeral_reply("Unknown button action.");
  }

  let launch_mode = is_play ? "play" : "watch_best";
  let challenge_id = is_play
    ? custom_id.slice("tt:play:".length).trim()
    : (is_watch ? custom_id.slice("tt:watch:".length).trim() : "");
  let watch_day_key = is_watch_daily
    ? custom_id.slice("tt:watch_daily:".length).trim()
    : "";
  let user = get_interaction_user(interaction);
  let scope = get_interaction_scope(interaction);
  let message_id = interaction.message && interaction.message.id ? String(interaction.message.id) : null;
  let interaction_token = String(interaction.token || "");

  if (env.TIME_TRIALS_DB && user && scope && (challenge_id || watch_day_key)) {
    await upsert_user(env.TIME_TRIALS_DB, user, now);
    await ensure_scope_member(env.TIME_TRIALS_DB, {
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      user_id: user.user_id,
      guild_nick: user.guild_nick,
      guild_avatar: user.guild_avatar,
      update_guild_profile: scope.scope_type === "guild",
    }, now);

    if (is_watch_daily) {
      let today = get_vienna_day_key(now);
      if (!is_valid_day_key(watch_day_key) || watch_day_key > today) {
        return ephemeral_reply("Invalid Daily replay date.");
      }
      let lb = await query_verified_leaderboard({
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
            day_key: watch_day_key,
            limit: 1,
          }),
      });
      if (!lb || lb.total_players <= 0) {
        return ephemeral_reply("No runs were recorded for that Daily challenge yet.");
      }
      let existing_daily = await env.TIME_TRIALS_DB
        .prepare(
          `SELECT challenge_id FROM challenges
           WHERE scope_type = ? AND scope_id = ?
             AND challenge_type = 'daily' AND day_key = ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .bind(scope.scope_type, scope.scope_id, watch_day_key)
        .first();
      if (existing_daily && existing_daily.challenge_id) {
        challenge_id = String(existing_daily.challenge_id);
      }
      else {
        let daily_cfg = await generate_daily_challenge(watch_day_key);
        challenge_id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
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
            challenge_id,
            scope.scope_type,
            scope.scope_id,
            scope.channel_id,
            null,
            daily_cfg.track,
            daily_cfg.difficulty,
            daily_cfg.laps,
            daily_cfg.reverse ? 1 : 0,
            user.user_id,
            now,
            null,
            0,
            "daily",
            watch_day_key,
            daily_cfg.kart_rule_type,
            daily_cfg.kart_rule_value
          )
          .run();
      }
    }
    else {
      let existing_challenge = await env.TIME_TRIALS_DB
        .prepare("SELECT * FROM challenges WHERE challenge_id = ?")
        .bind(challenge_id)
        .first();

      if (is_play && existing_challenge && is_daily_challenge(existing_challenge)) {
        let {expires_at_ms} = get_daily_window_ms(existing_challenge.day_key);
        if (now >= expires_at_ms) {
          return ephemeral_reply(
            "⏰ That Daily Time Trial has ended! Run `/daily` to play today's challenge."
          );
        }
      }

      if (is_watch) {
        if (!existing_challenge) {
          return ephemeral_reply("Challenge not found.");
        }
        let lb = await query_verified_leaderboard({
          env,
          scope_type: scope.scope_type,
          scope_id: scope.scope_id,
          wait_ms: verify_wait_ms,
          skip_verify: is_user_install_only(interaction),
          ctx,
          now_ms: now,
          fetch_impl,
          query_fn: () =>
            is_daily_challenge(existing_challenge)
              ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
                  scope_type: scope.scope_type,
                  scope_id: scope.scope_id,
                  day_key: existing_challenge.day_key,
                  limit: 1,
                })
              : query_scope_leaderboard(env.TIME_TRIALS_DB, {
                  scope_type: scope.scope_type,
                  scope_id: scope.scope_id,
                  track: existing_challenge.track,
                  difficulty: existing_challenge.difficulty,
                  laps: existing_challenge.laps,
                  reverse: Boolean(existing_challenge.reverse),
                  limit: 1,
                }),
        });
        if (!lb || lb.total_players <= 0) {
          return ephemeral_reply("No runs recorded yet to watch!");
        }
      }

      // Persist message_id and fresh interaction_token on the challenge so secondary refreshes work.
      if (is_play && message_id) {
        await env.TIME_TRIALS_DB
          .prepare(
            `UPDATE challenges
             SET message_id = COALESCE(message_id, ?),
                 interaction_token = ?,
                 token_expires_at = ?
             WHERE challenge_id = ?`
          )
          .bind(message_id, interaction_token, now + INTERACTION_TOKEN_TTL_MS, challenge_id)
          .run();
      }
    }

    // Record pending launch handoff for (user_id, channel_id).
    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO pending_launches (
           user_id, channel_id, challenge_id, message_id,
           interaction_token, token_expires_at, followups_used, expires_at, consumed, launch_mode, instance_id
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 0, ?, NULL)
         ON CONFLICT(user_id, channel_id) DO UPDATE SET
           challenge_id = excluded.challenge_id,
           message_id = excluded.message_id,
           interaction_token = excluded.interaction_token,
           token_expires_at = excluded.token_expires_at,
           followups_used = 0,
           expires_at = excluded.expires_at,
           consumed = 0,
           launch_mode = excluded.launch_mode,
           instance_id = NULL`
      )
      .bind(
        user.user_id,
        scope.channel_id,
        challenge_id,
        message_id,
        interaction_token,
        now + INTERACTION_TOKEN_TTL_MS,
        now + PENDING_LAUNCH_TTL_MS,
        launch_mode
      )
      .run();
  }

  return json_response({type: RESPONSE_TYPE.LAUNCH_ACTIVITY});
}
