import test from "node:test";
import assert from "node:assert/strict";
import {
  DAILY_EPOCH_MONTH,
  is_valid_month_key,
  shift_month_key,
  resolve_period_input,
  points_for_daily_rank,
  compute_daily_leaderboard_stats,
} from "../../worker/domains/daily/leaderboard-stats.mjs";
import {
  build_daily_leaderboard_embed,
  build_daily_personal_stats_embed,
  build_daily_leaderboard_components,
  parse_daily_leaderboard_custom_id,
} from "../../worker/domains/daily/leaderboard-ui.mjs";
import { handleInteractions } from "../../worker/interactions/router.mjs";
import { handleDailyCron } from "../../worker/jobs/daily-cron.mjs";
import { COMMANDS } from "../../scripts/register-commands.mjs";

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

async function make_signed_interaction(body_obj, {privateKey}) {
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

function assert_no_em_dashes(embed) {
  let texts = [
    embed.title || "",
    (embed.author && embed.author.name) || "",
    embed.description || "",
    (embed.footer && embed.footer.text) || "",
  ];
  for (let f of embed.fields || []) {
    texts.push(f.name || "", f.value || "");
  }
  for (let t of texts) {
    assert.ok(!t.includes("—"), `Embed should not contain em dash: ${t}`);
  }
}

function assert_unique_component_ids(rows) {
  let seen = new Set();
  for (let row of rows) {
    for (let comp of row.components || []) {
      assert.ok(comp.custom_id, "Component must have custom_id");
      assert.ok(!seen.has(comp.custom_id), `Duplicate custom_id: ${comp.custom_id}`);
      assert.ok(!comp.emoji, `Buttons should be text-only (no emoji on ${comp.label})`);
      seen.add(comp.custom_id);
    }
  }
}

function create_leaderboard_mock_db() {
  let users = new Map();
  let daily_runs = new Map();
  let scope_members = new Map();
  let challenges = new Map();
  let daily_subscriptions = new Map();

  function query_scope_daily_runs(scope_type, scope_id, {start_day = null, end_day_exclusive = null, max_day}) {
    let rows = [];
    for (let run of daily_runs.values()) {
      let sm = scope_members.get(`${scope_type}|${scope_id}|${run.user_id}`);
      if (!sm) continue;
      if (run.day_key > max_day) continue;
      if (start_day && run.day_key < start_day) continue;
      if (end_day_exclusive && run.day_key >= end_day_exclusive) continue;
      let u = users.get(run.user_id) || {username: "Player", display_name: "Player", avatar: null};
      rows.push({
        user_id: run.user_id,
        display_name: u.display_name,
        username: u.username,
        avatar: u.avatar || null,
        guild_nick: sm.guild_nick || null,
        guild_avatar: sm.guild_avatar || null,
        verified_at: Number(sm.verified_at || 0),
        day_key: run.day_key,
        kart: run.kart,
        kart_color: run.kart_color || 0,
        time_ms: run.time_ms,
        updated_at: run.updated_at || 1000,
      });
    }
    rows.sort((a, b) => a.day_key.localeCompare(b.day_key) || a.time_ms - b.time_ms || a.updated_at - b.updated_at);
    return rows;
  }

  function query_single_day_lb(day_key, scope_type, scope_id, limit) {
    let rows = query_scope_daily_runs(scope_type, scope_id, {
      start_day: day_key,
      end_day_exclusive: `${day_key}~`,
      max_day: day_key,
    });
    return typeof limit === "number" ? rows.slice(0, limit) : rows;
  }

  return {
    _state: {users, daily_runs, scope_members, challenges, daily_subscriptions},
    seed_member({scope_type = "guild", scope_id = "guild_1", user_id, display_name, guild_nick = null, verified_at = 0}) {
      users.set(user_id, {user_id, username: display_name.toLowerCase(), display_name, avatar: null});
      scope_members.set(`${scope_type}|${scope_id}|${user_id}`, {
        scope_type,
        scope_id,
        user_id,
        guild_nick,
        guild_avatar: null,
        joined_at: 1000,
        verified_at,
      });
    },
    seed_run({day_key, user_id, time_ms, kart = "tux", updated_at = 1000}) {
      daily_runs.set(`${day_key}|${user_id}`, {
        day_key,
        user_id,
        run_id: `run_${day_key}_${user_id}`,
        kart,
        kart_color: 0,
        time_ms,
        updated_at,
      });
    },
    prepare(sql) {
      let bound = [];
      let stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async run() {
          if (sql.includes("INSERT INTO users")) {
            let [user_id, username, display_name, avatar, updated_at] = bound;
            let existing = users.get(user_id);
            users.set(user_id, {
              user_id,
              username,
              display_name,
              avatar: avatar || (existing && existing.avatar) || null,
              updated_at,
            });
            return {success: true};
          }
          if (sql.includes("INSERT INTO scope_members")) {
            let [scope_type, scope_id, user_id, joined_at, guild_nick, guild_avatar, verified_at] = bound;
            let k = `${scope_type}|${scope_id}|${user_id}`;
            let existing = scope_members.get(k);
            scope_members.set(k, {
              scope_type,
              scope_id,
              user_id,
              joined_at: existing ? existing.joined_at : joined_at,
              guild_nick: guild_nick !== undefined ? guild_nick : (existing ? existing.guild_nick : null),
              guild_avatar: guild_avatar !== undefined ? guild_avatar : (existing ? existing.guild_avatar : null),
              verified_at: verified_at || (existing ? existing.verified_at : joined_at),
            });
            return {success: true};
          }
          if (sql.includes("DELETE FROM scope_members")) {
            let [scope_id, user_id] = bound;
            scope_members.delete(`guild|${scope_id}|${user_id}`);
            return {success: true};
          }
          if (sql.includes("UPDATE scope_members") && sql.includes("SET verified_at")) {
            let [verified_at, scope_id, user_id] = bound;
            let existing = scope_members.get(`guild|${scope_id}|${user_id}`);
            if (existing) existing.verified_at = verified_at;
            return {success: true};
          }
          if (sql.includes("INSERT INTO challenges")) {
            challenges.set(bound[0], {challenge_id: bound[0], day_key: bound[14]});
            return {success: true};
          }
          if (sql.includes("UPDATE daily_subscriptions")) {
            let [last_posted_date, last_challenge_id, last_message_id, updated_at, guild_id] = bound;
            let sub = daily_subscriptions.get(guild_id);
            if (sub) {
              sub.last_posted_date = last_posted_date;
              sub.last_challenge_id = last_challenge_id;
              sub.last_message_id = last_message_id;
              sub.updated_at = updated_at;
            }
            return {success: true};
          }
          return {success: true};
        },
        async first() {
          if (sql.includes("SELECT COUNT(*) AS total") && sql.includes("FROM scope_members") && sql.includes("daily_runs")) {
            let [day_key, scope_type, scope_id] = bound;
            return {total: query_single_day_lb(day_key, scope_type, scope_id).length};
          }
          return null;
        },
        async all() {
          if (sql.includes("FROM daily_subscriptions") && sql.includes("WHERE enabled = 1")) {
            let [today] = bound;
            let results = Array.from(daily_subscriptions.values()).filter(
              (s) => s.enabled === 1 && (!s.last_posted_date || s.last_posted_date < today)
            );
            return {results};
          }
          if (sql.includes("INNER JOIN daily_runs r") && sql.includes("r.day_key >= ? AND r.day_key < ?")) {
            let [scope_type, scope_id, start_day, end_day_exclusive, max_day] = bound;
            return {
              results: query_scope_daily_runs(scope_type, scope_id, {
                start_day,
                end_day_exclusive,
                max_day,
              }),
            };
          }
          if (sql.includes("INNER JOIN daily_runs r") && sql.includes("AND r.day_key <= ?")) {
            let [scope_type, scope_id, max_day] = bound;
            return {
              results: query_scope_daily_runs(scope_type, scope_id, {max_day}),
            };
          }
          if (sql.includes("INNER JOIN daily_runs p") && sql.includes("AND p.day_key = ?")) {
            let [day_key, scope_type, scope_id, limit] = bound;
            return {results: query_single_day_lb(day_key, scope_type, scope_id, limit)};
          }
          return {results: []};
        },
      };
      return stmt;
    },
  };
}

test("period helpers validate, shift across years, and resolve user inputs", () => {
  assert.equal(is_valid_month_key("2026-12"), true);
  assert.equal(is_valid_month_key("2026-00"), false);
  assert.equal(is_valid_month_key("2026-13"), false);
  assert.equal(is_valid_month_key("2026-1"), false);

  assert.equal(shift_month_key("2026-12", 1), "2027-01");
  assert.equal(shift_month_key("2027-01", -1), "2026-12");

  // 2027-01-15 12:00 UTC (13:00 Vienna)
  let now_ms = Date.UTC(2027, 0, 15, 12, 0, 0);
  assert.deepEqual(resolve_period_input(undefined, now_ms), {ok: true, period: "2027-01"});
  assert.deepEqual(resolve_period_input("this_month", now_ms), {ok: true, period: "2027-01"});
  assert.deepEqual(resolve_period_input("last_month", now_ms), {ok: true, period: "2026-12"});
  assert.deepEqual(resolve_period_input("all", now_ms), {ok: true, period: "all"});
  assert.deepEqual(resolve_period_input("all-time", now_ms), {ok: true, period: "all"});
  assert.deepEqual(resolve_period_input("2026-12", now_ms), {ok: true, period: "2026-12"});

  let future = resolve_period_input("2027-02", now_ms);
  assert.equal(future.ok, false);
  let bad = resolve_period_input("yesterday", now_ms);
  assert.equal(bad.ok, false);
});

test("points_for_daily_rank awards F1 points on contested days and 1 pt on solo days", () => {
  assert.equal(points_for_daily_rank(1, 1), 1);
  assert.equal(points_for_daily_rank(1, 2), 10);
  assert.equal(points_for_daily_rank(2, 2), 6);
  assert.equal(points_for_daily_rank(3, 4), 4);
  assert.equal(points_for_daily_rank(4, 4), 3);
  assert.equal(points_for_daily_rank(5, 7), 2);
  assert.equal(points_for_daily_rank(6, 7), 1);
  assert.equal(points_for_daily_rank(10, 10), 1);
});

test("compute_daily_leaderboard_stats scores contested/solo days, streaks, photo finish, and rivals accurately", () => {
  // Today is 2026-12-05 in Europe/Vienna.
  let now_ms = Date.UTC(2026, 11, 5, 12, 0, 0);

  let rows = [
    // Dec 1 (solo day — Alice only -> 1 pt, 0 wins, 0 podiums, excluded from avg rank/gap)
    {user_id: "u1", display_name: "Alice", day_key: "2026-12-01", kart: "tux", time_ms: 50000, updated_at: 1},
    // Dec 2 (contested: Alice 1st, Bob 2nd by 24ms, Charlie 3rd, Dana 4th)
    {user_id: "u1", display_name: "Alice", day_key: "2026-12-02", kart: "tux", time_ms: 48000, updated_at: 1},
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-02", kart: "hexley", time_ms: 48024, updated_at: 2},
    {user_id: "u3", display_name: "Charlie", day_key: "2026-12-02", kart: "gnu", time_ms: 49200, updated_at: 3},
    {user_id: "u4", display_name: "Dana", day_key: "2026-12-02", kart: "kiki", time_ms: 51000, updated_at: 4},
    // Dec 3 (contested: Bob 1st, Alice 2nd by 500ms, Charlie 3rd)
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-03", kart: "hexley", time_ms: 52000, updated_at: 1},
    {user_id: "u1", display_name: "Alice", day_key: "2026-12-03", kart: "tux", time_ms: 52500, updated_at: 2},
    {user_id: "u3", display_name: "Charlie", day_key: "2026-12-03", kart: "gnu", time_ms: 53000, updated_at: 3},
    // Dec 4 (yesterday, contested: Bob 1st, Charlie 2nd by 1200ms)
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-04", kart: "wilber", time_ms: 45000, updated_at: 1},
    {user_id: "u3", display_name: "Charlie", day_key: "2026-12-04", kart: "gnu", time_ms: 46200, updated_at: 2},
    // Dec 5 (today — live, must NOT affect points/wins yet, MUST extend Bob's active streak to 4)
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-05", kart: "hexley", time_ms: 40000, updated_at: 1},
  ];

  let stats = compute_daily_leaderboard_stats(rows, {period: "2026-12", now_ms});

  assert.equal(stats.completed_days, 4);
  assert.equal(stats.total_streak_days, 5);
  assert.equal(stats.today_run_count, 1);
  assert.equal(stats.total_players, 4);

  // Standings order: Bob (6+10+10 = 26), Alice (1+10+6 = 17), Charlie (4+4+6 = 14), Dana (3)
  assert.deepEqual(
    stats.completed_entries.map((e) => [e.display_name, e.points, e.wins, e.podiums]),
    [
      ["Bob", 26, 2, 3],
      ["Alice", 17, 1, 2],
      ["Charlie", 14, 0, 3],
      ["Dana", 3, 0, 0],
    ]
  );

  let bob = stats.entries.find((e) => e.user_id === "u2");
  let alice = stats.entries.find((e) => e.user_id === "u1");
  let charlie = stats.entries.find((e) => e.user_id === "u3");

  // Streaks: Bob played Dec 2-5 -> active 4, best 4.
  // Charlie played Dec 2-4 (played yesterday!) -> active 3, best 3.
  // Alice played Dec 1-3 (missed yesterday & today) -> active 0, best 3.
  assert.equal(bob.current_streak, 4);
  assert.equal(bob.best_streak, 4);
  assert.equal(charlie.current_streak, 3);
  assert.equal(charlie.best_streak, 3);
  assert.equal(alice.current_streak, 0);
  assert.equal(alice.best_streak, 3);

  // Alice's solo day on Dec 1 must not inflate avg_rank (contested days: #1 and #2 -> avg 1.5)
  assert.equal(alice.contested_days, 2);
  assert.equal(alice.solo_days, 1);
  assert.equal(alice.avg_rank, 1.5);
  assert.equal(alice.avg_gap_ms, 250);

  // Closest finish: Dec 2 Alice over Bob by 24ms
  assert.deepEqual(stats.closest_finish, {
    day_key: "2026-12-02",
    winner_id: "u1",
    winner_name: "Alice",
    runner_up_id: "u2",
    runner_up_name: "Bob",
    gap_ms: 24,
  });

  // Longest streak highlight: Bob (4 days)
  assert.equal(stats.longest_streak.display_name, "Bob");
  assert.equal(stats.longest_streak.best_streak, 4);

  // Favorite kart: Bob used hexley 3 times (Dec 2, 3, 5) vs wilber 1 time
  assert.deepEqual(bob.favorite_kart, {kart: "hexley", count: 3});

  // Closest rival for Bob: Charlie (3 shared contested days: Dec 2, 3, 4 — Bob won all 3)
  assert.deepEqual(bob.closest_rival, {
    user_id: "u3",
    display_name: "Charlie",
    shared_days: 3,
    wins: 3,
    losses: 0,
  });
});

test("Option A embeds have podium fields, Standings field, zero em dashes, and unique text-only buttons", () => {
  let now_ms = Date.UTC(2026, 11, 5, 12, 0, 0);
  let rows = [
    {user_id: "u1", display_name: "Alice", day_key: "2026-12-02", kart: "tux", time_ms: 48000, updated_at: 1},
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-02", kart: "hexley", time_ms: 48024, updated_at: 2},
    {user_id: "u3", display_name: "Charlie", day_key: "2026-12-02", kart: "gnu", time_ms: 49200, updated_at: 3},
    {user_id: "u4", display_name: "Dana", day_key: "2026-12-02", kart: "kiki", time_ms: 51000, updated_at: 4},
    {user_id: "u1", display_name: "Alice", day_key: "2026-12-03", kart: "tux", time_ms: 49000, updated_at: 1},
    {user_id: "u2", display_name: "Bob", day_key: "2026-12-03", kart: "hexley", time_ms: 49500, updated_at: 2},
  ];
  let stats = compute_daily_leaderboard_stats(rows, {period: "2026-12", now_ms});

  for (let view of ["pts", "wins", "streak"]) {
    let embed = build_daily_leaderboard_embed(stats, {view});
    assert_no_em_dashes(embed);
    assert.equal(embed.title, "Daily Leaderboard");
    assert.ok(embed.author && embed.author.name.includes("December 2026"));

    // First 3 fields are inline podium cards
    assert.equal(embed.fields[0].inline, true);
    assert.equal(embed.fields[1].inline, true);
    assert.equal(embed.fields[2].inline, true);
    assert.ok(embed.fields[0].name.startsWith("🥇 "));
    assert.ok(embed.fields[1].name.startsWith("🥈 "));
    assert.ok(embed.fields[2].name.startsWith("🥉 "));

    // #4 goes into full-width Standings field
    let standings_field = embed.fields.find((f) => f.name === "Standings");
    assert.ok(standings_field);
    assert.equal(standings_field.inline, false);
    assert.ok(standings_field.value.includes("Dana"));

    // Highlights present
    assert.ok(embed.fields.some((f) => f.name === "Longest Streak" && f.inline === true));
    assert.ok(embed.fields.some((f) => f.name === "Closest Finish" && f.inline === true));

    // Components: unique custom_ids, text-only, Prev disabled at DAILY_EPOCH_MONTH
    let components = build_daily_leaderboard_components({
      period: "2026-12",
      view,
      current_month: "2026-12",
    });
    assert.equal(components.length, 2);
    assert_unique_component_ids(components);
    assert.equal(components[0].components[0].disabled, true); // Prev disabled at epoch
    assert.equal(components[0].components[2].disabled, true); // Next disabled at current month

    // All components parse cleanly
    for (let row of components) {
      for (let btn of row.components) {
        let parsed = parse_daily_leaderboard_custom_id(btn.custom_id);
        assert.ok(parsed, `Failed to parse custom_id ${btn.custom_id}`);
      }
    }
  }

  // Personal stats embed also has zero em dashes and expected inline fields
  let my_embed = build_daily_personal_stats_embed(stats, "u2", "Bob");
  assert_no_em_dashes(my_embed);
  assert.equal(my_embed.title, "Daily Stats: Bob");
  assert.ok(my_embed.fields.some((f) => f.name === "Rank" && f.value === "#2 of 4"));
  assert.ok(my_embed.fields.some((f) => f.name === "Closest Rival" && f.value.includes("Alice")));

  // User with no runs gets friendly empty personal card
  let empty_embed = build_daily_personal_stats_embed(stats, "u_unknown", "Newbie");
  assert_no_em_dashes(empty_embed);
  assert.ok(empty_embed.description.includes("/daily"));
});

test("/leaderboard slash command, interactive UPDATE_MESSAGE tabs, My Stats, and member pruning work end-to-end", async () => {
  let {privateKey, publicKeyHex} = await generate_ed25519_keypair();
  let db = create_leaderboard_mock_db();
  let now_ms = Date.UTC(2027, 0, 10, 12, 0, 0); // 2027-01-10 Vienna

  // Seed December 2026 and January 2027 runs, plus a departed member ("u_left")
  db.seed_member({user_id: "u1", display_name: "Alice", verified_at: now_ms});
  db.seed_member({user_id: "u2", display_name: "Bob", verified_at: now_ms});
  db.seed_member({user_id: "u_left", display_name: "GhostUser", verified_at: 0}); // stale -> will 404

  db.seed_run({day_key: "2026-12-20", user_id: "u1", time_ms: 40000, kart: "tux"});
  db.seed_run({day_key: "2026-12-20", user_id: "u2", time_ms: 41000, kart: "gnu"});
  db.seed_run({day_key: "2027-01-05", user_id: "u_left", time_ms: 35000, kart: "tux"});
  db.seed_run({day_key: "2027-01-05", user_id: "u1", time_ms: 40000, kart: "tux"});
  db.seed_run({day_key: "2027-01-05", user_id: "u2", time_ms: 40500, kart: "hexley"});
  db.seed_run({day_key: "2027-01-09", user_id: "u2", time_ms: 41000, kart: "hexley"});
  db.seed_run({day_key: "2027-01-09", user_id: "u1", time_ms: 41050, kart: "tux"});

  let fetch_impl = async (url) => {
    if (String(url).includes("/members/u_left")) {
      return new Response(JSON.stringify({code: 10007}), {status: 404});
    }
    return new Response(JSON.stringify({user: {id: "ok"}}), {status: 200});
  };

  let env = {
    DISCORD_PUBLIC_KEY: publicKeyHex,
    DISCORD_CLIENT_ID: "app_123",
    DISCORD_BOT_TOKEN: "bot_secret",
    TIME_TRIALS_DB: db,
  };

  // 1. Run /leaderboard (default: current month 2027-01, Points view)
  let cmd_req = await make_signed_interaction(
    {
      type: 2,
      token: "tok_lb_1",
      guild_id: "guild_1",
      channel_id: "chan_1",
      authorizing_integration_owners: {"0": "guild_1"},
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {name: "leaderboard", options: []},
    },
    {privateKey}
  );
  let cmd_resp = await handleInteractions({request: cmd_req, env, now_ms, fetch_impl});
  assert.equal(cmd_resp.status, 200);
  let cmd_body = await cmd_resp.json();
  assert.equal(cmd_body.type, 4); // CHANNEL_MESSAGE_WITH_SOURCE
  let embed = cmd_body.data.embeds[0];
  assert_no_em_dashes(embed);
  assert.equal(embed.author.name, "January 2027");

  // Departed user u_left must be pruned and excluded from January standings!
  let field_names = embed.fields.map((f) => f.name);
  assert.ok(!field_names.some((n) => n.includes("GhostUser")));
  assert.ok(field_names.some((n) => n.includes("Alice")));
  assert.ok(field_names.some((n) => n.includes("Bob")));

  // Prev button enabled in Jan 2027 (can navigate back to Dec 2026)
  let prev_btn = cmd_body.data.components[0].components[0];
  assert.equal(prev_btn.label, "Prev");
  assert.equal(prev_btn.disabled, false);
  assert.equal(prev_btn.custom_id, "tt:dlb:prev:pts:2026-12");

  // 2. Click "Prev" button -> UPDATE_MESSAGE (type 7) showing December 2026
  let prev_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_lb_2",
      guild_id: "guild_1",
      channel_id: "chan_1",
      authorizing_integration_owners: {"0": "guild_1"},
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {custom_id: prev_btn.custom_id},
    },
    {privateKey}
  );
  let prev_resp = await handleInteractions({request: prev_req, env, now_ms, fetch_impl});
  let prev_body = await prev_resp.json();
  assert.equal(prev_body.type, 7); // UPDATE_MESSAGE
  assert.equal(prev_body.data.embeds[0].author.name, "December 2026");

  // 3. Click "Streaks" on All-Time -> UPDATE_MESSAGE showing All-Time • Streaks
  let streak_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_lb_3",
      guild_id: "guild_1",
      channel_id: "chan_1",
      authorizing_integration_owners: {"0": "guild_1"},
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {custom_id: "tt:dlb:view:streak:all"},
    },
    {privateKey}
  );
  let streak_resp = await handleInteractions({request: streak_req, env, now_ms, fetch_impl});
  let streak_body = await streak_resp.json();
  assert.equal(streak_body.type, 7);
  assert.equal(streak_body.data.embeds[0].author.name, "All-Time • Streaks");

  // 4. Click "My Stats" -> ephemeral (flags: 64) personal card for Bob
  let me_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_lb_4",
      guild_id: "guild_1",
      channel_id: "chan_1",
      authorizing_integration_owners: {"0": "guild_1"},
      member: {user: {id: "u2", username: "bob", global_name: "Bob"}},
      data: {custom_id: "tt:dlb_me:2027-01"},
    },
    {privateKey}
  );
  let me_resp = await handleInteractions({request: me_req, env, now_ms, fetch_impl});
  let me_body = await me_resp.json();
  assert.equal(me_body.type, 4);
  assert.equal(me_body.data.flags, 64);
  assert.equal(me_body.data.embeds[0].title, "Daily Stats: Bob");
  assert_no_em_dashes(me_body.data.embeds[0]);

  // 5. Click monthly recap tab -> keeps recap_only single Action Row and Final Results header
  let recap_req = await make_signed_interaction(
    {
      type: 3,
      token: "tok_lb_5",
      guild_id: "guild_1",
      channel_id: "chan_1",
      authorizing_integration_owners: {"0": "guild_1"},
      member: {user: {id: "u1", username: "alice", global_name: "Alice"}},
      data: {custom_id: "tt:dlb:recap:wins:2026-12"},
    },
    {privateKey}
  );
  let recap_resp = await handleInteractions({request: recap_req, env, now_ms, fetch_impl});
  let recap_body = await recap_resp.json();
  assert.equal(recap_body.type, 7);
  assert.equal(recap_body.data.embeds[0].author.name, "December 2026 (Final Results) • Wins & Pace");
  assert.equal(recap_body.data.components.length, 1);
});

test("handleDailyCron posts automated Monthly Recap on the 1st of a new month and skips on other days", async () => {
  let db = create_leaderboard_mock_db();
  // 2027-01-01 00:05 Europe/Vienna = 2026-12-31 23:05 UTC
  let jan1_ms = Date.UTC(2026, 11, 31, 23, 5, 0);

  db._state.daily_subscriptions.set("guild_1", {
    guild_id: "guild_1",
    channel_id: "chan_daily",
    enabled: 1,
    announce_first: 1,
    ping_role_id: null,
    last_posted_date: "2026-12-31",
    last_challenge_id: "chal_dec31",
    last_message_id: "msg_dec31",
    updated_by: "u1",
    updated_at: jan1_ms - 86400000,
  });

  db.seed_member({user_id: "u1", display_name: "Alice", verified_at: jan1_ms});
  db.seed_member({user_id: "u2", display_name: "Bob", verified_at: jan1_ms});
  db.seed_run({day_key: "2026-12-30", user_id: "u1", time_ms: 42000, kart: "tux"});
  db.seed_run({day_key: "2026-12-30", user_id: "u2", time_ms: 42100, kart: "gnu"});
  db.seed_run({day_key: "2026-12-31", user_id: "u2", time_ms: 45000, kart: "gnu"});
  db.seed_run({day_key: "2026-12-31", user_id: "u1", time_ms: 45200, kart: "tux"});

  let posted_messages = [];
  let fetch_impl = async (url, init = {}) => {
    let u = String(url);
    if (u.includes("/members/")) {
      return new Response(JSON.stringify({user: {id: "ok"}}), {status: 200});
    }
    if (init.method === "POST" && u.endsWith("/messages")) {
      let body = JSON.parse(init.body);
      posted_messages.push(body);
      return new Response(JSON.stringify({id: `msg_${posted_messages.length}`}), {status: 200});
    }
    if (init.method === "PATCH") {
      return new Response(JSON.stringify({id: "msg_dec31"}), {status: 200});
    }
    return new Response(JSON.stringify({}), {status: 200});
  };

  let env = {
    DISCORD_BOT_TOKEN: "bot_secret",
    TIME_TRIALS_DB: db,
  };

  let res1 = await handleDailyCron({env, now_ms: jan1_ms, fetch_impl});
  assert.equal(res1.today, "2027-01-01");
  assert.equal(res1.recaps, 1); // Dec 31 daily recap
  assert.equal(res1.monthly_recaps, 1); // Dec 2026 monthly recap
  assert.equal(res1.posted, 1); // Jan 1 new daily

  // Find the monthly recap message
  let monthly_msg = posted_messages.find(
    (m) => m.embeds && m.embeds[0] && m.embeds[0].title === "Daily Leaderboard"
  );
  assert.ok(monthly_msg, "Expected Monthly Recap message on Jan 1");
  assert.equal(monthly_msg.embeds[0].author.name, "December 2026 (Final Results)");
  assert_no_em_dashes(monthly_msg.embeds[0]);
  assert.equal(monthly_msg.components.length, 1);
  assert_unique_component_ids(monthly_msg.components);
  assert.equal(monthly_msg.components[0].components[0].custom_id, "tt:dlb:recap:pts:2026-12");

  // Running cron again same day is idempotent (0 new messages)
  let count_before = posted_messages.length;
  let res1_retry = await handleDailyCron({env, now_ms: jan1_ms + 3600000, fetch_impl});
  assert.equal(res1_retry.monthly_recaps, 0);
  assert.equal(posted_messages.length, count_before);

  // On Jan 2, no monthly recap is posted
  let jan2_ms = Date.UTC(2027, 0, 1, 23, 5, 0); // 2027-01-02 00:05 Vienna
  let res2 = await handleDailyCron({env, now_ms: jan2_ms, fetch_impl});
  assert.equal(res2.today, "2027-01-02");
  assert.equal(res2.monthly_recaps, 0);
  assert.equal(res2.posted, 1);
});

test("register-commands exports /leaderboard with period and view options", () => {
  let lb_cmd = COMMANDS.find((c) => c.name === "leaderboard" && c.type === 1);
  assert.ok(lb_cmd, "Expected /leaderboard command definition");
  assert.deepEqual(lb_cmd.integration_types, [0, 1]);
  assert.deepEqual(lb_cmd.contexts, [0, 1, 2]);
  assert.ok(lb_cmd.options.some((o) => o.name === "period" && o.type === 3));
  assert.ok(lb_cmd.options.some((o) => o.name === "view" && o.type === 3 && o.choices.length === 3));
  assert.ok(DAILY_EPOCH_MONTH === "2026-12");
});
