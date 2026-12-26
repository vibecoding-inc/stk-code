import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DAILY_EPOCH,
  DAILY_LAPS,
  OFFICIAL_KARTS,
  is_valid_day_key,
  get_vienna_day_key,
  shift_day_key,
  vienna_midnight_utc_ms,
  get_daily_window_ms,
  get_daily_number,
  resolve_day_input,
  format_kart_rule_label,
  generate_daily_challenge,
} from "../../worker/domains/daily/schedule.mjs";
import {
  KART_NAMES,
  STANDARD_TRACKS,
  format_kart_name,
  format_track_name,
} from "../../worker/lib/tracks.mjs";
import {
  KART_NAMES as PODIUM_KART_NAMES,
  TRACK_NAMES as PODIUM_TRACK_NAMES,
  formatKartLabel,
  formatTrackLabel,
} from "../../podium-renderer/src/names.mjs";

test("is_valid_day_key accepts valid calendar dates and rejects malformed/impossible ones", () => {
  assert.equal(is_valid_day_key("2026-12-01"), true);
  assert.equal(is_valid_day_key("2028-02-29"), true); // leap year
  assert.equal(is_valid_day_key("2026-02-29"), false); // non-leap year
  assert.equal(is_valid_day_key("2026-04-31"), false);
  assert.equal(is_valid_day_key("2026-13-01"), false);
  assert.equal(is_valid_day_key("today"), false);
  assert.equal(is_valid_day_key("2026-1-1"), false);
});

test("Europe/Vienna midnight and rollover handle CET, CEST, and DST transitions accurately", () => {
  // Winter (CET = UTC+1): 2026-12-01 00:00 Vienna == 2026-11-30T23:00:00Z
  assert.equal(vienna_midnight_utc_ms("2026-12-01"), Date.UTC(2026, 10, 30, 23, 0, 0));
  assert.equal(get_vienna_day_key(Date.UTC(2026, 10, 30, 22, 59, 59)), "2026-11-30");
  assert.equal(get_vienna_day_key(Date.UTC(2026, 10, 30, 23, 0, 0)), "2026-12-01");

  // Summer (CEST = UTC+2): 2026-07-15 00:00 Vienna == 2026-07-14T22:00:00Z
  assert.equal(vienna_midnight_utc_ms("2026-07-15"), Date.UTC(2026, 6, 14, 22, 0, 0));
  assert.equal(get_vienna_day_key(Date.UTC(2026, 6, 14, 21, 59, 59)), "2026-07-14");
  assert.equal(get_vienna_day_key(Date.UTC(2026, 6, 14, 22, 0, 0)), "2026-07-15");

  // Spring forward (2026-03-29): 23-hour day in Vienna
  let spring = get_daily_window_ms("2026-03-29");
  assert.equal(spring.starts_at_ms, Date.UTC(2026, 2, 28, 23, 0, 0));
  assert.equal(spring.expires_at_ms, Date.UTC(2026, 2, 29, 22, 0, 0));
  assert.equal(spring.expires_at_ms - spring.starts_at_ms, 23 * 3600 * 1000);

  // Fall back (2026-10-25): 25-hour day in Vienna
  let fall = get_daily_window_ms("2026-10-25");
  assert.equal(fall.starts_at_ms, Date.UTC(2026, 9, 24, 22, 0, 0));
  assert.equal(fall.expires_at_ms, Date.UTC(2026, 9, 25, 23, 0, 0));
  assert.equal(fall.expires_at_ms - fall.starts_at_ms, 25 * 3600 * 1000);
});

test("shift_day_key and get_daily_number handle month/year boundaries", () => {
  assert.equal(shift_day_key("2026-12-31", 1), "2027-01-01");
  assert.equal(shift_day_key("2026-03-01", -1), "2026-02-28");
  assert.equal(get_daily_number(DAILY_EPOCH), 1);
  assert.equal(get_daily_number(shift_day_key(DAILY_EPOCH, 1)), 2);
  assert.equal(get_daily_number(shift_day_key(DAILY_EPOCH, 41)), 42);
});

test("resolve_day_input handles today, yesterday, explicit past dates, and rejects future dates", () => {
  let now_ms = Date.UTC(2026, 11, 5, 12, 0, 0); // 2026-12-05 13:00 Vienna
  assert.deepEqual(resolve_day_input(undefined, now_ms), {
    day_key: "2026-12-05",
    is_today: true,
    error: null,
  });
  assert.deepEqual(resolve_day_input("today", now_ms), {
    day_key: "2026-12-05",
    is_today: true,
    error: null,
  });
  assert.deepEqual(resolve_day_input("yesterday", now_ms), {
    day_key: "2026-12-04",
    is_today: false,
    error: null,
  });
  assert.deepEqual(resolve_day_input("2026-12-01", now_ms), {
    day_key: "2026-12-01",
    is_today: false,
    error: null,
  });
  let future = resolve_day_input("2026-12-06", now_ms);
  assert.equal(future.day_key, null);
  assert.ok(future.error);

  let bad = resolve_day_input("not-a-date", now_ms);
  assert.equal(bad.day_key, null);
  assert.ok(bad.error);
});

test("format_kart_rule_label produces concise labels for every rule type", () => {
  assert.equal(format_kart_rule_label("any", null), "Any Kart");
  assert.equal(format_kart_rule_label("class", "light"), "Light Class");
  assert.equal(format_kart_rule_label("class", "medium"), "Medium Class");
  assert.equal(format_kart_rule_label("class", "heavy"), "Heavy Class");
  assert.equal(format_kart_rule_label("kart", "sara_the_racer"), "Pepper Only");
  assert.equal(format_kart_rule_label("kart", "sara_the_wizard"), "Sara Only");
  assert.equal(format_kart_rule_label("kart", "beastie"), "Godette Only");
  assert.equal(format_kart_rule_label("kart", "tux"), "Tux Only");
});

test("generate_daily_challenge is deterministic and matches target probability distributions", async () => {
  let d1 = await generate_daily_challenge("2026-12-01");
  let d1_again = await generate_daily_challenge("2026-12-01");
  assert.deepEqual(d1, d1_again);
  assert.equal(d1.laps, DAILY_LAPS);
  assert.equal(d1.daily_number, 1);

  let valid_tracks = new Set(STANDARD_TRACKS.map((t) => t.id));
  let valid_karts = new Set(OFFICIAL_KARTS.map((k) => k.id));

  // Sample 2000 consecutive days to verify distribution weights closely match spec.
  let N = 2000;
  let reverse_count = 0;
  let diff_counts = [0, 0, 0, 0];
  let rule_counts = {any: 0, light: 0, medium: 0, heavy: 0, kart: 0};

  for (let i = 0; i < N; i++) {
    let day = shift_day_key("2026-12-01", i);
    let c = await generate_daily_challenge(day);
    assert.ok(valid_tracks.has(c.track));
    assert.equal(c.laps, 2);
    if (c.reverse) reverse_count++;
    diff_counts[c.difficulty]++;
    if (c.kart_rule_type === "any") {
      rule_counts.any++;
    }
    else if (c.kart_rule_type === "class") {
      rule_counts[c.kart_rule_value]++;
    }
    else if (c.kart_rule_type === "kart") {
      assert.ok(valid_karts.has(c.kart_rule_value));
      rule_counts.kart++;
    }
    else {
      assert.fail(`Unexpected kart_rule_type: ${c.kart_rule_type}`);
    }
  }

  // Tolerance ±4% for N=2000 samples (well within statistical variance)
  const near = (count, expected) =>
    assert.ok(
      Math.abs(count / N - expected) < 0.04,
      `Expected ~${(expected * 100).toFixed(1)}%, got ${((count / N) * 100).toFixed(1)}%`
    );

  near(reverse_count, 0.30);
  near(diff_counts[0], 0.05);
  near(diff_counts[1], 0.20);
  near(diff_counts[2], 0.55);
  near(diff_counts[3], 0.20);
  near(rule_counts.any, 0.30);
  near(rule_counts.light, 0.20);
  near(rule_counts.medium, 0.20);
  near(rule_counts.heavy, 0.20);
  near(rule_counts.kart, 0.10);
});

test("STANDARD_TRACKS excludes removed addon green_valley while preserving historical daily picks", async () => {
  assert.equal(STANDARD_TRACKS.some((t) => t.id === "green_valley"), false);
  assert.equal(STANDARD_TRACKS.length, 21);

  // Historical days before the 2026-12-12 fix keep their original recorded tracks.
  assert.equal((await generate_daily_challenge("2026-12-10")).track, "olivermath");
  assert.equal((await generate_daily_challenge("2026-12-11")).track, "abyss");

  // 2026-12-12 (which previously rolled nonexistent green_valley) resolves to hacienda.
  let d12 = await generate_daily_challenge("2026-12-12");
  assert.equal(d12.track, "hacienda");
  assert.equal(d12.track_name, "Hacienda");
});

test("Official kart and track display-name lookups match official_karts.xml and stay in sync with podium-renderer", () => {
  let repo_root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  let official_xml = fs.readFileSync(path.join(repo_root, "data/official_karts.xml"), "utf8");
  let xml_kart_ids = Array.from(official_xml.matchAll(/<kart\s+name="([^"]+)"/g), (m) => m[1]);

  assert.deepEqual(
    OFFICIAL_KARTS.map((k) => k.id),
    xml_kart_ids
  );
  assert.deepEqual(Object.keys(KART_NAMES).sort(), [...xml_kart_ids].sort());
  assert.deepEqual(PODIUM_KART_NAMES, KART_NAMES);

  // Spot-check renamed official karts whose internal IDs differ from in-game names.
  assert.equal(format_kart_name("sara_the_racer"), "Pepper");
  assert.equal(format_kart_name("sara_the_wizard"), "Sara");
  assert.equal(format_kart_name("beastie"), "Godette");
  assert.equal(formatKartLabel("sara_the_racer"), "Pepper");
  assert.equal(formatKartLabel("sara_the_wizard"), "Sara");
  assert.equal(formatKartLabel("beastie"), "Godette");

  // Guard against prototype-property collisions in lookup helpers.
  assert.equal(format_kart_name("constructor"), "Constructor");
  assert.equal(formatKartLabel("constructor"), "Constructor");

  // Verify every STANDARD_TRACKS display name stays in sync with podium-renderer.
  let expected_tracks = Object.fromEntries(STANDARD_TRACKS.map((t) => [t.id, t.name]));
  assert.deepEqual(PODIUM_TRACK_NAMES, expected_tracks);
  for (let t of STANDARD_TRACKS) {
    assert.equal(format_track_name(t.id), t.name);
    assert.equal(formatTrackLabel(t.id), t.name);
  }
});
