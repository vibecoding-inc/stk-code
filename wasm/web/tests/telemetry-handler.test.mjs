import assert from "node:assert/strict";
import test from "node:test";

import { handleTelemetry } from "../../worker/routes/telemetry.mjs";

// Collect console output so we can assert on the echoed Workers Logs lines
// without polluting the test runner output.
function capture_console() {
  let calls = {log: [], warn: [], error: []};
  let original = {log: console.log, warn: console.warn, error: console.error};
  console.log = (...args) => calls.log.push(args);
  console.warn = (...args) => calls.warn.push(args);
  console.error = (...args) => calls.error.push(args);
  return {
    calls,
    restore() {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
    },
  };
}

function make_env() {
  let writes = [];
  return {
    writes,
    env: {
      TELEMETRY: {
        writeDataPoint(point) {
          writes.push(point);
        },
      },
    },
  };
}

function telemetry_request(body, {method = "POST", text = false} = {}) {
  let payload = typeof body === "string" ? body : JSON.stringify(body);
  let headers = text
    ? {"Content-Type": "text/plain;charset=UTF-8"}
    : {"Content-Type": "application/json"};
  return new Request("https://example.com/api/telemetry", {
    method,
    headers,
    body: method === "GET" || method === "HEAD" ? undefined : payload,
  });
}

test("handleTelemetry writes one data point per entry and returns 204", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let request = telemetry_request({
      session: "sess-123",
      meta: {
        build_version: "data-v42",
        quality: "high",
        discord_user_id: "user-9",
        user_agent: "TestAgent/1.0",
        memory_mb: 512,
        load_ms: 1234,
      },
      entries: [
        {ts: 1712345678901, level: "log", source: "engine", message: "hello"},
        {ts: 1712345678902, level: "error", source: "error", message: "boom"},
      ],
    });

    let response = await handleTelemetry({request, env, ctx: {}});

    assert.equal(response.status, 204);
    assert.equal(writes.length, 2);

    let first = writes[0];
    assert.deepEqual(first.indexes, ["sess-123"]);
    assert.deepEqual(first.blobs, [
      "log",
      "engine",
      "hello",
      "user-9",
      "data-v42",
      "high",
      "TestAgent/1.0",
      new Date(1712345678901).toISOString(),
    ]);
    assert.deepEqual(first.doubles, [1, 512, 1234]);

    // Level keys the console channel used for the Workers Logs echo.
    assert.equal(cap.calls.log.length, 1);
    assert.equal(cap.calls.error.length, 1);
    assert.equal(cap.calls.log[0][0].session, "sess-123");
    assert.equal(cap.calls.error[0][0].level, "error");
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry rejects non-POST with 405", {concurrency: false}, async () => {
  let {env} = make_env();
  let request = telemetry_request({session: "s", entries: []}, {method: "GET"});
  let response = await handleTelemetry({request, env, ctx: {}});
  assert.equal(response.status, 405);
});

test("handleTelemetry rejects invalid JSON with 400", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let request = telemetry_request("this-is-not-json{", {text: true});
  let response = await handleTelemetry({request, env, ctx: {}});
  assert.equal(response.status, 400);
  assert.equal(writes.length, 0);
});

test("handleTelemetry rejects an empty body with 400", {concurrency: false}, async () => {
  let {env} = make_env();
  let request = telemetry_request("", {text: true});
  let response = await handleTelemetry({request, env, ctx: {}});
  assert.equal(response.status, 400);
});

test("handleTelemetry accepts sendBeacon text/plain bodies", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let request = telemetry_request(
      {session: "beacon-sess", meta: {}, entries: [{ts: 1, level: "info", source: "console", message: "beacon"}]},
      {text: true},
    );
    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].blobs[2], "beacon");
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry truncates oversized messages", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let huge = "x".repeat(10000);
    let request = telemetry_request({
      session: "s",
      meta: {},
      entries: [{ts: 1, level: "log", source: "engine", message: huge}],
    });
    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    let message = writes[0].blobs[2];
    assert.ok(message.length < huge.length);
    assert.ok(new TextEncoder().encode(message).length <= 2048);
    assert.ok(message.endsWith("...[truncated]"));
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry clamps the batch to the max entry count and caps Analytics Engine writes at 25", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let entries = [];
    for (let i = 0; i < 250; i++) {
      entries.push({ts: i, level: "log", source: "console", message: `m${i}`});
    }
    // Put a high-priority perf entry and an error entry beyond index 25 to
    // verify they are prioritized into Analytics Engine's 25-point budget.
    entries[40] = {ts: 40, level: "error", source: "error", message: "critical-err"};
    entries[60] = {
      ts: 60,
      level: "warn",
      source: "perf",
      message: "[perf] spike",
      metrics: {
        phase: "race",
        track_ident: "gran_paradiso_island",
        reason: "engine_spike",
        cpu_ms_max: 312.5,
        render_ms_max: 305.1,
        end_scene_ms: 289.5,
        draw_all_ms: 12.6,
        resize_ms: 0.2,
        did_resize: false,
      },
    };
    let request = telemetry_request({session: "s", meta: {}, entries});
    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    assert.equal(writes.length, 25);
    assert.equal(cap.calls.log.length + cap.calls.warn.length + cap.calls.error.length, 100);
    let written_messages = writes.map((w) => w.blobs[2]);
    assert.ok(written_messages.includes("critical-err"));
    assert.ok(written_messages.includes("[perf] spike"));
    let perf_echo = cap.calls.warn.find((args) => args[0] && args[0].reason === "engine_spike");
    assert.ok(perf_echo);
    assert.equal(perf_echo[0].cpu_ms_max, 312.5);
    assert.equal(perf_echo[0].render_ms_max, 305.1);
    assert.equal(perf_echo[0].end_scene_ms, 289.5);
    assert.equal(perf_echo[0].draw_all_ms, 12.6);
    assert.equal(perf_echo[0].did_resize, false);
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry coerces unknown level and source values", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let request = telemetry_request({
      session: "s",
      meta: {},
      entries: [{ts: 1, level: "trace", source: "network", message: "m"}],
    });
    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    assert.equal(writes[0].blobs[0], "log");
    assert.equal(writes[0].blobs[1], "console");
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry works when the TELEMETRY binding is absent", {concurrency: false}, async () => {
  let cap = capture_console();
  try {
    let request = telemetry_request({
      session: "s",
      meta: {},
      entries: [{ts: 1, level: "warn", source: "console", message: "no binding"}],
    });
    // env without TELEMETRY (local dev / run_server.py scenario).
    let response = await handleTelemetry({request, env: {}, ctx: {}});
    assert.equal(response.status, 204);
    // The echo still happens, keyed by level.
    assert.equal(cap.calls.warn.length, 1);
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry handles a missing entries array gracefully", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let request = telemetry_request({session: "s", meta: {}});
    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    assert.equal(writes.length, 0);
  }
  finally {
    cap.restore();
  }
});

test("handleTelemetry stores structured Analytics Engine blobs and doubles for perf entries", {concurrency: false}, async () => {
  let {env, writes} = make_env();
  let cap = capture_console();
  try {
    let request = telemetry_request({
      session: "sess-perf",
      meta: {
        build_version: "data-v50",
        quality: "mid",
        discord_user_id: "user-7",
        user_agent: "TestAgent/2.0",
        webgl_renderer: "ANGLE (Intel)",
        platform_kind: "desktop",
        memory_mb: 8192,
        load_ms: 45000,
      },
      entries: [
        {
          ts: 1712345679000,
          level: "info",
          source: "perf",
          message: "[perf] {\"fps_avg\":58.4}",
          metrics: {
            phase: "race",
            track_ident: "abyss",
            reason: "periodic",
            fps_avg: 58.4,
            ft_p50_ms: 16.7,
            ft_p95_ms: 22.1,
            ft_p99_ms: 34.5,
            ft_max_ms: 68.2,
            jank_33_pct: 1.5,
            jank_50_pct: 0.2,
            stalls_100: 0,
            wasm_heap_mb: 512.0,
            canvas_pixels: 921600,
            frames: 1750,
            cpu_ms_avg: 9.4,
            render_ms_avg: 6.2,
            physics_ms_avg: 2.1,
            track_load_ms: 1850,
            enet_rtt_ms: 44.5,
            enet_packet_loss_pct: 0.4,
          },
        },
      ],
    });

    let response = await handleTelemetry({request, env, ctx: {}});
    assert.equal(response.status, 204);
    assert.equal(writes.length, 1);

    let pt = writes[0];
    assert.equal(pt.blobs[1], "perf");
    assert.equal(pt.blobs[8], "race");
    assert.equal(pt.blobs[9], "abyss");
    assert.equal(pt.blobs[10], "periodic");
    assert.equal(pt.blobs[11], "ANGLE (Intel)");
    assert.equal(pt.blobs[12], "desktop");
    assert.equal(pt.doubles.length, 20);
    assert.deepEqual(pt.doubles, [
      1,
      8192,
      45000,
      58.4,
      16.7,
      22.1,
      34.5,
      68.2,
      1.5,
      0.2,
      0,
      512,
      921600,
      1750,
      9.4,
      6.2,
      2.1,
      1850,
      44.5,
      0.4,
    ]);
    assert.equal(cap.calls.log[0][0].fps_avg, 58.4);
    assert.equal(cap.calls.log[0][0].cpu_ms_avg, 9.4);
    assert.equal(cap.calls.log[0][0].enet_rtt_ms, 44.5);
    assert.equal(cap.calls.log[0][0].phase, "race");
    assert.equal(cap.calls.log[0][0].track_ident, "abyss");
  }
  finally {
    cap.restore();
  }
});
