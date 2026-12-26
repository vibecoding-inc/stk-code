// D1 query helper for per-scope Daily Challenge standings across a month or all-time.

import { get_vienna_day_key } from "./schedule.mjs";
import {
  compute_daily_leaderboard_stats,
  get_month_date_range,
} from "./leaderboard-stats.mjs";

/**
 * Queries D1 for all `daily_runs` in a scope for `period` (`"all"` or `"YYYY-MM"`)
 * and returns the computed leaderboard object compatible with `query_verified_leaderboard`.
 */
export async function query_daily_leaderboard_scope(
  db,
  {scope_type, scope_id, period, now_ms = Date.now()}
) {
  let today = get_vienna_day_key(now_ms);
  let rows_result;

  if (period === "all") {
    rows_result = await db
      .prepare(
        `SELECT u.user_id, u.display_name, u.username, u.avatar,
                sm.guild_nick, sm.guild_avatar, sm.verified_at,
                r.day_key, r.kart, r.kart_color, r.time_ms, r.updated_at
         FROM scope_members sm
         INNER JOIN daily_runs r
           ON r.user_id = sm.user_id
         INNER JOIN users u
           ON u.user_id = sm.user_id
         WHERE sm.scope_type = ? AND sm.scope_id = ?
           AND r.day_key <= ?
         ORDER BY r.day_key ASC, r.time_ms ASC, r.updated_at ASC`
      )
      .bind(scope_type, scope_id, today)
      .all();
  }
  else {
    let {start_day, end_day_exclusive} = get_month_date_range(period);
    rows_result = await db
      .prepare(
        `SELECT u.user_id, u.display_name, u.username, u.avatar,
                sm.guild_nick, sm.guild_avatar, sm.verified_at,
                r.day_key, r.kart, r.kart_color, r.time_ms, r.updated_at
         FROM scope_members sm
         INNER JOIN daily_runs r
           ON r.user_id = sm.user_id
         INNER JOIN users u
           ON u.user_id = sm.user_id
         WHERE sm.scope_type = ? AND sm.scope_id = ?
           AND r.day_key >= ? AND r.day_key < ? AND r.day_key <= ?
         ORDER BY r.day_key ASC, r.time_ms ASC, r.updated_at ASC`
      )
      .bind(scope_type, scope_id, start_day, end_day_exclusive, today)
      .all();
  }

  let rows = rows_result && Array.isArray(rows_result.results) ? rows_result.results : [];
  return compute_daily_leaderboard_stats(rows, {period, now_ms});
}
