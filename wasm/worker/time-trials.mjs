// SuperTuxKart Discord Activity Time Trials backend (Cloudflare Workers + D1 + R2).
//
// Routes (handled under /api/timetrials/*):
//   GET  /api/timetrials/challenges/:challenge_id  -> challenge config + leaderboard + ghost list
//   GET  /api/timetrials/runs/:run_id/replay       -> streams gzipped .replay from R2
//   POST /api/timetrials/runs                      -> uploads gzipped .replay, updates PB, refreshes Discord embeds

import { verify_jwt } from "./jwt.mjs";
import {
  get_track,
  get_difficulty_name,
  format_time_ms,
  format_kart_name,
  format_track_name,
} from "./tracks.mjs";
import {
  format_kart_rule_label,
  get_daily_number,
  get_daily_window_ms,
  shift_day_key,
} from "./daily.mjs";
import { record_time_trial_submission } from "./achievements.mjs";

const MAX_REPLAY_BYTES = 512 * 1024; // 512 KiB gzipped
const MAX_GHOSTS_RETURNED = 20;
const EMBED_TOP_N = 10;
const MAX_INTERACTION_FOLLOWUPS = 5;
const DISCORD_API_BASE = "https://discord.com/api/v10";

export const MEMBER_VERIFY_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
export const MAX_MEMBERS_VERIFY_PER_PASS = 25;
const MEMBER_VERIFY_CONCURRENCY = 5;
const DISCORD_ERR_UNKNOWN_GUILD = 10004;
const DISCORD_ERR_UNKNOWN_MEMBER = 10007;

const MEDALS = ["🥇", "🥈", "🥉"];

function json_response(body, status = 200, extra_headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extra_headers,
    },
  });
}

function extract_bearer(request) {
  let header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  let token = header.slice("Bearer ".length).trim();
  return token || null;
}

export async function authenticate_session(request, env) {
  if (!env.JWT_SECRET) {
    return {error: json_response({error: "JWT_SECRET is not configured."}, 503)};
  }
  let token = extract_bearer(request);
  if (!token) {
    return {error: json_response({error: "Missing Bearer session token."}, 401)};
  }
  let claims = await verify_jwt(token, env.JWT_SECRET);
  if (!claims || !claims.sub || !claims.scope_type || !claims.scope_id) {
    return {error: json_response({error: "Invalid or expired session token."}, 401)};
  }
  return {claims};
}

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

/**
 * Queries the scope leaderboard for a specific track configuration.
 * Joins scope_members with user_pbs so PBs automatically carry over across Guilds/DMs
 * without leaking usernames to scopes the user has never participated in.
 */
export async function query_scope_leaderboard(
  db,
  {scope_type, scope_id, track, difficulty, laps, reverse, limit = 50}
) {
  let rows_result = await db
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar, sm.verified_at,
              p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
       FROM scope_members sm
       INNER JOIN user_pbs p
         ON p.user_id = sm.user_id
        AND p.track = ?
        AND p.difficulty = ?
        AND p.laps = ?
        AND p.reverse = ?
       INNER JOIN users u
         ON u.user_id = sm.user_id
       WHERE sm.scope_type = ? AND sm.scope_id = ?
       ORDER BY p.time_ms ASC, p.updated_at ASC
       LIMIT ?`
    )
    .bind(track, difficulty, laps, reverse ? 1 : 0, scope_type, scope_id, limit)
    .all();

  let count_row = await db
    .prepare(
      `SELECT COUNT(*) AS total
       FROM scope_members sm
       INNER JOIN user_pbs p
         ON p.user_id = sm.user_id
        AND p.track = ?
        AND p.difficulty = ?
        AND p.laps = ?
        AND p.reverse = ?
       WHERE sm.scope_type = ? AND sm.scope_id = ?`
    )
    .bind(track, difficulty, laps, reverse ? 1 : 0, scope_type, scope_id)
    .first();

  let guild_id = scope_type === "guild" ? scope_id : null;
  let member_verified_at = new Map();
  let entries = (rows_result && rows_result.results ? rows_result.results : []).map((row, idx) => {
    member_verified_at.set(row.user_id, Number(row.verified_at || 0));
    return {
      rank: idx + 1,
      run_id: row.run_id,
      user_id: row.user_id,
      display_name: row.guild_nick || row.display_name || row.username || "Player",
      avatar: row.avatar || null,
      guild_avatar: row.guild_avatar || null,
      guild_id,
      kart: row.kart,
      kart_color: typeof row.kart_color === "number" ? row.kart_color : 0,
      time_ms: Number(row.time_ms),
      updated_at: Number(row.updated_at),
    };
  });

  return {
    entries,
    total_players: Number(count_row && count_row.total ? count_row.total : entries.length),
    member_verified_at,
  };
}

export function is_daily_challenge(challenge) {
  return Boolean(
    challenge &&
    challenge.challenge_type === "daily" &&
    typeof challenge.day_key === "string" &&
    challenge.day_key.length > 0
  );
}

/**
 * Queries the scope leaderboard for a specific global Daily Challenge date (`day_key`).
 * Joins scope_members with daily_runs using the same guild/DM privacy boundary as user_pbs.
 */
export async function query_daily_scope_leaderboard(
  db,
  {scope_type, scope_id, day_key, limit = 50}
) {
  let rows_result = await db
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar, sm.verified_at,
              p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
       FROM scope_members sm
       INNER JOIN daily_runs p
         ON p.user_id = sm.user_id
        AND p.day_key = ?
       INNER JOIN users u
         ON u.user_id = sm.user_id
       WHERE sm.scope_type = ? AND sm.scope_id = ?
       ORDER BY p.time_ms ASC, p.updated_at ASC
       LIMIT ?`
    )
    .bind(day_key, scope_type, scope_id, limit)
    .all();

  let count_row = await db
    .prepare(
      `SELECT COUNT(*) AS total
       FROM scope_members sm
       INNER JOIN daily_runs p
         ON p.user_id = sm.user_id
        AND p.day_key = ?
       WHERE sm.scope_type = ? AND sm.scope_id = ?`
    )
    .bind(day_key, scope_type, scope_id)
    .first();

  let guild_id = scope_type === "guild" ? scope_id : null;
  let member_verified_at = new Map();
  let entries = (rows_result && rows_result.results ? rows_result.results : []).map((row, idx) => {
    member_verified_at.set(row.user_id, Number(row.verified_at || 0));
    return {
      rank: idx + 1,
      run_id: row.run_id,
      user_id: row.user_id,
      display_name: row.guild_nick || row.display_name || row.username || "Player",
      avatar: row.avatar || null,
      guild_avatar: row.guild_avatar || null,
      guild_id,
      kart: row.kart,
      kart_color: typeof row.kart_color === "number" ? row.kart_color : 0,
      time_ms: Number(row.time_ms),
      updated_at: Number(row.updated_at),
    };
  });

  return {
    entries,
    total_players: Number(count_row && count_row.total ? count_row.total : entries.length),
    member_verified_at,
  };
}

/**
 * Computes a short deterministic content hash for a challenge's Top-3 podium state
 * (including the empty podium when no entries exist yet).
 */
export async function compute_podium_hash(challenge, entries) {
  let top3 = Array.isArray(entries) ? entries.slice(0, 3) : [];
  let is_daily = is_daily_challenge(challenge);

  let payload = {
    v: is_daily ? 2 : 1,
    track: challenge.track,
    track_name: format_track_name(challenge.track),
    difficulty: challenge.difficulty,
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    entries: top3.map((e, idx) => ({
      rank: e.rank || idx + 1,
      user_id: String(e.user_id || ""),
      display_name: String(e.display_name || ""),
      avatar: e.avatar || null,
      guild_avatar: e.guild_avatar || null,
      guild_id: e.guild_id || null,
      kart: String(e.kart || ""),
      kart_name: format_kart_name(e.kart),
      time_ms: Number(e.time_ms) || 0,
    })),
  };

  if (is_daily) {
    payload.daily = {
      number: get_daily_number(challenge.day_key),
      date: challenge.day_key,
    };
    payload.kart_rule_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
  }

  let canonical = JSON.stringify(payload);

  let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  let bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 12; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Ensures the Top-3 podium PNG (or empty podium when no scores exist yet) exists
 * in R2 (rendering via the Workers VPC `PODIUM_RENDERER` service on cache miss)
 * and returns its public Worker URL.
 * Always fail-open: returns null if rendering is unconfigured or fails.
 */
export async function ensure_podium_image({env, challenge, leaderboard, public_origin}) {
  if (!env || !env.REPLAYS || !public_origin) return null;
  let entries = (leaderboard && leaderboard.entries) || [];

  let hash = await compute_podium_hash(challenge, entries);
  if (!hash) return null;

  let r2_key = `podiums/${hash}.png`;
  let public_url = `${public_origin}/api/timetrials/podium/${hash}.png`;

  try {
    let existing = await env.REPLAYS.head(r2_key);
    if (existing) return public_url;
  }
  catch {
    // Proceed to render attempt
  }

  if (!env.PODIUM_RENDERER || typeof env.PODIUM_RENDERER.fetch !== "function") {
    return null;
  }

  let is_daily = is_daily_challenge(challenge);
  let payload = {
    track: challenge.track,
    track_name: format_track_name(challenge.track),
    difficulty: get_difficulty_name(challenge.difficulty),
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    entries: entries.slice(0, 3).map((e, idx) => ({
      rank: e.rank || idx + 1,
      user_id: e.user_id,
      guild_id: e.guild_id || null,
      display_name: e.display_name,
      avatar: e.avatar || null,
      guild_avatar: e.guild_avatar || null,
      kart: e.kart,
      kart_name: format_kart_name(e.kart),
      time_ms: e.time_ms,
    })),
  };
  if (is_daily) {
    payload.daily = {
      number: get_daily_number(challenge.day_key),
      date: challenge.day_key,
    };
    payload.kart_rule_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
  }

  let headers = {"Content-Type": "application/json"};
  if (env.PODIUM_RENDER_SECRET) {
    headers.Authorization = `Bearer ${env.PODIUM_RENDER_SECRET}`;
  }

  try {
    let resp = await env.PODIUM_RENDERER.fetch("http://podium-renderer:3000/render", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      console.warn(`Podium render returned HTTP ${resp.status} for ${hash}`);
      return null;
    }
    let png_bytes = await resp.arrayBuffer();
    if (!png_bytes || png_bytes.byteLength === 0) return null;

    await env.REPLAYS.put(r2_key, png_bytes, {
      httpMetadata: {
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    return public_url;
  }
  catch (err) {
    console.warn("Podium render failed (fail-open):", err && err.message ? err.message : err);
    return null;
  }
}

/**
 * Builds the Discord embed for a Time Trial or Daily Time Trial challenge message.
 */
export function build_challenge_embed(challenge, {entries, total_players}, options = {}) {
  let track_info = get_track(challenge.track);
  let track_name = track_info ? track_info.name : challenge.track;
  let diff_name = get_difficulty_name(challenge.difficulty);
  let dir_label = challenge.reverse ? "Reverse" : "Normal";
  let is_daily = is_daily_challenge(challenge);
  let is_final = Boolean(options && options.is_final);

  let top = entries.slice(0, EMBED_TOP_N);
  let description;
  if (top.length === 0) {
    if (is_daily && is_final) {
      description = "No times were recorded for this Daily Time Trial.";
    }
    else if (is_daily) {
      description = "No times recorded yet! Click **Play Daily** below to set today's first record.";
    }
    else {
      description = "No times recorded yet! Click **Play Time Trial** below to set the first record.";
    }
  }
  else {
    let lines = top.map((e) => {
      let prefix = e.rank <= 3 ? MEDALS[e.rank - 1] : `\`#${e.rank}\``;
      return `${prefix} **${e.display_name}** — \`${format_time_ms(e.time_ms)}\` (${format_kart_name(e.kart)})`;
    });
    description = lines.join("\n");
  }

  let embed;
  if (is_daily) {
    let daily_number = get_daily_number(challenge.day_key);
    let kart_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    let fields = [
      {name: "Laps", value: String(challenge.laps), inline: true},
      {name: "Difficulty", value: diff_name, inline: true},
      {name: "Direction", value: dir_label, inline: true},
      {name: "Kart", value: kart_label, inline: true},
      is_final
        ? {name: "Date", value: challenge.day_key, inline: true}
        : {name: "Ends", value: `<t:${Math.floor(expires_at_ms / 1000)}:R>`, inline: true},
    ];
    embed = {
      title: is_final
        ? `🏆 Daily #${daily_number} — ${track_name} (Final Results)`
        : `🏁 Daily #${daily_number} — ${track_name}`,
      color: 0xf59e0b,
      description,
      fields,
      footer: {
        text: `${total_players} ${total_players === 1 ? "racer" : "racers"} • Daily #${daily_number} (${challenge.day_key})`,
      },
      timestamp: new Date().toISOString(),
    };
  }
  else {
    embed = {
      title: `🏁 Time Trial — ${track_name}`,
      color: 0x3b82f6,
      description,
      fields: [
        {name: "Laps", value: String(challenge.laps), inline: true},
        {name: "Difficulty", value: diff_name, inline: true},
        {name: "Direction", value: dir_label, inline: true},
      ],
      footer: {
        text: `${total_players} ${total_players === 1 ? "racer" : "racers"} • Race against up to ${MAX_GHOSTS_RETURNED} ghosts`,
      },
      timestamp: new Date().toISOString(),
    };
  }

  if (options && options.podium_image_url) {
    embed.image = {url: options.podium_image_url};
  }

  return embed;
}

export function build_challenge_components(challenge_id, options = {}) {
  let has_runs = Boolean(options && options.has_runs);

  if (options && options.is_daily) {
    if (options.read_only) {
      if (!has_runs || !options.day_key) return [];
      return [
        {
          type: 1, // Action Row
          components: [
            {
              type: 2, // Button
              style: 2, // Secondary (Grey)
              label: "Watch Winning Run",
              emoji: {name: "▶️"},
              custom_id: `tt:watch_daily:${options.day_key}`,
            },
          ],
        },
      ];
    }
    let buttons = [
      {
        type: 2, // Button
        style: 1, // Primary (Blurple)
        label: options.disabled ? "Daily Ended" : "Play Daily",
        emoji: {name: "🏁"},
        custom_id: `tt:play:${challenge_id}`,
        disabled: Boolean(options.disabled),
      },
    ];
    if (has_runs) {
      buttons.push({
        type: 2, // Button
        style: 2, // Secondary (Grey)
        label: options.disabled ? "Watch Winning Run" : "Watch Best Run",
        emoji: {name: "▶️"},
        custom_id: options.disabled && options.day_key
          ? `tt:watch_daily:${options.day_key}`
          : `tt:watch:${challenge_id}`,
      });
    }
    if (options.day_key) {
      let prev_day = shift_day_key(options.day_key, -1);
      buttons.push({
        type: 2, // Button
        style: 2, // Secondary (Grey)
        label: "Yesterday's Results",
        emoji: {name: "📊"},
        custom_id: `tt:daily_results:${prev_day}`,
      });
    }
    return [
      {
        type: 1, // Action Row
        components: buttons,
      },
    ];
  }

  let buttons = [
    {
      type: 2, // Button
      style: 1, // Primary (Blurple)
      label: "Play Time Trial",
      emoji: {name: "🏁"},
      custom_id: `tt:play:${challenge_id}`,
    },
  ];
  if (has_runs) {
    buttons.push({
      type: 2, // Button
      style: 2, // Secondary (Grey)
      label: "Watch Best Run",
      emoji: {name: "▶️"},
      custom_id: `tt:watch:${challenge_id}`,
    });
  }
  return [
    {
      type: 1, // Action Row
      components: buttons,
    },
  ];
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

async function send_followup_via_webhook({app_id, interaction_token, payload, fetch_impl}) {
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

/**
 * Refreshes the clicked challenge embed (and the most recent embed for the same
 * scope + track config if distinct), using the fresh button interaction_token
 * first (works in DMs and User-Installed guilds) and falling back to Bot token.
 */
async function refresh_challenge_embeds({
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
async function announce_new_first_place({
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

async function handleGetChallenge({request, env, ctx, challenge_id, fetch_impl = fetch, now_ms = Date.now()}) {
  if (!env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let challenge = await env.TIME_TRIALS_DB
    .prepare("SELECT * FROM challenges WHERE challenge_id = ?")
    .bind(challenge_id)
    .first();

  if (!challenge) {
    return json_response({error: "Challenge not found."}, 404);
  }
  if (challenge.scope_type !== claims.scope_type || challenge.scope_id !== claims.scope_id) {
    return json_response({error: "Forbidden: challenge belongs to another Discord context."}, 403);
  }

  let now = now_ms;
  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: claims.scope_type,
    scope_id: claims.scope_id,
    user_id: claims.sub,
  }, now);

  let is_daily = is_daily_challenge(challenge);
  let lb = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: MAX_GHOSTS_RETURNED,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: MAX_GHOSTS_RETURNED,
          }),
  });

  // Always include the requesting player's own PB in the ghost list even if outside top 20.
  let ghosts = [...lb.entries];
  let caller_in_top = ghosts.some((e) => e.user_id === claims.sub);
  if (!caller_in_top) {
    let my_pb = is_daily
      ? await env.TIME_TRIALS_DB
          .prepare(
            `SELECT u.user_id, u.display_name, u.username, u.avatar,
                    sm.guild_nick, sm.guild_avatar,
                    p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
             FROM daily_runs p
             INNER JOIN users u ON u.user_id = p.user_id
             LEFT JOIN scope_members sm
               ON sm.user_id = p.user_id
              AND sm.scope_type = ?
              AND sm.scope_id = ?
             WHERE p.user_id = ? AND p.day_key = ?`
          )
          .bind(challenge.scope_type, challenge.scope_id, claims.sub, challenge.day_key)
          .first()
      : await env.TIME_TRIALS_DB
          .prepare(
            `SELECT u.user_id, u.display_name, u.username, u.avatar,
                    sm.guild_nick, sm.guild_avatar,
                    p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
             FROM user_pbs p
             INNER JOIN users u ON u.user_id = p.user_id
             LEFT JOIN scope_members sm
               ON sm.user_id = p.user_id
              AND sm.scope_type = ?
              AND sm.scope_id = ?
             WHERE p.user_id = ? AND p.track = ? AND p.difficulty = ? AND p.laps = ? AND p.reverse = ?`
          )
          .bind(
            challenge.scope_type,
            challenge.scope_id,
            claims.sub,
            challenge.track,
            challenge.difficulty,
            challenge.laps,
            challenge.reverse ? 1 : 0
          )
          .first();

    if (my_pb) {
      ghosts.push({
        rank: 0,
        run_id: my_pb.run_id,
        user_id: my_pb.user_id,
        display_name: my_pb.guild_nick || my_pb.display_name || my_pb.username || "Player",
        avatar: my_pb.avatar || null,
        guild_avatar: my_pb.guild_avatar || null,
        guild_id: challenge.scope_type === "guild" ? challenge.scope_id : null,
        kart: my_pb.kart,
        kart_color: typeof my_pb.kart_color === "number" ? my_pb.kart_color : 0,
        time_ms: Number(my_pb.time_ms),
        updated_at: Number(my_pb.updated_at),
      });
    }
  }

  let track_info = get_track(challenge.track);
  let me_row = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar
       FROM users u
       LEFT JOIN scope_members sm
         ON sm.user_id = u.user_id
        AND sm.scope_type = ?
        AND sm.scope_id = ?
       WHERE u.user_id = ?`
    )
    .bind(challenge.scope_type, challenge.scope_id, claims.sub)
    .first();

  let scope_guild_id = challenge.scope_type === "guild" ? challenge.scope_id : null;
  let me = {
    user_id: claims.sub,
    display_name: (me_row && (me_row.guild_nick || me_row.display_name || me_row.username)) ||
      claims.display_name || claims.username || "Player",
    avatar: (me_row && me_row.avatar) || null,
    guild_avatar: (me_row && me_row.guild_avatar) || null,
    guild_id: scope_guild_id,
  };

  let challenge_payload = {
    challenge_id: challenge.challenge_id,
    track: challenge.track,
    track_name: track_info ? track_info.name : challenge.track,
    difficulty: challenge.difficulty,
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    is_expired: false,
  };
  if (is_daily) {
    let kart_rule_type = challenge.kart_rule_type || "any";
    let kart_rule_value = challenge.kart_rule_value || null;
    let kart_rule_label = format_kart_rule_label(kart_rule_type, kart_rule_value);
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    challenge_payload.is_daily = true;
    challenge_payload.challenge_type = "daily";
    challenge_payload.daily_number = get_daily_number(challenge.day_key);
    challenge_payload.day_key = challenge.day_key;
    challenge_payload.expires_at_ms = expires_at_ms;
    challenge_payload.is_expired = now >= expires_at_ms;
    challenge_payload.kart_rule_type = kart_rule_type;
    challenge_payload.kart_rule_value = kart_rule_value;
    challenge_payload.kart_rule_label = kart_rule_label;
    challenge_payload.kart_rule = {
      type: kart_rule_type,
      value: kart_rule_value,
      label: kart_rule_label,
    };
  }

  return json_response({
    challenge: challenge_payload,
    me,
    total_players: lb.total_players,
    leaderboard: lb.entries,
    ghosts: ghosts.map((g) => ({
      run_id: g.run_id,
      user_id: g.user_id,
      is_self: g.user_id === claims.sub,
      display_name: g.display_name,
      avatar: g.avatar || null,
      guild_avatar: g.guild_avatar || null,
      guild_id: g.guild_id || null,
      kart: g.kart,
      time_ms: g.time_ms,
      url: `/api/timetrials/runs/${encodeURIComponent(g.run_id)}/replay`,
    })),
  });
}

async function handleGetReplay({request, env, run_id}) {
  if (!env.TIME_TRIALS_DB || !env.REPLAYS) {
    return json_response({error: "Time Trials storage is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  // Verify the replay belongs to a member of the caller's verified scope (privacy boundary).
  let row = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT p.r2_key, p.user_id
       FROM user_pbs p
       INNER JOIN scope_members sm
         ON sm.user_id = p.user_id
        AND sm.scope_type = ?
        AND sm.scope_id = ?
       WHERE p.run_id = ?`
    )
    .bind(claims.scope_type, claims.scope_id, run_id)
    .first();

  if (!row) {
    row = await env.TIME_TRIALS_DB
      .prepare(
        `SELECT p.r2_key, p.user_id
         FROM daily_runs p
         INNER JOIN scope_members sm
           ON sm.user_id = p.user_id
          AND sm.scope_type = ?
          AND sm.scope_id = ?
         WHERE p.run_id = ?`
      )
      .bind(claims.scope_type, claims.scope_id, run_id)
      .first();
  }

  if (!row) {
    return json_response({error: "Replay not found."}, 404);
  }

  let obj = await env.REPLAYS.get(row.r2_key);
  if (!obj) {
    return json_response({error: "Replay blob missing."}, 404);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      // Serve raw gzipped bytes without Content-Encoding so neither Cloudflare's
      // edge nor Discord's proxy re-compresses or strips the encoding; the
      // browser client decompresses explicitly via vendored pako.ungzip.
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

async function handleSubmitRun({request, env, ctx, fetch_impl = fetch, now_ms = Date.now()}) {
  if (!env.TIME_TRIALS_DB || !env.REPLAYS) {
    return json_response({error: "Time Trials storage is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let form;
  try {
    form = await request.formData();
  }
  catch {
    return json_response({error: "Expected multipart/form-data."}, 400);
  }

  let metadata_raw = form.get("metadata");
  let replay_file = form.get("replay");
  if (typeof metadata_raw !== "string") {
    return json_response({error: "Missing metadata JSON field."}, 400);
  }
  if (!replay_file || typeof replay_file === "string" || typeof replay_file.arrayBuffer !== "function") {
    return json_response({error: "Missing replay file field."}, 400);
  }
  if (replay_file.size <= 0 || replay_file.size > MAX_REPLAY_BYTES) {
    return json_response({error: "Replay file size out of allowed bounds."}, 413);
  }

  let meta;
  try {
    meta = JSON.parse(metadata_raw);
  }
  catch {
    return json_response({error: "Invalid metadata JSON."}, 400);
  }

  let challenge_id = String(meta.challenge_id || "").trim();
  let kart = String(meta.kart || "").trim().slice(0, 64);
  let kart_color = Number.isFinite(Number(meta.kart_color)) ? Number(meta.kart_color) : 0;
  let time_ms = Math.round(Number(meta.time_ms));
  let replay_version = Number.isInteger(Number(meta.replay_version)) ? Number(meta.replay_version) : 4;

  if (!challenge_id || !kart || !Number.isFinite(time_ms) || time_ms <= 0 || time_ms > 3600000) {
    return json_response({error: "Invalid run metadata."}, 400);
  }

  let challenge = await env.TIME_TRIALS_DB
    .prepare("SELECT * FROM challenges WHERE challenge_id = ?")
    .bind(challenge_id)
    .first();

  if (!challenge) {
    return json_response({error: "Challenge not found."}, 404);
  }
  if (challenge.scope_type !== claims.scope_type || challenge.scope_id !== claims.scope_id) {
    return json_response({error: "Forbidden: challenge belongs to another Discord context."}, 403);
  }

  let now = now_ms;
  let is_daily = is_daily_challenge(challenge);

  // Hard midnight cutoff in Europe/Vienna for Daily Time Trials.
  if (is_daily) {
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    if (now >= expires_at_ms) {
      return json_response(
        {
          error: "daily_expired",
          message: "Today's Daily Time Trial has ended.",
          day_key: challenge.day_key,
        },
        410
      );
    }
  }

  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    user_id: claims.sub,
  }, now);

  // Check current #1 in this scope BEFORE updating so we know if #1 changed.
  let prev_top = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: 1,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: 1,
          }),
  });
  let prev_first = prev_top.entries[0] || null;

  // Check user's existing canonical all-time PB for this track configuration.
  let existing_alltime_pb = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT run_id, time_ms, r2_key
       FROM user_pbs
       WHERE user_id = ? AND track = ? AND difficulty = ? AND laps = ? AND reverse = ?`
    )
    .bind(claims.sub, challenge.track, challenge.difficulty, challenge.laps, challenge.reverse ? 1 : 0)
    .first();

  let previous_alltime_ms = existing_alltime_pb ? Number(existing_alltime_pb.time_ms) : null;
  let is_new_alltime_pb = previous_alltime_ms === null || time_ms < previous_alltime_ms;

  let existing_daily_pb = is_daily
    ? await env.TIME_TRIALS_DB
        .prepare(
          `SELECT run_id, time_ms, r2_key
           FROM daily_runs
           WHERE day_key = ? AND user_id = ?`
        )
        .bind(challenge.day_key, claims.sub)
        .first()
    : null;

  let previous_pb_ms = is_daily
    ? (existing_daily_pb ? Number(existing_daily_pb.time_ms) : null)
    : previous_alltime_ms;
  let is_new_pb = is_daily
    ? (previous_pb_ms === null || time_ms < previous_pb_ms)
    : is_new_alltime_pb;
  let run_id = is_daily
    ? (existing_daily_pb ? existing_daily_pb.run_id : null)
    : (existing_alltime_pb ? existing_alltime_pb.run_id : null);

  let needs_replay_bytes = is_new_pb || (is_daily && is_new_alltime_pb);
  let replay_bytes = needs_replay_bytes ? await replay_file.arrayBuffer() : null;

  const schedule_delete = async (r2_key) => {
    if (!r2_key) return;
    let cleanup = env.REPLAYS.delete(r2_key).catch((err) => {
      console.warn(`Failed to delete orphaned replay ${r2_key}:`, err && err.message ? err.message : err);
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(cleanup);
    }
    else {
      await cleanup;
    }
  };

  if (is_daily && is_new_pb) {
    run_id = crypto.randomUUID();
    let daily_r2_key = `replays/daily/${challenge.day_key}/${run_id}.replay.gz`;

    await env.REPLAYS.put(daily_r2_key, replay_bytes, {
      httpMetadata: {
        contentType: "text/plain; charset=utf-8",
        contentEncoding: "gzip",
      },
      customMetadata: {
        user_id: claims.sub,
        track: challenge.track,
        day_key: challenge.day_key,
        time_ms: String(time_ms),
      },
    });

    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO daily_runs (
           day_key, user_id, run_id, kart, kart_color,
           time_ms, r2_key, replay_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day_key, user_id) DO UPDATE SET
           run_id = excluded.run_id,
           kart = excluded.kart,
           kart_color = excluded.kart_color,
           time_ms = excluded.time_ms,
           r2_key = excluded.r2_key,
           replay_version = excluded.replay_version,
           updated_at = excluded.updated_at`
      )
      .bind(
        challenge.day_key,
        claims.sub,
        run_id,
        kart,
        kart_color,
        time_ms,
        daily_r2_key,
        replay_version,
        now
      )
      .run();

    if (existing_daily_pb && existing_daily_pb.r2_key) {
      await schedule_delete(existing_daily_pb.r2_key);
    }
  }

  // Update canonical all-time PB for standard Time Trials AND silently propagate
  // faster Daily runs into user_pbs (using an isolated R2 key so neither deletes the other).
  if (is_new_alltime_pb) {
    let pb_run_id = crypto.randomUUID();
    if (!is_daily) {
      run_id = pb_run_id;
    }
    let pb_r2_key = `replays/${challenge.track}/${pb_run_id}.replay.gz`;

    await env.REPLAYS.put(pb_r2_key, replay_bytes, {
      httpMetadata: {
        contentType: "text/plain; charset=utf-8",
        contentEncoding: "gzip",
      },
      customMetadata: {
        user_id: claims.sub,
        track: challenge.track,
        time_ms: String(time_ms),
      },
    });

    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO user_pbs (
           user_id, track, difficulty, laps, reverse,
           run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, track, difficulty, laps, reverse) DO UPDATE SET
           run_id = excluded.run_id,
           kart = excluded.kart,
           kart_color = excluded.kart_color,
           time_ms = excluded.time_ms,
           r2_key = excluded.r2_key,
           replay_version = excluded.replay_version,
           updated_at = excluded.updated_at`
      )
      .bind(
        claims.sub,
        challenge.track,
        challenge.difficulty,
        challenge.laps,
        challenge.reverse ? 1 : 0,
        pb_run_id,
        kart,
        kart_color,
        time_ms,
        pb_r2_key,
        replay_version,
        now
      )
      .run();

    if (existing_alltime_pb && existing_alltime_pb.r2_key) {
      await schedule_delete(existing_alltime_pb.r2_key);
    }
  }

  let updated_lb = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: MAX_GHOSTS_RETURNED,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: MAX_GHOSTS_RETURNED,
          }),
  });

  let my_entry = updated_lb.entries.find((e) => e.user_id === claims.sub) || null;
  let new_first = updated_lb.entries[0] || null;
  let is_new_first = Boolean(
    is_new_pb &&
    new_first &&
    new_first.user_id === claims.sub &&
    (!prev_first || time_ms < prev_first.time_ms)
  );

  // Silently record server-authoritative Time Trial / Daily achievements (fail-open).
  try {
    let rival_times_ms = (updated_lb.entries || [])
      .filter((e) => e && e.user_id !== claims.sub && Number.isFinite(Number(e.time_ms)))
      .map((e) => Number(e.time_ms));
    await record_time_trial_submission(env.TIME_TRIALS_DB, {
      user_id: claims.sub,
      track: challenge.track,
      reverse: Boolean(challenge.reverse),
      kart,
      difficulty: challenge.difficulty,
      laps: challenge.laps,
      is_daily,
      day_key: is_daily ? challenge.day_key : null,
      is_new_pb,
      previous_pb_ms,
      is_new_first,
      prev_first_user_id: prev_first ? prev_first.user_id : null,
      time_ms,
      rival_times_ms,
      now_ms: now,
    });
  }
  catch {
    // Fail-open: achievement recording must never fail a Time Trial run upload.
  }

  // Refresh Discord embed(s) and announce new #1 if applicable.
  if (is_new_pb) {
    let launch_row = await env.TIME_TRIALS_DB
      .prepare(
        `SELECT message_id, interaction_token, token_expires_at, followups_used
         FROM pending_launches
         WHERE user_id = ? AND channel_id = ?`
      )
      .bind(claims.sub, challenge.channel_id)
      .first();

    let public_origin = new URL(request.url).origin;
    let discord_updates = (async () => {
      await refresh_challenge_embeds({
        env,
        db: env.TIME_TRIALS_DB,
        challenge,
        launch_row,
        leaderboard: updated_lb,
        public_origin,
        now,
        fetch_impl,
      });
      if (is_new_first) {
        await announce_new_first_place({
          env,
          db: env.TIME_TRIALS_DB,
          challenge,
          launch_row,
          user_id: claims.sub,
          display_name: (my_entry && my_entry.display_name) || claims.display_name || claims.username || "Player",
          kart,
          time_ms,
          previous_first_ms: prev_first ? prev_first.time_ms : null,
          now,
          fetch_impl,
        });
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(discord_updates);
    }
    else {
      await discord_updates;
    }
  }

  return json_response({
    run_id,
    is_new_pb,
    is_new_alltime_pb,
    previous_pb_ms,
    is_new_first,
    rank: my_entry ? my_entry.rank : null,
    total_players: updated_lb.total_players,
    leaderboard: updated_lb.entries,
  });
}

async function handleGetScopeProfiles({request, env}) {
  if (!env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let url = new URL(request.url);
  let raw_ids = (url.searchParams.get("ids") || "").trim();
  let ids = raw_ids
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .slice(0, 50);

  if (ids.length === 0) {
    return json_response({
      scope_type: claims.scope_type,
      scope_id: claims.scope_id,
      profiles: [],
    });
  }

  let placeholders = ids.map(() => "?").join(", ");
  let rows_result = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar
       FROM scope_members sm
       INNER JOIN users u ON u.user_id = sm.user_id
       WHERE sm.scope_type = ? AND sm.scope_id = ?
         AND sm.user_id IN (${placeholders})`
    )
    .bind(claims.scope_type, claims.scope_id, ...ids)
    .all();

  let guild_id = claims.scope_type === "guild" ? claims.scope_id : null;
  let profiles = (rows_result && rows_result.results ? rows_result.results : []).map((row) => ({
    user_id: row.user_id,
    display_name: row.guild_nick || row.display_name || row.username || "Player",
    guild_nick: row.guild_nick || null,
    avatar: row.avatar || null,
    guild_avatar: row.guild_avatar || null,
    guild_id,
  }));

  return json_response({
    scope_type: claims.scope_type,
    scope_id: claims.scope_id,
    profiles,
  });
}

async function handleGetPodium({env, hash}) {
  if (!env.REPLAYS) {
    return new Response("Not Found", {status: 404});
  }
  let obj = await env.REPLAYS.get(`podiums/${hash}.png`);
  if (!obj) {
    return new Response("Not Found", {status: 404});
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

export async function handleTimeTrials({request, env, ctx, fetch_impl = fetch, now_ms = Date.now()}) {
  let url = new URL(request.url);
  let path = url.pathname;

  let podium_match = path.match(/^\/api\/timetrials\/podium\/([a-f0-9]{16,64})\.png$/);
  if (podium_match) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetPodium({env, hash: podium_match[1]});
  }

  if (path === "/api/timetrials/scope-profiles") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetScopeProfiles({request, env});
  }

  let challenge_match = path.match(/^\/api\/timetrials\/challenges\/([A-Za-z0-9_-]+)$/);
  if (challenge_match) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetChallenge({request, env, ctx, challenge_id: challenge_match[1], fetch_impl, now_ms});
  }

  let replay_match = path.match(/^\/api\/timetrials\/runs\/([A-Za-z0-9_-]+)\/replay$/);
  if (replay_match) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetReplay({request, env, run_id: replay_match[1]});
  }

  if (path === "/api/timetrials/runs") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleSubmitRun({request, env, ctx, fetch_impl, now_ms});
  }

  return json_response({error: "Not Found"}, 404);
}
