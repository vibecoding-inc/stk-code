// Shared Discord REST API v10 messaging, permission bitmask, and bot invite helpers.

export const DISCORD_API_BASE = "https://discord.com/api/v10";

export const PERM_ADMINISTRATOR = 0x8n;
export const PERM_MANAGE_CHANNELS = 0x10n;
export const PERM_VIEW_CHANNEL = 0x400n;
export const PERM_SEND_MESSAGES = 0x800n;
export const PERM_EMBED_LINKS = 0x4000n;
export const PERM_MENTION_EVERYONE = 0x20000n;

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

export function build_bot_invite_components(invite_url, label = "Add SuperTuxKart Bot to Server") {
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

export function get_missing_daily_permissions(app_permissions_raw) {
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

export function has_mention_everyone_permission(app_permissions_raw) {
  if (app_permissions_raw === undefined || app_permissions_raw === null) return null;
  try {
    let bits = BigInt(String(app_permissions_raw));
    return (bits & PERM_ADMINISTRATOR) !== 0n || (bits & PERM_MENTION_EVERYONE) !== 0n;
  }
  catch {
    return null;
  }
}

export function has_manage_channels_permission(interaction) {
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

export async function edit_message_via_webhook({app_id, interaction_token, message_id, payload, fetch_impl = fetch}) {
  let target = message_id ? encodeURIComponent(message_id) : "@original";
  let url = `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(app_id)}/${encodeURIComponent(interaction_token)}/messages/${target}`;
  let resp = await fetch_impl(url, {
    method: "PATCH",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload),
  });
  return resp.ok;
}

export async function edit_message_via_bot({bot_token, channel_id, message_id, payload, fetch_impl = fetch}) {
  if (!bot_token || !channel_id || !message_id) return false;
  let url = `${DISCORD_API_BASE}/channels/${encodeURIComponent(channel_id)}/messages/${encodeURIComponent(message_id)}`;
  let resp = await fetch_impl(url, {
    method: "PATCH",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bot ${bot_token}`,
    },
    body: JSON.stringify(payload),
  });
  return resp.ok;
}

export async function send_followup_via_webhook({app_id, interaction_token, payload, fetch_impl = fetch}) {
  let url = `${DISCORD_API_BASE}/webhooks/${encodeURIComponent(app_id)}/${encodeURIComponent(interaction_token)}`;
  let resp = await fetch_impl(url, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify(payload),
  });
  return resp.ok;
}

export async function send_message_via_bot({bot_token, channel_id, payload, fetch_impl = fetch}) {
  if (!bot_token || !channel_id) return null;
  let url = `${DISCORD_API_BASE}/channels/${encodeURIComponent(channel_id)}/messages`;
  let resp = await fetch_impl(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bot ${bot_token}`,
    },
    body: JSON.stringify(payload),
  });
  if (!resp.ok) return null;
  return resp.json().catch(() => ({}));
}
