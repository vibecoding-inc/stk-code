// Pure Daily Leaderboard period helpers, championship scoring, streaks, and stats aggregation.

import {
  DAILY_EPOCH,
  get_vienna_day_key,
  shift_day_key,
} from "./schedule.mjs";

export const DAILY_EPOCH_MONTH = DAILY_EPOCH.slice(0, 7); // "2026-12"
export const DAILY_POINTS_TABLE = [10, 6, 4, 3, 2, 1];
export const DAILY_SOLO_POINTS = 1;

export const VALID_LEADERBOARD_VIEWS = new Set(["pts", "wins", "streak"]);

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
  return VALID_LEADERBOARD_VIEWS.has(v) ? v : "pts";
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
