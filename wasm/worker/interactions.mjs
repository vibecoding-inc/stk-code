// Discord HTTP Interactions Endpoint handler (POST /api/interactions).
//
// Handles:
//   - Type 1: PING (Discord endpoint verification)
//   - Type 4: APPLICATION_COMMAND_AUTOCOMPLETE (/timetrial track autocomplete)
//   - Type 2: APPLICATION_COMMAND (/timetrial, /daily, /daily-channel, /leaderboard, /achievements)
//   - Type 3: MESSAGE_COMPONENT (tt:play:<challenge_id>, tt:daily_results:<day_key>, tt:dlb:..., tt:dlb_me:..., ach:tab:..., ach:share:...)

import { verify_discord_signature } from "./discord-verify.mjs";
import {
  autocomplete_tracks,
  get_track,
  DEFAULT_LAPS,
  MIN_LAPS,
  MAX_LAPS,
  DEFAULT_DIFFICULTY,
} from "./tracks.mjs";
import {
  DAILY_TIMEZONE,
  generate_daily_challenge,
  get_daily_window_ms,
  get_vienna_day_key,
  is_valid_day_key,
  resolve_day_input,
} from "./daily.mjs";
import {
  upsert_user,
  ensure_scope_member,
  query_scope_leaderboard,
  query_daily_scope_leaderboard,
  query_verified_leaderboard,
  is_daily_challenge,
  ensure_podium_image,
  edit_message_via_webhook,
  build_challenge_embed,
  build_challenge_components,
} from "./time-trials.mjs";
import {
  resolve_period_input,
  normalize_leaderboard_view,
  query_daily_leaderboard_scope,
  build_daily_leaderboard_embed,
  build_daily_leaderboard_components,
  build_daily_personal_stats_embed,
  parse_daily_leaderboard_custom_id,
} from "./daily-leaderboard.mjs";
import { get_user_achievements_snapshot } from "./achievements.mjs";
import {
  normalize_achievements_view,
  build_achievements_embed,
  build_achievements_components,
  parse_achievements_custom_id,
} from "./achievements-ui.mjs";

const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
};

const RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  LAUNCH_ACTIVITY: 12,
};

const PENDING_LAUNCH_TTL_MS = 3 * 60 * 1000; // 3 minutes for Activity iframe boot
const INTERACTION_TOKEN_TTL_MS = 14 * 60 * 1000; // 14 min (Discord expires at 15 min)
const DISCORD_API_BASE = "https://discord.com/api/v10";
const PERM_ADMINISTRATOR = 0x8n;
const PERM_MANAGE_CHANNELS = 0x10n;
const PERM_VIEW_CHANNEL = 0x400n;
const PERM_SEND_MESSAGES = 0x800n;
const PERM_EMBED_LINKS = 0x4000n;
const PERM_MENTION_EVERYONE = 0x20000n;
export const DAILY_BOT_REQUIRED_PERMS =
  PERM_VIEW_CHANNEL | PERM_SEND_MESSAGES | PERM_EMBED_LINKS; // 19456
export const DAILY_BOT_PING_PERMS =
  DAILY_BOT_REQUIRED_PERMS | PERM_MENTION_EVERYONE; // 150528

export function build_bot_invite_url(
  client_id,
  guild_id = null,
  permissions = DAILY_BOT_REQUIRED_PERMS
) {
  if (!client_id) return null;
  let params = new URLSearchParams({
    client_id: String(client_id),
    permissions: String(permissions),
    integration_type: "0",
    scope: "bot applications.commands",
  });
  if (guild_id) {
    params.set("guild_id", String(guild_id));
    params.set("disable_guild_select", "true");
  }
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}

function build_bot_invite_components(invite_url, label = "Add SuperTuxKart Bot to Server") {
  if (!invite_url) return undefined;
  return [
    {
      type: 1, // ACTION_ROW
      components: [
        {
          type: 2, // BUTTON
          style: 5, // LINK
          label,
          url: invite_url,
        },
      ],
    },
  ];
}

function get_missing_daily_permissions(app_permissions_raw) {
  if (app_permissions_raw === undefined || app_permissions_raw === null) return null;
  try {
    let bits = BigInt(String(app_permissions_raw));
    if ((bits & PERM_ADMINISTRATOR) !== 0n) return [];
    let missing = [];
    if ((bits & PERM_VIEW_CHANNEL) === 0n) missing.push("View Channel");
    if ((bits & PERM_SEND_MESSAGES) === 0n) missing.push("Send Messages");
    if ((bits & PERM_EMBED_LINKS) === 0n) missing.push("Embed Links");
    return missing;
  }
  catch {
    return null;
  }
}

function has_mention_everyone_permission(app_permissions_raw) {
  if (app_permissions_raw === undefined || app_permissions_raw === null) return null;
  try {
    let bits = BigInt(String(app_permissions_raw));
    return (bits & PERM_ADMINISTRATOR) !== 0n || (bits & PERM_MENTION_EVERYONE) !== 0n;
  }
  catch {
    return null;
  }
}

function has_manage_channels_permission(interaction) {
  let raw = interaction && interaction.member && interaction.member.permissions;
  if (raw === undefined || raw === null) return false;
  try {
    let bits = BigInt(String(raw));
    return (bits & PERM_ADMINISTRATOR) !== 0n || (bits & PERM_MANAGE_CHANNELS) !== 0n;
  }
  catch {
    return false;
  }
}

async function resolve_podium_image_for_interaction({
  env,
  ctx,
  challenge,
  leaderboard,
  public_origin,
  interaction_token,
  components,
  embed_options = {},
  podium_wait_ms,
  fetch_impl,
}) {
  if (!env.REPLAYS) return null;

  let render_promise = ensure_podium_image({
    env,
    challenge,
    leaderboard,
    public_origin,
  }).catch((err) => {
    console.warn("Interaction podium render failed (fail-open):", err && err.message ? err.message : err);
    return null;
  });

  const TIMED_OUT = Symbol("podium_timeout");
  let timer_id;
  let raced = await Promise.race([
    render_promise,
    new Promise((resolve) => {
      timer_id = setTimeout(() => resolve(TIMED_OUT), podium_wait_ms);
    }),
  ]);
  clearTimeout(timer_id);

  if (raced !== TIMED_OUT) {
    return raced;
  }

  if (env.DISCORD_CLIENT_ID && interaction_token) {
    // Render is still in flight; respond within Discord's 3s window and
    // PATCH @original with the podium image as soon as it finishes.
    let followup_update = (async () => {
      let late_url = await render_promise;
      if (!late_url) return;
      try {
        await edit_message_via_webhook({
          app_id: env.DISCORD_CLIENT_ID,
          interaction_token,
          message_id: null,
          payload: {
            embeds: [
              build_challenge_embed(challenge, leaderboard, {
                ...embed_options,
                podium_image_url: late_url,
              }),
            ],
            components,
          },
          fetch_impl,
        });
      }
      catch (err) {
        console.warn("Background podium embed update failed (fail-open):", err && err.message ? err.message : err);
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(followup_update);
    }
  }

  return null;
}

function json_response(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {"Content-Type": "application/json"},
  });
}

function get_interaction_user(interaction) {
  let u = (interaction.member && interaction.member.user) || interaction.user;
  if (!u || !u.id) return null;
  let nick = interaction.member && interaction.member.nick;
  let guild_avatar = interaction.member && interaction.member.avatar;
  return {
    user_id: String(u.id),
    username: String(u.username || "Player"),
    display_name: String(u.global_name || u.username || "Player"),
    avatar: u.avatar ? String(u.avatar) : null,
    guild_nick: nick ? String(nick) : null,
    guild_avatar: guild_avatar ? String(guild_avatar) : null,
  };
}

function get_interaction_scope(interaction) {
  let channel_id = interaction.channel_id || (interaction.channel && interaction.channel.id);
  if (!channel_id) return null;
  if (interaction.guild_id) {
    return {
      scope_type: "guild",
      scope_id: String(interaction.guild_id),
      channel_id: String(channel_id),
    };
  }
  return {
    scope_type: "dm",
    scope_id: String(channel_id),
    channel_id: String(channel_id),
  };
}

function get_option(options, name) {
  if (!Array.isArray(options)) return undefined;
  let opt = options.find((o) => o && o.name === name);
  return opt ? opt.value : undefined;
}

export async function handleInteractions({
  request,
  env,
  ctx,
  fetch_impl = fetch,
  podium_wait_ms = 1500,
  verify_wait_ms = 600,
  now_ms = Date.now(),
}) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {status: 405});
  }

  if (!env.DISCORD_PUBLIC_KEY) {
    return json_response({error: "DISCORD_PUBLIC_KEY is not configured."}, 500);
  }

  let raw_body = await request.text();
  let signature_hex = request.headers.get("X-Signature-Ed25519") || "";
  let timestamp = request.headers.get("X-Signature-Timestamp") || "";

  let verified = await verify_discord_signature({
    public_key_hex: env.DISCORD_PUBLIC_KEY,
    signature_hex,
    timestamp,
    raw_body,
  });
  if (!verified) {
    return new Response("Invalid request signature", {status: 401});
  }

  let interaction;
  try {
    interaction = JSON.parse(raw_body);
  }
  catch {
    return json_response({error: "Invalid JSON payload."}, 400);
  }

  // 1. PING
  if (interaction.type === INTERACTION_TYPE.PING) {
    return json_response({type: RESPONSE_TYPE.PONG});
  }

  // 2. Autocomplete for /timetrial track
  if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE) {
    let data = interaction.data || {};
    if (data.name === "timetrial") {
      let focused = Array.isArray(data.options)
        ? data.options.find((o) => o && o.focused)
        : null;
      let query = focused && focused.name === "track" ? focused.value : "";
      return json_response({
        type: RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
        data: {choices: autocomplete_tracks(query)},
      });
    }
    return json_response({
      type: RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
      data: {choices: []},
    });
  }

  // 3. Slash commands: /timetrial, /daily, /daily-channel, /leaderboard
  if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
    let data = interaction.data || {};
    let cmd_name = data.name;

    if (
      cmd_name !== "timetrial" &&
      cmd_name !== "daily" &&
      cmd_name !== "daily-channel" &&
      cmd_name !== "leaderboard" &&
      cmd_name !== "achievements"
    ) {
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {content: "Unknown command.", flags: 64},
      });
    }

    if (!env.TIME_TRIALS_DB) {
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {content: "Time Trials database is not configured yet.", flags: 64},
      });
    }

    let user = get_interaction_user(interaction);
    let scope = get_interaction_scope(interaction);
    if (!user || !scope) {
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {content: "Could not determine Discord user or channel context.", flags: 64},
      });
    }

    let now = now_ms;
    await upsert_user(env.TIME_TRIALS_DB, user, now);
    await ensure_scope_member(env.TIME_TRIALS_DB, {
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      user_id: user.user_id,
      guild_nick: user.guild_nick,
      guild_avatar: user.guild_avatar,
      update_guild_profile: scope.scope_type === "guild",
    }, now);

    // --- /achievements ---
    if (cmd_name === "achievements") {
      let view = normalize_achievements_view(get_option(data.options, "category"));
      let snapshot = await get_user_achievements_snapshot(
        env.TIME_TRIALS_DB,
        user.user_id,
        {now_ms: now}
      );
      let display_name = user.guild_nick || user.display_name || user.username || "Player";
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          embeds: [build_achievements_embed(snapshot, {view, display_name, is_shared: false})],
          components: build_achievements_components({view, user_id: user.user_id}),
          flags: 64, // Ephemeral (private to caller by default)
        },
      });
    }

    // --- /leaderboard ---
    if (cmd_name === "leaderboard") {
      let raw_period = get_option(data.options, "period");
      let resolved = resolve_period_input(raw_period, now);
      if (!resolved.ok) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: resolved.error, flags: 64},
        });
      }
      let view = normalize_leaderboard_view(get_option(data.options, "view"));
      let is_user_install_only = Boolean(
        interaction.authorizing_integration_owners &&
        !interaction.authorizing_integration_owners["0"]
      );

      let stats = await query_verified_leaderboard({
        env,
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        wait_ms: verify_wait_ms,
        skip_verify: is_user_install_only,
        ctx,
        now_ms: now,
        fetch_impl,
        query_fn: () =>
          query_daily_leaderboard_scope(env.TIME_TRIALS_DB, {
            scope_type: scope.scope_type,
            scope_id: scope.scope_id,
            period: resolved.period,
            now_ms: now,
          }),
      });

      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          embeds: [build_daily_leaderboard_embed(stats, {view})],
          components: build_daily_leaderboard_components({
            period: resolved.period,
            view,
            current_month: stats.current_month,
          }),
        },
      });
    }

    // --- /daily-channel ---
    if (cmd_name === "daily-channel") {
      if (scope.scope_type !== "guild") {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: "Automatic midnight Daily posts can only be configured in a Discord server.",
            flags: 64,
          },
        });
      }
      let client_id = env.DISCORD_CLIENT_ID || interaction.application_id || null;
      let invite_url = build_bot_invite_url(client_id, scope.scope_id);

      if (
        interaction.authorizing_integration_owners &&
        !interaction.authorizing_integration_owners["0"]
      ) {
        let components = build_bot_invite_components(invite_url, "Add SuperTuxKart to Server");
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content:
              "To enable automatic midnight Daily posts, please install the SuperTuxKart app & bot to this server (not only to your user account), then run `/daily-channel` again.",
            ...(components ? {components} : {}),
            flags: 64,
          },
        });
      }
      if (!has_manage_channels_permission(interaction)) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: "You need the **Manage Channels** permission to configure Daily Time Trial auto-posting.",
            flags: 64,
          },
        });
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
              return json_response({
                type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content:
                    "The SuperTuxKart app is installed in this server, but the **SuperTuxKart bot** hasn't been added yet (required for automatic midnight Daily posts).\n\nUse the button below to add the bot to this server with **View Channel**, **Send Messages**, and **Embed Links** permissions, then run `/daily-channel` again.",
                  ...(components ? {components} : {}),
                  flags: 64,
                },
              });
            }

            if (bot_in_guild === true) {
              return json_response({
                type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: `I cannot access <#${target_channel_id}>. The SuperTuxKart bot is in this server, so please grant it **View Channel**, **Send Messages**, and **Embed Links** permissions in that channel and try again.`,
                  flags: 64,
                },
              });
            }

            let components = build_bot_invite_components(
              invite_url,
              "Add SuperTuxKart Bot to Server"
            );
            return json_response({
              type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                content: `I cannot access <#${target_channel_id}>. Please make sure the SuperTuxKart bot is in this server and has **View Channel**, **Send Messages**, and **Embed Links** permissions in that channel.`,
                ...(components ? {components} : {}),
                flags: 64,
              },
            });
          }

          if (check_resp.ok && target_channel_id === scope.channel_id) {
            let missing_perms = get_missing_daily_permissions(interaction.app_permissions);
            if (missing_perms && missing_perms.length > 0) {
              return json_response({
                type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
                data: {
                  content: `I am missing the following permission(s) in <#${target_channel_id}>: **${missing_perms.join("**, **")}**. Please grant them to the SuperTuxKart bot in that channel and try again.`,
                  flags: 64,
                },
              });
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

      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {
          content: msg,
          ...(components ? {components} : {}),
          allowed_mentions: {parse: []},
          flags: 64,
        },
      });
    }

    // --- /daily ---
    if (cmd_name === "daily") {
      let raw_day = get_option(data.options, "day");
      let resolved = resolve_day_input(raw_day, now);
      if (resolved.error || !resolved.day_key) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: resolved.error || "Invalid day.", flags: 64},
        });
      }

      let daily_cfg = await generate_daily_challenge(resolved.day_key);
      let is_user_install_only = Boolean(
        interaction.authorizing_integration_owners &&
        !interaction.authorizing_integration_owners["0"]
      );
      let leaderboard = await query_verified_leaderboard({
        env,
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        wait_ms: verify_wait_ms,
        skip_verify: is_user_install_only,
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

    // --- /timetrial ---
    let track_id = get_option(data.options, "track");
    let track = get_track(track_id);
    if (!track) {
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {content: `Unknown track \`${String(track_id || "")}\`. Please select a track from autocomplete.`, flags: 64},
      });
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

    let is_user_install_only = Boolean(
      interaction.authorizing_integration_owners &&
      !interaction.authorizing_integration_owners["0"]
    );
    let leaderboard = await query_verified_leaderboard({
      env,
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      wait_ms: verify_wait_ms,
      skip_verify: is_user_install_only,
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

  // 4. Button clicks: Achievements tabs/share, Daily Leaderboard tabs/stats, Yesterday's Results, or Play/Watch (LAUNCH_ACTIVITY)
  if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
    let custom_id = String((interaction.data && interaction.data.custom_id) || "");

    let ach_action = parse_achievements_custom_id(custom_id);
    if (ach_action) {
      let now = now_ms;
      if (!env.TIME_TRIALS_DB) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Time Trials database is not configured yet.", flags: 64},
        });
      }
      let user = get_interaction_user(interaction);
      let scope = get_interaction_scope(interaction);
      if (!user || !scope) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Could not determine Discord user or channel context.", flags: 64},
        });
      }
      if (user.user_id !== ach_action.user_id) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            content: "Run `/achievements` to view your own achievements.",
            flags: 64,
          },
        });
      }

      await upsert_user(env.TIME_TRIALS_DB, user, now);
      let snapshot = await get_user_achievements_snapshot(
        env.TIME_TRIALS_DB,
        user.user_id,
        {now_ms: now}
      );
      let display_name = user.guild_nick || user.display_name || user.username || "Player";

      if (ach_action.action === "share") {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            embeds: [
              build_achievements_embed(snapshot, {
                view: ach_action.view,
                display_name,
                is_shared: true,
              }),
            ],
          },
        });
      }

      return json_response({
        type: RESPONSE_TYPE.UPDATE_MESSAGE,
        data: {
          embeds: [
            build_achievements_embed(snapshot, {
              view: ach_action.view,
              display_name,
              is_shared: false,
            }),
          ],
          components: build_achievements_components({
            view: ach_action.view,
            user_id: user.user_id,
          }),
        },
      });
    }

    let dlb_action = parse_daily_leaderboard_custom_id(custom_id);
    if (dlb_action) {
      let now = now_ms;
      if (!env.TIME_TRIALS_DB) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Time Trials database is not configured yet.", flags: 64},
        });
      }
      let user = get_interaction_user(interaction);
      let scope = get_interaction_scope(interaction);
      if (!user || !scope) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Could not determine Discord user or channel context.", flags: 64},
        });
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

      let is_user_install_only = Boolean(
        interaction.authorizing_integration_owners &&
        !interaction.authorizing_integration_owners["0"]
      );
      let stats = await query_verified_leaderboard({
        env,
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        wait_ms: verify_wait_ms,
        skip_verify: is_user_install_only,
        ctx,
        now_ms: now,
        fetch_impl,
        query_fn: () =>
          query_daily_leaderboard_scope(env.TIME_TRIALS_DB, {
            scope_type: scope.scope_type,
            scope_id: scope.scope_id,
            period: dlb_action.period,
            now_ms: now,
          }),
      });

      if (dlb_action.action === "my_stats") {
        let fallback_name = user.guild_nick || user.display_name || user.username || "Player";
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {
            embeds: [build_daily_personal_stats_embed(stats, user.user_id, fallback_name)],
            flags: 64, // Ephemeral
          },
        });
      }

      return json_response({
        type: RESPONSE_TYPE.UPDATE_MESSAGE,
        data: {
          embeds: [
            build_daily_leaderboard_embed(stats, {
              view: dlb_action.view,
              is_final_recap: dlb_action.recap_only,
            }),
          ],
          components: build_daily_leaderboard_components({
            period: dlb_action.period,
            view: dlb_action.view,
            current_month: stats.current_month,
            recap_only: dlb_action.recap_only,
          }),
        },
      });
    }

    if (custom_id.startsWith("tt:daily_results:")) {
      let day_key = custom_id.slice("tt:daily_results:".length).trim();
      let now = now_ms;
      let today = get_vienna_day_key(now);
      if (!is_valid_day_key(day_key) || day_key > today) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Invalid Daily results date.", flags: 64},
        });
      }
      if (!env.TIME_TRIALS_DB) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Time Trials database is not configured yet.", flags: 64},
        });
      }
      let user = get_interaction_user(interaction);
      let scope = get_interaction_scope(interaction);
      if (!user || !scope) {
        return json_response({
          type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
          data: {content: "Could not determine Discord user or channel context.", flags: 64},
        });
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
      let is_user_install_only = Boolean(
        interaction.authorizing_integration_owners &&
        !interaction.authorizing_integration_owners["0"]
      );
      let leaderboard = await query_verified_leaderboard({
        env,
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        wait_ms: verify_wait_ms,
        skip_verify: is_user_install_only,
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

    let is_play = custom_id.startsWith("tt:play:");
    let is_watch = custom_id.startsWith("tt:watch:");
    let is_watch_daily = custom_id.startsWith("tt:watch_daily:");

    if (!is_play && !is_watch && !is_watch_daily) {
      return json_response({
        type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
        data: {content: "Unknown button action.", flags: 64},
      });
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
      let now = now_ms;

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
          return json_response({
            type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {content: "Invalid Daily replay date.", flags: 64},
          });
        }
        let is_user_install_only = Boolean(
          interaction.authorizing_integration_owners &&
          !interaction.authorizing_integration_owners["0"]
        );
        let lb = await query_verified_leaderboard({
          env,
          scope_type: scope.scope_type,
          scope_id: scope.scope_id,
          wait_ms: verify_wait_ms,
          skip_verify: is_user_install_only,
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
          return json_response({
            type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
            data: {content: "No runs were recorded for that Daily challenge yet.", flags: 64},
          });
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
            return json_response({
              type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {
                content: "⏰ That Daily Time Trial has ended! Run `/daily` to play today's challenge.",
                flags: 64,
              },
            });
          }
        }

        if (is_watch) {
          if (!existing_challenge) {
            return json_response({
              type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {content: "Challenge not found.", flags: 64},
            });
          }
          let is_user_install_only = Boolean(
            interaction.authorizing_integration_owners &&
            !interaction.authorizing_integration_owners["0"]
          );
          let lb = await query_verified_leaderboard({
            env,
            scope_type: scope.scope_type,
            scope_id: scope.scope_id,
            wait_ms: verify_wait_ms,
            skip_verify: is_user_install_only,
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
            return json_response({
              type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
              data: {content: "No runs recorded yet to watch!", flags: 64},
            });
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

  return json_response({error: "Unsupported interaction type."}, 400);
}
