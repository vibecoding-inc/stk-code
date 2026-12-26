// D1 leaderboard queries for standard Time Trials and global Daily Time Trials.

function map_leaderboard_rows(rows_result, count_row, scope_type, scope_id) {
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

  return map_leaderboard_rows(rows_result, count_row, scope_type, scope_id);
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

  return map_leaderboard_rows(rows_result, count_row, scope_type, scope_id);
}
