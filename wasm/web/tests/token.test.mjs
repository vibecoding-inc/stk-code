import assert from "node:assert/strict";
import test from "node:test";

import { handleLaunchPreview, handleTokenExchange } from "../../worker/routes/token.mjs";

test("handleTokenExchange exchanges a Discord authorization code", {concurrency: false}, async () => {
  let original_fetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    assert.equal(url, "https://discord.com/api/oauth2/token");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["Content-Type"], "application/x-www-form-urlencoded");

    let body = init.body instanceof URLSearchParams ? init.body : new URLSearchParams(init.body);
    assert.equal(body.get("client_id"), "client-id");
    assert.equal(body.get("client_secret"), "client-secret");
    assert.equal(body.get("grant_type"), "authorization_code");
    assert.equal(body.get("code"), "auth-code");

    return Response.json({access_token: "discord-access-token"});
  };

  try {
    let request = new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "auth-code"}),
    });
    let response = await handleTokenExchange({
      request,
      env: {
        DISCORD_CLIENT_ID: "client-id",
        DISCORD_CLIENT_SECRET: "client-secret",
      },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      access_token: "discord-access-token",
      public_origin: "https://example.com",
    });
  }
  finally {
    globalThis.fetch = original_fetch;
  }
});

test("handleTokenExchange rejects a missing authorization code", {concurrency: false}, async () => {
  let request = new Request("https://example.com/api/token", {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({}),
  });
  let response = await handleTokenExchange({
    request,
    env: {
      DISCORD_CLIENT_ID: "client-id",
      DISCORD_CLIENT_SECRET: "client-secret",
    },
  });

  assert.equal(response.status, 400);
  assert.deepEqual(await response.json(), {error: "Missing authorization code."});
});

test("handleTokenExchange returns Discord errors", {concurrency: false}, async () => {
  let original_fetch = globalThis.fetch;
  globalThis.fetch = async () => {
    return Response.json({error: "invalid_grant"}, {status: 400});
  };

  try {
    let request = new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "bad-code"}),
    });
    let response = await handleTokenExchange({
      request,
      env: {
        DISCORD_CLIENT_ID: "client-id",
        DISCORD_CLIENT_SECRET: "client-secret",
      },
    });

    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {error: "invalid_grant"});
  }
  finally {
    globalThis.fetch = original_fetch;
  }
});

test("handleLaunchPreview returns null with zero Discord API calls when channel has no pending launches", async () => {
  let discord_called = false;
  let fake_db = {
    prepare() {
      return {
        bind() {
          return {
            async all() {
              return {results: []};
            },
          };
        },
      };
    },
  };
  let req = new Request("https://example.com/api/launch-preview?channel_id=123456789012345678&instance_id=inst_abc");
  let resp = await handleLaunchPreview({
    request: req,
    env: {
      TIME_TRIALS_DB: fake_db,
      DISCORD_CLIENT_ID: "app-1",
      DISCORD_BOT_TOKEN: "bot-tok",
    },
    fetch_impl: async () => {
      discord_called = true;
      return Response.json({});
    },
  });

  assert.equal(resp.status, 200);
  assert.deepEqual(await resp.json(), {pending_time_trial: null});
  assert.equal(discord_called, false);
});

test("handleLaunchPreview returns Daily preview for matching instance user without consuming pending row", async () => {
  let now = Date.UTC(2026, 11, 7, 15, 0, 0);
  let consumed_called = false;
  let fake_db = {
    prepare(sql) {
      if (sql.includes("UPDATE")) consumed_called = true;
      return {
        bind() {
          return {
            async all() {
              return {
                results: [
                  {
                    user_id: "999000111222333444",
                    challenge_id: "ch-secret-id",
                    track: "abyss",
                    difficulty: 2,
                    laps: 3,
                    reverse: 0,
                    scope_type: "guild",
                    scope_id: "555666777888999000",
                    challenge_type: "daily",
                    day_key: "2026-12-07",
                    kart_rule_type: "any",
                    kart_rule_value: null,
                  },
                ],
              };
            },
          };
        },
      };
    },
  };

  let req = new Request("https://example.com/api/launch-preview?channel_id=123456789012345678&instance_id=inst_abc");
  let resp = await handleLaunchPreview({
    request: req,
    env: {
      TIME_TRIALS_DB: fake_db,
      DISCORD_CLIENT_ID: "app-1",
      DISCORD_BOT_TOKEN: "bot-tok",
    },
    now_ms: now,
    fetch_impl: async (url) => {
      assert.match(url, /activity-instances\/inst_abc/);
      return Response.json({
        users: ["999000111222333444"],
        location: {
          guild_id: "555666777888999000",
          channel_id: "123456789012345678",
        },
      });
    },
  });

  assert.equal(resp.status, 200);
  let body = await resp.json();
  assert.equal(consumed_called, false);
  assert.equal(body.pending_time_trial.track, "abyss");
  assert.equal(body.pending_time_trial.is_daily, true);
  assert.equal(body.pending_time_trial.laps, 3);
  assert.equal(body.pending_time_trial.challenge_id, undefined);
});

function create_popout_test_db(initial_row) {
  let row = initial_row ? {...initial_row} : null;
  return {
    get row() {
      return row;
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
          if (norm.startsWith("UPDATE pending_launches SET consumed = 1, instance_id = ?")) {
            let [instance_id, user_id, channel_id] = bound;
            if (row && row.user_id === user_id && row.channel_id === channel_id) {
              row.consumed = 1;
              row.instance_id = instance_id || null;
            }
          }
          else if (norm.startsWith("UPDATE pending_launches SET instance_id = ?")) {
            let [instance_id, user_id, channel_id] = bound;
            if (row && row.user_id === user_id && row.channel_id === channel_id) {
              row.instance_id = instance_id || null;
            }
          }
          return {success: true};
        },
        async first() {
          if (norm.startsWith("SELECT p.challenge_id, p.launch_mode, p.consumed, p.expires_at, p.instance_id")) {
            let [user_id, channel_id] = bound;
            if (!row || row.user_id !== user_id || row.channel_id !== channel_id) return null;
            return {...row};
          }
          return null;
        },
        async all() {
          if (norm.startsWith("SELECT p.user_id, p.challenge_id, p.launch_mode, p.consumed, p.instance_id")) {
            let [channel_id, now_ms, instance_id] = bound;
            if (!row || row.channel_id !== channel_id) return {results: []};
            let matches_fresh = row.consumed === 0 && row.expires_at > now_ms;
            let matches_instance = row.consumed === 1 && row.instance_id && row.instance_id === instance_id;
            return {results: matches_fresh || matches_instance ? [{...row}] : []};
          }
          return {results: []};
        },
      };
      return stmt;
    },
  };
}

function make_token_fetch({user_id = "999000111222333444", guild_id = "555666777888999000", channel_id = "123456789012345678", users = [user_id]} = {}) {
  return async (url) => {
    if (String(url).includes("/oauth2/token")) {
      return Response.json({access_token: "discord-access-tok"});
    }
    if (String(url).includes("/users/@me/guilds/")) {
      return Response.json({nick: null, avatar: null});
    }
    if (String(url).includes("/users/@me")) {
      return Response.json({id: user_id, username: "alice", global_name: "Alice"});
    }
    if (String(url).includes("/activity-instances/")) {
      return Response.json({
        users,
        location: {guild_id, channel_id},
      });
    }
    return new Response("Not Found", {status: 404});
  };
}

test("handleTokenExchange & handleLaunchPreview resume Time Trial on pop-out with same instance_id even after initial TTL", async () => {
  let t0 = Date.UTC(2026, 11, 8, 12, 0, 0);
  let db = create_popout_test_db({
    user_id: "999000111222333444",
    channel_id: "123456789012345678",
    challenge_id: "ch_popout_1",
    launch_mode: "play",
    consumed: 0,
    expires_at: t0 + 180_000,
    instance_id: null,
    track: "abyss",
    difficulty: 2,
    laps: 3,
    reverse: 0,
    scope_type: "guild",
    scope_id: "555666777888999000",
    challenge_type: "standard",
    day_key: null,
    kart_rule_type: "any",
    kart_rule_value: null,
  });
  let env = {
    DISCORD_CLIENT_ID: "app-1",
    DISCORD_CLIENT_SECRET: "secret-1",
    DISCORD_BOT_TOKEN: "bot-tok",
    JWT_SECRET: "test-jwt-secret-0123456789-abcdef",
    TIME_TRIALS_DB: db,
  };
  let fetch_impl = make_token_fetch();

  // 1. Initial launch consumes the pending row and binds instance_id = inst_1
  let r1 = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c1", instance_id: "inst_1"}),
    }),
    env,
    fetch_impl,
    now_ms: t0,
  });
  let b1 = await r1.json();
  assert.equal(b1.pending_time_trial.challenge_id, "ch_popout_1");
  assert.equal(b1.time_trial_resume_source, undefined);
  assert.equal(db.row.consumed, 1);
  assert.equal(db.row.instance_id, "inst_1");

  // 2. 20 minutes later (well past expires_at), pop-out with SAME instance_id resumes both preview and token
  let t_later = t0 + 20 * 60_000;
  let preview_resp = await handleLaunchPreview({
    request: new Request("https://example.com/api/launch-preview?channel_id=123456789012345678&instance_id=inst_1"),
    env,
    fetch_impl,
    now_ms: t_later,
  });
  let preview_body = await preview_resp.json();
  assert.equal(preview_body.pending_time_trial.track, "abyss");
  assert.equal(preview_body.pending_time_trial.challenge_id, undefined);

  let r2 = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c2", instance_id: "inst_1", resume_challenge_id: "ch_popout_1"}),
    }),
    env,
    fetch_impl,
    now_ms: t_later,
  });
  let b2 = await r2.json();
  assert.equal(b2.pending_time_trial.challenge_id, "ch_popout_1");
  assert.equal(b2.time_trial_resume_source, "instance_id");

  // 3. Leaving Time Trial and starting a normal lobby (new instance_id, no resume_challenge_id) does NOT resume
  let lobby_preview = await handleLaunchPreview({
    request: new Request("https://example.com/api/launch-preview?channel_id=123456789012345678&instance_id=inst_lobby"),
    env,
    fetch_impl,
    now_ms: t_later,
  });
  assert.deepEqual(await lobby_preview.json(), {pending_time_trial: null});

  let r3 = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c3", instance_id: "inst_lobby"}),
    }),
    env,
    fetch_impl,
    now_ms: t_later,
  });
  let b3 = await r3.json();
  assert.equal(b3.pending_time_trial, undefined);
  assert.equal(b3.time_trial_resume_source, undefined);
});

test("handleTokenExchange supports solo client_fallback resume when instance_id changes on pop-out and rejects multi-user lobbies", async () => {
  let t0 = Date.UTC(2026, 11, 8, 12, 0, 0);
  let db = create_popout_test_db({
    user_id: "999000111222333444",
    channel_id: "123456789012345678",
    challenge_id: "ch_solo_1",
    launch_mode: "play",
    consumed: 1,
    expires_at: t0 - 60_000,
    instance_id: "inst_old",
    track: "hacienda",
    difficulty: 2,
    laps: 3,
    reverse: 0,
    scope_type: "guild",
    scope_id: "555666777888999000",
    challenge_type: "standard",
    day_key: null,
    kart_rule_type: "any",
    kart_rule_value: null,
  });
  let env = {
    DISCORD_CLIENT_ID: "app-1",
    DISCORD_CLIENT_SECRET: "secret-1",
    DISCORD_BOT_TOKEN: "bot-tok",
    JWT_SECRET: "test-jwt-secret-0123456789-abcdef",
    TIME_TRIALS_DB: db,
  };

  // Multi-user instance (joining a friend's lobby right after leaving TT) must NOT resume TT
  let multi_resp = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c_multi", instance_id: "inst_friends", resume_challenge_id: "ch_solo_1"}),
    }),
    env,
    fetch_impl: make_token_fetch({users: ["999000111222333444", "111222333444555666"]}),
    now_ms: t0,
  });
  let multi_body = await multi_resp.json();
  assert.equal(multi_body.pending_time_trial, undefined);
  assert.equal(db.row.instance_id, "inst_old");

  // Solo pop-out with regenerated instance_id resumes via client_fallback and re-binds instance_id
  let solo_resp = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c_solo", instance_id: "inst_popout_new", resume_challenge_id: "ch_solo_1"}),
    }),
    env,
    fetch_impl: make_token_fetch({users: ["999000111222333444"]}),
    now_ms: t0,
  });
  let solo_body = await solo_resp.json();
  assert.equal(solo_body.pending_time_trial.challenge_id, "ch_solo_1");
  assert.equal(solo_body.time_trial_resume_source, "client_fallback");
  assert.equal(db.row.instance_id, "inst_popout_new");

  // Subsequent pop-in with inst_popout_new now hits instance_id directly
  let popin_resp = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c_popin", instance_id: "inst_popout_new"}),
    }),
    env,
    fetch_impl: make_token_fetch({users: ["999000111222333444"]}),
    now_ms: t0 + 30_000,
  });
  let popin_body = await popin_resp.json();
  assert.equal(popin_body.pending_time_trial.challenge_id, "ch_solo_1");
  assert.equal(popin_body.time_trial_resume_source, "instance_id");
});

test("handleTokenExchange blocks pop-out resume for expired Daily play mode but allows watch_best", async () => {
  let after_midnight = Date.UTC(2026, 11, 8, 12, 0, 0); // 2026-12-07 Daily has expired
  let env_base = {
    DISCORD_CLIENT_ID: "app-1",
    DISCORD_CLIENT_SECRET: "secret-1",
    DISCORD_BOT_TOKEN: "bot-tok",
    JWT_SECRET: "test-jwt-secret-0123456789-abcdef",
  };

  let play_db = create_popout_test_db({
    user_id: "999000111222333444",
    channel_id: "123456789012345678",
    challenge_id: "ch_daily_old",
    launch_mode: "play",
    consumed: 1,
    expires_at: after_midnight - 60_000,
    instance_id: "inst_daily_1",
    track: "abyss",
    difficulty: 2,
    laps: 3,
    reverse: 0,
    scope_type: "guild",
    scope_id: "555666777888999000",
    challenge_type: "daily",
    day_key: "2026-12-07",
    kart_rule_type: "any",
    kart_rule_value: null,
  });
  let play_resp = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c_exp", instance_id: "inst_daily_1"}),
    }),
    env: {...env_base, TIME_TRIALS_DB: play_db},
    fetch_impl: make_token_fetch(),
    now_ms: after_midnight,
  });
  let play_body = await play_resp.json();
  assert.equal(play_body.pending_time_trial, undefined);

  let watch_db = create_popout_test_db({
    ...play_db.row,
    launch_mode: "watch_best",
  });
  let watch_resp = await handleTokenExchange({
    request: new Request("https://example.com/api/token", {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({code: "c_watch", instance_id: "inst_daily_1"}),
    }),
    env: {...env_base, TIME_TRIALS_DB: watch_db},
    fetch_impl: make_token_fetch(),
    now_ms: after_midnight,
  });
  let watch_body = await watch_resp.json();
  assert.equal(watch_body.pending_time_trial.challenge_id, "ch_daily_old");
  assert.equal(watch_body.pending_time_trial.watch_best, true);
  assert.equal(watch_body.time_trial_resume_source, "instance_id");
});