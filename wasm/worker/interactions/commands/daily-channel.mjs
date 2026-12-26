// Slash command handler for `/daily-channel`.

import {
  DAILY_BOT_PING_PERMS,
  DISCORD_API_BASE,
  build_bot_invite_components,
  build_bot_invite_url,
  get_missing_daily_permissions,
  has_manage_channels_permission,
  has_mention_everyone_permission,
} from "../../lib/discord-api.mjs";
import { DAILY_TIMEZONE } from "../../domains/daily/schedule.mjs";
import {
  ephemeral_reply,
  get_option,
  is_user_install_only,
} from "../helpers.mjs";

export async function handleDailyChannelCommand({
  env,
  interaction,
  data,
  user,
  scope,
  now,
  fetch_impl,
}) {
  if (scope.scope_type !== "guild") {
    return ephemeral_reply(
      "Automatic midnight Daily posts can only be configured in a Discord server."
    );
  }
  let client_id = env.DISCORD_CLIENT_ID || interaction.application_id || null;
  let invite_url = build_bot_invite_url(client_id, scope.scope_id);

  if (is_user_install_only(interaction)) {
    let components = build_bot_invite_components(invite_url, "Add SuperTuxKart to Server");
    return ephemeral_reply(
      "To enable automatic midnight Daily posts, please install the SuperTuxKart app & bot to this server (not only to your user account), then run `/daily-channel` again.",
      components ? {components} : {}
    );
  }
  if (!has_manage_channels_permission(interaction)) {
    return ephemeral_reply(
      "You need the **Manage Channels** permission to configure Daily Time Trial auto-posting."
    );
  }

  let existing = await env.TIME_TRIALS_DB
    .prepare("SELECT * FROM daily_subscriptions WHERE guild_id = ?")
    .bind(scope.scope_id)
    .first();

  let raw_enabled = get_option(data.options, "enabled");
  let enabled = raw_enabled === undefined ? true : Boolean(raw_enabled);
  let raw_channel = get_option(data.options, "channel");
  let target_channel_id = raw_channel
    ? String(raw_channel)
    : (existing && existing.channel_id) || scope.channel_id;
  let raw_announce = get_option(data.options, "announce_first");
  let announce_first =
    raw_announce !== undefined
      ? (raw_announce ? 1 : 0)
      : (existing ? Number(existing.announce_first) : 1);
  let raw_ping_role = get_option(data.options, "ping_role");
  let ping_role_id = enabled
    ? (raw_ping_role
        ? String(raw_ping_role)
        : (existing && existing.ping_role_id ? String(existing.ping_role_id) : null))
    : null;
  let resolved_role =
    raw_ping_role && data.resolved && data.resolved.roles
      ? data.resolved.roles[String(raw_ping_role)] || null
      : null;
  let is_everyone_role = Boolean(ping_role_id && ping_role_id === scope.scope_id);
  let role_needs_mention_everyone =
    is_everyone_role || Boolean(resolved_role && resolved_role.mentionable === false);
  if (enabled && role_needs_mention_everyone) {
    invite_url = build_bot_invite_url(client_id, scope.scope_id, DAILY_BOT_PING_PERMS);
  }

  if (enabled && env.DISCORD_BOT_TOKEN) {
    try {
      let check_resp = await fetch_impl(
        `${DISCORD_API_BASE}/channels/${encodeURIComponent(target_channel_id)}`,
        {headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`}}
      );
      if (check_resp.status === 403 || check_resp.status === 404) {
        // Distinguish "bot user is not in this server" (e.g. app was previously
        // installed with only `applications.commands`) from "bot is in this server,
        // but lacks access to this specific channel".
        let bot_in_guild = null;
        try {
          let guild_resp = await fetch_impl(
            `${DISCORD_API_BASE}/guilds/${encodeURIComponent(scope.scope_id)}`,
            {headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`}}
          );
          if (guild_resp.ok) {
            bot_in_guild = true;
          }
          else if (guild_resp.status === 403 || guild_resp.status === 404) {
            bot_in_guild = false;
          }
        }
        catch (err) {
          console.warn(
            `Daily channel guild membership check failed for guild ${scope.scope_id}:`,
            err && err.message ? err.message : err
          );
          bot_in_guild = null;
        }

        if (bot_in_guild === false) {
          let components = build_bot_invite_components(
            invite_url,
            "Add SuperTuxKart Bot to Server"
          );
          return ephemeral_reply(
            "The SuperTuxKart app is installed in this server, but the **SuperTuxKart bot** hasn't been added yet (required for automatic midnight Daily posts).\n\nUse the button below to add the bot to this server with **View Channel**, **Send Messages**, and **Embed Links** permissions, then run `/daily-channel` again.",
            components ? {components} : {}
          );
        }

        if (bot_in_guild === true) {
          return ephemeral_reply(
            `I cannot access <#${target_channel_id}>. The SuperTuxKart bot is in this server, so please grant it **View Channel**, **Send Messages**, and **Embed Links** permissions in that channel and try again.`
          );
        }

        let components = build_bot_invite_components(
          invite_url,
          "Add SuperTuxKart Bot to Server"
        );
        return ephemeral_reply(
          `I cannot access <#${target_channel_id}>. Please make sure the SuperTuxKart bot is in this server and has **View Channel**, **Send Messages**, and **Embed Links** permissions in that channel.`,
          components ? {components} : {}
        );
      }

      if (check_resp.ok && target_channel_id === scope.channel_id) {
        let missing_perms = get_missing_daily_permissions(interaction.app_permissions);
        if (missing_perms && missing_perms.length > 0) {
          return ephemeral_reply(
            `I am missing the following permission(s) in <#${target_channel_id}>: **${missing_perms.join("**, **")}**. Please grant them to the SuperTuxKart bot in that channel and try again.`
          );
        }
      }
    }
    catch (err) {
      console.warn(
        `Daily channel access check failed for channel ${target_channel_id} (fail-open):`,
        err && err.message ? err.message : err
      );
    }
  }

  await env.TIME_TRIALS_DB
    .prepare(
      `INSERT INTO daily_subscriptions (
         guild_id, channel_id, enabled, announce_first, ping_role_id,
         last_posted_date, last_challenge_id, last_message_id,
         updated_by, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(guild_id) DO UPDATE SET
         channel_id = excluded.channel_id,
         enabled = excluded.enabled,
         announce_first = excluded.announce_first,
         ping_role_id = excluded.ping_role_id,
         updated_by = excluded.updated_by,
         updated_at = excluded.updated_at`
    )
    .bind(
      scope.scope_id,
      target_channel_id,
      enabled ? 1 : 0,
      announce_first,
      ping_role_id,
      existing ? existing.last_posted_date : null,
      existing ? existing.last_challenge_id : null,
      existing ? existing.last_message_id : null,
      user.user_id,
      now
    )
    .run();

  let role_label = ping_role_id
    ? (is_everyone_role ? "`@everyone`" : `<@&${ping_role_id}>`)
    : "off";
  let msg = enabled
    ? `✅ Daily Time Trial auto-posting **enabled** in <#${target_channel_id}> (daily rollover at **00:00 ${DAILY_TIMEZONE}**; #1 announcements: **${announce_first ? "on" : "off"}**; role ping: **${role_label}**).`
    : `🛑 Daily Time Trial auto-posting **disabled** for this server (#1 announcements: **${announce_first ? "on" : "off"}**; role ping: **cleared**). You can still play anytime with \`/daily\`.`;

  let components;
  if (enabled && ping_role_id && role_needs_mention_everyone) {
    let can_mention_everyone = has_mention_everyone_permission(interaction.app_permissions);
    if (can_mention_everyone === false) {
      let ping_invite_url = build_bot_invite_url(
        client_id,
        scope.scope_id,
        DAILY_BOT_PING_PERMS
      );
      if (is_everyone_role) {
        msg +=
          "\n\n⚠️ **Heads-up:** Discord silently suppresses `@everyone` pings from bots unless the bot has the **Mention @everyone, @here, and All Roles** permission. Use the button below (or **Server Settings → Roles**) to grant it — your setting is already saved.";
      }
      else {
        msg +=
          `\n\n⚠️ **Heads-up:** ${role_label} does not have **"Allow anyone to @mention this role"** enabled, so Discord will silently suppress the ping unless you either make the role mentionable or grant the bot **Mention @everyone, @here, and All Roles** (via the button below or **Server Settings → Roles**) — your setting is already saved.`;
      }
      components = build_bot_invite_components(
        ping_invite_url,
        "Grant Mention Permission"
      );
    }
  }

  return ephemeral_reply(msg, {
    ...(components ? {components} : {}),
    allowed_mentions: {parse: []},
  });
}
