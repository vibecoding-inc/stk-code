// Shared Discord Interactions constants, payload extractors, and podium race helper.

import { json_response } from "../lib/http.mjs";
import { edit_message_via_webhook } from "../lib/discord-api.mjs";
import { ensure_podium_image } from "../domains/time-trials/podium.mjs";
import { build_challenge_embed } from "../domains/time-trials/ui.mjs";

export const INTERACTION_TYPE = {
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
  APPLICATION_COMMAND_AUTOCOMPLETE: 4,
};

export const RESPONSE_TYPE = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  UPDATE_MESSAGE: 7,
  APPLICATION_COMMAND_AUTOCOMPLETE_RESULT: 8,
  LAUNCH_ACTIVITY: 12,
};

export const PENDING_LAUNCH_TTL_MS = 3 * 60 * 1000; // 3 minutes for Activity iframe boot
export const INTERACTION_TOKEN_TTL_MS = 14 * 60 * 1000; // 14 min (Discord expires at 15 min)

export function ephemeral_reply(content, extra_data = {}) {
  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      content,
      ...extra_data,
      flags: 64,
    },
  });
}

export function get_interaction_user(interaction) {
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

export function get_interaction_scope(interaction) {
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

export function get_option(options, name) {
  if (!Array.isArray(options)) return undefined;
  let opt = options.find((o) => o && o.name === name);
  return opt ? opt.value : undefined;
}

export function is_user_install_only(interaction) {
  return Boolean(
    interaction.authorizing_integration_owners &&
    !interaction.authorizing_integration_owners["0"]
  );
}

export async function resolve_podium_image_for_interaction({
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
