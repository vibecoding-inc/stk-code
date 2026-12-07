import assert from "node:assert/strict";
import test from "node:test";

import { handleLaunchPreview, handleTokenExchange } from "../../worker/token.mjs";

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