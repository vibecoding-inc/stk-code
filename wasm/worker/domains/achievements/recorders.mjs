// Achievement event recorders invoked by Time Trials, Multiplayer Matches,
// Daily Cron, and client post-race telemetry reports.

import { get_vienna_day_key } from "../daily/schedule.mjs";
import {
  DAILY_CHAMPION_MIN_PLAYERS,
  METRONOME_MAX_LAP_DIFF_MS,
  ONE_MORE_TRY_DAILY_PB_TARGET,
  PHOTO_FINISH_MAX_MARGIN_MS,
} from "./catalog.mjs";
import {
  add_unique,
  compute_best_daily_streak,
  get_vienna_hour,
  increment_kart_count,
  normalize_official_kart,
  normalize_official_track,
} from "./stats.mjs";
import {
  ensure_user_stats_ready,
  evaluate_and_persist_achievements,
  save_user_stats,
} from "./store.mjs";

/**
 * Records a completed Time Trial or Daily submission.
 * Server-authoritative: handles PB improvements, dethrones, Daily streaks/days,
 * One More Try, and rival Photo Finish without double-counting race totals.
 */
export async function record_time_trial_submission(
  db,
  {
    user_id,
    track,
    reverse = false,
    kart = null,
    difficulty = 2,
    laps = 1,
    is_daily = false,
    day_key = null,
    is_new_pb = false,
    previous_pb_ms = null,
    is_new_first = false,
    prev_first_user_id = null,
    time_ms = 0,
    rival_times_ms = [],
    now_ms = Date.now(),
  }
) {
  if (!db || !user_id) return {newly_unlocked: []};

  let stats = await ensure_user_stats_ready(db, user_id, now_ms);
  let one_shots = [];

  let official_track = normalize_official_track(track);
  if (official_track) {
    add_unique(stats.tracks_finished, official_track);
    if (reverse) add_unique(stats.tracks_reverse, official_track);
  }
  let official_kart = normalize_official_kart(kart);
  if (official_kart) {
    add_unique(stats.karts_used, official_kart);
  }

  // Only improvements over an already-existing PB count for PB Chaser & One More Try.
  let improved_existing_pb = Boolean(is_new_pb && previous_pb_ms !== null && previous_pb_ms !== undefined);
  if (improved_existing_pb) {
    stats.pb_improvements += 1;

    let today_vienna = get_vienna_day_key(now_ms);
    if (stats.pb_day_key !== today_vienna) {
      stats.pb_day_key = today_vienna;
      stats.pb_day_counts = {};
    }
    let config_key = is_daily && day_key
      ? `daily:${day_key}`
      : `tt:${track}:${difficulty}:${laps}:${reverse ? 1 : 0}`;
    let count_today = (Number(stats.pb_day_counts[config_key]) || 0) + 1;
    stats.pb_day_counts[config_key] = count_today;
    if (count_today >= ONE_MORE_TRY_DAILY_PB_TARGET) {
      one_shots.push("one_more_try");
    }
  }

  // Dethroner: beat an existing #1 held by a DIFFERENT player.
  if (is_new_first && prev_first_user_id && String(prev_first_user_id) !== String(user_id)) {
    stats.dethrones_total += 1;
  }

  // Photo Finish: beat any rival's existing leaderboard time by < 150ms.
  let numeric_time = Number(time_ms || 0);
  if (numeric_time > 0 && Array.isArray(rival_times_ms)) {
    for (let rival_ms of rival_times_ms) {
      let gap = Number(rival_ms) - numeric_time;
      if (gap > 0 && gap < PHOTO_FINISH_MAX_MARGIN_MS) {
        one_shots.push("photo_finish");
        break;
      }
    }
  }

  // Recompute Daily days & best streak directly from daily_runs when a Daily is submitted.
  if (is_daily) {
    let daily_res = await db
      .prepare("SELECT day_key FROM daily_runs WHERE user_id = ? ORDER BY day_key ASC")
      .bind(user_id)
      .all();
    let days = ((daily_res && daily_res.results) || []).map((r) => String(r.day_key));
    if (day_key && !days.includes(day_key)) days.push(day_key);
    stats.daily_days_played = Math.max(stats.daily_days_played, new Set(days).size);
    stats.daily_best_streak = Math.max(stats.daily_best_streak, compute_best_daily_streak(days));
  }

  await save_user_stats(db, stats, now_ms);
  let {newly_unlocked} = await evaluate_and_persist_achievements(db, user_id, stats, one_shots, now_ms);
  return {newly_unlocked};
}

/**
 * Records a completed multiplayer match for all human participants.
 * Multiplayer badges strictly require >= 2 distinct human players (`is_ai === 0`).
 */
export async function record_multiplayer_match(
  db,
  {track, reverse = false, results = [], now_ms = Date.now()}
) {
  if (!db || !Array.isArray(results) || results.length === 0) return;

  let human_results = results.filter((r) => !r.is_ai && r.discord_user_id);
  let unique_human_ids = new Set(human_results.map((r) => String(r.discord_user_id)));
  if (unique_human_ids.size < 2) {
    // AI-only or solo lobby: does not count toward multiplayer achievements.
    return;
  }

  let official_track = normalize_official_track(track);

  for (let r of human_results) {
    let user_id = String(r.discord_user_id);
    let stats = await ensure_user_stats_ready(db, user_id, now_ms);
    let one_shots = [];

    if (!r.dnf) {
      stats.mp_human_races += 1;
      if (official_track) {
        add_unique(stats.tracks_finished, official_track);
        if (reverse) add_unique(stats.tracks_reverse, official_track);
      }
      let official_kart = normalize_official_kart(r.kart);
      if (official_kart) {
        add_unique(stats.karts_used, official_kart);
      }

      if (Number(r.rank) === 1) {
        stats.mp_human_wins += 1;
        stats.mp_win_streak += 1;
        if (stats.mp_win_streak > stats.mp_best_win_streak) {
          stats.mp_best_win_streak = stats.mp_win_streak;
        }

        let my_time = Number(r.finish_time_ms || 0);
        if (my_time > 0) {
          let runner_up = results
            .filter((o) => o !== r && !o.dnf && Number(o.finish_time_ms || 0) > my_time)
            .sort((a, b) => Number(a.finish_time_ms) - Number(b.finish_time_ms))[0];
          if (runner_up) {
            let margin = Number(runner_up.finish_time_ms) - my_time;
            if (margin > 0 && margin < PHOTO_FINISH_MAX_MARGIN_MS) {
              one_shots.push("photo_finish");
            }
          }
        }
      }
      else {
        stats.mp_win_streak = 0;
      }
    }
    else {
      stats.mp_win_streak = 0;
    }

    await save_user_stats(db, stats, now_ms);
    await evaluate_and_persist_achievements(db, user_id, stats, one_shots, now_ms);
  }
}

/**
 * Records a completed contested Daily #1 win during midnight cron (idempotent).
 */
export async function record_daily_cron_winner(
  db,
  {user_id, day_key, scope_type, scope_id, participants, now_ms = Date.now()}
) {
  if (!db || !user_id || !day_key || Number(participants) < DAILY_CHAMPION_MIN_PLAYERS) {
    return {awarded: false};
  }

  let uid = String(user_id);
  let stats = await ensure_user_stats_ready(db, uid, now_ms);

  await db
    .prepare(
      `INSERT OR IGNORE INTO user_daily_wins (
         user_id, day_key, scope_type, scope_id, participants, awarded_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(uid, String(day_key), String(scope_type), String(scope_id), Number(participants), now_ms)
    .run();

  let count_row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM user_daily_wins WHERE user_id = ?")
    .bind(uid)
    .first();
  stats.daily_contested_wins = Number((count_row && count_row.cnt) || 0);
  await save_user_stats(db, stats, now_ms);
  let {newly_unlocked} = await evaluate_and_persist_achievements(db, uid, stats, [], now_ms);
  return {awarded: true, newly_unlocked};
}

/**
 * Applies a validated client race report to `user_stats` and evaluates achievements.
 */
export async function record_race_report(db, {user_id, report, now_ms = Date.now()}) {
  let stats = await ensure_user_stats_ready(db, user_id, now_ms);

  // Deduplicate accidental retries of the exact same race finish report.
  if (report.report_id && stats.last_report_id === report.report_id) {
    return {deduplicated: true, newly_unlocked: []};
  }

  stats.races_finished += 1;
  stats.distance_m += report.distance_m;
  stats.total_race_time_ms += report.race_time_ms;
  stats.red_skids_total += report.red_skids;
  stats.nitro_used = Math.round((stats.nitro_used + report.nitro_used) * 100) / 100;
  stats.item_hits_total += report.item_hits;

  let official_track = normalize_official_track(report.track);
  if (official_track) {
    add_unique(stats.tracks_finished, official_track);
    if (report.reverse) add_unique(stats.tracks_reverse, official_track);
  }
  let official_kart = normalize_official_kart(report.kart);
  if (official_kart) {
    add_unique(stats.karts_used, official_kart);
    increment_kart_count(stats, official_kart, 1);
  }

  if (report.report_id) {
    stats.last_report_id = report.report_id;
  }

  let one_shots = [];

  // Endurance Run: >= 10 laps OR >= 3x track default laps (with default_laps >= 1)
  if (
    report.laps >= 10 ||
    (report.default_laps >= 1 && report.laps >= report.default_laps * 3)
  ) {
    one_shots.push("endurance_run");
  }

  // Metronome: 3+ laps, two consecutive laps within 0.25s
  if (
    report.laps >= 3 &&
    report.min_consecutive_lap_diff_ms !== null &&
    report.min_consecutive_lap_diff_ms <= METRONOME_MAX_LAP_DIFF_MS
  ) {
    one_shots.push("metronome");
  }

  // Photo Finish: beat a rival ghost or win a human multiplayer race by < 0.15s
  if (
    (report.human_opponents >= 1 || report.rival_ghost_count >= 1) &&
    report.win_margin_ms !== null &&
    report.win_margin_ms > 0 &&
    report.win_margin_ms < PHOTO_FINISH_MAX_MARGIN_MS
  ) {
    one_shots.push("photo_finish");
  }

  // Last-Lap Hero: win a human multiplayer race after entering final lap outside 1st
  if (
    report.is_network_world &&
    report.human_opponents >= 1 &&
    report.rank === 1 &&
    report.laps >= 2 &&
    report.entered_final_lap_position > 1
  ) {
    one_shots.push("last_lap_hero");
  }

  // Secret: Pacifist (win race with powerups enabled, >=1 human or >=3 AIs, 0 powerups used)
  if (
    report.powerups_enabled &&
    report.powerups_used === 0 &&
    report.rank === 1 &&
    (report.human_opponents >= 1 || report.ai_opponents >= 3)
  ) {
    one_shots.push("pacifist");
  }

  // Secret: Never Give Up (5+ rescues and still finished)
  if (report.rescues >= 5) {
    one_shots.push("never_give_up");
  }

  // Secret: Banana Magnet (5+ bananas hit in one race)
  if (report.bananas_hit >= 5) {
    one_shots.push("banana_magnet");
  }

  // Secret: Night Owl (finish between 02:00 and 05:00 Europe/Vienna)
  let vienna_hour = get_vienna_hour(now_ms);
  if (vienna_hour >= 2 && vienna_hour < 5) {
    one_shots.push("night_owl");
  }

  // Secret: Arch Enemy (hit same opponent 5+ times in a single human multiplayer race)
  if (
    report.is_network_world &&
    report.human_opponents >= 1 &&
    report.max_hits_same_kart >= 5
  ) {
    one_shots.push("arch_enemy");
  }

  await save_user_stats(db, stats, now_ms);
  let {newly_unlocked} = await evaluate_and_persist_achievements(db, user_id, stats, one_shots, now_ms);
  return {deduplicated: false, newly_unlocked};
}
