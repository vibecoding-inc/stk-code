// SuperTuxKart Discord Activity custom cross-device achievements engine (Cloudflare Workers + D1).
//
// Tracks lifetime stats and achievements per Discord user_id across devices,
// backfills historical Time Trial / Daily / Multiplayer data from D1 on first
// access, settles completed contested Daily #1 wins (>= 3 players), and handles:
//   POST /api/achievements/report -> silent client race telemetry ingestion (JWT-authenticated)
//   GET  /api/achievements/me     -> caller's current stats & achievements snapshot

import {
  DAILY_TIMEZONE,
  generate_daily_challenge,
  get_vienna_day_key,
  shift_day_key,
} from "./daily.mjs";
import {
  STANDARD_TRACKS,
  KART_NAMES,
  get_track,
} from "./tracks.mjs";
import { verify_jwt } from "./jwt.mjs";

export const OFFICIAL_TRACK_COUNT = STANDARD_TRACKS.length; // 21
export const OFFICIAL_KART_COUNT = Object.keys(KART_NAMES).length; // 18
export const DAILY_CHAMPION_MIN_PLAYERS = 3;
export const PHOTO_FINISH_MAX_MARGIN_MS = 150;
export const METRONOME_MAX_LAP_DIFF_MS = 250;
export const ONE_MORE_TRY_DAILY_PB_TARGET = 5;

export const ACHIEVEMENT_VIEWS = [
  "overview",
  "driving",
  "explorer",
  "timetrials",
  "multiplayer",
  "secret",
];

// Sanity clamps for client-submitted single-race reports so bad/corrupt payloads
// cannot inflate lifetime counters.
const MAX_REPORT_DISTANCE_M = 150_000; // 150 km max in one race
const MAX_REPORT_RACE_TIME_MS = 3_600_000; // 1 hour
const MAX_REPORT_RED_SKIDS = 300;
const MAX_REPORT_NITRO_USED = 500;
const MAX_REPORT_ITEM_HITS = 100;
const MAX_REPORT_POWERUPS = 150;
const MAX_REPORT_BANANAS = 100;
const MAX_REPORT_RESCUES = 100;
const MAX_REPORT_LAPS = 99;

const VIENNA_HOUR_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: DAILY_TIMEZONE,
  hour: "2-digit",
  hourCycle: "h23",
});

export function get_vienna_hour(now_ms = Date.now()) {
  let raw = VIENNA_HOUR_FMT.format(new Date(now_ms));
  let h = Number.parseInt(raw, 10);
  return Number.isFinite(h) ? h % 24 : 0;
}

export const ACHIEVEMENTS = [
  // --- Driving: Distance, Endurance & Skill (8) ---
  {
    id: "odometer",
    category: "driving",
    name: "Odometer",
    description: "Drive cumulative distance across finished races.",
    stat: "distance_m",
    unit: "km",
    unit_divisor: 1000,
    tiers: [25_000, 100_000, 500_000, 2_500_000],
    tier_labels: ["25 km", "100 km", "500 km", "2,500 km"],
  },
  {
    id: "checkered_flag",
    category: "driving",
    name: "Checkered Flag",
    description: "Finish races across any mode.",
    stat: "races_finished",
    unit: "races",
    tiers: [10, 50, 250, 1000],
  },
  {
    id: "endurance_run",
    category: "driving",
    name: "Endurance Run",
    description: "Finish a single race with at least 10 laps (or 3x the track's default laps).",
    one_shot: true,
  },
  {
    id: "red_spark_specialist",
    category: "driving",
    name: "Red-Spark Specialist",
    description: "Trigger max-charge red drift boosts.",
    stat: "red_skids_total",
    unit: "boosts",
    tiers: [50, 250, 1000],
  },
  {
    id: "nitro_burner",
    category: "driving",
    name: "Nitro Burner",
    description: "Burn cumulative nitro energy while racing.",
    stat: "nitro_used",
    unit: "nitro",
    tiers: [500, 2500, 10000],
  },
  {
    id: "metronome",
    category: "driving",
    name: "Metronome",
    description: "In a 3+ lap race, clock two consecutive laps within 0.25s of each other.",
    one_shot: true,
  },
  {
    id: "photo_finish",
    category: "driving",
    name: "Photo Finish",
    description: "Beat a rival ghost or win a human multiplayer race by less than 0.15s.",
    one_shot: true,
  },
  {
    id: "one_more_try",
    category: "driving",
    name: "One More Try",
    description: "Improve your Personal Best on the same track or Daily 5 times in one day.",
    one_shot: true,
  },

  // --- Explorer: Tracks & Karts (4) ---
  {
    id: "world_tour",
    category: "explorer",
    name: "World Tour",
    description: "Finish races on distinct official tracks.",
    stat: "tracks_finished_count",
    unit: "tracks",
    tiers: [7, 14, OFFICIAL_TRACK_COUNT],
  },
  {
    id: "mirror_master",
    category: "explorer",
    name: "Mirror Master",
    description: "Finish races on distinct official tracks in Reverse.",
    stat: "tracks_reverse_count",
    unit: "tracks",
    tiers: [5, 12, OFFICIAL_TRACK_COUNT],
  },
  {
    id: "garage_collector",
    category: "explorer",
    name: "Garage Collector",
    description: "Finish races using distinct official karts.",
    stat: "karts_used_count",
    unit: "karts",
    tiers: [6, 12, OFFICIAL_KART_COUNT],
  },
  {
    id: "signature_ride",
    category: "explorer",
    name: "Signature Ride",
    description: "Finish races using the same kart.",
    stat: "best_kart_count",
    unit: "races",
    tiers: [25, 100],
  },

  // --- Time Trials & Daily Challenges (5) ---
  {
    id: "daily_habit",
    category: "timetrials",
    name: "Daily Habit",
    description: "Play the Daily Challenge on consecutive days.",
    stat: "daily_best_streak",
    unit: "days",
    tiers: [3, 7, 14, 30],
  },
  {
    id: "daily_regular",
    category: "timetrials",
    name: "Daily Regular",
    description: "Complete distinct Daily Challenges.",
    stat: "daily_days_played",
    unit: "days",
    tiers: [7, 30, 100],
  },
  {
    id: "daily_champion",
    category: "timetrials",
    name: "Daily Champion",
    description: "Finish #1 on a completed Daily Challenge with at least 3 players.",
    stat: "daily_contested_wins",
    unit: "wins",
    tiers: [1, 5, 20],
  },
  {
    id: "dethroner",
    category: "timetrials",
    name: "Dethroner",
    description: "Beat an existing #1 Time Trial or Daily record held by another player.",
    stat: "dethrones_total",
    unit: "records",
    tiers: [1, 10, 30],
  },
  {
    id: "pb_chaser",
    category: "timetrials",
    name: "PB Chaser",
    description: "Improve an already-set Personal Best.",
    stat: "pb_improvements",
    unit: "PBs",
    tiers: [10, 50, 200],
  },

  // --- Multiplayer & Combat (5) ---
  {
    id: "lobby_regular",
    category: "multiplayer",
    name: "Lobby Regular",
    description: "Finish multiplayer races with at least 1 other human player.",
    stat: "mp_human_races",
    unit: "races",
    tiers: [5, 25, 100],
  },
  {
    id: "human_victor",
    category: "multiplayer",
    name: "Human Victor",
    description: "Win multiplayer races against at least 1 other human player.",
    stat: "mp_human_wins",
    unit: "wins",
    tiers: [1, 10, 50],
  },
  {
    id: "hot_streak",
    category: "multiplayer",
    name: "Hot Streak",
    description: "Win 3 human multiplayer races in a row.",
    stat: "mp_best_win_streak",
    unit: "wins",
    tiers: [3],
    one_shot: true,
  },
  {
    id: "last_lap_hero",
    category: "multiplayer",
    name: "Last-Lap Hero",
    description: "Win a human multiplayer race after entering the final lap outside 1st place.",
    one_shot: true,
  },
  {
    id: "sharpshooter",
    category: "multiplayer",
    name: "Sharpshooter",
    description: "Hit opponents with bowling balls, cakes, or the swatter.",
    stat: "item_hits_total",
    unit: "hits",
    tiers: [25, 150, 500],
  },

  // --- Secret Badges (5) ---
  {
    id: "pacifist",
    category: "secret",
    secret: true,
    name: "Pacifist",
    description: "Win a race with powerups enabled (vs humans or 3+ AIs) without using a single powerup.",
    one_shot: true,
  },
  {
    id: "never_give_up",
    category: "secret",
    secret: true,
    name: "Never Give Up",
    description: "Get rescued 5+ times in a single race and still cross the finish line.",
    one_shot: true,
  },
  {
    id: "banana_magnet",
    category: "secret",
    secret: true,
    name: "Banana Magnet",
    description: "Hit 5+ bananas in a single race.",
    one_shot: true,
  },
  {
    id: "night_owl",
    category: "secret",
    secret: true,
    name: "Night Owl",
    description: "Finish a race between 02:00 and 05:00 (Europe/Vienna).",
    one_shot: true,
  },
  {
    id: "arch_enemy",
    category: "secret",
    secret: true,
    name: "Arch Enemy",
    description: "Hit the same opponent 5+ times in a single multiplayer race.",
    one_shot: true,
  },
];

export const ACHIEVEMENT_BY_ID = new Map(ACHIEVEMENTS.map((a) => [a.id, a]));

function json_response(body, status = 200, extra_headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extra_headers,
    },
  });
}

function safe_json_parse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    let parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  }
  catch {
    return fallback;
  }
}

function normalize_official_track(track_id) {
  if (typeof track_id !== "string") return null;
  let lower = track_id.trim().toLowerCase();
  return get_track(lower) ? lower : null;
}

function normalize_official_kart(kart_id) {
  if (typeof kart_id !== "string") return null;
  let lower = kart_id.trim().toLowerCase();
  return Object.hasOwn(KART_NAMES, lower) ? lower : null;
}

function clamp_int(value, min, max, fallback = 0) {
  let num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  let rounded = Math.round(num);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function clamp_float(value, min, max, fallback = 0) {
  let num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  if (num < min) return min;
  if (num > max) return max;
  return num;
}

export function create_empty_stats(user_id) {
  return {
    user_id: String(user_id),
    races_finished: 0,
    distance_m: 0,
    total_race_time_ms: 0,
    red_skids_total: 0,
    nitro_used: 0,
    item_hits_total: 0,
    pb_improvements: 0,
    dethrones_total: 0,
    mp_human_races: 0,
    mp_human_wins: 0,
    mp_win_streak: 0,
    mp_best_win_streak: 0,
    daily_days_played: 0,
    daily_best_streak: 0,
    daily_contested_wins: 0,
    tracks_finished: [],
    tracks_reverse: [],
    karts_used: [],
    kart_counts: {},
    best_kart_count: 0,
    pb_day_key: null,
    pb_day_counts: {},
    last_report_id: null,
    daily_wins_settled_through: null,
    backfilled_at: null,
    updated_at: 0,
  };
}

function parse_stats_row(row, user_id) {
  if (!row) return create_empty_stats(user_id);
  let tracks_finished = Array.isArray(safe_json_parse(row.tracks_finished_json, []))
    ? safe_json_parse(row.tracks_finished_json, [])
    : [];
  let tracks_reverse = Array.isArray(safe_json_parse(row.tracks_reverse_json, []))
    ? safe_json_parse(row.tracks_reverse_json, [])
    : [];
  let karts_used = Array.isArray(safe_json_parse(row.karts_used_json, []))
    ? safe_json_parse(row.karts_used_json, [])
    : [];
  let kart_counts = safe_json_parse(row.kart_counts_json, {});
  if (Array.isArray(kart_counts)) kart_counts = {};
  let pb_day_counts = safe_json_parse(row.pb_day_counts_json, {});
  if (Array.isArray(pb_day_counts)) pb_day_counts = {};

  return {
    user_id: String(row.user_id || user_id),
    races_finished: Number(row.races_finished || 0),
    distance_m: Number(row.distance_m || 0),
    total_race_time_ms: Number(row.total_race_time_ms || 0),
    red_skids_total: Number(row.red_skids_total || 0),
    nitro_used: Number(row.nitro_used || 0),
    item_hits_total: Number(row.item_hits_total || 0),
    pb_improvements: Number(row.pb_improvements || 0),
    dethrones_total: Number(row.dethrones_total || 0),
    mp_human_races: Number(row.mp_human_races || 0),
    mp_human_wins: Number(row.mp_human_wins || 0),
    mp_win_streak: Number(row.mp_win_streak || 0),
    mp_best_win_streak: Number(row.mp_best_win_streak || 0),
    daily_days_played: Number(row.daily_days_played || 0),
    daily_best_streak: Number(row.daily_best_streak || 0),
    daily_contested_wins: Number(row.daily_contested_wins || 0),
    tracks_finished,
    tracks_reverse,
    karts_used,
    kart_counts,
    best_kart_count: Number(row.best_kart_count || 0),
    pb_day_key: row.pb_day_key || null,
    pb_day_counts,
    last_report_id: row.last_report_id || null,
    daily_wins_settled_through: row.daily_wins_settled_through || null,
    backfilled_at: row.backfilled_at === null || row.backfilled_at === undefined ? null : Number(row.backfilled_at),
    updated_at: Number(row.updated_at || 0),
  };
}

function add_unique(list, item) {
  if (!item) return list;
  if (!list.includes(item)) {
    list.push(item);
    list.sort();
  }
  return list;
}

function increment_kart_count(stats, kart_id, delta = 1) {
  if (!kart_id || delta <= 0) return;
  let next = (Number(stats.kart_counts[kart_id]) || 0) + delta;
  stats.kart_counts[kart_id] = next;
  if (next > stats.best_kart_count) {
    stats.best_kart_count = next;
  }
}

function recompute_best_kart_count(stats) {
  let best = 0;
  for (let count of Object.values(stats.kart_counts || {})) {
    let n = Number(count) || 0;
    if (n > best) best = n;
  }
  stats.best_kart_count = best;
}

export function compute_best_daily_streak(day_keys) {
  if (!Array.isArray(day_keys) || day_keys.length === 0) return 0;
  let unique = Array.from(new Set(day_keys.filter((d) => typeof d === "string" && d.length === 10))).sort();
  if (unique.length === 0) return 0;
  let best = 1;
  let run = 1;
  for (let i = 1; i < unique.length; i++) {
    if (shift_day_key(unique[i - 1], 1) === unique[i]) {
      run++;
      if (run > best) best = run;
    }
    else {
      run = 1;
    }
  }
  return best;
}

export function get_stat_value(stats, stat_name) {
  switch (stat_name) {
    case "tracks_finished_count":
      return Array.isArray(stats.tracks_finished) ? stats.tracks_finished.length : 0;
    case "tracks_reverse_count":
      return Array.isArray(stats.tracks_reverse) ? stats.tracks_reverse.length : 0;
    case "karts_used_count":
      return Array.isArray(stats.karts_used) ? stats.karts_used.length : 0;
    case "nitro_used":
      return Math.floor(Number(stats.nitro_used || 0));
    default:
      return Number(stats[stat_name] || 0);
  }
}

export function compute_achieved_tier(def, stats) {
  if (!def || !Array.isArray(def.tiers) || def.tiers.length === 0) return 0;
  let val = get_stat_value(stats, def.stat);
  let tier = 0;
  for (let i = 0; i < def.tiers.length; i++) {
    if (val >= def.tiers[i]) {
      tier = i + 1;
    }
  }
  return tier;
}

async function save_user_stats(db, stats, now_ms) {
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

async function load_user_achievements_map(db, user_id) {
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
 * Records a completed Time Trial or Daily submission (called from `time-trials.mjs`).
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
 * Records a completed multiplayer match for all human participants (called from `matches.mjs`).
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

  await db
    .prepare(
      `INSERT OR IGNORE INTO user_daily_wins (
         user_id, day_key, scope_type, scope_id, participants, awarded_at
       ) VALUES (?, ?, ?, ?, ?, ?)`
    )
    .bind(String(user_id), String(day_key), String(scope_type), String(scope_id), Number(participants), now_ms)
    .run();

  let stats = await ensure_user_stats_ready(db, String(user_id), now_ms);
  let count_row = await db
    .prepare("SELECT COUNT(*) AS cnt FROM user_daily_wins WHERE user_id = ?")
    .bind(String(user_id))
    .first();
  stats.daily_contested_wins = Number((count_row && count_row.cnt) || 0);
  await save_user_stats(db, stats, now_ms);
  let {newly_unlocked} = await evaluate_and_persist_achievements(db, String(user_id), stats, [], now_ms);
  return {awarded: true, newly_unlocked};
}

/**
 * Validates and clamps a client-submitted end-of-race telemetry report.
 */
export function validate_race_report(body) {
  if (!body || typeof body !== "object") {
    return {error: "Request body must be a JSON object."};
  }

  let track = typeof body.track === "string" ? body.track.trim().toLowerCase().slice(0, 64) : "";
  if (!track || !/^[a-z0-9_-]+$/.test(track)) {
    return {error: "Missing or invalid track."};
  }

  let kart = typeof body.kart === "string" ? body.kart.trim().toLowerCase().slice(0, 64) : "";
  let report_id = typeof body.report_id === "string" && body.report_id.trim()
    ? body.report_id.trim().slice(0, 64)
    : null;

  let laps = clamp_int(body.laps, 0, MAX_REPORT_LAPS, 0);
  let default_laps = clamp_int(body.default_laps, 0, MAX_REPORT_LAPS, 0);
  let distance_m = clamp_int(body.distance_m, 0, MAX_REPORT_DISTANCE_M, 0);
  let race_time_ms = clamp_int(body.race_time_ms, 0, MAX_REPORT_RACE_TIME_MS, 0);
  let red_skids = clamp_int(body.red_skids, 0, MAX_REPORT_RED_SKIDS, 0);
  let nitro_used = clamp_float(body.nitro_used, 0, MAX_REPORT_NITRO_USED, 0);
  let item_hits = clamp_int(body.item_hits, 0, MAX_REPORT_ITEM_HITS, 0);
  let max_hits_same_kart = clamp_int(body.max_hits_same_kart, 0, MAX_REPORT_ITEM_HITS, 0);
  let powerups_used = clamp_int(body.powerups_used, 0, MAX_REPORT_POWERUPS, 0);
  let bananas_hit = clamp_int(body.bananas_hit, 0, MAX_REPORT_BANANAS, 0);
  let rescues = clamp_int(body.rescues, 0, MAX_REPORT_RESCUES, 0);
  let human_opponents = clamp_int(body.human_opponents, 0, 32, 0);
  let ai_opponents = clamp_int(body.ai_opponents, 0, 32, 0);
  let rival_ghost_count = clamp_int(body.rival_ghost_count, 0, 32, 0);
  let rank = clamp_int(body.rank, 0, 64, 0);
  let entered_final_lap_position = clamp_int(body.entered_final_lap_position, 0, 64, 0);

  let min_consecutive_lap_diff_ms = null;
  if (body.min_consecutive_lap_diff_ms !== null && body.min_consecutive_lap_diff_ms !== undefined) {
    let parsed = Number(body.min_consecutive_lap_diff_ms);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_REPORT_RACE_TIME_MS) {
      min_consecutive_lap_diff_ms = Math.round(parsed);
    }
  }

  let win_margin_ms = null;
  if (body.win_margin_ms !== null && body.win_margin_ms !== undefined) {
    let parsed = Number(body.win_margin_ms);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= MAX_REPORT_RACE_TIME_MS) {
      win_margin_ms = Math.round(parsed);
    }
  }

  return {
    report: {
      report_id,
      track,
      kart,
      reverse: Boolean(body.reverse),
      laps,
      default_laps,
      distance_m,
      race_time_ms,
      red_skids,
      nitro_used,
      item_hits,
      max_hits_same_kart,
      powerups_used,
      bananas_hit,
      rescues,
      human_opponents,
      ai_opponents,
      rival_ghost_count,
      rank,
      entered_final_lap_position,
      min_consecutive_lap_diff_ms,
      win_margin_ms,
      powerups_enabled: Boolean(body.powerups_enabled),
      is_network_world: Boolean(body.is_network_world),
    },
  };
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

/**
 * Worker HTTP handler for `/api/achievements/*` routes.
 */
function extract_bearer(request) {
  let header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  let token = header.slice("Bearer ".length).trim();
  return token || null;
}

async function authenticate_session_local(request, env) {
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

async function upsert_user_local(db, {user_id, username, display_name, avatar = null}, now = Date.now()) {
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

export async function handleAchievements({request, env, now_ms = Date.now()}) {
  if (!env || !env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }

  let auth = await authenticate_session_local(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let url = new URL(request.url);

  if (url.pathname === "/api/achievements/report") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {status: 405});
    }
    let body;
    try {
      body = await request.json();
    }
    catch {
      return json_response({error: "Invalid JSON body."}, 400);
    }

    let validated = validate_race_report(body);
    if (validated.error) {
      return json_response({error: validated.error}, 400);
    }

    await upsert_user_local(
      env.TIME_TRIALS_DB,
      {
        user_id: claims.sub,
        username: claims.username,
        display_name: claims.display_name,
        avatar: claims.avatar || null,
      },
      now_ms
    );

    let result = await record_race_report(env.TIME_TRIALS_DB, {
      user_id: claims.sub,
      report: validated.report,
      now_ms,
    });

    // Silent server-side collection for now: return ok status without prompting
    // client-side notifications yet.
    return json_response({
      ok: true,
      deduplicated: result.deduplicated,
      newly_unlocked_count: result.newly_unlocked.length,
    });
  }

  if (url.pathname === "/api/achievements/me") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    await upsert_user_local(
      env.TIME_TRIALS_DB,
      {
        user_id: claims.sub,
        username: claims.username,
        display_name: claims.display_name,
        avatar: claims.avatar || null,
      },
      now_ms
    );

    let snapshot = await get_user_achievements_snapshot(env.TIME_TRIALS_DB, claims.sub, {now_ms});
    return json_response(snapshot);
  }

  return json_response({error: "Not Found"}, 404);
}
