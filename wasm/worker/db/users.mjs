// Shared D1 identity & guild/DM scope membership persistence.

export async function upsert_user(db, {user_id, username, display_name, avatar = null}, now = Date.now()) {
  if (!db || !user_id) return;
  let safe_username = String(username || "Player").slice(0, 64);
  let safe_display = String(display_name || safe_username).slice(0, 64);
  let safe_avatar = typeof avatar === "string" && avatar.trim() ? avatar.trim().slice(0, 128) : null;
  await db
    .prepare(
      `INSERT INTO users (user_id, username, display_name, avatar, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         username = excluded.username,
         display_name = excluded.display_name,
         avatar = COALESCE(excluded.avatar, users.avatar),
         updated_at = excluded.updated_at`
    )
    .bind(user_id, safe_username, safe_display, safe_avatar, now)
    .run();
}

export async function ensure_scope_member(
  db,
  {
    scope_type,
    scope_id,
    user_id,
    guild_nick = null,
    guild_avatar = null,
    update_guild_profile = false,
  },
  now = Date.now()
) {
  if (!db || !scope_type || !scope_id || !user_id) return;
  let safe_nick = typeof guild_nick === "string" && guild_nick.trim() ? guild_nick.trim().slice(0, 64) : null;
  let safe_guild_avatar = typeof guild_avatar === "string" && guild_avatar.trim()
    ? guild_avatar.trim().slice(0, 128)
    : null;

  if (update_guild_profile) {
    await db
      .prepare(
        `INSERT INTO scope_members (scope_type, scope_id, user_id, joined_at, guild_nick, guild_avatar, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id, user_id) DO UPDATE SET
           guild_nick = excluded.guild_nick,
           guild_avatar = excluded.guild_avatar,
           verified_at = MAX(verified_at, excluded.verified_at)`
      )
      .bind(scope_type, scope_id, user_id, now, safe_nick, safe_guild_avatar, now)
      .run();
  }
  else {
    await db
      .prepare(
        `INSERT INTO scope_members (scope_type, scope_id, user_id, joined_at, guild_nick, guild_avatar, verified_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope_type, scope_id, user_id) DO UPDATE SET
           verified_at = MAX(verified_at, excluded.verified_at)`
      )
      .bind(scope_type, scope_id, user_id, now, safe_nick, safe_guild_avatar, now)
      .run();
  }
}
