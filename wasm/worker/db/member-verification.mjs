// Lazy Discord guild-member verification via Bot REST (no privileged GUILD_MEMBERS intent).
// Prunes departed members from `scope_members` and refreshes nicknames/avatars.

import { DISCORD_API_BASE } from "../lib/discord-api.mjs";
import { upsert_user } from "./users.mjs";

export const MEMBER_VERIFY_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const MAX_MEMBERS_VERIFY_PER_PASS = 25;
const MEMBER_VERIFY_CONCURRENCY = 5;
const DISCORD_ERR_UNKNOWN_GUILD = 10004;
const DISCORD_ERR_UNKNOWN_MEMBER = 10007;

async function stamp_scope_members_verified(db, guild_id, user_ids, now_ms) {
  if (!db || !guild_id || !Array.isArray(user_ids) || user_ids.length === 0) return;
  for (let uid of user_ids) {
    try {
      await db
        .prepare(
          `UPDATE scope_members
           SET verified_at = MAX(verified_at, ?)
           WHERE scope_type = 'guild' AND scope_id = ? AND user_id = ?`
        )
        .bind(now_ms, guild_id, uid)
        .run();
    }
    catch (err) {
      console.warn(
        `Failed to stamp verified_at for guild ${guild_id} user ${uid}:`,
        err && err.message ? err.message : err
      );
    }
  }
}

async function probe_single_guild_member({db, bot_token, guild_id, entry, now_ms, fetch_impl}) {
  let uid = String(entry.user_id);
  let resp;
  try {
    resp = await fetch_impl(
      `${DISCORD_API_BASE}/guilds/${encodeURIComponent(guild_id)}/members/${encodeURIComponent(uid)}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bot ${bot_token}`,
        },
      }
    );
  }
  catch (err) {
    console.warn(
      `Guild member verification network error for guild ${guild_id} user ${uid}:`,
      err && err.message ? err.message : err
    );
    return {status: "transient_error", profile_changed: false};
  }

  if (resp.ok) {
    let member = null;
    try {
      member = await resp.json();
    }
    catch {
      member = null;
    }

    let has_member_fields = Boolean(
      member &&
      typeof member === "object" &&
      (member.user || "nick" in member || "avatar" in member)
    );

    if (has_member_fields) {
      let safe_nick =
        typeof member.nick === "string" && member.nick.trim()
          ? member.nick.trim().slice(0, 64)
          : null;
      let safe_guild_avatar =
        typeof member.avatar === "string" && member.avatar.trim()
          ? member.avatar.trim().slice(0, 128)
          : null;

      await db
        .prepare(
          `UPDATE scope_members
           SET guild_nick = ?, guild_avatar = ?, verified_at = ?
           WHERE scope_type = 'guild' AND scope_id = ? AND user_id = ?`
        )
        .bind(safe_nick, safe_guild_avatar, now_ms, guild_id, uid)
        .run();

      let next_global_name = null;
      let next_global_avatar = entry.avatar || null;
      if (member.user && typeof member.user === "object" && member.user.username) {
        let username = String(member.user.username);
        next_global_name = String(member.user.global_name || username);
        next_global_avatar =
          typeof member.user.avatar === "string" && member.user.avatar.trim()
            ? member.user.avatar.trim().slice(0, 128)
            : null;
        await upsert_user(
          db,
          {
            user_id: uid,
            username,
            display_name: next_global_name,
            avatar: next_global_avatar,
          },
          now_ms
        );
      }

      let next_display = safe_nick || next_global_name || entry.display_name || "Player";
      let profile_changed =
        next_display !== (entry.display_name || "Player") ||
        (safe_guild_avatar || null) !== (entry.guild_avatar || null) ||
        (next_global_avatar || null) !== (entry.avatar || null);

      return {status: "member", profile_changed};
    }

    await db
      .prepare(
        `UPDATE scope_members
         SET verified_at = ?
         WHERE scope_type = 'guild' AND scope_id = ? AND user_id = ?`
      )
      .bind(now_ms, guild_id, uid)
      .run();
    return {status: "member", profile_changed: false};
  }

  if (resp.status === 404) {
    let body = null;
    try {
      body = await resp.json();
    }
    catch {
      body = null;
    }
    let code = Number(body && body.code);
    if (code === DISCORD_ERR_UNKNOWN_MEMBER) {
      await db
        .prepare(
          `DELETE FROM scope_members
           WHERE scope_type = 'guild' AND scope_id = ? AND user_id = ?`
        )
        .bind(guild_id, uid)
        .run();
      return {status: "removed", profile_changed: true};
    }
    if (code === DISCORD_ERR_UNKNOWN_GUILD) {
      return {status: "bot_not_in_guild", profile_changed: false};
    }
    return {status: "transient_error", profile_changed: false};
  }

  if (resp.status === 401 || resp.status === 403) {
    return {status: "bot_not_in_guild", profile_changed: false};
  }

  return {status: "transient_error", profile_changed: false};
}

/**
 * Lazily verifies stale guild `scope_members` rows via Bot REST
 * `GET /guilds/{guild_id}/members/{user_id}` (no privileged `GUILD_MEMBERS` intent).
 *
 * - 200 OK: refreshes guild nick/avatar/global profile and updates `verified_at`.
 * - 404 + code 10007 (Unknown Member): prunes the departed user from `scope_members`.
 * - 403 / 404 + code 10004 (Unknown Guild): bot is not in the guild; short-circuits
 *   immediately, preserves all rows, and stamps `verified_at` as a cooldown so
 *   user-installed servers don't re-probe on every request.
 * - 429 / 5xx / network errors: fails open, preserves all rows, leaves `verified_at` untouched.
 */
export async function verify_guild_scope_members({
  db,
  bot_token,
  guild_id,
  entries = [],
  member_verified_at = null,
  ttl_ms = MEMBER_VERIFY_TTL_MS,
  max_checks = MAX_MEMBERS_VERIFY_PER_PASS,
  concurrency = MEMBER_VERIFY_CONCURRENCY,
  now_ms = Date.now(),
  fetch_impl = fetch,
}) {
  if (!db || !bot_token || !guild_id || !Array.isArray(entries) || entries.length === 0) {
    return {checked: 0, removed: 0, updated: 0, changed: false, bot_in_guild: true, aborted: false};
  }

  let candidates = [];
  let seen = new Set();
  for (let entry of entries) {
    let uid = entry && entry.user_id ? String(entry.user_id) : "";
    if (!uid || seen.has(uid)) continue;
    seen.add(uid);
    let last_verified =
      member_verified_at && typeof member_verified_at.get === "function"
        ? Number(member_verified_at.get(uid) || 0)
        : Number((entry && entry.verified_at) || 0);
    if (ttl_ms <= 0 || now_ms - last_verified >= ttl_ms) {
      candidates.push(entry);
    }
  }

  let cap = Math.max(0, Number(max_checks) || 0);
  if (cap > 0 && candidates.length > cap) {
    candidates = candidates.slice(0, cap);
  }
  if (candidates.length === 0) {
    return {checked: 0, removed: 0, updated: 0, changed: false, bot_in_guild: true, aborted: false};
  }

  let checked = 0;
  let removed = 0;
  let updated = 0;
  let bot_in_guild = true;
  let aborted = false;

  // Probe the first candidate alone so non-bot guilds (403 / 10004) or outages
  // short-circuit after a single HTTP request instead of firing a full concurrent batch.
  let first_res = await probe_single_guild_member({
    db,
    bot_token,
    guild_id,
    entry: candidates[0],
    now_ms,
    fetch_impl,
  });
  checked += 1;

  if (first_res.status === "bot_not_in_guild") {
    bot_in_guild = false;
    await stamp_scope_members_verified(
      db,
      guild_id,
      candidates.map((c) => String(c.user_id)),
      now_ms
    );
    return {checked, removed: 0, updated: 0, changed: false, bot_in_guild: false, aborted: false};
  }
  if (first_res.status === "transient_error") {
    return {checked, removed: 0, updated: 0, changed: false, bot_in_guild: true, aborted: true};
  }
  if (first_res.status === "removed") {
    removed += 1;
  }
  else if (first_res.profile_changed) {
    updated += 1;
  }

  let batch_size = Math.max(1, Number(concurrency) || MEMBER_VERIFY_CONCURRENCY);
  for (let i = 1; i < candidates.length; i += batch_size) {
    let slice = candidates.slice(i, i + batch_size);
    let results = await Promise.all(
      slice.map((entry) =>
        probe_single_guild_member({db, bot_token, guild_id, entry, now_ms, fetch_impl})
      )
    );
    checked += results.length;

    let hit_no_bot = false;
    let hit_transient = false;
    for (let r of results) {
      if (r.status === "removed") {
        removed += 1;
      }
      else if (r.status === "member" && r.profile_changed) {
        updated += 1;
      }
      else if (r.status === "bot_not_in_guild") {
        hit_no_bot = true;
      }
      else if (r.status === "transient_error") {
        hit_transient = true;
      }
    }

    if (hit_no_bot) {
      bot_in_guild = false;
      let remaining_ids = candidates.slice(i + slice.length).map((c) => String(c.user_id));
      await stamp_scope_members_verified(db, guild_id, remaining_ids, now_ms);
      break;
    }
    if (hit_transient) {
      aborted = true;
      break;
    }
  }

  return {
    checked,
    removed,
    updated,
    changed: removed > 0 || updated > 0,
    bot_in_guild,
    aborted,
  };
}

/**
 * Runs a leaderboard query and lazily verifies stale guild `scope_members` rows
 * when the Bot token is configured. Supports an optional `wait_ms` budget (for
 * Discord's 3-second interaction deadline), falling back fail-open while letting
 * verification finish in `ctx.waitUntil`.
 */
export async function query_verified_leaderboard({
  env,
  scope_type,
  scope_id,
  query_fn,
  ttl_ms = MEMBER_VERIFY_TTL_MS,
  max_checks = MAX_MEMBERS_VERIFY_PER_PASS,
  wait_ms = null,
  ctx = null,
  now_ms = Date.now(),
  fetch_impl = fetch,
  skip_verify = false,
}) {
  let lb = await query_fn();
  if (
    skip_verify ||
    scope_type !== "guild" ||
    !env ||
    !env.TIME_TRIALS_DB ||
    !env.DISCORD_BOT_TOKEN ||
    !lb ||
    !Array.isArray(lb.entries) ||
    lb.entries.length === 0
  ) {
    return lb;
  }

  let has_stale = lb.entries.some((entry) => {
    let last_verified =
      lb.member_verified_at && typeof lb.member_verified_at.get === "function"
        ? Number(lb.member_verified_at.get(entry.user_id) || 0)
        : 0;
    return ttl_ms <= 0 || now_ms - last_verified >= ttl_ms;
  });
  if (!has_stale) {
    return lb;
  }

  let verify_promise = (async () => {
    let current = lb;
    let remaining_budget = Math.max(1, Number(max_checks) || MAX_MEMBERS_VERIFY_PER_PASS);

    for (let pass = 0; pass < 2 && remaining_budget > 0; pass++) {
      let res = await verify_guild_scope_members({
        db: env.TIME_TRIALS_DB,
        bot_token: env.DISCORD_BOT_TOKEN,
        guild_id: scope_id,
        entries: current.entries,
        member_verified_at: current.member_verified_at,
        ttl_ms,
        max_checks: remaining_budget,
        now_ms,
        fetch_impl,
      });
      remaining_budget -= res.checked;

      if (!res.changed) {
        break;
      }

      current = await query_fn();

      // Only do a second pass if a member was removed and new stale entries may have slid in.
      if (res.removed === 0 || !res.bot_in_guild || res.aborted || !current.entries.length) {
        break;
      }
    }

    return current;
  })().catch((err) => {
    console.warn(
      `Guild member verification failed for guild ${scope_id} (fail-open):`,
      err && err.message ? err.message : err
    );
    return lb;
  });

  if (typeof wait_ms === "number" && wait_ms > 0) {
    const TIMED_OUT = Symbol("verify_timeout");
    let timer_id;
    let raced = await Promise.race([
      verify_promise,
      new Promise((resolve) => {
        timer_id = setTimeout(() => resolve(TIMED_OUT), wait_ms);
      }),
    ]);
    clearTimeout(timer_id);

    if (raced !== TIMED_OUT) {
      return raced;
    }

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(verify_promise);
    }
    return lb;
  }

  return await verify_promise;
}
