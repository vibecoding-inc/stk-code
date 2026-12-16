import assert from "node:assert/strict";
import test from "node:test";

import {
  percentile,
  summarize_frame_times,
  create_perf_monitor,
} from "../perf-telemetry.js";

function make_env() {
  let listeners = {};
  let raf_callbacks = new Map();
  let next_raf_id = 1;
  let now_ms = 0;

  let scope = {
    devicePixelRatio: 2,
    document: {visibilityState: "visible"},
    performance: {
      now: () => now_ms,
      memory: {usedJSHeapSize: 48 * 1024 * 1024},
    },
    addEventListener(event, handler) {
      (listeners[event] = listeners[event] || []).push(handler);
    },
    removeEventListener(event, handler) {
      if (!listeners[event]) return;
      listeners[event] = listeners[event].filter((h) => h !== handler);
    },
  };

  let dispatch = (event, payload) => {
    for (let handler of [...(listeners[event] || [])]) handler(payload);
  };

  let request_animation_frame = (cb) => {
    let id = next_raf_id++;
    raf_callbacks.set(id, cb);
    return id;
  };

  let cancel_animation_frame = (id) => {
    raf_callbacks.delete(id);
  };

  let step_frame = (delta_ms) => {
    now_ms += delta_ms;
    let pending = [...raf_callbacks.entries()];
    raf_callbacks.clear();
    for (let [, cb] of pending) {
      cb(now_ms);
    }
  };

  let records = [];
  let flushes = 0;
  let telemetry = {
    record(entry) {
      records.push(entry);
    },
    flush() {
      flushes++;
    },
  };

  return {
    scope,
    dispatch,
    request_animation_frame,
    cancel_animation_frame,
    step_frame,
    records,
    get_flushes: () => flushes,
    get_now: () => now_ms,
    set_now: (v) => { now_ms = v; },
    telemetry,
    listeners,
  };
}

test("percentile and summarize_frame_times compute FPS, percentiles, and jank counters", () => {
  assert.equal(percentile([], 0.5), 0);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.95), 50);

  // 18 smooth 16.67ms frames + 1 40ms frame (>33ms) + 1 120ms stall (>50ms, >100ms)
  let deltas = Array(18).fill(16.67).concat([40, 120]);
  let s = summarize_frame_times(deltas);
  assert.equal(s.frames, 20);
  assert.equal(s.ft_p50_ms, 16.7);
  assert.equal(s.ft_p95_ms, 40);
  assert.equal(s.ft_p99_ms, 120);
  assert.equal(s.ft_max_ms, 120);
  assert.equal(s.jank_33_pct, 10);
  assert.equal(s.jank_50_pct, 5);
  assert.equal(s.stalls_100, 1);
  assert.equal(s.stalls_250, 0);
  // 20 frames in 460.06 ms -> ~43.5 FPS
  assert.ok(s.fps_avg > 43 && s.fps_avg < 44);
  assert.equal(s.fps_1pct_low, 8.3);
});

test("create_perf_monitor emits periodic perf summaries with context, canvas, memory, and LAN stats", () => {
  let env = make_env();
  let context = {
    phase: "race",
    track_ident: "abyss",
    mode_name: "Normal Race",
    total_karts: 8,
    human_players: 3,
    in_multiplayer: true,
  };

  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => context,
    get_canvas: () => ({width: 1280, height: 720}),
    get_heap_u8: () => ({byteLength: 512 * 1024 * 1024}),
    get_lan_stats: () => ({
      connected: true,
      reconnects: 1,
      rx_dropped: 2,
      tx_dropped: 0,
      buffered_bytes: 256,
    }),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 1000,
    min_samples: 10,
  });

  monitor.start();
  // First frame sets baseline timestamp; next 60 frames at 16.67 ms cross 1000 ms window.
  env.step_frame(16.67);
  for (let i = 0; i < 60; i++) {
    env.step_frame(16.67);
  }

  assert.equal(env.records.length, 1);
  let entry = env.records[0];
  assert.equal(entry.source, "perf");
  assert.equal(entry.level, "info");
  assert.match(entry.message, /^\[perf\] /);
  assert.equal(entry.metrics.reason, "periodic");
  assert.equal(entry.metrics.phase, "race");
  assert.equal(entry.metrics.track_ident, "abyss");
  assert.equal(entry.metrics.total_karts, 8);
  assert.equal(entry.metrics.human_players, 3);
  assert.equal(entry.metrics.in_multiplayer, true);
  assert.equal(entry.metrics.canvas_w, 1280);
  assert.equal(entry.metrics.canvas_h, 720);
  assert.equal(entry.metrics.canvas_pixels, 1280 * 720);
  assert.equal(entry.metrics.dpr, 2);
  assert.equal(entry.metrics.wasm_heap_mb, 512);
  assert.equal(entry.metrics.js_heap_mb, 48);
  assert.equal(entry.metrics.ws_connected, true);
  assert.equal(entry.metrics.ws_reconnects, 1);
  assert.equal(entry.metrics.ws_rx_dropped, 2);
  assert.ok(entry.metrics.fps_avg >= 59 && entry.metrics.fps_avg <= 61);

  monitor.dispose();
});

test("create_perf_monitor pauses sampling while tab is hidden so resume does not record a stall", () => {
  let env = make_env();
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 5000,
    min_samples: 10,
  });

  monitor.start();
  env.step_frame(16);
  for (let i = 0; i < 12; i++) env.step_frame(16);

  // Hide tab -> flushes partial window cleanly.
  env.scope.document.visibilityState = "hidden";
  env.dispatch("visibilitychange");
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].metrics.reason, "hidden");
  assert.equal(env.get_flushes(), 1);

  // Browser fires slow throttled rAFs while hidden (ignored).
  env.step_frame(1000);
  env.step_frame(1000);

  // Resume visibility after a 3-second pause.
  env.scope.document.visibilityState = "visible";
  env.dispatch("visibilitychange");
  env.step_frame(3000); // first visible frame resets baseline; NOT counted as 3000ms stall
  for (let i = 0; i < 15; i++) env.step_frame(16.67);

  let flushed = monitor.flush({reason: "manual", force: true});
  assert.ok(flushed);
  assert.equal(flushed.frames, 15);
  assert.equal(flushed.stalls_100, 0);
  assert.ok(flushed.ft_max_ms < 20);

  monitor.dispose();
});

test("create_perf_monitor flushes race_end summary with prior track context on phase transition", () => {
  let env = make_env();
  let current = {phase: "race", track_ident: "cocoa_temple", total_karts: 6};
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => current,
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 30000,
    min_samples: 15,
  });

  monitor.start();
  env.step_frame(20);
  for (let i = 0; i < 8; i++) env.step_frame(20);

  // Transition from race -> results should flush with the race context even with 8 samples (< min_samples).
  current = {phase: "results", track_ident: "cocoa_temple", total_karts: 6};
  monitor.onContextChange(current);

  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].metrics.reason, "race_end");
  assert.equal(env.records[0].metrics.phase, "race");
  assert.equal(env.records[0].metrics.track_ident, "cocoa_temple");
  assert.equal(env.records[0].metrics.frames, 8);
  assert.equal(env.get_flushes(), 1);

  monitor.dispose();
});

test("create_perf_monitor aggregates C++ engine samples and ENet stats across the window", () => {
  let env = make_env();
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => ({phase: "race", track_ident: "abyss", in_multiplayer: true}),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 5000,
    min_samples: 5,
  });

  monitor.start();
  env.step_frame(16.67);
  for (let i = 0; i < 6; i++) env.step_frame(16.67);

  // First 1s C++ engine sample (connected with 42ms RTT, 1.5% loss)
  monitor.recordEngineSample({
    frames: 60,
    cpu_ms_sum: 600,
    cpu_ms_max: 14.5,
    render_ms_sum: 420,
    physics_ms_sum: 120,
    physics_steps_sum: 60,
    physics_steps_max: 1,
    enet_rtt_ms: 42,
    enet_rtt_var_ms: 4,
    enet_packet_loss_pct: 1.5,
  });
  // Second 1s C++ engine sample (62ms RTT, 0.5% loss)
  monitor.recordEngineSample({
    frames: 40,
    cpu_ms_sum: 500,
    cpu_ms_max: 21.2,
    render_ms_sum: 320,
    physics_ms_sum: 140,
    physics_steps_sum: 60,
    physics_steps_max: 2,
    enet_rtt_ms: 62,
    enet_rtt_var_ms: 8,
    enet_packet_loss_pct: 0.5,
  });

  let flushed = monitor.flush({reason: "manual", force: true});
  assert.ok(flushed);
  assert.equal(flushed.engine_frames, 100);
  assert.equal(flushed.cpu_ms_avg, 11);
  assert.equal(flushed.cpu_ms_max, 21.2);
  assert.equal(flushed.render_ms_avg, 7.4);
  assert.equal(flushed.physics_ms_avg, 2.6);
  assert.equal(flushed.physics_steps_avg, 1.2);
  assert.equal(flushed.physics_steps_max, 2);
  assert.equal(flushed.enet_rtt_ms, 52);
  assert.equal(flushed.enet_rtt_max_ms, 62);
  assert.equal(flushed.enet_rtt_var_ms, 6);
  assert.equal(flushed.enet_packet_loss_pct, 1);

  // Next window with offline (-1) ENet sentinel omits ENet fields cleanly.
  for (let i = 0; i < 6; i++) env.step_frame(16.67);
  monitor.recordEngineSample({
    frames: 10,
    cpu_ms_sum: 80,
    cpu_ms_max: 9,
    render_ms_sum: 50,
    physics_ms_sum: 20,
    physics_steps_sum: 10,
    physics_steps_max: 1,
    enet_rtt_ms: -1,
    enet_rtt_var_ms: -1,
    enet_packet_loss_pct: -1,
  });
  let offline = monitor.flush({reason: "manual", force: true});
  assert.equal(offline.cpu_ms_avg, 8);
  assert.equal(offline.enet_rtt_ms, undefined);
  assert.equal(offline.enet_packet_loss_pct, undefined);

  monitor.dispose();
});

test("recordTrackLoad emits a track_load perf entry and clears rAF baseline to avoid a false stall", () => {
  let env = make_env();
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_canvas: () => ({width: 960, height: 540}),
    get_heap_u8: () => ({byteLength: 512 * 1024 * 1024}),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 30000,
    min_samples: 5,
  });

  monitor.start();
  env.step_frame(16.67);
  env.step_frame(16.67);

  // Synchronous World::init() stalls the main thread for 2400 ms.
  let load = monitor.recordTrackLoad({
    track_ident: "black_forest",
    track_load_ms: 2400,
    model_load_ms: 1700,
    karts_load_ms: 450,
    materials_ms: 120,
    graph_ms: 45,
    main_mesh_ms: 810,
    physics_bvh_ms: 340,
    objects_ms: 295,
    sky_ms: 90,
    preload_textures: 42,
    preload_meshes: 7,
    preload_done: true,
    total_karts: 8,
    in_multiplayer: true,
  });

  assert.equal(load.reason, "track_load");
  assert.equal(load.phase, "track_load");
  assert.equal(load.track_ident, "black_forest");
  assert.equal(load.track_load_ms, 2400);
  assert.equal(load.model_load_ms, 1700);
  assert.equal(load.karts_load_ms, 450);
  assert.equal(load.materials_ms, 120);
  assert.equal(load.graph_ms, 45);
  assert.equal(load.main_mesh_ms, 810);
  assert.equal(load.physics_bvh_ms, 340);
  assert.equal(load.objects_ms, 295);
  assert.equal(load.sky_ms, 90);
  assert.equal(load.preload_textures, 42);
  assert.equal(load.preload_meshes, 7);
  assert.equal(load.preload_done, true);
  assert.equal(load.wasm_heap_mb, 512);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].source, "perf");
  // Track loads >= 1000 ms flush telemetry immediately.
  assert.equal(env.get_flushes(), 1);

  // First rAF after the 2400 ms load must NOT count as a 2400 ms gameplay stall.
  env.step_frame(2400);
  for (let i = 0; i < 6; i++) env.step_frame(16.67);
  let flushed = monitor.flush({reason: "manual", force: true});
  assert.equal(flushed.stalls_100, 0);
  assert.ok(flushed.ft_max_ms < 20);

  monitor.dispose();
});

test("create_perf_monitor emits rate-limited lag_spike events on long visible frames", () => {
  let env = make_env();
  let context = {
    phase: "race",
    track_ident: "black_forest",
    mode_name: "Time Trial",
    total_karts: 1,
    human_players: 1,
    in_multiplayer: false,
  };
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => context,
    get_canvas: () => ({width: 1280, height: 720}),
    get_heap_u8: () => ({byteLength: 256 * 1024 * 1024}),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 60000,
    min_samples: 50,
    lag_spike_ms: 250,
    max_lag_spikes_per_min: 3,
  });

  monitor.start();
  env.step_frame(16.67);
  env.step_frame(100); // below 250ms threshold -> no lag_spike
  assert.equal(env.records.length, 0);

  // 320ms spike -> logged as warn lag_spike, does NOT trigger immediate flush (< 500ms)
  env.step_frame(320);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].level, "warn");
  assert.equal(env.records[0].source, "perf");
  assert.equal(env.records[0].metrics.reason, "lag_spike");
  assert.equal(env.records[0].metrics.phase, "race");
  assert.equal(env.records[0].metrics.track_ident, "black_forest");
  assert.equal(env.records[0].metrics.dt_ms, 320);
  assert.equal(env.records[0].metrics.ft_max_ms, 320);
  assert.equal(env.records[0].metrics.wasm_heap_mb, 256);
  assert.equal(env.get_flushes(), 0);

  // 850ms spike -> logged AND flushed immediately (>= 500ms)
  env.step_frame(850);
  assert.equal(env.records.length, 2);
  assert.equal(env.records[1].metrics.dt_ms, 850);
  assert.equal(env.get_flushes(), 1);

  // 3rd spike fits in cap; 4th spike within 60s is rate-limited.
  env.step_frame(300);
  env.step_frame(400);
  assert.equal(env.records.length, 3);

  // After 60s elapse, rate limit window opens again.
  env.set_now(env.get_now() + 61_000);
  let manual = monitor.recordLagSpike({dt_ms: 610, tag: "kart_confirm"});
  assert.ok(manual);
  assert.equal(manual.reason, "lag_spike");
  assert.equal(manual.tag, "kart_confirm");
  assert.equal(manual.dt_ms, 610);
  assert.equal(env.records.length, 4);
  assert.equal(env.get_flushes(), 2);

  monitor.dispose();
});

test("create_perf_monitor records render_ms_max and detailed C++ engine_spike breakdowns", () => {
  let env = make_env();
  let context = {
    phase: "race",
    track_ident: "gran_paradiso_island",
    mode_name: "Time Trial",
    total_karts: 3,
    human_players: 1,
    in_multiplayer: false,
  };
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => context,
    get_canvas: () => ({width: 2257, height: 1230}),
    get_heap_u8: () => ({byteLength: 184 * 1024 * 1024}),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 60000,
    min_samples: 5,
    lag_spike_ms: 250,
    engine_spike_ms: 100,
    max_engine_spikes_per_min: 2,
  });

  monitor.start();
  env.step_frame(8.3);
  monitor.recordEngineSample({
    frames: 60,
    cpu_ms_sum: 480,
    cpu_ms_max: 24.5,
    render_ms_sum: 420,
    render_ms_max: 21.8,
    physics_ms_sum: 18,
    physics_steps_sum: 60,
    physics_steps_max: 2,
  });

  // Below threshold -> ignored.
  assert.equal(monitor.recordEngineSpike({cpu_ms: 85, render_ms: 80}), null);
  assert.equal(env.records.length, 0);

  // Above threshold -> emits structured engine_spike with sub-timings.
  let spike = monitor.recordEngineSpike({
    cpu_ms: 312.46,
    render_ms: 305.12,
    resize_ms: 0.2,
    begin_scene_ms: 0.4,
    draw_all_ms: 12.6,
    race_gui_ms: 1.5,
    gui_ms: 0.9,
    end_scene_ms: 289.52,
    input_gui_ms: 0.3,
    sfx_ms: 0.1,
    physics_ms: 1.2,
    physics_steps: 4,
    device_run_ms: 0.8,
    did_resize: false,
    in_pip: false,
  });
  assert.ok(spike);
  assert.equal(spike.reason, "engine_spike");
  assert.equal(spike.cpu_ms, 312.5);
  assert.equal(spike.render_ms, 305.1);
  assert.equal(spike.end_scene_ms, 289.5);
  assert.equal(spike.draw_all_ms, 12.6);
  assert.equal(spike.physics_steps, 4);
  assert.equal(spike.did_resize, false);
  assert.equal(env.records.length, 1);
  assert.equal(env.get_flushes(), 0);

  // Coinciding rAF lag_spike within 500ms inherits the C++ breakdown.
  env.step_frame(320);
  assert.equal(env.records.length, 2);
  assert.equal(env.records[1].metrics.reason, "lag_spike");
  assert.equal(env.records[1].metrics.end_scene_ms, 289.5);
  assert.equal(env.records[1].metrics.draw_all_ms, 12.6);

  // >= 500ms C++ spike flushes immediately, and 3rd spike within 60s is rate-limited.
  let big = monitor.recordEngineSpike({cpu_ms: 540, render_ms: 530, end_scene_ms: 510});
  assert.ok(big);
  assert.equal(env.get_flushes(), 1);
  assert.equal(monitor.recordEngineSpike({cpu_ms: 220, render_ms: 210}), null);

  for (let i = 0; i < 6; i++) env.step_frame(8.3);
  let flushed = monitor.flush({reason: "manual", force: true});
  assert.equal(flushed.render_ms_max, 21.8);

  monitor.dispose();
});

test("create_perf_monitor pauses sampling during PiP and resets frame delta on resume", () => {
  let env = make_env();
  let monitor = create_perf_monitor({
    global_scope: env.scope,
    get_telemetry: () => env.telemetry,
    get_context: () => ({phase: "race", track_ident: "gran_paradiso_island"}),
    now: env.get_now,
    request_animation_frame: env.request_animation_frame,
    cancel_animation_frame: env.cancel_animation_frame,
    window_ms: 60000,
    min_samples: 5,
    lag_spike_ms: 250,
  });

  monitor.start();
  for (let i = 0; i < 8; i++) env.step_frame(8.33);

  // Entering PiP flushes the partial window cleanly and suppresses PiP frames.
  monitor.setPipActive(true);
  assert.equal(env.records.length, 1);
  assert.equal(env.records[0].metrics.reason, "pip");
  assert.equal(env.get_flushes(), 1);

  env.step_frame(400);
  assert.equal(monitor.recordEngineSpike({cpu_ms: 300, render_ms: 290}), null);
  assert.equal(env.records.length, 1);

  // Exiting PiP resets last_frame_ms so the long PiP gap is not logged as a stall.
  env.set_now(env.get_now() + 2000);
  monitor.setPipActive(false);
  for (let i = 0; i < 6; i++) env.step_frame(8.33);

  let flushed = monitor.flush({reason: "manual", force: true});
  assert.equal(flushed.stalls_100, 0);
  assert.ok(flushed.ft_max_ms < 20);

  monitor.dispose();
});
