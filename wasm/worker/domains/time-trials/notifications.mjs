// Discord embed refresh and new-#1 announcement notifications after Time Trial runs.

import {
  format_kart_name,
  format_time_ms,
  get_track,
} from "../../lib/tracks.mjs";
import {
  edit_message_via_bot,
  edit_message_via_webhook,
  send_followup_via_webhook,
  send_message_via_bot,
} from "../../lib/discord-api.mjs";
import {
  get_daily_number,
  is_daily_challenge,
} from "../daily/schedule.mjs";
import { ensure_podium_image } from "./podium.mjs";
import {
  build_challenge_components,
  build_challenge_embed,
} from "./ui.mjs";

const MAX_INTERACTION_FOLLOWUPS = 5;

/**
 * Refreshes the clicked challenge embed (and the most recent embed for the same
 * scope + track config if distinct), using the fresh button interaction_token
 * first (works in DMs and User-Installed guilds) and falling back to Bot token.
 */
export async function refresh_challenge_embeds({
  env,
  db,
  challenge,
  launch_row,
  leaderboard,
  public_origin,
  now,
  fetch_impl,
}) {
  let app_id = env.DISCORD_CLIENT_ID;
  let bot_token = env.DISCORD_BOT_TOKEN;
  let is_daily = is_daily_challenge(challenge);
  let has_runs = Boolean(leaderboard && leaderboard.total_players > 0);
  let component_opts = is_daily
    ? {is_daily: true, day_key: challenge.day_key, has_runs}
    : {has_runs};
  let podium_image_url = await ensure_podium_image({
    env,
    challenge,
    leaderboard,
    public_origin,
  });
  let embed = build_challenge_embed(challenge, leaderboard, {podium_image_url});

  let refreshed_message_ids = new Set();

  // 1. Refresh the clicked challenge's embed
  let clicked_payload = {
    embeds: [embed],
    components: build_challenge_components(challenge.challenge_id, component_opts),
  };
  let clicked_msg_id = (launch_row && launch_row.message_id) || challenge.message_id;
  let updated = false;

  if (
    app_id &&
    launch_row &&
    launch_row.interaction_token &&
    launch_row.token_expires_at > now
  ) {
    try {
      updated = await edit_message_via_webhook({
        app_id,
        interaction_token: launch_row.interaction_token,
        message_id: clicked_msg_id,
        payload: clicked_payload,
        fetch_impl,
      });
    }
    catch (err) {
      console.warn(
        `Challenge webhook embed refresh failed for ${challenge.challenge_id}:`,
        err && err.message ? err.message : err
      );
      updated = false;
    }
  }
  if (!updated && bot_token && clicked_msg_id && challenge.scope_type === "guild") {
    try {
      updated = await edit_message_via_bot({
        bot_token,
        channel_id: challenge.channel_id,
        message_id: clicked_msg_id,
        payload: clicked_payload,
        fetch_impl,
      });
    }
    catch (err) {
      console.warn(
        `Challenge bot embed refresh failed for ${challenge.challenge_id}:`,
        err && err.message ? err.message : err
      );
      updated = false;
    }
  }
  if (clicked_msg_id) refreshed_message_ids.add(clicked_msg_id);

  // 2. Also refresh the most recent embed for the same scope + config/day (if different)
  try {
    let recent;
    if (is_daily) {
      recent = await db
        .prepare(
          `SELECT challenge_id, channel_id, message_id, interaction_token, token_expires_at
           FROM challenges
           WHERE scope_type = ? AND scope_id = ?
             AND challenge_type = 'daily' AND day_key = ?
             AND challenge_id != ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .bind(challenge.scope_type, challenge.scope_id, challenge.day_key, challenge.challenge_id)
        .first();
    }
    else {
      recent = await db
        .prepare(
          `SELECT challenge_id, channel_id, message_id, interaction_token, token_expires_at
           FROM challenges
           WHERE scope_type = ? AND scope_id = ?
             AND track = ? AND difficulty = ? AND laps = ? AND reverse = ?
             AND challenge_id != ?
           ORDER BY created_at DESC
           LIMIT 1`
        )
        .bind(
          challenge.scope_type,
          challenge.scope_id,
          challenge.track,
          challenge.difficulty,
          challenge.laps,
          challenge.reverse ? 1 : 0,
          challenge.challenge_id
        )
        .first();
    }

    if (recent && recent.message_id && !refreshed_message_ids.has(recent.message_id)) {
      let recent_payload = {
        embeds: [embed],
        components: build_challenge_components(recent.challenge_id, component_opts),
      };
      let recent_ok = false;
      if (app_id && recent.interaction_token && recent.token_expires_at > now) {
        recent_ok = await edit_message_via_webhook({
          app_id,
          interaction_token: recent.interaction_token,
          message_id: recent.message_id,
          payload: recent_payload,
          fetch_impl,
        });
      }
      if (!recent_ok && bot_token && challenge.scope_type === "guild") {
        await edit_message_via_bot({
          bot_token,
          channel_id: recent.channel_id,
          message_id: recent.message_id,
          payload: recent_payload,
          fetch_impl,
        });
      }
    }
  }
  catch (err) {
    console.warn(
      `Secondary challenge embed refresh failed for ${challenge.challenge_id}:`,
      err && err.message ? err.message : err
    );
  }
}

/**
 * Announces a new #1 record in chat (fail-open).
 * Uses the button interaction_token (within 15 min & 5-followup cap) so it works
 * in DMs and User-Installed guilds, falling back to Bot token in guilds.
 */
export async function announce_new_first_place({
  env,
  db,
  challenge,
  launch_row,
  user_id,
  display_name,
  kart,
  time_ms,
  previous_first_ms,
  now,
  fetch_impl,
}) {
  let is_daily = is_daily_challenge(challenge);

  // Respect guild-level opt-out for Daily #1 announcements (configured via /daily-channel).
  if (is_daily && challenge.scope_type === "guild") {
    try {
      let sub = await db
        .prepare("SELECT announce_first FROM daily_subscriptions WHERE guild_id = ?")
        .bind(challenge.scope_id)
        .first();
      if (sub && Number(sub.announce_first) === 0) {
        return;
      }
    }
    catch (err) {
      console.warn(
        `Daily announce_first lookup failed for guild ${challenge.scope_id} (fail-open):`,
        err && err.message ? err.message : err
      );
    }
  }

  let track_info = get_track(challenge.track);
  let track_name = track_info ? track_info.name : challenge.track;
  let delta_text = "";
  if (typeof previous_first_ms === "number" && previous_first_ms > time_ms) {
    let diff_s = ((previous_first_ms - time_ms) / 1000).toFixed(3);
    delta_text = ` (−${diff_s}s)`;
  }

  let content = is_daily
    ? `🏆 **New 1st Place on Daily #${get_daily_number(challenge.day_key)} (${track_name})!** <@${user_id}> set **${format_time_ms(time_ms)}**${delta_text} with **${format_kart_name(kart)}**!`
    : `🏆 **New 1st Place on ${track_name}!** <@${user_id}> set **${format_time_ms(time_ms)}**${delta_text} with **${format_kart_name(kart)}**!`;
  let payload = {
    content,
    allowed_mentions: {users: []},
  };

  let app_id = env.DISCORD_CLIENT_ID;
  let sent = false;

  if (
    app_id &&
    launch_row &&
    launch_row.interaction_token &&
    launch_row.token_expires_at > now &&
    (launch_row.followups_used || 0) < MAX_INTERACTION_FOLLOWUPS
  ) {
    try {
      sent = await send_followup_via_webhook({
        app_id,
        interaction_token: launch_row.interaction_token,
        payload,
        fetch_impl,
      });
      if (sent) {
        await db
          .prepare(
            `UPDATE pending_launches
             SET followups_used = followups_used + 1
             WHERE user_id = ? AND channel_id = ?`
          )
          .bind(user_id, challenge.channel_id)
          .run();
      }
    }
    catch (err) {
      console.warn(
        `New #1 webhook announcement failed for ${challenge.challenge_id}:`,
        err && err.message ? err.message : err
      );
      sent = false;
    }
  }

  if (!sent && env.DISCORD_BOT_TOKEN && challenge.scope_type === "guild") {
    try {
      await send_message_via_bot({
        bot_token: env.DISCORD_BOT_TOKEN,
        channel_id: challenge.channel_id,
        payload,
        fetch_impl,
      });
    }
    catch (err) {
      console.warn(
        `New #1 bot announcement failed for ${challenge.challenge_id} (fail-open):`,
        err && err.message ? err.message : err
      );
    }
  }
}
