// Scheduled Cloudflare Workers Cron handler for automated midnight Daily Time Trial
// recaps and new Daily Challenge posts (Europe/Vienna 00:00 rollover).
//
// Runs hourly (`0 * * * *` UTC) so CET (UTC+1 -> 23:00 UTC), CEST (UTC+2 -> 22:00 UTC),
// and transient retries are all handled idempotently via `daily_subscriptions.last_posted_date`.

import {
  generate_daily_challenge,
  get_vienna_day_key,
  shift_day_key,
} from "../domains/daily/schedule.mjs";
import { query_daily_scope_leaderboard } from "../domains/time-trials/queries.mjs";
import { ensure_podium_image } from "../domains/time-trials/podium.mjs";
import {
  build_challenge_embed,
  build_challenge_components,
} from "../domains/time-trials/ui.mjs";
import { query_verified_leaderboard } from "../db/member-verification.mjs";
import {
  edit_message_via_bot,
  send_message_via_bot,
} from "../lib/discord-api.mjs";
import { DAILY_EPOCH_MONTH } from "../domains/daily/leaderboard-stats.mjs";
import { query_daily_leaderboard_scope } from "../domains/daily/leaderboard-db.mjs";
import {
  build_daily_leaderboard_embed,
  build_daily_leaderboard_components,
} from "../domains/daily/leaderboard-ui.mjs";
import { DAILY_CHAMPION_MIN_PLAYERS } from "../domains/achievements/catalog.mjs";
import { record_daily_cron_winner } from "../domains/achievements/recorders.mjs";

export async function handleDailyCron({
  env,
  now_ms = Date.now(),
  public_origin = null,
  fetch_impl = fetch,
}) {
  if (!env || !env.TIME_TRIALS_DB || !env.DISCORD_BOT_TOKEN) {
    return {skipped: true, reason: "unconfigured"};
  }

  let today = get_vienna_day_key(now_ms);
  let yesterday = shift_day_key(today, -1);
  let origin = public_origin || env.PUBLIC_ORIGIN || null;

  let subs_result = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT guild_id, channel_id, enabled, announce_first, ping_role_id,
              last_posted_date, last_challenge_id, last_message_id
       FROM daily_subscriptions
       WHERE enabled = 1
         AND (last_posted_date IS NULL OR last_posted_date < ?)`
    )
    .bind(today)
    .all();

  let subs = (subs_result && subs_result.results) || [];
  if (subs.length === 0) {
    return {today, processed: 0, posted: 0, recaps: 0, monthly_recaps: 0, errors: 0};
  }

  let today_cfg = await generate_daily_challenge(today);
  let yesterday_cfg = await generate_daily_challenge(yesterday);
  let prev_month = yesterday.slice(0, 7);
  let is_month_rollover = today.endsWith("-01") && prev_month >= DAILY_EPOCH_MONTH;

  let posted = 0;
  let recaps = 0;
  let monthly_recaps = 0;
  let errors = 0;

  for (let sub of subs) {
    try {
      let scope_type = "guild";
      let scope_id = String(sub.guild_id);
      let channel_id = String(sub.channel_id);

      // 1. Query yesterday's final scope leaderboard, force-verifying guild membership
      //    so members who left before midnight are excluded from the permanent recap.
      let yesterday_lb = await query_verified_leaderboard({
        env,
        scope_type,
        scope_id,
        ttl_ms: 0,
        now_ms,
        fetch_impl,
        query_fn: () =>
          query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type,
            scope_id,
            day_key: yesterday,
            limit: 10,
          }),
      });

      let yesterday_challenge = {
        challenge_id: sub.last_challenge_id || `daily-${yesterday}`,
        scope_type,
        scope_id,
        channel_id,
        track: yesterday_cfg.track,
        difficulty: yesterday_cfg.difficulty,
        laps: yesterday_cfg.laps,
        reverse: yesterday_cfg.reverse ? 1 : 0,
        challenge_type: "daily",
        day_key: yesterday,
        kart_rule_type: yesterday_cfg.kart_rule_type,
        kart_rule_value: yesterday_cfg.kart_rule_value,
      };

      let should_lock_yesterday = Boolean(
        sub.last_message_id && sub.last_posted_date === yesterday
      );
      let should_post_recap = yesterday_lb.total_players > 0;
      let yesterday_podium_url = null;

      // Award completed, contested (>= 3 players) Daily #1 achievement idempotently (fail-open).
      if (
        yesterday_lb.total_players >= DAILY_CHAMPION_MIN_PLAYERS &&
        yesterday_lb.entries &&
        yesterday_lb.entries[0] &&
        yesterday_lb.entries[0].user_id
      ) {
        try {
          await record_daily_cron_winner(env.TIME_TRIALS_DB, {
            user_id: yesterday_lb.entries[0].user_id,
            day_key: yesterday,
            scope_type,
            scope_id,
            participants: yesterday_lb.total_players,
            now_ms,
          });
        }
        catch {
          // Fail-open: achievement settlement must never interrupt Daily cron posts.
        }
      }

      if ((should_lock_yesterday || should_post_recap) && origin && env.REPLAYS) {
        yesterday_podium_url = await ensure_podium_image({
          env,
          challenge: yesterday_challenge,
          leaderboard: yesterday_lb,
          public_origin: origin,
        }).catch((err) => {
          console.warn(
            `Daily cron yesterday podium render failed for guild ${scope_id}:`,
            err && err.message ? err.message : err
          );
          return null;
        });
      }

      // 2. Best-effort lock yesterday's active Daily embed (disable Play Daily button).
      if (should_lock_yesterday) {
        try {
          await edit_message_via_bot({
            bot_token: env.DISCORD_BOT_TOKEN,
            channel_id,
            message_id: String(sub.last_message_id),
            payload: {
              embeds: [
                build_challenge_embed(yesterday_challenge, yesterday_lb, {
                  is_final: true,
                  podium_image_url: yesterday_podium_url,
                }),
              ],
              components: build_challenge_components(yesterday_challenge.challenge_id, {
                is_daily: true,
                day_key: yesterday,
                disabled: true,
                has_runs: yesterday_lb.total_players > 0,
              }),
            },
            fetch_impl,
          });
        }
        catch (err) {
          console.warn(
            `Daily cron failed to lock yesterday's embed for guild ${scope_id}:`,
            err && err.message ? err.message : err
          );
        }
      }

      // 3. Post yesterday's Final Results recap ONLY when at least 1 player raced.
      if (should_post_recap) {
        let recap_msg = await send_message_via_bot({
          bot_token: env.DISCORD_BOT_TOKEN,
          channel_id,
          payload: {
            embeds: [
              build_challenge_embed(yesterday_challenge, yesterday_lb, {
                is_final: true,
                podium_image_url: yesterday_podium_url,
              }),
            ],
            components: build_challenge_components(yesterday_challenge.challenge_id, {
              is_daily: true,
              day_key: yesterday,
              read_only: true,
              has_runs: yesterday_lb.total_players > 0,
            }),
          },
          fetch_impl,
        });
        if (recap_msg) recaps++;
      }

      // 3b. On the 1st of a new month (Europe/Vienna), post the previous month's
      //     final Daily Championship recap if at least 1 completed Daily had runs.
      if (is_month_rollover) {
        try {
          let monthly_stats = await query_verified_leaderboard({
            env,
            scope_type,
            scope_id,
            ttl_ms: 0,
            now_ms,
            fetch_impl,
            query_fn: () =>
              query_daily_leaderboard_scope(env.TIME_TRIALS_DB, {
                scope_type,
                scope_id,
                period: prev_month,
                now_ms,
              }),
          });
          if (monthly_stats.completed_days > 0 && monthly_stats.completed_entries.length > 0) {
            let monthly_msg = await send_message_via_bot({
              bot_token: env.DISCORD_BOT_TOKEN,
              channel_id,
              payload: {
                embeds: [
                  build_daily_leaderboard_embed(monthly_stats, {
                    view: "pts",
                    is_final_recap: true,
                  }),
                ],
                components: build_daily_leaderboard_components({
                  period: prev_month,
                  view: "pts",
                  current_month: monthly_stats.current_month,
                  recap_only: true,
                }),
              },
              fetch_impl,
            });
            if (monthly_msg) monthly_recaps++;
          }
        }
        catch (err) {
          console.warn(
            `Daily cron monthly recap failed for guild ${scope_id} (${prev_month}):`,
            err && err.message ? err.message : err
          );
        }
      }

      // 4. Create and post today's new Daily Challenge.
      let new_challenge_id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      let today_challenge = {
        challenge_id: new_challenge_id,
        scope_type,
        scope_id,
        channel_id,
        message_id: null,
        track: today_cfg.track,
        difficulty: today_cfg.difficulty,
        laps: today_cfg.laps,
        reverse: today_cfg.reverse ? 1 : 0,
        created_by: "cron",
        created_at: now_ms,
        interaction_token: null,
        token_expires_at: 0,
        challenge_type: "daily",
        day_key: today,
        kart_rule_type: today_cfg.kart_rule_type,
        kart_rule_value: today_cfg.kart_rule_value,
      };

      let today_lb = await query_verified_leaderboard({
        env,
        scope_type,
        scope_id,
        now_ms,
        fetch_impl,
        query_fn: () =>
          query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type,
            scope_id,
            day_key: today,
            limit: 10,
          }),
      });

      let today_podium_url =
        origin && env.REPLAYS
          ? await ensure_podium_image({
              env,
              challenge: today_challenge,
              leaderboard: today_lb,
              public_origin: origin,
            }).catch((err) => {
              console.warn(
                `Daily cron today podium render failed for guild ${scope_id}:`,
                err && err.message ? err.message : err
              );
              return null;
            })
          : null;

      let ping_role_id = sub.ping_role_id ? String(sub.ping_role_id) : null;
      let ping_fields = {};
      if (ping_role_id) {
        if (ping_role_id === scope_id) {
          ping_fields = {
            content: "@everyone",
            allowed_mentions: {parse: ["everyone"]},
          };
        }
        else {
          ping_fields = {
            content: `<@&${ping_role_id}>`,
            allowed_mentions: {roles: [ping_role_id]},
          };
        }
      }

      let sent = await send_message_via_bot({
        bot_token: env.DISCORD_BOT_TOKEN,
        channel_id,
        payload: {
          ...ping_fields,
          embeds: [
            build_challenge_embed(today_challenge, today_lb, {
              podium_image_url: today_podium_url,
            }),
          ],
          components: build_challenge_components(new_challenge_id, {
            is_daily: true,
            day_key: today,
            has_runs: today_lb.total_players > 0,
          }),
        },
        fetch_impl,
      });

      if (!sent) {
        console.warn(`Daily cron failed to post today's Daily in guild ${scope_id} channel ${channel_id}`);
        errors++;
        continue;
      }

      let posted_msg_id = sent.id ? String(sent.id) : null;
      today_challenge.message_id = posted_msg_id;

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
          today_challenge.challenge_id,
          today_challenge.scope_type,
          today_challenge.scope_id,
          today_challenge.channel_id,
          today_challenge.message_id,
          today_challenge.track,
          today_challenge.difficulty,
          today_challenge.laps,
          today_challenge.reverse,
          today_challenge.created_by,
          today_challenge.created_at,
          today_challenge.interaction_token,
          today_challenge.token_expires_at,
          today_challenge.challenge_type,
          today_challenge.day_key,
          today_challenge.kart_rule_type,
          today_challenge.kart_rule_value
        )
        .run();

      await env.TIME_TRIALS_DB
        .prepare(
          `UPDATE daily_subscriptions
           SET last_posted_date = ?,
               last_challenge_id = ?,
               last_message_id = ?,
               updated_at = ?
           WHERE guild_id = ?`
        )
        .bind(today, new_challenge_id, posted_msg_id, now_ms, scope_id)
        .run();

      posted++;
    }
    catch (err) {
      console.error(
        `Daily cron error for guild ${sub && sub.guild_id}:`,
        err && err.message ? err.message : err
      );
      errors++;
    }
  }

  return {
    today,
    processed: subs.length,
    posted,
    recaps,
    monthly_recaps,
    errors,
  };
}
