// Deterministic Global Daily Time Trial generator & Europe/Vienna date helpers.
//
// Every Discord server and DM shares the same global Daily Challenge for a given
// Europe/Vienna calendar date (`YYYY-MM-DD`), rolling over at 00:00:00 Vienna time.

import { STANDARD_TRACKS, format_kart_name } from "../../lib/tracks.mjs";

export const DAILY_TIMEZONE = "Europe/Vienna";
export const DAILY_EPOCH = "2026-12-01";
export const DAILY_LAPS = 2;

export const KART_CLASSES = ["light", "medium", "heavy"];

// Canonical official STK kart roster matching data/official_karts.xml.
export const OFFICIAL_KARTS = [
  {id: "adiumy", kart_class: "medium"},
  {id: "amanda", kart_class: "heavy"},
  {id: "beastie", kart_class: "heavy"},
  {id: "emule", kart_class: "medium"},
  {id: "gavroche", kart_class: "medium"},
  {id: "gnu", kart_class: "medium"},
  {id: "hexley", kart_class: "light"},
  {id: "kiki", kart_class: "light"},
  {id: "konqi", kart_class: "medium"},
  {id: "nolok", kart_class: "medium"},
  {id: "pidgin", kart_class: "heavy"},
  {id: "puffy", kart_class: "heavy"},
  {id: "sara_the_racer", kart_class: "light"},
  {id: "sara_the_wizard", kart_class: "medium"},
  {id: "suzanne", kart_class: "medium"},
  {id: "tux", kart_class: "medium"},
  {id: "wilber", kart_class: "light"},
  {id: "xue", kart_class: "medium"},
];

const VIENNA_DATE_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: DAILY_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const VIENNA_PARTS_FMT = new Intl.DateTimeFormat("en-GB", {
  timeZone: DAILY_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

const DAY_MS = 24 * 60 * 60 * 1000;
const SEED_PREFIX = "stk-daily-v1:";

/**
 * Returns true if `challenge` represents a global Daily Time Trial challenge.
 */
export function is_daily_challenge(challenge) {
  return Boolean(
    challenge &&
    challenge.challenge_type === "daily" &&
    typeof challenge.day_key === "string" &&
    challenge.day_key.length > 0
  );
}

/**
 * Returns true if `value` is a valid ISO calendar date `YYYY-MM-DD`.
 */
export function is_valid_day_key(value) {
  if (typeof value !== "string") return false;
  let m = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return false;
  let y = Number(m[1]);
  let mo = Number(m[2]);
  let d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return false;
  let dt = new Date(Date.UTC(y, mo - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === mo - 1 &&
    dt.getUTCDate() === d
  );
}

/**
 * Returns the `YYYY-MM-DD` calendar date in `Europe/Vienna` for `now_ms`.
 */
export function get_vienna_day_key(now_ms = Date.now()) {
  return VIENNA_DATE_FMT.format(new Date(now_ms));
}

/**
 * Shifts a `YYYY-MM-DD` calendar date by `delta_days` (DST-independent).
 */
export function shift_day_key(day_key, delta_days) {
  let [y, m, d] = day_key.split("-").map(Number);
  let dt = new Date(Date.UTC(y, m - 1, d + delta_days));
  let yy = dt.getUTCFullYear();
  let mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  let dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

function vienna_wall_clock_as_utc_ms(utc_ms) {
  let parts = VIENNA_PARTS_FMT.formatToParts(new Date(utc_ms));
  let map = {};
  for (let p of parts) {
    if (p.type !== "literal") map[p.type] = Number(p.value);
  }
  return Date.UTC(
    map.year,
    map.month - 1,
    map.day,
    map.hour,
    map.minute,
    map.second
  );
}

/**
 * Returns the exact UTC epoch milliseconds for `00:00:00 Europe/Vienna` on `day_key`.
 * Handles CET (UTC+1), CEST (UTC+2), and spring/fall DST transition dates accurately.
 */
export function vienna_midnight_utc_ms(day_key) {
  if (!is_valid_day_key(day_key)) {
    throw new Error(`Invalid day_key: ${day_key}`);
  }
  let [y, m, d] = day_key.split("-").map(Number);
  let target_wall_utc = Date.UTC(y, m - 1, d, 0, 0, 0);

  // Two-pass fixed-point adjustment handles CET/CEST offsets cleanly.
  let guess = target_wall_utc;
  for (let i = 0; i < 2; i++) {
    let observed_wall = vienna_wall_clock_as_utc_ms(guess);
    let diff = observed_wall - target_wall_utc;
    if (diff === 0) break;
    guess -= diff;
  }
  return guess;
}

/**
 * Returns `[starts_at_ms, expires_at_ms)` UTC window for `day_key` in Europe/Vienna.
 */
export function get_daily_window_ms(day_key) {
  let starts_at_ms = vienna_midnight_utc_ms(day_key);
  let expires_at_ms = vienna_midnight_utc_ms(shift_day_key(day_key, 1));
  return {starts_at_ms, expires_at_ms};
}

/**
 * Returns the 1-based Daily challenge number relative to DAILY_EPOCH.
 * (`DAILY_EPOCH` itself is Daily #1.)
 */
export function get_daily_number(day_key, epoch = DAILY_EPOCH) {
  let [y1, m1, d1] = epoch.split("-").map(Number);
  let [y2, m2, d2] = day_key.split("-").map(Number);
  let diff_days = Math.round(
    (Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / DAY_MS
  );
  return diff_days + 1;
}

/**
 * Resolves a user-supplied `/daily [day]` option value (`today`, `yesterday`,
 * `YYYY-MM-DD`, or empty) against the current Vienna date.
 * Rejects malformed or future dates.
 */
export function resolve_day_input(raw_input, now_ms = Date.now()) {
  let today = get_vienna_day_key(now_ms);
  let normalized = String(raw_input || "").trim().toLowerCase();

  if (!normalized || normalized === "today") {
    return {day_key: today, is_today: true, error: null};
  }
  if (normalized === "yesterday") {
    return {day_key: shift_day_key(today, -1), is_today: false, error: null};
  }
  if (!is_valid_day_key(normalized)) {
    return {
      day_key: null,
      is_today: false,
      error: "Invalid day. Use `today`, `yesterday`, or `YYYY-MM-DD`.",
    };
  }
  if (normalized > today) {
    return {
      day_key: null,
      is_today: false,
      error: `Daily challenge for \`${normalized}\` is not available yet! Today is \`${today}\` (Europe/Vienna).`,
    };
  }
  return {
    day_key: normalized,
    is_today: normalized === today,
    error: null,
  };
}

/**
 * Formats a concise human-readable label for a Daily kart rule.
 */
export function format_kart_rule_label(kart_rule_type, kart_rule_value) {
  if (kart_rule_type === "class") {
    let raw = String(kart_rule_value || "").trim().toLowerCase();
    if (raw === "light") return "Light Class";
    if (raw === "medium") return "Medium Class";
    if (raw === "heavy") return "Heavy Class";
    return "Restricted Class";
  }
  if (kart_rule_type === "kart" && kart_rule_value) {
    return `${format_kart_name(kart_rule_value)} Only`;
  }
  return "Any Kart";
}

/**
 * Deterministically generates the global Daily Challenge configuration for `day_key`.
 *
 * Weights:
 *   - Track:      Uniform across all 21 STANDARD_TRACKS (repeats allowed)
 *   - Laps:       Fixed 2
 *   - Direction:  70% Normal / 30% Reverse
 *   - Difficulty: 5% Novice / 20% Intermediate / 55% Expert / 20% SuperTux
 *   - Kart rule:  30% Free Choice / 60% Weight Class (20% each) / 10% Fixed Single Kart
 */
export async function generate_daily_challenge(day_key) {
  if (!is_valid_day_key(day_key)) {
    throw new Error(`Invalid day_key: ${day_key}`);
  }

  let digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${SEED_PREFIX}${day_key}`)
  );
  let view = new DataView(digest);

  // Extract 5 independent uniform draws in [0, 1) from 32-bit slices of SHA-256.
  const U32_SCALE = 0x100000000;
  let r_track = view.getUint32(0, false) / U32_SCALE;
  let r_reverse = view.getUint32(4, false) / U32_SCALE;
  let r_diff = view.getUint32(8, false) / U32_SCALE;
  let r_kart_bucket = view.getUint32(12, false) / U32_SCALE;
  let r_kart_pick = view.getUint32(16, false) / U32_SCALE;

  // Before 2026-12-12, STANDARD_TRACKS erroneously included removed addon track
  // "green_valley" at index 7 (never rolled in 2026-12-01..2026-12-11). Preserve
  // historical daily track picks so past `/daily` lookups and replays still match
  // recorded runs (e.g. 2026-12-10 on olivermath).
  let track;
  if (day_key >= DAILY_EPOCH && day_key < "2026-12-12") {
    let legacy_idx = Math.floor(r_track * (STANDARD_TRACKS.length + 1));
    track = STANDARD_TRACKS[legacy_idx > 7 ? legacy_idx - 1 : legacy_idx];
  }
  else {
    track = STANDARD_TRACKS[Math.floor(r_track * STANDARD_TRACKS.length)];
  }
  let reverse = r_reverse >= 0.70;

  let difficulty;
  if (r_diff < 0.05) difficulty = 0;       // Novice (5%)
  else if (r_diff < 0.25) difficulty = 1;  // Intermediate (20%)
  else if (r_diff < 0.80) difficulty = 2;  // Expert (55%)
  else difficulty = 3;                     // SuperTux (20%)

  let kart_rule_type = "any";
  let kart_rule_value = null;
  if (r_kart_bucket < 0.30) {
    kart_rule_type = "any";
    kart_rule_value = null;
  }
  else if (r_kart_bucket < 0.50) {
    kart_rule_type = "class";
    kart_rule_value = "light";
  }
  else if (r_kart_bucket < 0.70) {
    kart_rule_type = "class";
    kart_rule_value = "medium";
  }
  else if (r_kart_bucket < 0.90) {
    kart_rule_type = "class";
    kart_rule_value = "heavy";
  }
  else {
    kart_rule_type = "kart";
    kart_rule_value = OFFICIAL_KARTS[Math.floor(r_kart_pick * OFFICIAL_KARTS.length)].id;
  }

  let {starts_at_ms, expires_at_ms} = get_daily_window_ms(day_key);
  let daily_number = get_daily_number(day_key);

  return {
    day_key,
    daily_number,
    track: track.id,
    track_name: track.name,
    difficulty,
    laps: DAILY_LAPS,
    reverse,
    kart_rule_type,
    kart_rule_value,
    kart_rule_label: format_kart_rule_label(kart_rule_type, kart_rule_value),
    starts_at_ms,
    expires_at_ms,
  };
}
