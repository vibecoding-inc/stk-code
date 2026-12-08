import assert from "node:assert/strict";
import test from "node:test";

import {
  LAYOUT_MODE,
  classify_discord_auth_error,
  create_pip_controller,
  init_discord_activity,
  detect_mobile_touch,
  can_open_invite_dialog,
  open_discord_invite_dialog,
} from "../discord-activity.js";

test("init_discord_activity skips startup outside Discord", {concurrency: false}, async () => {
  let created = false;
  let fetched = false;
  let logger = {
    log() {},
    warn() {},
  };
  let global_scope = {};

  let auth = await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "",
    create_discord_sdk() {
      created = true;
    },
    fetch_impl: async () => {
      fetched = true;
    },
    logger,
    global_scope,
  });

  assert.equal(auth, undefined);
  assert.equal(created, false);
  assert.equal(fetched, false);
  assert.equal(global_scope.discordSdk, undefined);
  assert.equal(global_scope.discordAuth, undefined);
});

test("init_discord_activity warns when the client id is missing", {concurrency: false}, async () => {
  let warnings = [];
  let logger = {
    log() {},
    warn(...args) {
      warnings.push(args.join(" "));
    },
  };

  let auth = await init_discord_activity({
    config: {},
    search: "?frame_id=123",
    create_discord_sdk() {
      throw new Error("SDK should not be created without a client id.");
    },
    fetch_impl: async () => {
      throw new Error("Fetch should not be called without a client id.");
    },
    logger,
    global_scope: {},
  });

  assert.equal(auth, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /discord_client_id/);
});

test("init_discord_activity authenticates through the local token endpoint", {concurrency: false}, async () => {
  let authorized = false;
  let authenticated = false;
  let ready_called = false;
  let logs = [];
  let logger = {
    log(...args) {
      logs.push(args.join(" "));
    },
    warn() {
      throw new Error("No warning expected during a successful login.");
    },
  };
  let fake_sdk = {
    ready: async () => {
      ready_called = true;
    },
    commands: {
      authorize: async (options) => {
        authorized = true;
        assert.equal(options.client_id, "client-id");
        assert.equal(options.response_type, "code");
        assert.equal(options.prompt, "none");
        assert.deepEqual(options.scope, [
          "identify",
          "guilds.members.read",
          "rpc.activities.write",
        ]);
        return {code: "discord-code"};
      },
      authenticate: async ({access_token}) => {
        authenticated = true;
        assert.equal(access_token, "discord-access-token");
        return {
          user: {
            id: "1",
            username: "penguin",
            global_name: "Penguin",
            avatar: "avatar-hash",
          },
        };
      },
    },
  };
  let global_scope = {};

  let auth = await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "?frame_id=456",
    create_discord_sdk(client_id) {
      assert.equal(client_id, "client-id");
      return fake_sdk;
    },
    fetch_impl: async (url, init) => {
      assert.equal(url, "/api/token");
      assert.equal(init.method, "POST");
      assert.equal(init.headers["Content-Type"], "application/json");
      assert.deepEqual(JSON.parse(init.body), {code: "discord-code"});
      return Response.json({access_token: "discord-access-token"});
    },
    logger,
    global_scope,
  });

  assert.equal(ready_called, true);
  assert.equal(authorized, true);
  assert.equal(authenticated, true);
  assert.equal(global_scope.discordSdk, fake_sdk);
  assert.deepEqual(global_scope.discordAuth.user, {
    id: "1",
    username: "penguin",
    global_name: "Penguin",
    avatar: "avatar-hash",
  });
  assert.equal(auth, global_scope.discordAuth);
  assert.match(logs[0], /Discord login succeeded/);
});

test("init_discord_activity logs warnings when authentication fails", {concurrency: false}, async () => {
  let warnings = [];
  let logger = {
    log() {},
    warn(...args) {
      warnings.push(args[0]);
    },
  };

  let auth = await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "?frame_id=789",
    create_discord_sdk() {
      return {
        ready: async () => {},
        commands: {
          authorize: async () => {
            throw new Error("authorize failed");
          },
        },
      };
    },
    fetch_impl: async () => Response.json({access_token: "unused"}),
    logger,
    global_scope: {},
  });

  assert.equal(auth, undefined);
  assert.deepEqual(warnings, ["Discord Activity login failed."]);
});

test("init_discord_activity encourages hardware acceleration after ready", {concurrency: false}, async () => {
  let order = [];
  let logs = [];
  let logger = {
    log(...args) {
      logs.push(args.join(" "));
    },
    warn() {
      throw new Error("No warning expected when encourageHardwareAcceleration succeeds.");
    },
  };
  let global_scope = {};

  let auth = await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "?frame_id=999",
    create_discord_sdk() {
      return {
        ready: async () => {
          order.push("ready");
        },
        commands: {
          encourageHardwareAcceleration: async () => {
            order.push("encourageHardwareAcceleration");
            return {enabled: false};
          },
          authorize: async () => {
            order.push("authorize");
            return {code: "discord-code"};
          },
          authenticate: async () => {
            order.push("authenticate");
            return {user: {id: "1", username: "penguin"}};
          },
        },
      };
    },
    fetch_impl: async () => Response.json({access_token: "discord-access-token"}),
    logger,
    global_scope,
  });

  assert.deepEqual(order, [
    "ready",
    "encourageHardwareAcceleration",
    "authorize",
    "authenticate",
  ]);
  assert.equal(global_scope.discordHardwareAccelerationEnabled, false);
  assert.equal(auth.user.username, "penguin");
  assert.match(logs[0], /Hardware Acceleration is disabled/);
});

test("init_discord_activity continues login if encourageHardwareAcceleration fails", {concurrency: false}, async () => {
  let warnings = [];
  let logger = {
    log() {},
    warn(...args) {
      warnings.push(args[0]);
    },
  };
  let global_scope = {};

  let auth = await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "?frame_id=1000",
    create_discord_sdk() {
      return {
        ready: async () => {},
        commands: {
          encourageHardwareAcceleration: async () => {
            throw new Error("command unsupported");
          },
          authorize: async () => ({code: "discord-code"}),
          authenticate: async () => ({user: {id: "2", username: "tux"}}),
        },
      };
    },
    fetch_impl: async () => Response.json({access_token: "discord-access-token"}),
    logger,
    global_scope,
  });

  assert.equal(global_scope.discordHardwareAccelerationEnabled, undefined);
  assert.equal(auth.user.username, "tux");
  assert.deepEqual(warnings, ["Discord encourageHardwareAcceleration failed."]);
});

test("can_open_invite_dialog requires a Discord guild channel and command", {concurrency: false}, () => {
  assert.equal(can_open_invite_dialog({}), false);
  assert.equal(
    can_open_invite_dialog({
      discordSdk: {
        guildId: null,
        commands: {openInviteDialog: async () => {}},
      },
    }),
    false
  );
  assert.equal(
    can_open_invite_dialog({
      discordSdk: {
        guildId: "guild-123",
        commands: {},
      },
    }),
    false
  );
  assert.equal(
    can_open_invite_dialog({
      discordSdk: {
        guildId: "guild-123",
        commands: {openInviteDialog: async () => {}},
      },
    }),
    true
  );
});

test("open_discord_invite_dialog invokes openInviteDialog and handles errors", {concurrency: false}, async () => {
  let called = false;
  let ok = await open_discord_invite_dialog({
    global_scope: {
      discordSdk: {
        guildId: "guild-123",
        commands: {
          openInviteDialog: async () => {
            called = true;
          },
        },
      },
    },
    logger: {
      warn() {
        throw new Error("No warning expected on success.");
      },
    },
  });
  assert.equal(called, true);
  assert.equal(ok, true);

  let warnings = [];
  let failed = await open_discord_invite_dialog({
    global_scope: {
      discordSdk: {
        guildId: "guild-123",
        commands: {
          openInviteDialog: async () => {
            throw new Error("missing invite permission");
          },
        },
      },
    },
    logger: {
      warn(...args) {
        warnings.push(args[0]);
      },
    },
  });
  assert.equal(failed, false);
  assert.deepEqual(warnings, ["Discord openInviteDialog failed."]);

  let skipped = await open_discord_invite_dialog({
    global_scope: {
      discordSdk: {
        guildId: null,
        commands: {
          openInviteDialog: async () => {
            throw new Error("should not be called in DM");
          },
        },
      },
    },
    logger: {warn() {}},
  });
  assert.equal(skipped, false);
});

test("detect_mobile_touch prefers Discord platform over UA and avoids desktop touchscreen false positives", {concurrency: false}, () => {
  // Discord SDK platform property is authoritative
  assert.equal(
    detect_mobile_touch({
      search: "?frame_id=1&platform=desktop",
      global_scope: {discordSdk: {platform: "mobile"}},
      navigator_obj: {userAgent: "Mozilla/5.0 (X11; Linux x86_64)"},
    }),
    true
  );
  assert.equal(
    detect_mobile_touch({
      search: "?frame_id=1&platform=mobile",
      global_scope: {discordSdk: {platform: "desktop"}},
      navigator_obj: {userAgent: "Mozilla/5.0 (Linux; Android 14)"},
    }),
    false
  );

  // Discord URL query param works before SDK finishes init
  assert.equal(
    detect_mobile_touch({
      search: "?frame_id=1&platform=mobile",
      global_scope: {},
      navigator_obj: {userAgent: "Mozilla/5.0 (X11; Linux x86_64)"},
    }),
    true
  );
  assert.equal(
    detect_mobile_touch({
      search: "?frame_id=1&platform=desktop",
      global_scope: {},
      navigator_obj: {userAgent: "Mozilla/5.0 (Windows NT 10.0)", maxTouchPoints: 10},
    }),
    false
  );

  // Inside Discord without platform param -> desktop
  assert.equal(
    detect_mobile_touch({
      search: "?frame_id=1",
      global_scope: {},
      navigator_obj: {userAgent: "Mozilla/5.0 (Linux; Android 14)"},
    }),
    false
  );

  // Standalone browser fallback (outside Discord)
  assert.equal(
    detect_mobile_touch({
      search: "",
      global_scope: {},
      navigator_obj: {userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)"},
    }),
    true
  );
  assert.equal(
    detect_mobile_touch({
      search: "",
      global_scope: {},
      navigator_obj: {userAgentData: {mobile: true}},
    }),
    true
  );
  assert.equal(
    detect_mobile_touch({
      search: "",
      global_scope: {},
      navigator_obj: {userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)", maxTouchPoints: 10},
    }),
    false
  );
});

test("init_discord_activity forwards resume_challenge_id and records time_trial_resume_source", {concurrency: false}, async () => {
  let sent_body = null;
  let global_scope = {};
  let logger = {log() {}, warn() {}};

  await init_discord_activity({
    config: {discord_client_id: "client-id"},
    search: "?frame_id=777",
    resume_challenge_id: "ch_popout_9",
    create_discord_sdk() {
      return {
        instanceId: "inst_popout_9",
        ready: async () => {},
        commands: {
          authorize: async () => ({code: "discord-code"}),
          authenticate: async () => ({user: {id: "42", username: "tux"}}),
        },
      };
    },
    fetch_impl: async (_url, init) => {
      sent_body = JSON.parse(init.body);
      return Response.json({
        access_token: "tok",
        pending_time_trial: {challenge_id: "ch_popout_9", track: "abyss", laps: 1},
        time_trial_resume_source: "client_fallback",
      });
    },
    logger,
    global_scope,
  });

  assert.deepEqual(sent_body, {
    code: "discord-code",
    instance_id: "inst_popout_9",
    resume_challenge_id: "ch_popout_9",
  });
  assert.equal(global_scope.stkPendingTimeTrial.challenge_id, "ch_popout_9");
  assert.equal(global_scope.stkTimeTrialResumeSource, "client_fallback");
});

test("classify_discord_auth_error distinguishes OAuth declines from other failures", () => {
  let declined_by_code = classify_discord_auth_error({code: 5000, message: "OAuth2 error"}, "authorize");
  assert.equal(declined_by_code.reason, "oauth_declined");
  assert.equal(declined_by_code.retryable, true);
  assert.equal(declined_by_code.code, 5000);

  let declined_by_msg = classify_discord_auth_error(new Error("access_denied: user canceled"), "authorize");
  assert.equal(declined_by_msg.reason, "oauth_declined");
  assert.equal(declined_by_msg.retryable, true);

  let generic_auth = classify_discord_auth_error(new Error("network timeout"), "authorize");
  assert.equal(generic_auth.reason, "authorize_failed");
  assert.equal(generic_auth.retryable, true);

  let token_err = classify_discord_auth_error(Object.assign(new Error("Bad gateway"), {code: 502}), "token");
  assert.equal(token_err.reason, "token_failed");
  assert.equal(token_err.code, 502);
  assert.equal(token_err.retryable, true);
});

test("init_discord_activity records oauth_declined status and reuses ready SDK on retry", {concurrency: false}, async () => {
  let create_count = 0;
  let ready_count = 0;
  let authorize_calls = 0;
  let sdk_ready_callbacks = 0;
  let error_statuses = [];
  let global_scope = {};
  let logger = {log() {}, warn() {}};

  let fake_sdk = {
    instanceId: "inst_retry_1",
    ready: async () => {
      ready_count++;
    },
    commands: {
      authorize: async () => {
        authorize_calls++;
        if (authorize_calls === 1) {
          let err = new Error("User canceled authorization");
          err.code = 5000;
          throw err;
        }
        return {code: "retry-code"};
      },
      authenticate: async ({access_token}) => ({
        user: {id: "99", username: "retrier"},
        access_token,
      }),
    },
  };

  let common_args = {
    config: {discord_client_id: "client-id"},
    search: "?frame_id=retry-frame",
    create_discord_sdk() {
      create_count++;
      return fake_sdk;
    },
    fetch_impl: async () => Response.json({access_token: "tok-retry"}),
    logger,
    global_scope,
    on_sdk_ready: () => {
      sdk_ready_callbacks++;
    },
    on_error: (status) => {
      error_statuses.push(status);
    },
  };

  // First attempt: user declines OAuth
  let first = await init_discord_activity(common_args);
  assert.equal(first, undefined);
  assert.equal(create_count, 1);
  assert.equal(ready_count, 1);
  assert.equal(sdk_ready_callbacks, 1);
  assert.equal(global_scope.discordAuthStatus.ok, false);
  assert.equal(global_scope.discordAuthStatus.reason, "oauth_declined");
  assert.equal(global_scope.discordAuthStatus.retryable, true);
  assert.equal(error_statuses.length, 1);
  assert.equal(error_statuses[0].reason, "oauth_declined");

  // Second attempt: user retries -> reuses existing ready SDK without calling ready() again
  let second = await init_discord_activity(common_args);
  assert.equal(create_count, 1);
  assert.equal(ready_count, 1);
  assert.equal(authorize_calls, 2);
  assert.equal(second.user.username, "retrier");
  assert.equal(global_scope.discordAuthStatus.ok, true);
  assert.equal(global_scope.discordAuthStatus.reason, "authenticated");
});

test("create_pip_controller tracks ACTIVITY_LAYOUT_MODE_UPDATE and visibilitychange", async () => {
  let sdk_handlers = new Map();
  let unsubscribed = [];
  let fake_sdk = {
    subscribe: async (event, fn) => {
      sdk_handlers.set(event, fn);
    },
    unsubscribe: (event, fn) => {
      unsubscribed.push(event);
      if (sdk_handlers.get(event) === fn) sdk_handlers.delete(event);
    },
  };

  let doc_listeners = new Map();
  let fake_doc = {
    hidden: false,
    addEventListener(ev, fn) {
      doc_listeners.set(ev, fn);
    },
    removeEventListener(ev, fn) {
      if (doc_listeners.get(ev) === fn) doc_listeners.delete(ev);
    },
  };

  let states = [];
  let lifecycle_events = [];
  let ctrl = create_pip_controller({
    get_discord_sdk: () => fake_sdk,
    document_obj: fake_doc,
    on_state_change: (state) => states.push(state),
    on_lifecycle: (ev, details) => lifecycle_events.push({ev, details}),
    logger: {warn() {}},
  });

  assert.equal(await ctrl.attach(), true);
  assert.equal(await ctrl.attach(), false); // idempotent for same SDK
  assert.equal(sdk_handlers.has("ACTIVITY_LAYOUT_MODE_UPDATE"), true);

  // Enter PIP -> in_pip and should_pause both true
  sdk_handlers.get("ACTIVITY_LAYOUT_MODE_UPDATE")({layout_mode: LAYOUT_MODE.PIP});
  assert.deepEqual(states.at(-1), {
    layout_mode: LAYOUT_MODE.PIP,
    in_pip: true,
    document_hidden: false,
    should_pause: true,
  });

  // Switch to GRID -> not PIP, should_pause becomes false
  sdk_handlers.get("ACTIVITY_LAYOUT_MODE_UPDATE")({layout_mode: LAYOUT_MODE.GRID});
  assert.deepEqual(states.at(-1), {
    layout_mode: LAYOUT_MODE.GRID,
    in_pip: false,
    document_hidden: false,
    should_pause: false,
  });

  // Return to FOCUSED
  sdk_handlers.get("ACTIVITY_LAYOUT_MODE_UPDATE")({layout_mode: LAYOUT_MODE.FOCUSED});
  assert.equal(states.at(-1).should_pause, false);

  // Hide document -> should_pause becomes true, in_pip stays false
  fake_doc.hidden = true;
  doc_listeners.get("visibilitychange")();
  assert.deepEqual(states.at(-1), {
    layout_mode: LAYOUT_MODE.FOCUSED,
    in_pip: false,
    document_hidden: true,
    should_pause: true,
  });

  // Enter PIP while hidden, then make document visible -> still paused because in_pip is true
  sdk_handlers.get("ACTIVITY_LAYOUT_MODE_UPDATE")({layout_mode: LAYOUT_MODE.PIP});
  fake_doc.hidden = false;
  doc_listeners.get("visibilitychange")();
  assert.deepEqual(states.at(-1), {
    layout_mode: LAYOUT_MODE.PIP,
    in_pip: true,
    document_hidden: false,
    should_pause: true,
  });

  // Exit PIP -> unpaused
  sdk_handlers.get("ACTIVITY_LAYOUT_MODE_UPDATE")({layout_mode: LAYOUT_MODE.FOCUSED});
  assert.equal(states.at(-1).should_pause, false);
  assert.ok(lifecycle_events.some((e) => e.ev === "layout_mode_changed"));

  ctrl.dispose();
  assert.deepEqual(unsubscribed, ["ACTIVITY_LAYOUT_MODE_UPDATE"]);
  assert.equal(doc_listeners.size, 0);
});

test("create_pip_controller logs subscription failures cleanly", async () => {
  let warnings = [];
  let lifecycle = [];
  let ctrl = create_pip_controller({
    get_discord_sdk: () => ({
      subscribe: async () => {
        throw new Error("RPC unsupported");
      },
    }),
    document_obj: null,
    logger: {warn: (...args) => warnings.push(args.join(" "))},
    on_lifecycle: (ev, details) => lifecycle.push({ev, details}),
  });

  assert.equal(await ctrl.attach(), false);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ACTIVITY_LAYOUT_MODE_UPDATE/);
  assert.equal(lifecycle[0].ev, "layout_mode_subscribe_failed");
});