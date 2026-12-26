// Pure achievement stat helpers, streak/tier calculations, and race report validation.

import { DAILY_TIMEZONE, shift_day_key } from "../daily/schedule.mjs";
import { KART_NAMES, get_track } from "../../lib/tracks.mjs";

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

export function safe_json_parse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    let parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : fallback;
  }
  catch {
    return fallback;
  }
}

export function normalize_official_track(track_id) {
  if (typeof track_id !== "string") return null;
  let lower = track_id.trim().toLowerCase();
  return get_track(lower) ? lower : null;
}

export function normalize_official_kart(kart_id) {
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

export function parse_stats_row(row, user_id) {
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

export function add_unique(list, item) {
  if (!item) return list;
  if (!list.includes(item)) {
    list.push(item);
    list.sort();
  }
  return list;
}

export function increment_kart_count(stats, kart_id, delta = 1) {
  if (!kart_id || delta <= 0) return;
  let next = (Number(stats.kart_counts[kart_id]) || 0) + delta;
  stats.kart_counts[kart_id] = next;
  if (next > stats.best_kart_count) {
    stats.best_kart_count = next;
  }
}

export function recompute_best_kart_count(stats) {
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
