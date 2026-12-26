// D1 persistence, one-time historical backfill, Daily-win settlement, and snapshot assembly
// for lifetime player stats and achievements.

import {
  generate_daily_challenge,
  get_vienna_day_key,
  shift_day_key,
} from "../daily/schedule.mjs";
import {
  ACHIEVEMENTS,
  DAILY_CHAMPION_MIN_PLAYERS,
  PHOTO_FINISH_MAX_MARGIN_MS,
} from "./catalog.mjs";
import {
  add_unique,
  compute_achieved_tier,
  compute_best_daily_streak,
  get_stat_value,
  increment_kart_count,
  normalize_official_kart,
  normalize_official_track,
  parse_stats_row,
  recompute_best_kart_count,
  safe_json_parse,
} from "./stats.mjs";

export async function save_user_stats(db, stats, now_ms) {
  stats.updated_at = now_ms;
  await db
    .prepare(
      `INSERT INTO user_stats (
         user_id, races_finished, distance_m, total_race_time_ms,
         red_skids_total, nitro_used, item_hits_total,
         pb_improvements, dethrones_total,
         mp_human_races, mp_human_wins, mp_win_streak, mp_best_win_streak,
         daily_days_played, daily_best_streak, daily_contested_wins,
         tracks_finished_json, tracks_reverse_json, karts_used_json,
         kart_counts_json, best_kart_count,
         pb_day_key, pb_day_counts_json, last_report_id,
         daily_wins_settled_through, backfilled_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         races_finished = excluded.races_finished,
         distance_m = excluded.distance_m,
         total_race_time_ms = excluded.total_race_time_ms,
         red_skids_total = excluded.red_skids_total,
         nitro_used = excluded.nitro_used,
         item_hits_total = excluded.item_hits_total,
         pb_improvements = excluded.pb_improvements,
         dethrones_total = excluded.dethrones_total,
         mp_human_races = excluded.mp_human_races,
         mp_human_wins = excluded.mp_human_wins,
         mp_win_streak = excluded.mp_win_streak,
         mp_best_win_streak = excluded.mp_best_win_streak,
         daily_days_played = excluded.daily_days_played,
         daily_best_streak = excluded.daily_best_streak,
         daily_contested_wins = excluded.daily_contested_wins,
         tracks_finished_json = excluded.tracks_finished_json,
         tracks_reverse_json = excluded.tracks_reverse_json,
         karts_used_json = excluded.karts_used_json,
         kart_counts_json = excluded.kart_counts_json,
         best_kart_count = excluded.best_kart_count,
         pb_day_key = excluded.pb_day_key,
         pb_day_counts_json = excluded.pb_day_counts_json,
         last_report_id = excluded.last_report_id,
         daily_wins_settled_through = excluded.daily_wins_settled_through,
         backfilled_at = excluded.backfilled_at,
         updated_at = excluded.updated_at`
    )
    .bind(
      stats.user_id,
      stats.races_finished,
      stats.distance_m,
      stats.total_race_time_ms,
      stats.red_skids_total,
      stats.nitro_used,
      stats.item_hits_total,
      stats.pb_improvements,
      stats.dethrones_total,
      stats.mp_human_races,
      stats.mp_human_wins,
      stats.mp_win_streak,
      stats.mp_best_win_streak,
      stats.daily_days_played,
      stats.daily_best_streak,
      stats.daily_contested_wins,
      JSON.stringify(stats.tracks_finished || []),
      JSON.stringify(stats.tracks_reverse || []),
      JSON.stringify(stats.karts_used || []),
      JSON.stringify(stats.kart_counts || {}),
      stats.best_kart_count,
      stats.pb_day_key,
      JSON.stringify(stats.pb_day_counts || {}),
      stats.last_report_id,
      stats.daily_wins_settled_through,
      stats.backfilled_at,
      stats.updated_at
    )
    .run();
}

export async function load_user_achievements_map(db, user_id) {
  let res = await db
    .prepare(
      `SELECT achievement_id, tier, unlocked_at, tier_unlocked_at_json
       FROM user_achievements
       WHERE user_id = ?`
    )
    .bind(user_id)
    .all();
  let map = new Map();
  for (let row of (res && res.results) || []) {
    let tier_timestamps = safe_json_parse(row.tier_unlocked_at_json, {});
    if (Array.isArray(tier_timestamps)) tier_timestamps = {};
    map.set(String(row.achievement_id), {
      achievement_id: String(row.achievement_id),
      tier: Number(row.tier || 1),
      unlocked_at: Number(row.unlocked_at || 0),
      tier_unlocked_at: tier_timestamps,
    });
  }
  return map;
}

export async function evaluate_and_persist_achievements(
  db,
  user_id,
  stats,
  one_shot_ids = [],
  now_ms = Date.now()
) {
  let existing = await load_user_achievements_map(db, user_id);
  let one_shot_set = new Set(one_shot_ids || []);
  let newly_unlocked = [];

  for (let def of ACHIEVEMENTS) {
    let target_tier = 0;
    if (Array.isArray(def.tiers) && def.tiers.length > 0) {
      target_tier = compute_achieved_tier(def, stats);
    }
    if (one_shot_set.has(def.id)) {
      target_tier = Math.max(target_tier, 1);
    }
    if (target_tier <= 0) continue;

    let prev = existing.get(def.id);
    let prev_tier = prev ? prev.tier : 0;
    if (target_tier <= prev_tier) continue;

    let tier_unlocked_at = prev ? {...prev.tier_unlocked_at} : {};
    for (let t = prev_tier + 1; t <= target_tier; t++) {
      tier_unlocked_at[String(t)] = now_ms;
    }

    await db
      .prepare(
        `INSERT INTO user_achievements (
           user_id, achievement_id, tier, unlocked_at, tier_unlocked_at_json
         ) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, achievement_id) DO UPDATE SET
           tier = MAX(user_achievements.tier, excluded.tier),
           unlocked_at = excluded.unlocked_at,
           tier_unlocked_at_json = excluded.tier_unlocked_at_json`
      )
      .bind(
        user_id,
        def.id,
        target_tier,
        now_ms,
        JSON.stringify(tier_unlocked_at)
      )
      .run();

    let updated = {
      achievement_id: def.id,
      tier: target_tier,
      unlocked_at: now_ms,
      tier_unlocked_at,
    };
    existing.set(def.id, updated);
    newly_unlocked.push({
      id: def.id,
      name: def.name,
      tier: target_tier,
      previous_tier: prev_tier,
      secret: Boolean(def.secret),
    });
  }

  return {unlocked_map: existing, newly_unlocked};
}

/**
 * Settles any completed, contested (>= 3 players in a shared scope) Daily #1 wins
 * for `user_id` strictly prior to today (Europe/Vienna). Idempotent via `user_daily_wins`.
 */
export async function settle_completed_daily_wins_for_user(db, user_id, stats, now_ms = Date.now()) {
  let today = get_vienna_day_key(now_ms);
  let yesterday = shift_day_key(today, -1);

  if (stats.daily_wins_settled_through && stats.daily_wins_settled_through >= yesterday) {
    return false;
  }

  let sql = stats.daily_wins_settled_through
    ? `SELECT day_key FROM daily_runs WHERE user_id = ? AND day_key <= ? AND day_key > ? ORDER BY day_key ASC`
    : `SELECT day_key FROM daily_runs WHERE user_id = ? AND day_key <= ? ORDER BY day_key ASC`;
  let args = stats.daily_wins_settled_through
    ? [user_id, yesterday, stats.daily_wins_settled_through]
    : [user_id, yesterday];

  let user_days_res = await db.prepare(sql).bind(...args).all();
  let candidate_days = ((user_days_res && user_days_res.results) || []).map((r) => String(r.day_key));

  if (candidate_days.length > 0) {
    let min_day = candidate_days[0];
    let max_day = candidate_days[candidate_days.length - 1];
    let candidate_set = new Set(candidate_days);

    // Fetch all daily_runs in every scope this user participates in across the unsettled window.
    let scope_runs_res = await db
      .prepare(
        `SELECT sm_other.scope_type, sm_other.scope_id, dr.day_key, dr.user_id, dr.time_ms, dr.updated_at
         FROM scope_members sm_self
         INNER JOIN scope_members sm_other
           ON sm_other.scope_type = sm_self.scope_type
          AND sm_other.scope_id = sm_self.scope_id
         INNER JOIN daily_runs dr
           ON dr.user_id = sm_other.user_id
         WHERE sm_self.user_id = ?
           AND dr.day_key >= ?
           AND dr.day_key <= ?`
      )
      .bind(user_id, min_day, max_day)
      .all();

    let groups = new Map();
    for (let row of (scope_runs_res && scope_runs_res.results) || []) {
      let day_key = String(row.day_key);
      if (!candidate_set.has(day_key)) continue;
      let key = `${day_key}|${row.scope_type}|${row.scope_id}`;
      let list = groups.get(key);
      if (!list) {
        list = {
          day_key,
          scope_type: String(row.scope_type),
          scope_id: String(row.scope_id),
          runs: [],
        };
        groups.set(key, list);
      }
      list.runs.push({
        user_id: String(row.user_id),
        time_ms: Number(row.time_ms),
        updated_at: Number(row.updated_at || 0),
      });
    }

    // Track best winning scope per day_key (in case user won in multiple servers on the same day).
    let winning_by_day = new Map();
    for (let group of groups.values()) {
      if (group.runs.length < DAILY_CHAMPION_MIN_PLAYERS) continue;
      group.runs.sort((a, b) => a.time_ms - b.time_ms || a.updated_at - b.updated_at);
      if (group.runs[0].user_id === user_id) {
        let prev = winning_by_day.get(group.day_key);
        if (!prev || group.runs.length > prev.participants) {
          winning_by_day.set(group.day_key, {
            day_key: group.day_key,
            scope_type: group.scope_type,
            scope_id: group.scope_id,
            participants: group.runs.length,
          });
        }
      }
    }

    for (let win of winning_by_day.values()) {
      await db
        .prepare(
          `INSERT OR IGNORE INTO user_daily_wins (
             user_id, day_key, scope_type, scope_id, participants, awarded_at
           ) VALUES (?, ?, ?, ?, ?, ?)`
        )
        .bind(user_id, win.day_key, win.scope_type, win.scope_id, win.participants, now_ms)
        .run();
    }
  }

  let count_row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM user_daily_wins WHERE user_id = ?")
    .bind(user_id)
    .first();
  stats.daily_contested_wins = Number((count_row && count_row.cnt) || 0);
  stats.daily_wins_settled_through = yesterday;
  return true;
}

/**
 * Ensures a `user_stats` row exists and has been backfilled once from historical
 * `user_pbs`, `daily_runs`, and `matches`/`match_results` rows in D1.
 */
export async function ensure_user_stats_ready(db, user_id, now_ms = Date.now()) {
  let row = await db
    .prepare("SELECT * FROM user_stats WHERE user_id = ?")
    .bind(user_id)
    .first();
  let stats = parse_stats_row(row, user_id);
  let one_shots = [];
  let dirty = !row;

  if (stats.backfilled_at === null) {
    // 1. Backfill Time Trial PBs
    let pbs_res = await db
      .prepare(
        `SELECT track, reverse, kart, updated_at
         FROM user_pbs
         WHERE user_id = ?`
      )
      .bind(user_id)
      .all();
    let pbs = (pbs_res && pbs_res.results) || [];

    // 2. Backfill Daily runs
    let daily_res = await db
      .prepare(
        `SELECT day_key, kart, updated_at
         FROM daily_runs
         WHERE user_id = ?
         ORDER BY day_key ASC`
      )
      .bind(user_id)
      .all();
    let dailies = (daily_res && daily_res.results) || [];

    let daily_timestamps = new Set();
    let daily_days = [];
    for (let dr of dailies) {
      let day_key = String(dr.day_key);
      daily_days.push(day_key);
      daily_timestamps.add(`${dr.kart}|${dr.updated_at}`);
      let cfg = await generate_daily_challenge(day_key);
      let track = normalize_official_track(cfg && cfg.track);
      if (track) {
        add_unique(stats.tracks_finished, track);
        if (cfg.reverse) add_unique(stats.tracks_reverse, track);
      }
      let kart = normalize_official_kart(dr.kart);
      if (kart) {
        add_unique(stats.karts_used, kart);
        increment_kart_count(stats, kart, 1);
      }
    }

    stats.daily_days_played = Math.max(stats.daily_days_played, new Set(daily_days).size);
    stats.daily_best_streak = Math.max(stats.daily_best_streak, compute_best_daily_streak(daily_days));

    let non_daily_pb_count = 0;
    for (let pb of pbs) {
      let track = normalize_official_track(pb.track);
      if (track) {
        add_unique(stats.tracks_finished, track);
        if (pb.reverse) add_unique(stats.tracks_reverse, track);
      }
      let kart = normalize_official_kart(pb.kart);
      let is_propagated_daily = daily_timestamps.has(`${pb.kart}|${pb.updated_at}`);
      if (kart) {
        add_unique(stats.karts_used, kart);
        if (!is_propagated_daily) {
          increment_kart_count(stats, kart, 1);
        }
      }
      if (!is_propagated_daily) {
        non_daily_pb_count++;
      }
    }

    // 3. Backfill Multiplayer matches
    let mp_rows_res = await db
      .prepare(
        `SELECT m.match_id, m.track, m.reverse, m.played_at,
                mr.discord_user_id, mr.kart, mr.rank, mr.finish_time_ms, mr.dnf, mr.is_ai
         FROM matches m
         INNER JOIN match_results mr ON mr.match_id = m.match_id
         WHERE m.match_id IN (
           SELECT match_id FROM match_results WHERE discord_user_id = ?
         )
         ORDER BY m.played_at ASC, mr.rank ASC`
      )
      .bind(user_id)
      .all();
    let mp_rows = (mp_rows_res && mp_rows_res.results) || [];

    let matches_by_id = new Map();
    for (let r of mp_rows) {
      let m = matches_by_id.get(r.match_id);
      if (!m) {
        m = {
          match_id: r.match_id,
          track: r.track,
          reverse: Boolean(r.reverse),
          played_at: Number(r.played_at || 0),
          results: [],
        };
        matches_by_id.set(r.match_id, m);
      }
      m.results.push(r);
    }

    let ordered_matches = Array.from(matches_by_id.values()).sort((a, b) => a.played_at - b.played_at);
    let mp_finished_total = 0;
    let mp_human_races = 0;
    let mp_human_wins = 0;
    let mp_win_streak = 0;
    let mp_best_win_streak = 0;

    for (let m of ordered_matches) {
      let user_res = m.results.find((r) => String(r.discord_user_id || "") === user_id && !r.is_ai);
      if (!user_res) continue;

      let human_ids = new Set(
        m.results
          .filter((r) => !r.is_ai && r.discord_user_id)
          .map((r) => String(r.discord_user_id))
      );

      if (!user_res.dnf) {
        mp_finished_total++;
        let track = normalize_official_track(m.track);
        if (track) {
          add_unique(stats.tracks_finished, track);
          if (m.reverse) add_unique(stats.tracks_reverse, track);
        }
        let kart = normalize_official_kart(user_res.kart);
        if (kart) {
          add_unique(stats.karts_used, kart);
          increment_kart_count(stats, kart, 1);
        }

        if (human_ids.size >= 2) {
          mp_human_races++;
          if (Number(user_res.rank) === 1) {
            mp_human_wins++;
            mp_win_streak++;
            if (mp_win_streak > mp_best_win_streak) mp_best_win_streak = mp_win_streak;

            let user_time = Number(user_res.finish_time_ms || 0);
            if (user_time > 0) {
              let runner_up = m.results.find(
                (r) => r !== user_res && !r.dnf && Number(r.finish_time_ms || 0) > user_time
              );
              if (runner_up) {
                let margin = Number(runner_up.finish_time_ms) - user_time;
                if (margin > 0 && margin < PHOTO_FINISH_MAX_MARGIN_MS) {
                  one_shots.push("photo_finish");
                }
              }
            }
          }
          else {
            mp_win_streak = 0;
          }
        }
      }
      else if (human_ids.size >= 2) {
        mp_win_streak = 0;
      }
    }

    stats.mp_human_races = Math.max(stats.mp_human_races, mp_human_races);
    stats.mp_human_wins = Math.max(stats.mp_human_wins, mp_human_wins);
    stats.mp_win_streak = mp_win_streak;
    stats.mp_best_win_streak = Math.max(stats.mp_best_win_streak, mp_best_win_streak);

    let historical_races_floor = dailies.length + non_daily_pb_count + mp_finished_total;
    stats.races_finished = Math.max(stats.races_finished, historical_races_floor);
    recompute_best_kart_count(stats);

    // 4. Settle historical completed contested Daily wins
    await settle_completed_daily_wins_for_user(db, user_id, stats, now_ms);

    stats.backfilled_at = now_ms;
    dirty = true;
  }
  else {
    let settled = await settle_completed_daily_wins_for_user(db, user_id, stats, now_ms);
    if (settled) dirty = true;
  }

  if (dirty) {
    await save_user_stats(db, stats, now_ms);
    await evaluate_and_persist_achievements(db, user_id, stats, one_shots, now_ms);
  }

  return stats;
}

/**
 * Loads a complete achievements snapshot (stats + evaluated achievement entries)
 * for `/achievements` Discord embeds and `GET /api/achievements/me`.
 */
export async function get_user_achievements_snapshot(db, user_id, {now_ms = Date.now()} = {}) {
  let stats = await ensure_user_stats_ready(db, user_id, now_ms);
  let unlocked_map = await load_user_achievements_map(db, user_id);

  let total_achievements = ACHIEVEMENTS.length;
  let unlocked_count = 0;
  let total_tiers = 0;
  let unlocked_tiers = 0;

  let items = ACHIEVEMENTS.map((def) => {
    let record = unlocked_map.get(def.id) || null;
    let max_tier = Array.isArray(def.tiers) && def.tiers.length > 0 ? def.tiers.length : 1;
    let tier = record ? Math.min(record.tier, max_tier) : 0;
    let unlocked = tier > 0;
    if (unlocked) unlocked_count++;
    total_tiers += max_tier;
    unlocked_tiers += tier;

    let current_value = def.stat ? get_stat_value(stats, def.stat) : (unlocked ? 1 : 0);
    let next_target = null;
    if (Array.isArray(def.tiers) && tier < def.tiers.length) {
      next_target = def.tiers[tier];
    }
    else if (Array.isArray(def.tiers) && def.tiers.length > 0) {
      next_target = def.tiers[def.tiers.length - 1];
    }

    return {
      id: def.id,
      category: def.category,
      secret: Boolean(def.secret),
      name: def.name,
      description: def.description,
      unit: def.unit || null,
      unit_divisor: def.unit_divisor || 1,
      tiers: def.tiers || null,
      tier_labels: def.tier_labels || null,
      one_shot: Boolean(def.one_shot),
      tier,
      max_tier,
      unlocked,
      unlocked_at: record ? record.unlocked_at : null,
      current_value,
      next_target,
    };
  });

  // Determine favorite kart from kart_counts
  let favorite_kart = null;
  let favorite_kart_count = 0;
  for (let [k, count] of Object.entries(stats.kart_counts || {})) {
    let n = Number(count) || 0;
    if (n > favorite_kart_count) {
      favorite_kart = k;
      favorite_kart_count = n;
    }
  }

  let recent_unlocks = items
    .filter((i) => i.unlocked && i.unlocked_at)
    .sort((a, b) => b.unlocked_at - a.unlocked_at)
    .slice(0, 4);

  return {
    user_id: String(user_id),
    stats,
    favorite_kart,
    favorite_kart_count,
    unlocked_count,
    total_achievements,
    unlocked_tiers,
    total_tiers,
    items,
    recent_unlocks,
  };
}
