import test from "node:test";
import assert from "node:assert/strict";
import {
  ACHIEVEMENTS,
  DAILY_CHAMPION_MIN_PLAYERS,
} from "../../worker/domains/achievements/catalog.mjs";
import {
  compute_best_daily_streak,
  get_vienna_hour,
  validate_race_report,
} from "../../worker/domains/achievements/stats.mjs";
import {
  ensure_user_stats_ready,
  get_user_achievements_snapshot,
} from "../../worker/domains/achievements/store.mjs";
import {
  record_daily_cron_winner,
  record_multiplayer_match,
  record_race_report,
  record_time_trial_submission,
} from "../../worker/domains/achievements/recorders.mjs";
import {
  build_achievements_components,
  build_achievements_embed,
  parse_achievements_custom_id,
} from "../../worker/domains/achievements/ui.mjs";
import { handleAchievements } from "../../worker/routes/achievements.mjs";
import { handleInteractions } from "../../worker/interactions/router.mjs";
import { sign_jwt } from "../../worker/lib/jwt.mjs";
import { COMMANDS } from "../../scripts/register-commands.mjs";
import { create_achievements_bridge } from "../achievements.js";

const TEST_JWT_SECRET = "achievements-test-jwt-secret-0123456789";

function bytes_to_hex(bytes) {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function generate_ed25519_keypair() {
  let pair = await crypto.subtle.generateKey({name: "Ed25519"}, true, ["sign", "verify"]);
  let raw_pub = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  return {
    privateKey: pair.privateKey,
    publicKeyHex: bytes_to_hex(raw_pub),
  };
}

async function make_signed_interaction_request(body_obj, {privateKey}) {
  let raw = JSON.stringify(body_obj);
  let timestamp = String(Math.floor(Date.now() / 1000));
  let sig = new Uint8Array(
    await crypto.subtle.sign("Ed25519", privateKey, new TextEncoder().encode(timestamp + raw))
  );
  return new Request("https://example.workers.dev/api/interactions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Signature-Ed25519": bytes_to_hex(sig),
      "X-Signature-Timestamp": timestamp,
    },
    body: raw,
  });
}

// Complete in-memory D1 mock supporting all achievement, backfill, and interaction queries.
function create_achievements_mock_db() {
  let users = new Map();
  let scope_members = new Map(); // scope_type|scope_id|user_id -> row
  let user_pbs = [];
  let daily_runs = [];
  let matches = new Map();
  let match_results = [];
  let user_stats = new Map();
  let user_achievements = new Map(); // user_id|achievement_id -> row
  let user_daily_wins = new Map(); // user_id|day_key -> row

  return {
    _state: {
      users,
      scope_members,
      user_pbs,
      daily_runs,
      matches,
      match_results,
      user_stats,
      user_achievements,
      user_daily_wins,
    },
    prepare(sql) {
      let norm = sql.replace(/\s+/g, " ").trim();
      let bound = [];
      let stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async run() {
          if (norm.startsWith("INSERT INTO users")) {
            let [user_id, username, display_name, avatar, updated_at] = bound;
            let prev = users.get(user_id);
            users.set(user_id, {
              user_id,
              username,
              display_name,
              avatar: avatar || (prev ? prev.avatar : null),
              updated_at,
            });
            return {success: true};
          }
          if (norm.startsWith("INSERT INTO scope_members")) {
            let [scope_type, scope_id, user_id, joined_at] = bound;
            let key = `${scope_type}|${scope_id}|${user_id}`;
            if (!scope_members.has(key)) {
              scope_members.set(key, {scope_type, scope_id, user_id, joined_at});
            }
            return {success: true};
          }
          if (norm.startsWith("INSERT INTO user_stats")) {
            let [
              user_id, races_finished, distance_m, total_race_time_ms,
              red_skids_total, nitro_used, item_hits_total,
              pb_improvements, dethrones_total,
              mp_human_races, mp_human_wins, mp_win_streak, mp_best_win_streak,
              daily_days_played, daily_best_streak, daily_contested_wins,
              tracks_finished_json, tracks_reverse_json, karts_used_json,
              kart_counts_json, best_kart_count,
              pb_day_key, pb_day_counts_json, last_report_id,
              daily_wins_settled_through, backfilled_at, updated_at,
            ] = bound;
            user_stats.set(user_id, {
              user_id, races_finished, distance_m, total_race_time_ms,
              red_skids_total, nitro_used, item_hits_total,
              pb_improvements, dethrones_total,
              mp_human_races, mp_human_wins, mp_win_streak, mp_best_win_streak,
              daily_days_played, daily_best_streak, daily_contested_wins,
              tracks_finished_json, tracks_reverse_json, karts_used_json,
              kart_counts_json, best_kart_count,
              pb_day_key, pb_day_counts_json, last_report_id,
              daily_wins_settled_through, backfilled_at, updated_at,
            });
            return {success: true};
          }
          if (norm.startsWith("INSERT INTO user_achievements")) {
            let [user_id, achievement_id, tier, unlocked_at, tier_unlocked_at_json] = bound;
            let key = `${user_id}|${achievement_id}`;
            let prev = user_achievements.get(key);
            let next_tier = prev ? Math.max(prev.tier, tier) : tier;
            user_achievements.set(key, {
              user_id,
              achievement_id,
              tier: next_tier,
              unlocked_at,
              tier_unlocked_at_json,
            });
            return {success: true};
          }
          if (norm.startsWith("INSERT OR IGNORE INTO user_daily_wins")) {
            let [user_id, day_key, scope_type, scope_id, participants, awarded_at] = bound;
            let key = `${user_id}|${day_key}`;
            if (!user_daily_wins.has(key)) {
              user_daily_wins.set(key, {
                user_id, day_key, scope_type, scope_id, participants, awarded_at,
              });
            }
            return {success: true};
          }
          throw new Error(`Unhandled run() SQL: ${norm}`);
        },
        async first() {
          if (norm === "SELECT * FROM user_stats WHERE user_id = ?") {
            return user_stats.get(bound[0]) || null;
          }
          if (norm === "SELECT COUNT(*) AS cnt FROM user_daily_wins WHERE user_id = ?") {
            let uid = bound[0];
            let cnt = 0;
            for (let row of user_daily_wins.values()) {
              if (row.user_id === uid) cnt++;
            }
            return {cnt};
          }
          throw new Error(`Unhandled first() SQL: ${norm}`);
        },
        async all() {
          if (norm.startsWith("SELECT achievement_id, tier, unlocked_at, tier_unlocked_at_json FROM user_achievements")) {
            let uid = bound[0];
            let results = [];
            for (let row of user_achievements.values()) {
              if (row.user_id === uid) results.push(row);
            }
            return {results};
          }
          if (norm.startsWith("SELECT track, reverse, kart, updated_at FROM user_pbs")) {
            let uid = bound[0];
            return {results: user_pbs.filter((r) => r.user_id === uid)};
          }
          if (norm.startsWith("SELECT day_key, kart, updated_at FROM daily_runs")) {
            let uid = bound[0];
            return {
              results: daily_runs
                .filter((r) => r.user_id === uid)
                .sort((a, b) => a.day_key.localeCompare(b.day_key)),
            };
          }
          if (norm === "SELECT day_key FROM daily_runs WHERE user_id = ? ORDER BY day_key ASC") {
            let uid = bound[0];
            return {
              results: daily_runs
                .filter((r) => r.user_id === uid)
                .sort((a, b) => a.day_key.localeCompare(b.day_key))
                .map((r) => ({day_key: r.day_key})),
            };
          }
          if (norm.startsWith("SELECT day_key FROM daily_runs WHERE user_id = ? AND day_key <= ?")) {
            let [uid, max_day, min_day_exclusive] = bound;
            return {
              results: daily_runs
                .filter(
                  (r) =>
                    r.user_id === uid &&
                    r.day_key <= max_day &&
                    (!min_day_exclusive || r.day_key > min_day_exclusive)
                )
                .sort((a, b) => a.day_key.localeCompare(b.day_key))
                .map((r) => ({day_key: r.day_key})),
            };
          }
          if (norm.startsWith("SELECT sm_other.scope_type, sm_other.scope_id, dr.day_key, dr.user_id")) {
            let [self_uid, min_day, max_day] = bound;
            let self_scopes = [];
            for (let sm of scope_members.values()) {
              if (sm.user_id === self_uid) {
                self_scopes.push({scope_type: sm.scope_type, scope_id: sm.scope_id});
              }
            }
            let results = [];
            for (let sc of self_scopes) {
              for (let sm_other of scope_members.values()) {
                if (sm_other.scope_type !== sc.scope_type || sm_other.scope_id !== sc.scope_id) continue;
                for (let dr of daily_runs) {
                  if (dr.user_id !== sm_other.user_id) continue;
                  if (dr.day_key < min_day || dr.day_key > max_day) continue;
                  results.push({
                    scope_type: sc.scope_type,
                    scope_id: sc.scope_id,
                    day_key: dr.day_key,
                    user_id: dr.user_id,
                    time_ms: dr.time_ms,
                    updated_at: dr.updated_at,
                  });
                }
              }
            }
            return {results};
          }
          if (norm.startsWith("SELECT m.match_id, m.track, m.reverse, m.played_at")) {
            let uid = bound[0];
            let my_match_ids = new Set(
              match_results.filter((mr) => mr.discord_user_id === uid).map((mr) => mr.match_id)
            );
            let results = [];
            for (let mr of match_results) {
              if (!my_match_ids.has(mr.match_id)) continue;
              let m = matches.get(mr.match_id);
              if (!m) continue;
              results.push({
                match_id: m.match_id,
                track: m.track,
                reverse: m.reverse,
                played_at: m.played_at,
                discord_user_id: mr.discord_user_id,
                kart: mr.kart,
                rank: mr.rank,
                finish_time_ms: mr.finish_time_ms,
                dnf: mr.dnf,
                is_ai: mr.is_ai,
              });
            }
            results.sort((a, b) => a.played_at - b.played_at || a.rank - b.rank);
            return {results};
          }
          throw new Error(`Unhandled all() SQL: ${norm}`);
        },
      };
      return stmt;
    },
  };
}

test("First normal Time Trial produces zero accidental achievement unlocks", async () => {
  let db = create_achievements_mock_db();
  // Daytime in Europe/Vienna (14:00 UTC = 15:00 CET) so Night Owl does not trigger.
  let daytime_ms = Date.UTC(2026, 11, 20, 14, 0, 0);

  let race_res = await record_race_report(db, {
    user_id: "1001",
    report: validate_race_report({
      report_id: "first-tt-run",
      track: "abyss",
      kart: "tux",
      reverse: false,
      laps: 1,
      default_laps: 3,
      distance_m: 1450,
      race_time_ms: 48200,
      red_skids: 3,
      nitro_used: 24.5,
      item_hits: 0,
      max_hits_same_kart: 0,
      powerups_used: 0,
      bananas_hit: 0,
      rescues: 0,
      human_opponents: 0,
      ai_opponents: 0,
      rank: 1,
      entered_final_lap_position: 0,
      powerups_enabled: false,
      is_network_world: false,
    }).report,
    now_ms: daytime_ms,
  });

  let tt_res = await record_time_trial_submission(db, {
    user_id: "1001",
    track: "abyss",
    reverse: false,
    kart: "tux",
    difficulty: 2,
    laps: 1,
    is_daily: true,
    day_key: "2026-12-20",
    is_new_pb: true,
    previous_pb_ms: null, // Initial PB — must NOT count as PB improvement
    is_new_first: true,
    prev_first_user_id: null, // First person of the day — must NOT count as Dethroner or Daily Champion!
    time_ms: 48200,
    rival_times_ms: [],
    now_ms: daytime_ms,
  });

  assert.equal(race_res.newly_unlocked.length, 0);
  assert.equal(tt_res.newly_unlocked.length, 0);

  let snapshot = await get_user_achievements_snapshot(db, "1001", {now_ms: daytime_ms});
  assert.equal(snapshot.unlocked_count, 0);
  assert.equal(snapshot.stats.races_finished, 1);
  assert.equal(snapshot.stats.distance_m, 1450);
  assert.equal(snapshot.stats.pb_improvements, 0);
  assert.equal(snapshot.stats.dethrones_total, 0);
});

test("Backfill accurately imports historical PBs, Dailies, contested Daily wins (>=3), and human MP matches", async () => {
  let db = create_achievements_mock_db();
  // Dec 25, 2026 14:00 UTC -> today is 2026-12-25, yesterday is 2026-12-24
  let now_ms = Date.UTC(2026, 11, 25, 14, 0, 0);

  // Scope memberships: user 2001 shares guild G1 with 2002 & 2003, and guild G2 with 2002 & 2003 too.
  for (let uid of ["2001", "2002", "2003"]) {
    db._state.scope_members.set(`guild|G1|${uid}`, {scope_type: "guild", scope_id: "G1", user_id: uid, joined_at: 1});
    db._state.scope_members.set(`guild|G2|${uid}`, {scope_type: "guild", scope_id: "G2", user_id: uid, joined_at: 1});
  }

  // 3-day Daily streak (Dec 21, 22, 23):
  // - Dec 21: 3 players in G1 & G2, user 2001 wins #1 -> counts as 1 contested Daily win (NOT 2 across G1+G2!)
  // - Dec 22: only 2 players in G1/G2, user 2001 is fastest -> NOT >= 3 players, must NOT count!
  // - Dec 23: 3 players, user 2002 wins, 2001 is 2nd -> not a win
  // - Dec 25 (today, not completed yet): 3 players, 2001 is currently #1 -> must NOT settle today!
  db._state.daily_runs.push(
    {day_key: "2026-12-21", user_id: "2001", kart: "tux", time_ms: 40000, updated_at: 100},
    {day_key: "2026-12-21", user_id: "2002", kart: "nolok", time_ms: 41000, updated_at: 101},
    {day_key: "2026-12-21", user_id: "2003", kart: "kiki", time_ms: 42000, updated_at: 102},
    {day_key: "2026-12-22", user_id: "2001", kart: "tux", time_ms: 50000, updated_at: 200},
    {day_key: "2026-12-22", user_id: "2002", kart: "nolok", time_ms: 51000, updated_at: 201},
    {day_key: "2026-12-23", user_id: "2001", kart: "gnu", time_ms: 60500, updated_at: 300},
    {day_key: "2026-12-23", user_id: "2002", kart: "nolok", time_ms: 60000, updated_at: 301},
    {day_key: "2026-12-23", user_id: "2003", kart: "kiki", time_ms: 61000, updated_at: 302},
    {day_key: "2026-12-25", user_id: "2001", kart: "tux", time_ms: 35000, updated_at: 400},
    {day_key: "2026-12-25", user_id: "2002", kart: "nolok", time_ms: 36000, updated_at: 401},
    {day_key: "2026-12-25", user_id: "2003", kart: "kiki", time_ms: 37000, updated_at: 402}
  );

  // Historical PBs on distinct tracks (including a reverse one)
  db._state.user_pbs.push(
    {user_id: "2001", track: "abyss", reverse: 0, kart: "tux", updated_at: 500},
    {user_id: "2001", track: "black_forest", reverse: 1, kart: "wilber", updated_at: 501},
    {user_id: "2001", track: "addon_custom_track", reverse: 0, kart: "tux", updated_at: 502}
  );

  // Historical Multiplayer matches:
  // m1: AI-only lobby (1 human + 3 AI) -> must NOT count toward human MP stats!
  // m2, m3, m4: 3 human wins in a row (m4 is a 90ms photo finish!) -> unlocks Human Victor, Hot Streak, Photo Finish!
  db._state.matches.set("m1", {match_id: "m1", track: "mines", reverse: 0, played_at: 1000});
  db._state.matches.set("m2", {match_id: "m2", track: "hacienda", reverse: 0, played_at: 2000});
  db._state.matches.set("m3", {match_id: "m3", track: "lighthouse", reverse: 0, played_at: 3000});
  db._state.matches.set("m4", {match_id: "m4", track: "sandtrack", reverse: 0, played_at: 4000});

  db._state.match_results.push(
    {match_id: "m1", discord_user_id: "2001", kart: "tux", rank: 1, finish_time_ms: 70000, dnf: 0, is_ai: 0},
    {match_id: "m1", discord_user_id: null, kart: "nolok", rank: 2, finish_time_ms: 71000, dnf: 0, is_ai: 1},
    {match_id: "m2", discord_user_id: "2001", kart: "tux", rank: 1, finish_time_ms: 80000, dnf: 0, is_ai: 0},
    {match_id: "m2", discord_user_id: "2002", kart: "nolok", rank: 2, finish_time_ms: 82000, dnf: 0, is_ai: 0},
    {match_id: "m3", discord_user_id: "2001", kart: "tux", rank: 1, finish_time_ms: 81000, dnf: 0, is_ai: 0},
    {match_id: "m3", discord_user_id: "2002", kart: "nolok", rank: 2, finish_time_ms: 83000, dnf: 0, is_ai: 0},
    {match_id: "m4", discord_user_id: "2001", kart: "tux", rank: 1, finish_time_ms: 82000, dnf: 0, is_ai: 0},
    {match_id: "m4", discord_user_id: "2002", kart: "nolok", rank: 2, finish_time_ms: 82090, dnf: 0, is_ai: 0}
  );

  let snapshot = await get_user_achievements_snapshot(db, "2001", {now_ms});
  let unlocked_ids = new Set(snapshot.items.filter((i) => i.unlocked).map((i) => i.id));

  assert.equal(snapshot.stats.daily_days_played, 4);
  assert.equal(snapshot.stats.daily_best_streak, 3);
  assert.equal(snapshot.stats.daily_contested_wins, 1); // Only Dec 21 (3 players), deduped across G1+G2!
  assert.equal(snapshot.stats.mp_human_races, 3); // m1 AI-only excluded
  assert.equal(snapshot.stats.mp_human_wins, 3);
  assert.equal(snapshot.stats.mp_best_win_streak, 3);
  assert.ok(!snapshot.stats.tracks_finished.includes("addon_custom_track")); // Official tracks only
  assert.ok(snapshot.stats.tracks_reverse.includes("black_forest"));

  assert.ok(unlocked_ids.has("daily_habit")); // 3-day streak
  assert.ok(unlocked_ids.has("daily_champion")); // 1 contested completed Daily win
  assert.ok(unlocked_ids.has("human_victor")); // 3 human MP wins
  assert.ok(unlocked_ids.has("hot_streak")); // 3 human MP wins in a row
  assert.ok(unlocked_ids.has("photo_finish")); // 90ms margin in m4
  assert.ok(!unlocked_ids.has("lobby_regular")); // 3 < 5 races

  // Re-running snapshot must be idempotent (no duplicate daily wins or stats inflation).
  let snapshot2 = await get_user_achievements_snapshot(db, "2001", {now_ms});
  assert.equal(snapshot2.stats.daily_contested_wins, 1);
  assert.equal(snapshot2.stats.mp_human_races, 3);
  assert.equal(snapshot2.stats.races_finished, snapshot.stats.races_finished);
});

test("Skill, endurance, nitro, One More Try, Dethroner, and all 5 Secret achievements unlock on exact criteria", async () => {
  let db = create_achievements_mock_db();
  // 03:15 CET (02:15 UTC on Dec 20, 2026) -> Vienna hour is 3 (Night Owl window 02:00-05:00!)
  let night_ms = Date.UTC(2026, 11, 20, 2, 15, 0);
  assert.equal(get_vienna_hour(night_ms), 3);

  // Trigger Endurance Run, Metronome, Last-Lap Hero, Pacifist, Never Give Up, Banana Magnet,
  // Night Owl, Arch Enemy, Red-Spark Specialist, Nitro Burner, Sharpshooter, Odometer
  let res = await record_race_report(db, {
    user_id: "3001",
    report: validate_race_report({
      report_id: "epic-race-1",
      track: "fortmagma",
      kart: "nolok",
      reverse: false,
      laps: 10,
      default_laps: 3,
      distance_m: 30_000,
      race_time_ms: 450_000,
      red_skids: 55,
      nitro_used: 500, // clamped to max 500 per race -> reaches Nitro Burner Bronze!
      item_hits: 25,
      max_hits_same_kart: 5,
      powerups_used: 0,
      bananas_hit: 5,
      rescues: 5,
      human_opponents: 2,
      ai_opponents: 0,
      rank: 1,
      entered_final_lap_position: 3,
      min_consecutive_lap_diff_ms: 180,
      win_margin_ms: 120,
      powerups_enabled: true,
      is_network_world: true,
    }).report,
    now_ms: night_ms,
  });

  let ids = new Set(res.newly_unlocked.map((u) => u.id));
  for (let expected of [
    "odometer",
    "endurance_run",
    "red_spark_specialist",
    "nitro_burner",
    "metronome",
    "photo_finish",
    "last_lap_hero",
    "sharpshooter",
    "pacifist",
    "never_give_up",
    "banana_magnet",
    "night_owl",
    "arch_enemy",
  ]) {
    assert.ok(ids.has(expected), `Expected ${expected} to unlock`);
  }

  // Deduplication: re-submitting the same report_id must be ignored!
  let dup = await record_race_report(db, {
    user_id: "3001",
    report: validate_race_report({
      report_id: "epic-race-1",
      track: "fortmagma",
      kart: "nolok",
      distance_m: 30_000,
    }).report,
    now_ms: night_ms,
  });
  assert.equal(dup.deduplicated, true);

  // One More Try (5 PB improvements on same track in 1 day) + Dethroner + PB Chaser
  let one_more_unlocked = false;
  let dethroner_unlocked = false;
  for (let i = 1; i <= 5; i++) {
    let tt = await record_time_trial_submission(db, {
      user_id: "3001",
      track: "abyss",
      reverse: false,
      kart: "tux",
      difficulty: 2,
      laps: 1,
      is_daily: false,
      is_new_pb: true,
      previous_pb_ms: 50000 - (i - 1) * 200,
      is_new_first: i === 1,
      prev_first_user_id: i === 1 ? "9999" : "3001",
      time_ms: 50000 - i * 200,
      rival_times_ms: [55000],
      now_ms: night_ms + i * 1000,
    });
    if (tt.newly_unlocked.some((u) => u.id === "one_more_try")) one_more_unlocked = true;
    if (tt.newly_unlocked.some((u) => u.id === "dethroner")) dethroner_unlocked = true;
  }
  assert.equal(one_more_unlocked, true);
  assert.equal(dethroner_unlocked, true);

  // Verify stats were not doubled by deduped report
  let snap = await get_user_achievements_snapshot(db, "3001", {now_ms: night_ms + 10_000});
  assert.equal(snap.stats.distance_m, 30_000);
  assert.equal(snap.stats.dethrones_total, 1); // Only beat "9999" once, not self!
  assert.equal(snap.stats.pb_improvements, 5);
});

test("POST /api/achievements/report and GET /api/achievements/me require JWT and stay silent", async () => {
  let db = create_achievements_mock_db();
  let env = {TIME_TRIALS_DB: db, JWT_SECRET: TEST_JWT_SECRET};
  let now_ms = Date.UTC(2026, 11, 20, 14, 0, 0);

  // Missing auth -> 401
  let unauth = await handleAchievements({
    request: new Request("https://example.workers.dev/api/achievements/report", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({track: "abyss"}),
    }),
    env,
    now_ms,
  });
  assert.equal(unauth.status, 401);

  let token = await sign_jwt(
    {
      sub: "4001",
      username: "fabian",
      display_name: "Fabian",
      scope_type: "guild",
      scope_id: "G1",
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    TEST_JWT_SECRET
  );

  // Invalid track -> 400
  let bad = await handleAchievements({
    request: new Request("https://example.workers.dev/api/achievements/report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({track: "../etc/passwd"}),
    }),
    env,
    now_ms,
  });
  assert.equal(bad.status, 400);

  // Valid report with oversized distance -> clamped safely
  let ok = await handleAchievements({
    request: new Request("https://example.workers.dev/api/achievements/report", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        report_id: "r-4001",
        track: "abyss",
        kart: "tux",
        distance_m: 999_999_999,
        nitro_used: 999_999,
      }),
    }),
    env,
    now_ms,
  });
  assert.equal(ok.status, 200);
  let ok_body = await ok.json();
  assert.equal(ok_body.ok, true);
  assert.equal(ok_body.deduplicated, false);

  let me = await handleAchievements({
    request: new Request("https://example.workers.dev/api/achievements/me", {
      method: "GET",
      headers: {Authorization: `Bearer ${token}`},
    }),
    env,
    now_ms,
  });
  assert.equal(me.status, 200);
  let me_body = await me.json();
  assert.equal(me_body.stats.distance_m, 150_000); // Clamped to MAX_REPORT_DISTANCE_M
  assert.equal(me_body.stats.nitro_used, 500); // Clamped to MAX_REPORT_NITRO_USED
});

test("/achievements slash command is private by default, supports interactive tabs, masks locked secrets, and shares publicly", async () => {
  let db = create_achievements_mock_db();
  let {privateKey, publicKeyHex} = await generate_ed25519_keypair();
  let now_ms = Date.UTC(2026, 11, 20, 14, 0, 0);
  let env = {
    TIME_TRIALS_DB: db,
    DISCORD_PUBLIC_KEY: publicKeyHex,
  };

  // Unlock one secret (banana_magnet) for user 5001, leave the other 4 secrets locked
  await record_race_report(db, {
    user_id: "5001",
    report: validate_race_report({
      report_id: "banana-run",
      track: "abyss",
      kart: "tux",
      distance_m: 2000,
      bananas_hit: 6,
    }).report,
    now_ms,
  });

  // 1. Run /achievements -> ephemeral Overview embed + 2 button rows
  let cmd_req = await make_signed_interaction_request(
    {
      type: 2,
      guild_id: "G1",
      channel_id: "C1",
      member: {user: {id: "5001", username: "racer", global_name: "Racer"}},
      data: {name: "achievements", options: []},
    },
    {privateKey}
  );
  let cmd_resp = await handleInteractions({request: cmd_req, env, now_ms});
  assert.equal(cmd_resp.status, 200);
  let cmd_json = await cmd_resp.json();
  assert.equal(cmd_json.type, 4); // CHANNEL_MESSAGE_WITH_SOURCE
  assert.equal(cmd_json.data.flags, 64); // Ephemeral by default!
  assert.match(cmd_json.data.embeds[0].title, /Racer's Achievements/);
  assert.equal(cmd_json.data.components.length, 2);
  assert.equal(cmd_json.data.components[0].components.length, 5);
  assert.equal(cmd_json.data.components[1].components.length, 2);
  assert.equal(cmd_json.data.components[1].components[1].label, "Share in Chat");

  // 2. Click Secret tab -> UPDATE_MESSAGE (type 7) showing Banana Magnet unlocked & others hidden as ???
  let tab_req = await make_signed_interaction_request(
    {
      type: 3,
      guild_id: "G1",
      channel_id: "C1",
      member: {user: {id: "5001", username: "racer", global_name: "Racer"}},
      data: {custom_id: "ach:tab:secret:5001"},
    },
    {privateKey}
  );
  let tab_resp = await handleInteractions({request: tab_req, env, now_ms});
  let tab_json = await tab_resp.json();
  assert.equal(tab_json.type, 7); // UPDATE_MESSAGE
  let secret_desc = tab_json.data.embeds[0].description;
  assert.match(secret_desc, /Banana Magnet/);
  assert.match(secret_desc, /\?\?\?/);
  assert.doesNotMatch(secret_desc, /Pacifist/); // Still locked -> hidden!

  // 3. Click Share in Chat -> PUBLIC message (type 4, no flags: 64) and no interactive components
  let share_req = await make_signed_interaction_request(
    {
      type: 3,
      guild_id: "G1",
      channel_id: "C1",
      member: {user: {id: "5001", username: "racer", global_name: "Racer"}},
      data: {custom_id: "ach:share:overview:5001"},
    },
    {privateKey}
  );
  let share_resp = await handleInteractions({request: share_req, env, now_ms});
  let share_json = await share_resp.json();
  assert.equal(share_json.type, 4); // CHANNEL_MESSAGE_WITH_SOURCE
  assert.equal(share_json.data.flags, undefined); // Public!
  assert.equal(share_json.data.components, undefined); // Read-only showcase
  assert.match(share_json.data.embeds[0].footer.text, /Shared by Racer/);

  // 4. Another user clicking 5001's button -> polite ephemeral guard
  let other_req = await make_signed_interaction_request(
    {
      type: 3,
      guild_id: "G1",
      channel_id: "C1",
      member: {user: {id: "9999", username: "other"}},
      data: {custom_id: "ach:share:overview:5001"},
    },
    {privateKey}
  );
  let other_resp = await handleInteractions({request: other_req, env, now_ms});
  let other_json = await other_resp.json();
  assert.equal(other_json.data.flags, 64);
  assert.match(other_json.data.content, /\/achievements/);
});

test("record_daily_cron_winner requires >= 3 players and deduplicates per day", async () => {
  let db = create_achievements_mock_db();
  let now_ms = Date.UTC(2026, 11, 22, 0, 5, 0);

  // Only 2 players -> must NOT award
  let small = await record_daily_cron_winner(db, {
    user_id: "6001",
    day_key: "2026-12-21",
    scope_type: "guild",
    scope_id: "G1",
    participants: DAILY_CHAMPION_MIN_PLAYERS - 1,
    now_ms,
  });
  assert.equal(small.awarded, false);

  // 3 players in G1 -> awarded
  let ok1 = await record_daily_cron_winner(db, {
    user_id: "6001",
    day_key: "2026-12-21",
    scope_type: "guild",
    scope_id: "G1",
    participants: 3,
    now_ms,
  });
  assert.equal(ok1.awarded, true);
  assert.ok(ok1.newly_unlocked.some((u) => u.id === "daily_champion"));

  // Same user wins same day in G2 -> deduplicated to still 1 win!
  await record_daily_cron_winner(db, {
    user_id: "6001",
    day_key: "2026-12-21",
    scope_type: "guild",
    scope_id: "G2",
    participants: 5,
    now_ms,
  });
  let snap = await get_user_achievements_snapshot(db, "6001", {now_ms});
  assert.equal(snap.stats.daily_contested_wins, 1);
});

test("record_multiplayer_match ignores AI-only lobbies and tracks human wins and streaks", async () => {
  let db = create_achievements_mock_db();
  let now_ms = Date.UTC(2026, 11, 20, 15, 0, 0);

  // AI-only match -> ignored
  await record_multiplayer_match(db, {
    track: "abyss",
    reverse: false,
    results: [
      {discord_user_id: "7001", kart: "tux", rank: 1, finish_time_ms: 50000, dnf: 0, is_ai: 0},
      {discord_user_id: null, kart: "nolok", rank: 2, finish_time_ms: 51000, dnf: 0, is_ai: 1},
    ],
    now_ms,
  });
  let snap0 = await get_user_achievements_snapshot(db, "7001", {now_ms});
  assert.equal(snap0.stats.mp_human_races, 0);
  assert.equal(snap0.stats.mp_human_wins, 0);

  // Human match -> counted for both humans
  await record_multiplayer_match(db, {
    track: "abyss",
    reverse: false,
    results: [
      {discord_user_id: "7001", kart: "tux", rank: 1, finish_time_ms: 50000, dnf: 0, is_ai: 0},
      {discord_user_id: "7002", kart: "nolok", rank: 2, finish_time_ms: 52000, dnf: 0, is_ai: 0},
    ],
    now_ms,
  });
  let snap1 = await get_user_achievements_snapshot(db, "7001", {now_ms});
  let snap2 = await get_user_achievements_snapshot(db, "7002", {now_ms});
  assert.equal(snap1.stats.mp_human_races, 1);
  assert.equal(snap1.stats.mp_human_wins, 1);
  assert.equal(snap2.stats.mp_human_races, 1);
  assert.equal(snap2.stats.mp_human_wins, 0);
});

test("register-commands exports /achievements and UI helper parses custom_ids cleanly", () => {
  let cmd = COMMANDS.find((c) => c.name === "achievements");
  assert.ok(cmd, "/achievements command must be exported");
  assert.deepEqual(cmd.integration_types, [0, 1]);
  assert.deepEqual(cmd.contexts, [0, 1, 2]);
  assert.equal(cmd.options[0].name, "category");
  assert.equal(cmd.options[0].choices.length, 6);

  assert.equal(ACHIEVEMENTS.length, 27);
  assert.equal(ACHIEVEMENTS.filter((a) => a.secret).length, 5);

  assert.deepEqual(parse_achievements_custom_id("ach:tab:driving:12345"), {
    action: "tab",
    view: "driving",
    user_id: "12345",
  });
  assert.deepEqual(parse_achievements_custom_id("ach:share:secret:12345"), {
    action: "share",
    view: "secret",
    user_id: "12345",
  });
  assert.equal(parse_achievements_custom_id("ach:tab:invalid:12345"), null);
  assert.equal(parse_achievements_custom_id("tt:play:abc"), null);
  assert.equal(compute_best_daily_streak(["2026-12-01", "2026-12-02", "2026-12-04", "2026-12-05", "2026-12-06"]), 3);

  let comps = build_achievements_components({view: "driving", user_id: "12345"});
  assert.equal(comps[0].components[1].style, 1); // Active tab is PRIMARY
  assert.equal(comps[0].components[0].style, 2); // Inactive tab is SECONDARY
});

test("Browser achievements bridge fails open without token or on network error and posts JWT report", async () => {
  let events = [];
  let no_tok = create_achievements_bridge({
    get_session_token: () => null,
    on_lifecycle: (name, d) => events.push({name, d}),
  });
  let skipped = await no_tok.reportRace(JSON.stringify({track: "abyss"}));
  assert.equal(skipped.skipped, "no_token");

  let captured = null;
  let bridge = create_achievements_bridge({
    get_session_token: () => "jwt-token-xyz",
    fetch_impl: async (url, init) => {
      captured = {url, init};
      return new Response(JSON.stringify({ok: true, deduplicated: false, newly_unlocked_count: 1}), {
        status: 200,
        headers: {"Content-Type": "application/json"},
      });
    },
    on_lifecycle: (name, d) => events.push({name, d}),
  });

  let result = await bridge.reportRace(JSON.stringify({track: "abyss", distance_m: 1500}));
  assert.equal(result.ok, true);
  assert.equal(captured.url, "/api/achievements/report");
  assert.equal(captured.init.headers.Authorization, "Bearer jwt-token-xyz");
  let sent = JSON.parse(captured.init.body);
  assert.equal(sent.track, "abyss");
  assert.ok(typeof sent.report_id === "string" && sent.report_id.length > 0);
  assert.equal(events.some((e) => e.name === "achievements_reported"), true);

  let failing = create_achievements_bridge({
    get_session_token: () => "jwt-token-xyz",
    fetch_impl: async () => {
      throw new Error("offline");
    },
    logger: {warn() {}},
    on_lifecycle: (name, d) => events.push({name, d}),
  });
  let err_res = await failing.reportRace({track: "abyss"});
  assert.equal(err_res.ok, false);
});

test("Explorer tab shows missing track/kart hints and Signature Ride shows most used kart", async () => {
  let db = create_achievements_mock_db();
  let now_ms = Date.UTC(2026, 11, 26, 14, 0, 0);

  // Complete Antediluvian Abyss (normal) and Around the Lighthouse (reverse) with Adiumy & Tux
  await record_race_report(db, {
    user_id: "8001",
    report: validate_race_report({
      report_id: "exp-1",
      track: "abyss",
      kart: "adiumy",
      reverse: false,
      distance_m: 1500,
    }).report,
    now_ms,
  });
  await record_race_report(db, {
    user_id: "8001",
    report: validate_race_report({
      report_id: "exp-2",
      track: "lighthouse",
      kart: "tux",
      reverse: true,
      distance_m: 1500,
    }).report,
    now_ms: now_ms + 1000,
  });
  await record_race_report(db, {
    user_id: "8001",
    report: validate_race_report({
      report_id: "exp-3",
      track: "abyss",
      kart: "tux",
      reverse: false,
      distance_m: 1500,
    }).report,
    now_ms: now_ms + 2000,
  });

  let snap = await get_user_achievements_snapshot(db, "8001", {now_ms: now_ms + 3000});
  let embed = build_achievements_embed(snap, {view: "explorer", display_name: "Explorer"});
  let desc = embed.description;

  // World Tour: abyss & lighthouse are completed, so next alphabetically is Black Forest
  assert.match(desc, /\*Hint: Try \*\*Black Forest\*\* next\*/);
  // Mirror Master: lighthouse reverse is done, abyss reverse is not -> Antediluvian Abyss
  assert.match(desc, /\*Hint: Try \*\*Antediluvian Abyss\*\* in Reverse\*/);
  // Garage Collector: adiumy & tux are done -> Amanda next
  assert.match(desc, /\*Hint: Try \*\*Amanda\*\* next\*/);
  // Signature Ride: Tux is the most used kart
  assert.match(desc, /\*Most used kart: \*\*Tux\*\*\*/);
});
