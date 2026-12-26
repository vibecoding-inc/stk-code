// Daily Time Trial Leaderboard aggregation, scoring, and Discord embed builders.
//
// Aggregates per-scope Daily Challenge standings directly from `daily_runs` joined
// with `scope_members` and `users` (no extra tables required), supporting monthly
// (`YYYY-MM`) and `all` timeframes, Points / Wins & Pace / Streaks views, an
// ephemeral personal "My Stats" card, and automated monthly recaps.

import {
  DAILY_EPOCH,
  DAILY_TIMEZONE,
  get_vienna_day_key,
  shift_day_key,
} from "./daily.mjs";
import { format_kart_name } from "./lib/tracks.mjs";

export const DAILY_EPOCH_MONTH = DAILY_EPOCH.slice(0, 7); // "2026-12"
export const DAILY_POINTS_TABLE = [10, 6, 4, 3, 2, 1];
export const DAILY_SOLO_POINTS = 1;

const MEDALS = ["🥇", "🥈", "🥉"];
const DAILY_EMBED_COLOR = 0xf59e0b;
const MAX_DISPLAY_ENTRIES = 10;

const VALID_VIEWS = new Set(["pts", "wins", "streak"]);

const LONG_MONTH_FMT = new Intl.DateTimeFormat("en-US", {
  month: "long",
  year: "numeric",
  timeZone: "UTC",
});

const SHORT_MONTH_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

const SHORT_DAY_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  timeZone: "UTC",
});

const SHORT_DAY_YEAR_FMT = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  timeZone: "UTC",
});

function plural(n, singular, plural_form = `${singular}s`) {
  return n === 1 ? singular : plural_form;
}

function truncate_text(str, max_len) {
  let s = String(str || "");
  if (s.length <= max_len) return s;
  return `${s.slice(0, Math.max(1, max_len - 1))}…`;
}

/**
 * Returns true if `value` is a valid `YYYY-MM` calendar month string.
 */
export function is_valid_month_key(value) {
  if (typeof value !== "string") return false;
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value);
}

/**
 * Returns the current `YYYY-MM` month key in `Europe/Vienna`.
 */
export function get_current_month_key(now_ms = Date.now()) {
  return get_vienna_day_key(now_ms).slice(0, 7);
}

/**
 * Shifts a `YYYY-MM` month key by `delta_months`.
 */
export function shift_month_key(month_key, delta_months) {
  if (!is_valid_month_key(month_key)) {
    throw new Error(`Invalid month_key: ${month_key}`);
  }
  let [y, m] = month_key.split("-").map(Number);
  let dt = new Date(Date.UTC(y, m - 1 + delta_months, 1));
  let yy = dt.getUTCFullYear();
  let mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  return `${yy}-${mm}`;
}

/**
 * Returns the inclusive start day and exclusive end day for a `YYYY-MM` month.
 */
export function get_month_date_range(month_key) {
  if (!is_valid_month_key(month_key)) {
    throw new Error(`Invalid month_key: ${month_key}`);
  }
  let start_day = `${month_key}-01`;
  let next_month = shift_month_key(month_key, 1);
  let end_day_exclusive = `${next_month}-01`;
  return {start_day, end_day_exclusive};
}

/**
 * Formats a `YYYY-MM` key as `"December 2026"` or `"All-Time"` for `"all"`.
 */
export function format_period_label(period) {
  if (period === "all") return "All-Time";
  if (!is_valid_month_key(period)) return String(period || "");
  let [y, m] = period.split("-").map(Number);
  return LONG_MONTH_FMT.format(new Date(Date.UTC(y, m - 1, 1)));
}

/**
 * Formats a `YYYY-MM` key as `"Dec 2026"` for compact button labels.
 */
export function format_short_month_label(month_key) {
  if (!is_valid_month_key(month_key)) return String(month_key || "");
  let [y, m] = month_key.split("-").map(Number);
  return SHORT_MONTH_FMT.format(new Date(Date.UTC(y, m - 1, 1)));
}

/**
 * Formats a `YYYY-MM-DD` date key as `"Dec 9"` (or `"Dec 9, 2026"` if `include_year`).
 */
export function format_short_day_label(day_key, include_year = false) {
  let parts = String(day_key || "").split("-").map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isFinite(n))) {
    return String(day_key || "");
  }
  let dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2]));
  return include_year ? SHORT_DAY_YEAR_FMT.format(dt) : SHORT_DAY_FMT.format(dt);
}

/**
 * Formats a gap in milliseconds as seconds (e.g. `0.024s` when `precise`, `0.62s` otherwise).
 */
export function format_gap_seconds(gap_ms, {precise = false} = {}) {
  let safe = Math.max(0, Number(gap_ms) || 0);
  return `${(safe / 1000).toFixed(precise ? 3 : 2)}s`;
}

/**
 * Resolves user-supplied `/leaderboard period` input into `"all"` or `"YYYY-MM"`.
 */
export function resolve_period_input(raw_input, now_ms = Date.now()) {
  let current_month = get_current_month_key(now_ms);
  if (raw_input === undefined || raw_input === null || String(raw_input).trim() === "") {
    return {ok: true, period: current_month};
  }
  let normalized = String(raw_input).trim().toLowerCase();
  if (normalized === "this_month" || normalized === "month" || normalized === "current") {
    return {ok: true, period: current_month};
  }
  if (normalized === "last_month" || normalized === "previous" || normalized === "prev") {
    return {ok: true, period: shift_month_key(current_month, -1)};
  }
  if (
    normalized === "all" ||
    normalized === "all_time" ||
    normalized === "all-time" ||
    normalized === "overall"
  ) {
    return {ok: true, period: "all"};
  }
  if (is_valid_month_key(normalized)) {
    if (normalized > current_month) {
      return {
        ok: false,
        error: `Month \`${normalized}\` hasn't started yet (current month is \`${current_month}\`).`,
      };
    }
    return {ok: true, period: normalized};
  }
  return {
    ok: false,
    error: "Invalid period. Choose `this_month`, `last_month`, `all`, or a `YYYY-MM` month (e.g. `2026-12`).",
  };
}

/**
 * Normalizes a view key into one of `"pts"`, `"wins"`, or `"streak"`.
 */
export function normalize_leaderboard_view(raw_view) {
  let v = String(raw_view || "pts").trim().toLowerCase();
  return VALID_VIEWS.has(v) ? v : "pts";
}

/**
 * Calculates championship points for a given 1-based rank on a day with `participants` racers.
 */
export function points_for_daily_rank(rank, participants) {
  if (participants <= 1) return DAILY_SOLO_POINTS;
  let idx = Math.max(0, Math.min(DAILY_POINTS_TABLE.length - 1, rank - 1));
  return DAILY_POINTS_TABLE[idx];
}

/**
 * Computes longest and active streaks from a sorted array of unique `YYYY-MM-DD` day keys.
 */
function compute_streaks(sorted_days, {today, yesterday, is_completed_period}) {
  if (!sorted_days.length) {
    return {best_streak: 0, current_streak: is_completed_period ? null : 0};
  }

  let best = 1;
  let run = 1;
  for (let i = 1; i < sorted_days.length; i++) {
    if (shift_day_key(sorted_days[i - 1], 1) === sorted_days[i]) {
      run++;
      if (run > best) best = run;
    }
    else {
      run = 1;
    }
  }

  if (is_completed_period) {
    return {best_streak: best, current_streak: null};
  }

  let last_day = sorted_days[sorted_days.length - 1];
  if (last_day !== today && last_day !== yesterday) {
    return {best_streak: best, current_streak: 0};
  }

  let current = 1;
  for (let i = sorted_days.length - 1; i > 0; i--) {
    if (shift_day_key(sorted_days[i - 1], 1) === sorted_days[i]) {
      current++;
    }
    else {
      break;
    }
  }

  return {best_streak: best, current_streak: current};
}

function compare_nullable_asc(a, b) {
  if (a === null && b === null) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a - b;
}

/**
 * Returns a sorted copy of `entries` for the specified view (`"pts"`, `"wins"`, or `"streak"`).
 */
export function sort_leaderboard_entries(entries, view, {is_completed_period = false} = {}) {
  let list = [...entries];
  if (view === "wins") {
    list.sort(
      (a, b) =>
        b.wins - a.wins ||
        b.podiums - a.podiums ||
        compare_nullable_asc(a.avg_rank, b.avg_rank) ||
        compare_nullable_asc(a.avg_gap_ms, b.avg_gap_ms) ||
        b.points - a.points ||
        b.days_played - a.days_played ||
        a.display_name.localeCompare(b.display_name)
    );
  }
  else if (view === "streak") {
    list.sort((a, b) => {
      if (!is_completed_period) {
        let cur_diff = (b.current_streak || 0) - (a.current_streak || 0);
        if (cur_diff !== 0) return cur_diff;
      }
      return (
        b.best_streak - a.best_streak ||
        b.days_played - a.days_played ||
        b.points - a.points ||
        a.display_name.localeCompare(b.display_name)
      );
    });
  }
  else {
    list.sort(
      (a, b) =>
        b.points - a.points ||
        b.wins - a.wins ||
        b.podiums - a.podiums ||
        compare_nullable_asc(a.avg_rank, b.avg_rank) ||
        b.days_played - a.days_played ||
        a.display_name.localeCompare(b.display_name)
    );
  }
  return list;
}

/**
 * Aggregates raw per-day Daily run rows into standings, highlights, and per-user stats.
 *
 * Rows must belong to the target scope and period (`day_key <= today`).
 * Completed days (`day_key < today`) determine Points, Wins, Podiums, Pace, Rivals,
 * and Closest Finish. Today's live runs are included only for active Streaks and
 * total active days played so mid-day standings stay stable until midnight Vienna.
 */
export function compute_daily_leaderboard_stats(rows, {period, now_ms = Date.now()}) {
  let today = get_vienna_day_key(now_ms);
  let yesterday = shift_day_key(today, -1);
  let current_month = today.slice(0, 7);
  let is_completed_period = period !== "all" && period < current_month;

  let member_verified_at = new Map();
  let players = new Map();
  let runs_by_day = new Map();
  let today_run_count = 0;

  for (let row of rows || []) {
    let user_id = String(row.user_id);
    let day_key = String(row.day_key);
    if (day_key > today) continue;

    member_verified_at.set(user_id, Number(row.verified_at || 0));

    let display_name = row.guild_nick || row.display_name || row.username || "Player";
    let player = players.get(user_id);
    if (!player) {
      player = {
        user_id,
        display_name,
        points: 0,
        wins: 0,
        podiums: 0,
        completed_days: 0,
        contested_days: 0,
        solo_days: 0,
        rank_sum: 0,
        gap_ms_sum: 0,
        days_set: new Set(),
        kart_counts: new Map(), // kart -> {count, last_day}
        rivals: new Map(), // other_id -> {shared_days, wins, losses}
      };
      players.set(user_id, player);
    }

    player.days_set.add(day_key);

    let kart_id = String(row.kart || "");
    if (kart_id) {
      let kc = player.kart_counts.get(kart_id);
      if (!kc) {
        player.kart_counts.set(kart_id, {count: 1, last_day: day_key});
      }
      else {
        kc.count++;
        if (day_key > kc.last_day) kc.last_day = day_key;
      }
    }

    if (day_key === today) {
      today_run_count++;
      continue;
    }

    let day_list = runs_by_day.get(day_key);
    if (!day_list) {
      day_list = [];
      runs_by_day.set(day_key, day_list);
    }
    day_list.push({
      user_id,
      display_name,
      time_ms: Number(row.time_ms),
      updated_at: Number(row.updated_at || 0),
    });
  }

  let completed_days = 0;
  let total_completed_runs = 0;
  let closest_finish = null;

  let sorted_completed_days = Array.from(runs_by_day.keys()).sort();
  for (let day_key of sorted_completed_days) {
    let day_runs = runs_by_day.get(day_key);
    if (!day_runs || day_runs.length === 0) continue;

    day_runs.sort((a, b) => a.time_ms - b.time_ms || a.updated_at - b.updated_at);
    completed_days++;
    total_completed_runs += day_runs.length;

    let participants = day_runs.length;
    let is_contested = participants >= 2;
    let winner_time_ms = day_runs[0].time_ms;

    if (is_contested) {
      let gap_ms = Math.max(0, day_runs[1].time_ms - day_runs[0].time_ms);
      if (
        !closest_finish ||
        gap_ms < closest_finish.gap_ms ||
        (gap_ms === closest_finish.gap_ms && day_key > closest_finish.day_key)
      ) {
        closest_finish = {
          day_key,
          winner_id: day_runs[0].user_id,
          winner_name: day_runs[0].display_name,
          runner_up_id: day_runs[1].user_id,
          runner_up_name: day_runs[1].display_name,
          gap_ms,
        };
      }
    }

    for (let i = 0; i < participants; i++) {
      let run = day_runs[i];
      let rank = i + 1;
      let p = players.get(run.user_id);
      if (!p) continue;

      p.completed_days++;
      p.points += points_for_daily_rank(rank, participants);

      if (is_contested) {
        p.contested_days++;
        p.rank_sum += rank;
        p.gap_ms_sum += Math.max(0, run.time_ms - winner_time_ms);
        if (rank === 1) p.wins++;
        if (rank <= 3) p.podiums++;
      }
      else {
        p.solo_days++;
      }
    }

    // Update pairwise head-to-head rival records for contested completed days.
    if (is_contested) {
      for (let i = 0; i < participants; i++) {
        let p_i = players.get(day_runs[i].user_id);
        if (!p_i) continue;
        for (let j = i + 1; j < participants; j++) {
          let p_j = players.get(day_runs[j].user_id);
          if (!p_j) continue;

          let r_ij = p_i.rivals.get(p_j.user_id);
          if (!r_ij) {
            r_ij = {shared_days: 0, wins: 0, losses: 0};
            p_i.rivals.set(p_j.user_id, r_ij);
          }
          r_ij.shared_days++;
          r_ij.wins++;

          let r_ji = p_j.rivals.get(p_i.user_id);
          if (!r_ji) {
            r_ji = {shared_days: 0, wins: 0, losses: 0};
            p_j.rivals.set(p_i.user_id, r_ji);
          }
          r_ji.shared_days++;
          r_ji.losses++;
        }
      }
    }
  }

  let total_streak_days = completed_days + (today_run_count > 0 ? 1 : 0);
  let total_runs_including_today = total_completed_runs + today_run_count;

  let raw_entries = [];
  for (let p of players.values()) {
    let sorted_days = Array.from(p.days_set).sort();
    let {best_streak, current_streak} = compute_streaks(sorted_days, {
      today,
      yesterday,
      is_completed_period,
    });

    // Pick favorite (most-used) kart.
    let favorite_kart = null;
    for (let [kart_id, stats] of p.kart_counts.entries()) {
      if (
        !favorite_kart ||
        stats.count > favorite_kart.count ||
        (stats.count === favorite_kart.count && stats.last_day > favorite_kart.last_day) ||
        (stats.count === favorite_kart.count &&
          stats.last_day === favorite_kart.last_day &&
          kart_id.localeCompare(favorite_kart.kart) < 0)
      ) {
        favorite_kart = {kart: kart_id, count: stats.count, last_day: stats.last_day};
      }
    }

    raw_entries.push({
      user_id: p.user_id,
      display_name: p.display_name,
      points: p.points,
      wins: p.wins,
      podiums: p.podiums,
      completed_days: p.completed_days,
      contested_days: p.contested_days,
      solo_days: p.solo_days,
      days_played: sorted_days.length,
      avg_rank: p.contested_days > 0 ? p.rank_sum / p.contested_days : null,
      avg_gap_ms: p.contested_days > 0 ? Math.round(p.gap_ms_sum / p.contested_days) : null,
      best_streak,
      current_streak,
      favorite_kart: favorite_kart ? {kart: favorite_kart.kart, count: favorite_kart.count} : null,
      _rivals_map: p.rivals,
    });
  }

  // Canonical points-sorted order (also prioritizes top racers for lazy member verification).
  let entries = sort_leaderboard_entries(raw_entries, "pts", {is_completed_period});

  let points_by_id = new Map();
  let name_by_id = new Map();
  for (let i = 0; i < entries.length; i++) {
    entries[i].points_rank = i + 1;
    points_by_id.set(entries[i].user_id, entries[i].points);
    name_by_id.set(entries[i].user_id, entries[i].display_name);
  }

  // Resolve closest rival for each player.
  for (let e of entries) {
    let best_rival = null;
    for (let [other_id, rec] of e._rivals_map.entries()) {
      let other_name = name_by_id.get(other_id);
      if (!other_name) continue;
      let margin = Math.abs(rec.wins - rec.losses);
      let other_pts = points_by_id.get(other_id) || 0;
      if (
        !best_rival ||
        rec.shared_days > best_rival.shared_days ||
        (rec.shared_days === best_rival.shared_days && margin < best_rival._margin) ||
        (rec.shared_days === best_rival.shared_days &&
          margin === best_rival._margin &&
          other_pts > best_rival._other_pts)
      ) {
        best_rival = {
          user_id: other_id,
          display_name: other_name,
          shared_days: rec.shared_days,
          wins: rec.wins,
          losses: rec.losses,
          _margin: margin,
          _other_pts: other_pts,
        };
      }
    }
    e.closest_rival = best_rival
      ? {
          user_id: best_rival.user_id,
          display_name: best_rival.display_name,
          shared_days: best_rival.shared_days,
          wins: best_rival.wins,
          losses: best_rival.losses,
        }
      : null;
    delete e._rivals_map;
  }

  // Entries who have at least 1 completed day (used for Points / Wins views).
  let completed_entries = entries.filter((e) => e.completed_days > 0);

  // Longest streak highlight across the period (shown only when >= 2 days).
  let longest_streak = null;
  for (let e of entries) {
    if (e.best_streak < 2) continue;
    if (
      !longest_streak ||
      e.best_streak > longest_streak.best_streak ||
      (e.best_streak === longest_streak.best_streak &&
        (e.current_streak || 0) > (longest_streak.current_streak || 0)) ||
      (e.best_streak === longest_streak.best_streak &&
        (e.current_streak || 0) === (longest_streak.current_streak || 0) &&
        e.days_played > longest_streak.days_played) ||
      (e.best_streak === longest_streak.best_streak &&
        (e.current_streak || 0) === (longest_streak.current_streak || 0) &&
        e.days_played === longest_streak.days_played &&
        e.points > longest_streak.points)
    ) {
      longest_streak = {
        user_id: e.user_id,
        display_name: e.display_name,
        best_streak: e.best_streak,
        current_streak: e.current_streak,
        days_played: e.days_played,
        points: e.points,
      };
    }
  }

  return {
    period,
    today,
    current_month,
    is_completed_period,
    completed_days,
    total_streak_days,
    total_runs: total_completed_runs,
    total_runs_including_today,
    today_run_count,
    total_players: completed_entries.length,
    total_streak_players: entries.length,
    entries,
    completed_entries,
    longest_streak,
    closest_finish,
    member_verified_at,
  };
}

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

function format_podium_value(entry, view, {is_completed_period, total_streak_days}) {
  if (view === "wins") {
    let headline = `**${entry.wins} ${plural(entry.wins, "win")}**`;
    let detail =
      entry.contested_days > 0
        ? `${entry.podiums} ${plural(entry.podiums, "podium")}, avg #${entry.avg_rank.toFixed(1)} (+${format_gap_seconds(entry.avg_gap_ms)})`
        : `${entry.podiums} ${plural(entry.podiums, "podium")}, solo only`;
    return `${headline}\n${detail}`;
  }
  if (view === "streak") {
    if (is_completed_period) {
      return `**${entry.best_streak} day best**\n${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")} played`;
    }
    let headline =
      entry.current_streak > 0
        ? `**${entry.current_streak} day streak**`
        : "**0 active**";
    return `${headline}\nBest ${entry.best_streak}, ${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")}`;
  }
  return `**${entry.points} ${plural(entry.points, "pt")}**\n${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")}`;
}

function format_standing_line(entry, rank, view, {is_completed_period, total_streak_days}) {
  let name = truncate_text(entry.display_name, 32);
  if (view === "wins") {
    let detail =
      entry.contested_days > 0
        ? `${entry.podiums} ${plural(entry.podiums, "podium")}, avg #${entry.avg_rank.toFixed(1)}, +${format_gap_seconds(entry.avg_gap_ms)}`
        : `${entry.podiums} ${plural(entry.podiums, "podium")}, solo only`;
    return `\`#${rank}\` **${name}** \`${entry.wins} ${plural(entry.wins, "win")}\` (${detail})`;
  }
  if (view === "streak") {
    if (is_completed_period) {
      return `\`#${rank}\` **${name}** \`${entry.best_streak} day best\` (${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")})`;
    }
    let primary =
      entry.current_streak > 0 ? `${entry.current_streak} day streak` : "0 active";
    return `\`#${rank}\` **${name}** \`${primary}\` (best ${entry.best_streak}, ${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")})`;
  }
  return `\`#${rank}\` **${name}** \`${entry.points} ${plural(entry.points, "pt")}\` (${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")})`;
}

/**
 * Builds the Option A Discord embed for the Daily Leaderboard.
 * Uses native embed `author`, `title`, Top 3 inline podium fields, a `#4-#10`
 * Standings field, and inline highlight fields with zero em dashes.
 */
export function build_daily_leaderboard_embed(
  stats,
  {view = "pts", is_final_recap = false} = {}
) {
  let active_view = normalize_leaderboard_view(view);
  let period_label = format_period_label(stats.period);

  let author_parts = [is_final_recap ? `${period_label} (Final Results)` : period_label];
  if (active_view === "wins") author_parts.push("Wins & Pace");
  else if (active_view === "streak") author_parts.push("Streaks");

  let source_entries = active_view === "streak" ? stats.entries : stats.completed_entries;
  let ranked = sort_leaderboard_entries(source_entries, active_view, {
    is_completed_period: stats.is_completed_period,
  });

  let embed = {
    author: {name: author_parts.join(" • ")},
    title: "Daily Leaderboard",
    color: DAILY_EMBED_COLOR,
    timestamp: new Date().toISOString(),
  };

  if (ranked.length === 0) {
    if (stats.today_run_count > 0 && active_view !== "streak") {
      embed.description =
        `No completed Daily challenges in ${period_label} yet. Today's Daily counts after 00:00 ${DAILY_TIMEZONE}.`;
    }
    else if (stats.period === "all") {
      embed.description =
        "No completed Daily challenges recorded here yet. Run `/daily` to race today's track.";
    }
    else {
      embed.description =
        `No completed Daily challenges recorded in ${period_label} yet. Run \`/daily\` to race today's track.`;
    }
    embed.footer = {
      text: `Scoring: 10/6/4/3/2/1 (solo: 1 pt) • Resets at 00:00 ${DAILY_TIMEZONE}`,
    };
    return embed;
  }

  let fields = [];
  let top = ranked.slice(0, MAX_DISPLAY_ENTRIES);
  let podium = top.slice(0, 3);
  let rest = top.slice(3);

  for (let i = 0; i < podium.length; i++) {
    let entry = podium[i];
    fields.push({
      name: `${MEDALS[i]} ${truncate_text(entry.display_name, 40)}`,
      value: format_podium_value(entry, active_view, {
        is_completed_period: stats.is_completed_period,
        total_streak_days: stats.total_streak_days,
      }),
      inline: true,
    });
  }

  if (rest.length > 0) {
    let lines = rest.map((entry, idx) =>
      format_standing_line(entry, idx + 4, active_view, {
        is_completed_period: stats.is_completed_period,
        total_streak_days: stats.total_streak_days,
      })
    );
    fields.push({
      name: "Standings",
      value: lines.join("\n"),
      inline: false,
    });
  }

  if (stats.longest_streak) {
    fields.push({
      name: "Longest Streak",
      value: `${truncate_text(stats.longest_streak.display_name, 40)} (${stats.longest_streak.best_streak} days)`,
      inline: true,
    });
  }

  if (stats.closest_finish) {
    let cf = stats.closest_finish;
    let day_str = format_short_day_label(cf.day_key, stats.period === "all");
    fields.push({
      name: "Closest Finish",
      value: `${truncate_text(cf.winner_name, 28)} over ${truncate_text(cf.runner_up_name, 28)} (${format_gap_seconds(cf.gap_ms, {precise: true})}, ${day_str})`,
      inline: true,
    });
  }

  embed.fields = fields;

  if (active_view === "wins") {
    embed.footer = {
      text: `${stats.completed_days} completed ${plural(stats.completed_days, "day")} • ${stats.total_players} ${plural(stats.total_players, "racer")} • Avg rank & gap count contested days only`,
    };
  }
  else if (active_view === "streak") {
    embed.footer = {
      text: `${stats.total_streak_players} ${plural(stats.total_streak_players, "racer")} • ${stats.total_runs_including_today} ${plural(stats.total_runs_including_today, "run")} • Resets at 00:00 ${DAILY_TIMEZONE}`,
    };
  }
  else {
    embed.footer = {
      text: `${stats.completed_days} completed ${plural(stats.completed_days, "day")} • ${stats.total_players} ${plural(stats.total_players, "racer")} • ${stats.total_runs} ${plural(stats.total_runs, "run")} • Scoring: 10/6/4/3/2/1 (solo: 1 pt)`,
    };
  }

  return embed;
}

/**
 * Builds the ephemeral "My Stats" embed for a single user in `period`.
 */
export function build_daily_personal_stats_embed(stats, user_id, fallback_name = "Player") {
  let period_label = format_period_label(stats.period);
  let entry = stats.entries.find((e) => e.user_id === String(user_id)) || null;
  let display_name = entry ? entry.display_name : fallback_name;

  let embed = {
    author: {name: period_label},
    title: `Daily Stats: ${truncate_text(display_name, 64)}`,
    color: DAILY_EMBED_COLOR,
    timestamp: new Date().toISOString(),
  };

  if (!entry) {
    embed.description =
      stats.period === "all"
        ? "You haven't recorded any Daily challenge runs here yet. Run `/daily` to get on the board."
        : `You haven't recorded any Daily challenge runs in ${period_label} yet. Run \`/daily\` to get on the board.`;
    return embed;
  }

  let completed_rank =
    entry.completed_days > 0
      ? `#${stats.completed_entries.findIndex((e) => e.user_id === entry.user_id) + 1} of ${stats.total_players}`
      : "Pending midnight";

  let pct =
    stats.total_streak_days > 0
      ? Math.round((entry.days_played / stats.total_streak_days) * 100)
      : 0;
  let avg_finish_val = entry.avg_rank !== null ? `#${entry.avg_rank.toFixed(1)}` : "N/A";
  let avg_gap_val =
    entry.avg_gap_ms !== null ? `+${format_gap_seconds(entry.avg_gap_ms)}` : "N/A";
  let kart_val = entry.favorite_kart
    ? `${format_kart_name(entry.favorite_kart.kart)} (${entry.favorite_kart.count} ${plural(entry.favorite_kart.count, "run")})`
    : "N/A";

  let fields = [
    {name: "Rank", value: completed_rank, inline: true},
    {name: "Points", value: `${entry.points} ${plural(entry.points, "pt")}`, inline: true},
    {
      name: "Record",
      value: `${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")}`,
      inline: true,
    },
    {
      name: "Days Played",
      value: `${entry.days_played} / ${stats.total_streak_days} (${pct}%)`,
      inline: true,
    },
  ];

  if (!stats.is_completed_period) {
    fields.push(
      {
        name: "Current Streak",
        value: `${entry.current_streak} ${plural(entry.current_streak, "day")}`,
        inline: true,
      },
      {
        name: "Best Streak",
        value: `${entry.best_streak} ${plural(entry.best_streak, "day")}`,
        inline: true,
      },
      {name: "Avg Finish", value: avg_finish_val, inline: true},
      {name: "Avg Gap to #1", value: avg_gap_val, inline: true},
      {name: "Most-Used Kart", value: kart_val, inline: true}
    );
  }
  else {
    fields.push(
      {
        name: "Best Streak",
        value: `${entry.best_streak} ${plural(entry.best_streak, "day")}`,
        inline: true,
      },
      {name: "Most-Used Kart", value: kart_val, inline: true},
      {name: "Avg Finish", value: avg_finish_val, inline: true},
      {name: "Avg Gap to #1", value: avg_gap_val, inline: true}
    );
  }

  if (entry.closest_rival) {
    let r = entry.closest_rival;
    fields.push({
      name: "Closest Rival",
      value: `${truncate_text(r.display_name, 48)} (${r.wins}-${r.losses} across ${r.shared_days} shared ${plural(r.shared_days, "daily", "dailies")})`,
      inline: false,
    });
  }

  embed.fields = fields;
  embed.footer = {
    text: `Scoring: 10/6/4/3/2/1 (solo: 1 pt) • Resets at 00:00 ${DAILY_TIMEZONE}`,
  };
  return embed;
}

/**
 * Builds text-only Discord Action Row components for `/leaderboard` and monthly recaps.
 * Every button has a distinct, stateless `custom_id` so interactive switching works indefinitely.
 */
export function build_daily_leaderboard_components({
  period,
  view = "pts",
  current_month,
  recap_only = false,
}) {
  let active_view = normalize_leaderboard_view(view);
  let is_all = period === "all";

  let view_prefix = recap_only ? "tt:dlb:recap" : "tt:dlb:view";
  let view_row = {
    type: 1, // Action Row
    components: [
      {
        type: 2,
        style: active_view === "pts" ? 1 : 2,
        label: "Points",
        custom_id: `${view_prefix}:pts:${period}`,
      },
      {
        type: 2,
        style: active_view === "wins" ? 1 : 2,
        label: "Wins",
        custom_id: `${view_prefix}:wins:${period}`,
      },
      {
        type: 2,
        style: active_view === "streak" ? 1 : 2,
        label: "Streaks",
        custom_id: `${view_prefix}:streak:${period}`,
      },
      {
        type: 2,
        style: 2,
        label: "My Stats",
        custom_id: `tt:dlb_me:${period}`,
      },
    ],
  };

  if (recap_only) {
    return [view_row];
  }

  let display_month = is_all ? current_month : period;
  let prev_month = shift_month_key(display_month, -1);
  let next_month = shift_month_key(display_month, 1);

  let period_row = {
    type: 1, // Action Row
    components: [
      {
        type: 2,
        style: 2,
        label: "Prev",
        custom_id: `tt:dlb:prev:${active_view}:${prev_month}`,
        disabled: is_all || display_month <= DAILY_EPOCH_MONTH,
      },
      {
        type: 2,
        style: is_all ? 2 : 1,
        label: format_short_month_label(display_month),
        custom_id: `tt:dlb:month:${active_view}:${display_month}`,
      },
      {
        type: 2,
        style: 2,
        label: "Next",
        custom_id: `tt:dlb:next:${active_view}:${next_month}`,
        disabled: is_all || display_month >= current_month,
      },
      {
        type: 2,
        style: is_all ? 1 : 2,
        label: "All-Time",
        custom_id: `tt:dlb:all:${active_view}:all`,
      },
    ],
  };

  return [period_row, view_row];
}

/**
 * Parses a Daily Leaderboard button `custom_id` into a structured action descriptor.
 * Returns null if the `custom_id` is not a Daily Leaderboard action.
 */
export function parse_daily_leaderboard_custom_id(custom_id) {
  let raw = String(custom_id || "");
  if (raw.startsWith("tt:dlb_me:")) {
    let period = raw.slice("tt:dlb_me:".length).trim();
    if (period !== "all" && !is_valid_month_key(period)) return null;
    return {action: "my_stats", period};
  }
  if (raw.startsWith("tt:dlb:")) {
    let parts = raw.split(":");
    // tt:dlb:<slot>:<view>:<period>
    if (parts.length !== 5) return null;
    let slot = parts[2];
    let view = parts[3];
    let period = parts[4];
    if (!VALID_VIEWS.has(view)) return null;
    if (period !== "all" && !is_valid_month_key(period)) return null;
    let valid_slots = new Set(["prev", "month", "next", "all", "view", "recap"]);
    if (!valid_slots.has(slot)) return null;
    return {
      action: "update",
      view,
      period,
      recap_only: slot === "recap",
    };
  }
  return null;
}
