import test from "node:test";
import assert from "node:assert/strict";
import { query_daily_scope_leaderboard } from "../../worker/domains/time-trials/queries.mjs";
import { handleTimeTrials } from "../../worker/routes/time-trials.mjs";
import {
  MEMBER_VERIFY_TTL_MS,
  verify_guild_scope_members,
  query_verified_leaderboard,
} from "../../worker/db/member-verification.mjs";
import { handleDailyCron } from "../../worker/jobs/daily-cron.mjs";
import { handleInteractions } from "../../worker/interactions/router.mjs";
import { sign_jwt } from "../../worker/lib/jwt.mjs";

const TEST_JWT_SECRET = "member-verification-test-secret-0123456789";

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

function create_mock_db() {
  let users = new Map();
  let user_pbs = new Map();
  let daily_runs = new Map();
  let scope_members = new Map();
  let challenges = new Map();
  let pending_launches = new Map();
  let daily_subscriptions = new Map();

  function query_daily_lb(day_key, scope_type, scope_id, limit) {
    let rows = [];
    for (let run of daily_runs.values()) {
      let sm = scope_members.get(`${scope_type}|${scope_id}|${run.user_id}`);
      if (run.day_key === day_key && sm) {
        let u = users.get(run.user_id) || {username: "Player", display_name: "Player", avatar: null};
        rows.push({
          user_id: run.user_id,
          display_name: u.display_name,
          username: u.username,
          avatar: u.avatar || null,
          guild_nick: sm.guild_nick || null,
          guild_avatar: sm.guild_avatar || null,
          verified_at: Number(sm.verified_at || 0),
          run_id: run.run_id,
          kart: run.kart,
          kart_color: run.kart_color,
          time_ms: run.time_ms,
          updated_at: run.updated_at,
        });
      }
    }
    rows.sort((a, b) => a.time_ms - b.time_ms || a.updated_at - b.updated_at);
    return typeof limit === "number" ? rows.slice(0, limit) : rows;
  }

  return {
    _state: {
      users,
      user_pbs,
      daily_runs,
      scope_members,
      challenges,
      pending_launches,
      daily_subscriptions,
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
              avatar: avatar || (prev && prev.avatar) || null,
              updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO scope_members")) {
            let [scope_type, scope_id, user_id, joined_at, guild_nick, guild_avatar, verified_at] = bound;
            let key = `${scope_type}|${scope_id}|${user_id}`;
            let prev = scope_members.get(key);
            let next_verified = Math.max(
              Number((prev && prev.verified_at) || 0),
              Number(verified_at !== undefined ? verified_at : joined_at || 0)
            );
            if (!prev || norm.includes("guild_nick = excluded.guild_nick")) {
              scope_members.set(key, {
                guild_nick: guild_nick || null,
                guild_avatar: guild_avatar || null,
                verified_at: next_verified,
              });
            }
            else if (norm.includes("DO UPDATE")) {
              scope_members.set(key, {...prev, verified_at: next_verified});
            }
          }
          else if (norm.startsWith("UPDATE scope_members")) {
            if (norm.includes("SET guild_nick = ?, guild_avatar = ?, verified_at = ?")) {
              let [guild_nick, guild_avatar, verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              if (scope_members.has(key)) {
                scope_members.set(key, {
                  guild_nick: guild_nick || null,
                  guild_avatar: guild_avatar || null,
                  verified_at: Number(verified_at || 0),
                });
              }
            }
            else if (norm.includes("SET verified_at = MAX(verified_at, ?)")) {
              let [verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              let prev = scope_members.get(key);
              if (prev) {
                scope_members.set(key, {
                  ...prev,
                  verified_at: Math.max(Number(prev.verified_at || 0), Number(verified_at || 0)),
                });
              }
            }
            else if (norm.includes("SET verified_at = ?")) {
              let [verified_at, scope_id, user_id] = bound;
              let key = `guild|${scope_id}|${user_id}`;
              let prev = scope_members.get(key);
              if (prev) {
                scope_members.set(key, {...prev, verified_at: Number(verified_at || 0)});
              }
            }
          }
          else if (norm.startsWith("DELETE FROM scope_members")) {
            let [scope_id, user_id] = bound;
            scope_members.delete(`guild|${scope_id}|${user_id}`);
          }
          else if (norm.startsWith("INSERT INTO daily_runs")) {
            let [day_key, user_id, run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at] = bound;
            daily_runs.set(`${day_key}|${user_id}`, {
              day_key, user_id, run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO user_pbs")) {
            let [user_id, track, difficulty, laps, reverse, run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at] = bound;
            user_pbs.set(`${user_id}|${track}|${difficulty}|${laps}|${reverse}`, {
              user_id, track, difficulty, laps, reverse, run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at,
            });
          }
          else if (norm.startsWith("INSERT INTO challenges")) {
            let [
              challenge_id, scope_type, scope_id, channel_id, message_id,
              track, difficulty, laps, reverse, created_by, created_at,
              interaction_token, token_expires_at,
              challenge_type, day_key, kart_rule_type, kart_rule_value,
            ] = bound;
            challenges.set(challenge_id, {
              challenge_id, scope_type, scope_id, channel_id, message_id,
              track, difficulty, laps, reverse, created_by, created_at,
              interaction_token, token_expires_at,
              challenge_type: challenge_type || "standard",
              day_key: day_key || null,
              kart_rule_type: kart_rule_type || "any",
              kart_rule_value: kart_rule_value || null,
            });
          }
          else if (norm.startsWith("UPDATE daily_subscriptions SET last_posted_date")) {
            let [last_posted_date, last_challenge_id, last_message_id, updated_at, guild_id] = bound;
            let row = daily_subscriptions.get(guild_id);
            if (row) {
              row.last_posted_date = last_posted_date;
              row.last_challenge_id = last_challenge_id;
              row.last_message_id = last_message_id;
              row.updated_at = updated_at;
            }
          }
          return {success: true};
        },
        async all() {
          if (norm.includes("FROM scope_members sm INNER JOIN daily_runs p")) {
            let [day_key, scope_type, scope_id, limit] = bound;
            return {results: query_daily_lb(day_key, scope_type, scope_id, limit)};
          }
          if (norm.includes("FROM daily_subscriptions WHERE enabled = 1")) {
            let [today] = bound;
            let out = [];
            for (let sub of daily_subscriptions.values()) {
              if (sub.enabled === 1 && (!sub.last_posted_date || sub.last_posted_date < today)) {
                out.push({...sub});
              }
            }
            return {results: out};
          }
          return {results: []};
        },
        async first() {
          if (norm.startsWith("SELECT COUNT(*) AS total FROM scope_members sm INNER JOIN daily_runs")) {
            let [day_key, scope_type, scope_id] = bound;
            return {total: query_daily_lb(day_key, scope_type, scope_id).length};
          }
          if (norm.startsWith("SELECT * FROM challenges WHERE challenge_id = ?")) {
            return challenges.get(bound[0]) || null;
          }
          if (norm.startsWith("SELECT run_id, time_ms, r2_key FROM user_pbs")) {
            let [user_id, track, difficulty, laps, reverse] = bound;
            return user_pbs.get(`${user_id}|${track}|${difficulty}|${laps}|${reverse}`) || null;
          }
          if (norm.startsWith("SELECT run_id, time_ms, r2_key FROM daily_runs")) {
            let [day_key, user_id] = bound;
            return daily_runs.get(`${day_key}|${user_id}`) || null;
          }
          if (norm.startsWith("SELECT message_id, interaction_token, token_expires_at, followups_used FROM pending_launches")) {
            let [user_id, channel_id] = bound;
            return pending_launches.get(`${user_id}|${channel_id}`) || null;
          }
          if (norm.startsWith("SELECT u.user_id, u.display_name, u.username, u.avatar, sm.guild_nick, sm.guild_avatar FROM users u")) {
            let [scope_type, scope_id, user_id] = bound;
            let u = users.get(user_id);
            if (!u) return null;
            let sm = scope_members.get(`${scope_type}|${scope_id}|${user_id}`);
            return {
              ...u,
              guild_nick: sm ? sm.guild_nick : null,
              guild_avatar: sm ? sm.guild_avatar : null,
            };
          }
          return null;
        },
      };
      return stmt;
    },
  };
}

function create_mock_r2() {
  let blobs = new Map();
  return {
    _blobs: blobs,
    async put(key, value) {
      blobs.set(key, value);
    },
    async get(key) {
      if (!blobs.has(key)) return null;
      return {body: blobs.get(key)};
    },
    async delete(key) {
      blobs.delete(key);
    },
  };
}

test("verify_guild_scope_members prunes 404/10007 departed members, refreshes 200 profiles, and caches TTL", async () => {
  let db = create_mock_db();
  let now = 1_700_000_000_000;
  let stale_ts = now - MEMBER_VERIFY_TTL_MS - 10_000;
  let fresh_ts = now - 60_000;

  db._state.users.set("u_left", {user_id: "u_left", username: "leaver", display_name: "Leaver", avatar: null});
  db._state.users.set("u_stay", {user_id: "u_stay", username: "stayer", display_name: "Stayer", avatar: "old_av"});
  db._state.users.set("u_fresh", {user_id: "u_fresh", username: "fresh", display_name: "Fresh", avatar: null});

  // u_left is in BOTH guild_1 (left) and guild_2 (still there) to verify canonical runs & other guilds stay intact
  db._state.scope_members.set("guild|g1|u_left", {guild_nick: null, guild_avatar: null, verified_at: stale_ts});
  db._state.scope_members.set("guild|g2|u_left", {guild_nick: "StillHere", guild_avatar: null, verified_at: fresh_ts});
  db._state.scope_members.set("guild|g1|u_stay", {guild_nick: "OldNick", guild_avatar: null, verified_at: stale_ts});
  db._state.scope_members.set("guild|g1|u_fresh", {guild_nick: null, guild_avatar: null, verified_at: fresh_ts});

  for (let [uid, ms] of [["u_left", 50000], ["u_stay", 55000], ["u_fresh", 60000]]) {
    db._state.daily_runs.set(`2026-12-02|${uid}`, {
      day_key: "2026-12-02",
      user_id: uid,
      run_id: `r_${uid}`,
      kart: "tux",
      kart_color: 0,
      time_ms: ms,
      r2_key: `replays/daily/2026-12-02/r_${uid}.replay.gz`,
      replay_version: 4,
      updated_at: now - 1000,
    });
  }

  let api_calls = [];
  let fetch_impl = async (url) => {
    api_calls.push(String(url));
    if (url.endsWith("/guilds/g1/members/u_left")) {
      return new Response(JSON.stringify({message: "Unknown Member", code: 10007}), {status: 404});
    }
    if (url.endsWith("/guilds/g1/members/u_stay")) {
      return new Response(
        JSON.stringify({
          nick: "NewNick",
          avatar: "new_guild_av",
          user: {id: "u_stay", username: "stayer", global_name: "Stayer", avatar: "new_global_av"},
        }),
        {status: 200}
      );
    }
    throw new Error(`Unexpected Discord API call: ${url}`);
  };

  let env = {TIME_TRIALS_DB: db, DISCORD_BOT_TOKEN: "bot_123"};
  let lb = await query_verified_leaderboard({
    env,
    scope_type: "guild",
    scope_id: "g1",
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      query_daily_scope_leaderboard(db, {
        scope_type: "guild",
        scope_id: "g1",
        day_key: "2026-12-02",
        limit: 10,
      }),
  });

  // u_fresh was skipped because verified_at was within TTL; only u_left and u_stay were checked
  assert.equal(api_calls.length, 2);
  assert.equal(lb.total_players, 2);
  assert.deepEqual(
    lb.entries.map((e) => ({rank: e.rank, user_id: e.user_id, display_name: e.display_name, guild_avatar: e.guild_avatar})),
    [
      {rank: 1, user_id: "u_stay", display_name: "NewNick", guild_avatar: "new_guild_av"},
      {rank: 2, user_id: "u_fresh", display_name: "Fresh", guild_avatar: null},
    ]
  );

  // u_left was removed from g1, but their canonical daily_run and g2 membership are untouched
  assert.equal(db._state.scope_members.has("guild|g1|u_left"), false);
  assert.equal(db._state.scope_members.has("guild|g2|u_left"), true);
  assert.equal(db._state.daily_runs.has("2026-12-02|u_left"), true);

  // Subsequent query within TTL makes ZERO Discord API calls
  let lb2 = await query_verified_leaderboard({
    env,
    scope_type: "guild",
    scope_id: "g1",
    now_ms: now + 60_000,
    fetch_impl,
    query_fn: () =>
      query_daily_scope_leaderboard(db, {
        scope_type: "guild",
        scope_id: "g1",
        day_key: "2026-12-02",
        limit: 10,
      }),
  });
  assert.equal(api_calls.length, 2);
  assert.equal(lb2.total_players, 2);
});

test("verify_guild_scope_members short-circuits on 403 / 10004 (bot not in guild) without deleting members and applies cooldown", async () => {
  let db = create_mock_db();
  let now = 1_700_000_000_000;
  let stale_ts = now - MEMBER_VERIFY_TTL_MS - 5000;

  for (let uid of ["u1", "u2", "u3"]) {
    db._state.users.set(uid, {user_id: uid, username: uid, display_name: uid, avatar: null});
    db._state.scope_members.set(`guild|g_nobot|${uid}`, {guild_nick: null, guild_avatar: null, verified_at: stale_ts});
  }

  let calls = 0;
  let res = await verify_guild_scope_members({
    db,
    bot_token: "bot_123",
    guild_id: "g_nobot",
    entries: [{user_id: "u1"}, {user_id: "u2"}, {user_id: "u3"}],
    member_verified_at: new Map([["u1", stale_ts], ["u2", stale_ts], ["u3", stale_ts]]),
    now_ms: now,
    fetch_impl: async () => {
      calls++;
      return new Response(JSON.stringify({message: "Unknown Guild", code: 10004}), {status: 404});
    },
  });

  // Short-circuited after the very first call
  assert.equal(calls, 1);
  assert.equal(res.bot_in_guild, false);
  assert.equal(res.removed, 0);
  assert.equal(res.changed, false);

  // All 3 members preserved AND stamped with verified_at cooldown so user-installed servers don't spam Discord
  for (let uid of ["u1", "u2", "u3"]) {
    let sm = db._state.scope_members.get(`guild|g_nobot|${uid}`);
    assert.ok(sm);
    assert.equal(sm.verified_at, now);
  }
});

test("verify_guild_scope_members fails open on 500 / 429 / non-JSON 404 without deleting or stamping verified_at", async () => {
  let db = create_mock_db();
  let now = 1_700_000_000_000;
  let stale_ts = now - MEMBER_VERIFY_TTL_MS - 5000;

  db._state.scope_members.set("guild|g_err|u1", {guild_nick: "KeepMe", guild_avatar: null, verified_at: stale_ts});
  db._state.scope_members.set("guild|g_err|u2", {guild_nick: "KeepMe2", guild_avatar: null, verified_at: stale_ts});

  for (let resp_factory of [
    () => new Response("Internal Server Error", {status: 500}),
    () => new Response(JSON.stringify({message: "rate limited"}), {status: 429}),
    () => new Response("<html>404 Not Found</html>", {status: 404}),
  ]) {
    let calls = 0;
    let res = await verify_guild_scope_members({
      db,
      bot_token: "bot_123",
      guild_id: "g_err",
      entries: [{user_id: "u1"}, {user_id: "u2"}],
      member_verified_at: new Map([["u1", stale_ts], ["u2", stale_ts]]),
      now_ms: now,
      fetch_impl: async () => {
        calls++;
        return resp_factory();
      },
    });
    assert.equal(calls, 1);
    assert.equal(res.aborted, true);
    assert.equal(res.removed, 0);
    assert.equal(db._state.scope_members.get("guild|g_err|u1").verified_at, stale_ts);
    assert.equal(db._state.scope_members.get("guild|g_err|u2").verified_at, stale_ts);
  }
});

test("handleDailyCron force-verifies yesterday's leaderboard even within TTL and excludes departed members from recap", async () => {
  let db = create_mock_db();
  let r2 = create_mock_r2();
  let now_ms = Date.UTC(2026, 11, 2, 23, 0, 5); // 2026-12-03 00:00:05 Vienna

  db._state.users.set("u_left", {user_id: "u_left", username: "ghost", display_name: "GhostPlayer", avatar: null});
  db._state.users.set("u_here", {user_id: "u_here", username: "bob", display_name: "Bob", avatar: null});
  // Even though u_left was verified just 1 hour ago, midnight cron force-checks (ttl_ms: 0)
  db._state.scope_members.set("guild|g_cron|u_left", {guild_nick: null, guild_avatar: null, verified_at: now_ms - 3_600_000});
  db._state.scope_members.set("guild|g_cron|u_here", {guild_nick: "OldBob", guild_avatar: null, verified_at: now_ms - 3_600_000});

  db._state.daily_runs.set("2026-12-02|u_left", {
    day_key: "2026-12-02",
    user_id: "u_left",
    run_id: "r_left",
    kart: "tux",
    kart_color: 0,
    time_ms: 49_000, // Would have been #1 if not pruned!
    r2_key: "replays/daily/2026-12-02/r_left.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 7_200_000,
  });
  db._state.daily_runs.set("2026-12-02|u_here", {
    day_key: "2026-12-02",
    user_id: "u_here",
    run_id: "r_here",
    kart: "nolok",
    kart_color: 0,
    time_ms: 52_000,
    r2_key: "replays/daily/2026-12-02/r_here.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 7_200_000,
  });

  db._state.daily_subscriptions.set("g_cron", {
    guild_id: "g_cron",
    channel_id: "ch_cron",
    enabled: 1,
    announce_first: 1,
    last_posted_date: "2026-12-02",
    last_challenge_id: "prev_ch",
    last_message_id: "prev_msg",
    updated_by: "u_here",
    updated_at: now_ms - 86_400_000,
  });

  let posted_messages = [];
  let fetch_impl = async (url, init = {}) => {
    if (String(url).includes("/guilds/g_cron/members/u_left")) {
      return new Response(JSON.stringify({message: "Unknown Member", code: 10007}), {status: 404});
    }
    if (String(url).includes("/guilds/g_cron/members/u_here")) {
      return new Response(
        JSON.stringify({nick: "ChampionBob", avatar: null, user: {id: "u_here", username: "bob", global_name: "Bob", avatar: null}}),
        {status: 200}
      );
    }
    let body = init.body ? JSON.parse(init.body) : null;
    posted_messages.push({url: String(url), method: init.method, body});
    return new Response(JSON.stringify({id: `msg_${posted_messages.length}`}), {status: 200});
  };

  let res = await handleDailyCron({
    env: {
      DISCORD_BOT_TOKEN: "bot_123",
      PUBLIC_ORIGIN: "https://stk.example.workers.dev",
      TIME_TRIALS_DB: db,
      REPLAYS: r2,
    },
    now_ms,
    fetch_impl,
  });

  assert.equal(res.recaps, 1);
  assert.equal(res.errors, 0);
  assert.equal(db._state.scope_members.has("guild|g_cron|u_left"), false);

  let recap = posted_messages.find((m) => m.method === "POST" && m.body.embeds[0].title.includes("Final Results"));
  assert.ok(recap);
  let desc = recap.body.embeds[0].description;
  assert.ok(!desc.includes("GhostPlayer"), "Departed member should not appear in midnight recap");
  assert.ok(desc.includes("ChampionBob"), "Remaining member should be promoted to #1 with refreshed nickname");
});

test("/daily skips verification on user-installed interactions and respects verify_wait_ms timeout fail-open", async () => {
  let kp = await generate_ed25519_keypair();
  let db = create_mock_db();
  let now_ms = Date.UTC(2026, 11, 2, 12, 0, 0);
  let stale_ts = now_ms - MEMBER_VERIFY_TTL_MS - 10_000;

  db._state.users.set("u_left", {user_id: "u_left", username: "leaver", display_name: "Leaver", avatar: null});
  db._state.scope_members.set("guild|g_int|u_left", {guild_nick: null, guild_avatar: null, verified_at: stale_ts});
  db._state.daily_runs.set("2026-12-02|u_left", {
    day_key: "2026-12-02",
    user_id: "u_left",
    run_id: "r_left",
    kart: "tux",
    kart_color: 0,
    time_ms: 51_000,
    r2_key: "replays/daily/2026-12-02/r_left.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 5000,
  });

  let env = {
    DISCORD_PUBLIC_KEY: kp.publicKeyHex,
    DISCORD_BOT_TOKEN: "bot_123",
    TIME_TRIALS_DB: db,
  };

  // 1. User-install-only interaction (authorizing_integration_owners lacks "0") -> zero member API calls
  let user_install_calls = 0;
  let user_install_req = await make_signed_interaction(
    {
      type: 2,
      token: "tok_u",
      guild_id: "g_int",
      channel_id: "ch_int",
      authorizing_integration_owners: {"1": "u_caller"},
      member: {user: {id: "u_caller", username: "caller", global_name: "Caller"}},
      data: {name: "daily", options: []},
    },
    kp
  );
  let r1 = await handleInteractions({
    request: user_install_req,
    env,
    now_ms,
    fetch_impl: async () => {
      user_install_calls++;
      return new Response("{}", {status: 403});
    },
  });
  assert.equal(r1.status, 200);
  assert.equal(user_install_calls, 0);

  // 2. Slow Discord REST call on guild-installed interaction -> responds fail-open after verify_wait_ms,
  //    then finishes pruning in ctx.waitUntil!
  let resolve_slow;
  let wait_promises = [];
  let ctx = {waitUntil: (p) => wait_promises.push(p)};
  let guild_req = await make_signed_interaction(
    {
      type: 2,
      token: "tok_g",
      guild_id: "g_int",
      channel_id: "ch_int",
      authorizing_integration_owners: {"0": "g_int"},
      member: {user: {id: "u_caller", username: "caller", global_name: "Caller"}},
      data: {name: "daily", options: []},
    },
    kp
  );

  let r2 = await handleInteractions({
    request: guild_req,
    env,
    ctx,
    now_ms,
    verify_wait_ms: 15,
    fetch_impl: () =>
      new Promise((resolve) => {
        resolve_slow = () =>
          resolve(new Response(JSON.stringify({message: "Unknown Member", code: 10007}), {status: 404}));
      }),
  });
  assert.equal(r2.status, 200);
  assert.equal(wait_promises.length, 1);

  // Complete slow response -> background ctx.waitUntil finishes pruning u_left
  resolve_slow();
  await Promise.all(wait_promises);
  assert.equal(db._state.scope_members.has("guild|g_int|u_left"), false);
});

test("handleSubmitRun prunes departed #1 before computing is_new_first", async () => {
  let db = create_mock_db();
  let r2 = create_mock_r2();
  let now_ms = Date.UTC(2026, 11, 2, 14, 0, 0);
  let stale_ts = now_ms - MEMBER_VERIFY_TTL_MS - 5000;

  db._state.users.set("u_left", {user_id: "u_left", username: "leaver", display_name: "Leaver", avatar: null});
  db._state.users.set("u_bob", {user_id: "u_bob", username: "bob", display_name: "Bob", avatar: null});
  db._state.scope_members.set("guild|g_sub|u_left", {guild_nick: null, guild_avatar: null, verified_at: stale_ts});
  db._state.scope_members.set("guild|g_sub|u_bob", {guild_nick: null, guild_avatar: null, verified_at: now_ms});

  // Departed u_left had an unbeatable 30s time
  db._state.daily_runs.set("2026-12-02|u_left", {
    day_key: "2026-12-02",
    user_id: "u_left",
    run_id: "r_left",
    kart: "tux",
    kart_color: 0,
    time_ms: 30_000,
    r2_key: "replays/daily/2026-12-02/r_left.replay.gz",
    replay_version: 4,
    updated_at: now_ms - 10_000,
  });

  db._state.challenges.set("ch_daily_1", {
    challenge_id: "ch_daily_1",
    scope_type: "guild",
    scope_id: "g_sub",
    channel_id: "c_sub",
    message_id: null,
    track: "abyss",
    difficulty: 2,
    laps: 1,
    reverse: 0,
    created_by: "u_bob",
    created_at: now_ms - 1000,
    interaction_token: null,
    token_expires_at: 0,
    challenge_type: "daily",
    day_key: "2026-12-02",
    kart_rule_type: "any",
    kart_rule_value: null,
  });

  let jwt = await sign_jwt(
    {
      iss: "supertuxkart-wasm",
      sub: "u_bob",
      username: "bob",
      display_name: "Bob",
      scope_type: "guild",
      scope_id: "g_sub",
      channel_id: "c_sub",
      instance_id: "inst_1",
    },
    TEST_JWT_SECRET,
    {ttl_seconds: 3600}
  );

  let form = new FormData();
  form.append(
    "metadata",
    JSON.stringify({
      challenge_id: "ch_daily_1",
      kart: "tux",
      kart_color: 0,
      time_ms: 55_000,
      replay_version: 4,
    })
  );
  form.append(
    "replay",
    new Blob([new Uint8Array([31, 139, 8, 0, 1, 2, 3])], {type: "application/gzip"}),
    "run.replay.gz"
  );

  let req = new Request("https://example.workers.dev/api/timetrials/runs", {
    method: "POST",
    headers: {Authorization: `Bearer ${jwt}`},
    body: form,
  });

  let resp = await handleTimeTrials({
    request: req,
    env: {
      JWT_SECRET: TEST_JWT_SECRET,
      DISCORD_BOT_TOKEN: "bot_123",
      TIME_TRIALS_DB: db,
      REPLAYS: r2,
    },
    now_ms,
    fetch_impl: async (url) => {
      if (String(url).includes("/guilds/g_sub/members/u_left")) {
        return new Response(JSON.stringify({message: "Unknown Member", code: 10007}), {status: 404});
      }
      return new Response(JSON.stringify({id: "msg_1"}), {status: 200});
    },
  });

  assert.equal(resp.status, 200);
  let body = await resp.json();
  assert.equal(body.rank, 1);
  assert.equal(body.is_new_first, true);
  assert.equal(body.total_players, 1);
  assert.equal(body.leaderboard[0].user_id, "u_bob");
  assert.equal(db._state.scope_members.has("guild|g_sub|u_left"), false);
});
