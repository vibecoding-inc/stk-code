// Client-side runtime performance monitor for SuperTuxKart WASM.
//
// Samples requestAnimationFrame intervals while the tab is visible, aggregates
// them into windowed FPS / frame-time / jank summaries (never per-frame logs),
// attaches current game phase/track context, WebGL canvas resolution, WASM/JS
// memory, and LAN bridge stats, and emits structured `source: "perf"` entries
// into the telemetry collector.
//
// Everything is fail-open: internal errors are swallowed so monitoring can
// never interfere with gameplay.

const DEFAULT_WINDOW_MS = 30_000;
const DEFAULT_MIN_SAMPLES = 15;
const DEFAULT_MAX_SAMPLES = 3600;
// Gaps larger than this are treated as tab backgrounding / OS suspend rather
// than a real rendered frame. Stalls between 100 ms and 5000 ms ARE kept so
// shader-compile hitches and GC freezes show up in ft_max_ms / stalls_250.
const MAX_FRAME_DT_MS = 5000;
const DEFAULT_LAG_SPIKE_MS = 250;
const LAG_SPIKE_FLUSH_MS = 500;
const LAG_SPIKE_RATE_WINDOW_MS = 60_000;
const DEFAULT_MAX_LAG_SPIKES_PER_MIN = 10;
const DEFAULT_ENGINE_SPIKE_MS = 100;
const DEFAULT_MAX_ENGINE_SPIKES_PER_MIN = 10;
const ENGINE_SPIKE_CORRELATION_MS = 500;

function non_neg_int_or_undefined(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined;
}

function round1(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 10) / 10
    : 0;
}

function round1_or_null(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 10) / 10
    : null;
}

// Nearest-rank percentile on an already-sorted ascending array.
export function percentile(sorted, p) {
  if (!Array.isArray(sorted) || sorted.length === 0) return 0;
  let clamped = Math.max(0, Math.min(1, p));
  let idx = Math.ceil(clamped * sorted.length) - 1;
  if (idx < 0) idx = 0;
  if (idx >= sorted.length) idx = sorted.length - 1;
  return sorted[idx];
}

// Compute FPS, frame-time percentiles, and jank counters from raw frame deltas
// (in milliseconds). Returns null when there are no positive samples.
export function summarize_frame_times(deltas_ms) {
  if (!Array.isArray(deltas_ms) || deltas_ms.length === 0) return null;
  let valid = [];
  let sum_ms = 0;
  let slow_33 = 0;
  let slow_50 = 0;
  let stalls_100 = 0;
  let stalls_250 = 0;

  for (let i = 0; i < deltas_ms.length; i++) {
    let dt = deltas_ms[i];
    if (typeof dt !== "number" || !Number.isFinite(dt) || dt <= 0) continue;
    valid.push(dt);
    sum_ms += dt;
    if (dt > 33.33) slow_33++;
    if (dt > 50.0) slow_50++;
    if (dt > 100.0) stalls_100++;
    if (dt > 250.0) stalls_250++;
  }

  let frames = valid.length;
  if (frames === 0 || sum_ms <= 0) return null;

  valid.sort((a, b) => a - b);
  let ft_p50_ms = percentile(valid, 0.5);
  let ft_p95_ms = percentile(valid, 0.95);
  let ft_p99_ms = percentile(valid, 0.99);
  let ft_max_ms = valid[frames - 1];
  let fps_avg = (frames * 1000) / sum_ms;
  let fps_1pct_low = ft_p99_ms > 0 ? 1000 / ft_p99_ms : 0;

  return {
    frames,
    duration_ms: Math.round(sum_ms),
    fps_avg: round1(fps_avg),
    fps_1pct_low: round1(fps_1pct_low),
    ft_p50_ms: round1(ft_p50_ms),
    ft_p95_ms: round1(ft_p95_ms),
    ft_p99_ms: round1(ft_p99_ms),
    ft_max_ms: round1(ft_max_ms),
    jank_33_pct: round1((slow_33 * 100) / frames),
    jank_50_pct: round1((slow_50 * 100) / frames),
    stalls_100,
    stalls_250,
  };
}

function normalize_context(ctx) {
  let c = ctx && typeof ctx === "object" ? ctx : {};
  return {
    phase: typeof c.phase === "string" && c.phase ? c.phase : "menu",
    track_ident: typeof c.track_ident === "string" ? c.track_ident : "",
    mode_name: typeof c.mode_name === "string" ? c.mode_name : "",
    total_karts: Number.isInteger(c.total_karts) ? c.total_karts : 0,
    human_players: Number.isInteger(c.human_players) ? c.human_players : 0,
    in_multiplayer: Boolean(c.in_multiplayer),
  };
}

export function create_perf_monitor({
  global_scope,
  get_telemetry = () => null,
  get_context = () => null,
  get_canvas = () => null,
  get_heap_u8 = () => null,
  get_lan_stats = () => null,
  now,
  request_animation_frame,
  cancel_animation_frame,
  window_ms = DEFAULT_WINDOW_MS,
  min_samples = DEFAULT_MIN_SAMPLES,
  max_samples = DEFAULT_MAX_SAMPLES,
  lag_spike_ms = DEFAULT_LAG_SPIKE_MS,
  max_lag_spikes_per_min = DEFAULT_MAX_LAG_SPIKES_PER_MIN,
  engine_spike_ms = DEFAULT_ENGINE_SPIKE_MS,
  max_engine_spikes_per_min = DEFAULT_MAX_ENGINE_SPIKES_PER_MIN,
} = {}) {
  let scope = global_scope || (typeof globalThis !== "undefined" ? globalThis : {});
  let clock =
    typeof now === "function"
      ? now
      : scope.performance && typeof scope.performance.now === "function"
        ? () => scope.performance.now()
        : () => Date.now();
  let raf =
    typeof request_animation_frame === "function"
      ? request_animation_frame
      : typeof scope.requestAnimationFrame === "function"
        ? scope.requestAnimationFrame.bind(scope)
        : null;
  let cancel_raf =
    typeof cancel_animation_frame === "function"
      ? cancel_animation_frame
      : typeof scope.cancelAnimationFrame === "function"
        ? scope.cancelAnimationFrame.bind(scope)
        : null;

  let running = false;
  let disposed = false;
  let pip_active = false;
  let raf_id = null;
  let last_frame_ms = null;
  let window_start_ms = null;
  let deltas = [];
  let current_context = normalize_context(null);
  let listeners = [];
  let engine_acc = null;
  let lag_spike_timestamps = [];
  let engine_spike_timestamps = [];
  let last_engine_spike = null;

  function make_engine_acc() {
    return {
      frames: 0,
      cpu_ms_sum: 0,
      cpu_ms_max: 0,
      render_ms_sum: 0,
      render_ms_max: 0,
      physics_ms_sum: 0,
      physics_steps_sum: 0,
      physics_steps_max: 0,
      enet_rtt_sum: 0,
      enet_rtt_max: 0,
      enet_rtt_var_sum: 0,
      enet_rtt_count: 0,
      enet_loss_sum: 0,
      enet_loss_count: 0,
    };
  }

  engine_acc = make_engine_acc();

  function is_visible() {
    if (pip_active) return false;
    try {
      let doc = scope.document;
      if (!doc || typeof doc.visibilityState !== "string") return true;
      return doc.visibilityState === "visible";
    }
    catch {
      return true;
    }
  }

  function read_context() {
    try {
      let ctx = typeof get_context === "function" ? get_context() : null;
      if (ctx && typeof ctx === "object") {
        return normalize_context(ctx);
      }
    }
    catch {}
    return current_context;
  }

  function read_canvas_metrics() {
    let canvas_w = 0;
    let canvas_h = 0;
    let dpr = null;
    try {
      let canvas = typeof get_canvas === "function" ? get_canvas() : null;
      if (canvas) {
        if (typeof canvas.width === "number" && Number.isFinite(canvas.width)) {
          canvas_w = Math.max(0, Math.round(canvas.width));
        }
        if (typeof canvas.height === "number" && Number.isFinite(canvas.height)) {
          canvas_h = Math.max(0, Math.round(canvas.height));
        }
      }
      if (typeof scope.devicePixelRatio === "number" && Number.isFinite(scope.devicePixelRatio)) {
        dpr = round1(scope.devicePixelRatio);
      }
    }
    catch {}
    return {
      canvas_w,
      canvas_h,
      canvas_pixels: canvas_w * canvas_h,
      dpr,
    };
  }

  function read_memory_metrics() {
    let wasm_heap_mb = null;
    let js_heap_mb = null;
    try {
      let heap = typeof get_heap_u8 === "function" ? get_heap_u8() : null;
      if (heap && typeof heap.byteLength === "number" && heap.byteLength > 0) {
        wasm_heap_mb = round1_or_null(heap.byteLength / (1024 * 1024));
      }
    }
    catch {}
    try {
      let mem = scope.performance && scope.performance.memory;
      if (mem && typeof mem.usedJSHeapSize === "number" && mem.usedJSHeapSize > 0) {
        js_heap_mb = round1_or_null(mem.usedJSHeapSize / (1024 * 1024));
      }
    }
    catch {}
    return {wasm_heap_mb, js_heap_mb};
  }

  function read_lan_metrics() {
    try {
      let stats = typeof get_lan_stats === "function" ? get_lan_stats() : null;
      if (!stats || typeof stats !== "object") return null;
      return {
        ws_connected: Boolean(stats.connected),
        ws_reconnects: typeof stats.reconnects === "number" ? stats.reconnects : 0,
        ws_rx_dropped: typeof stats.rx_dropped === "number" ? stats.rx_dropped : 0,
        ws_tx_dropped: typeof stats.tx_dropped === "number" ? stats.tx_dropped : 0,
        ws_buffered_bytes: typeof stats.buffered_bytes === "number" ? stats.buffered_bytes : 0,
      };
    }
    catch {
      return null;
    }
  }

  function summarize_engine_acc(acc) {
    if (!acc) return null;
    let out = {};
    let has_any = false;
    if (acc.frames > 0) {
      out.engine_frames = acc.frames;
      out.cpu_ms_avg = round1(acc.cpu_ms_sum / acc.frames);
      out.cpu_ms_max = round1(acc.cpu_ms_max);
      out.render_ms_avg = round1(acc.render_ms_sum / acc.frames);
      if (acc.render_ms_max > 0) {
        out.render_ms_max = round1(acc.render_ms_max);
      }
      out.physics_ms_avg = round1(acc.physics_ms_sum / acc.frames);
      out.physics_steps_avg = round1(acc.physics_steps_sum / acc.frames);
      out.physics_steps_max = acc.physics_steps_max;
      has_any = true;
    }
    if (acc.enet_rtt_count > 0) {
      out.enet_rtt_ms = round1(acc.enet_rtt_sum / acc.enet_rtt_count);
      out.enet_rtt_max_ms = round1(acc.enet_rtt_max);
      out.enet_rtt_var_ms = round1(acc.enet_rtt_var_sum / acc.enet_rtt_count);
      has_any = true;
    }
    if (acc.enet_loss_count > 0) {
      out.enet_packet_loss_pct = round1(acc.enet_loss_sum / acc.enet_loss_count);
      has_any = true;
    }
    return has_any ? out : null;
  }

  function reset_window(ts = null) {
    deltas = [];
    window_start_ms = ts;
    engine_acc = make_engine_acc();
  }

  function recordEngineSample(sample) {
    try {
      if (disposed || !sample || typeof sample !== "object") return;
      if (!is_visible()) return;
      let frames = typeof sample.frames === "number" && Number.isFinite(sample.frames) && sample.frames > 0
        ? Math.floor(sample.frames)
        : 0;
      if (frames > 0) {
        engine_acc.frames += frames;
        if (typeof sample.cpu_ms_sum === "number" && Number.isFinite(sample.cpu_ms_sum) && sample.cpu_ms_sum >= 0) {
          engine_acc.cpu_ms_sum += sample.cpu_ms_sum;
        }
        if (typeof sample.cpu_ms_max === "number" && Number.isFinite(sample.cpu_ms_max) && sample.cpu_ms_max > engine_acc.cpu_ms_max) {
          engine_acc.cpu_ms_max = sample.cpu_ms_max;
        }
        if (typeof sample.render_ms_sum === "number" && Number.isFinite(sample.render_ms_sum) && sample.render_ms_sum >= 0) {
          engine_acc.render_ms_sum += sample.render_ms_sum;
        }
        if (typeof sample.render_ms_max === "number" && Number.isFinite(sample.render_ms_max) && sample.render_ms_max > engine_acc.render_ms_max) {
          engine_acc.render_ms_max = sample.render_ms_max;
        }
        if (typeof sample.physics_ms_sum === "number" && Number.isFinite(sample.physics_ms_sum) && sample.physics_ms_sum >= 0) {
          engine_acc.physics_ms_sum += sample.physics_ms_sum;
        }
        if (typeof sample.physics_steps_sum === "number" && Number.isFinite(sample.physics_steps_sum) && sample.physics_steps_sum >= 0) {
          engine_acc.physics_steps_sum += sample.physics_steps_sum;
        }
        if (typeof sample.physics_steps_max === "number" && Number.isFinite(sample.physics_steps_max) && sample.physics_steps_max > engine_acc.physics_steps_max) {
          engine_acc.physics_steps_max = Math.floor(sample.physics_steps_max);
        }
      }
      if (typeof sample.enet_rtt_ms === "number" && Number.isFinite(sample.enet_rtt_ms) && sample.enet_rtt_ms >= 0) {
        engine_acc.enet_rtt_sum += sample.enet_rtt_ms;
        if (sample.enet_rtt_ms > engine_acc.enet_rtt_max) {
          engine_acc.enet_rtt_max = sample.enet_rtt_ms;
        }
        if (typeof sample.enet_rtt_var_ms === "number" && Number.isFinite(sample.enet_rtt_var_ms) && sample.enet_rtt_var_ms >= 0) {
          engine_acc.enet_rtt_var_sum += sample.enet_rtt_var_ms;
        }
        engine_acc.enet_rtt_count++;
      }
      if (typeof sample.enet_packet_loss_pct === "number" && Number.isFinite(sample.enet_packet_loss_pct) && sample.enet_packet_loss_pct >= 0) {
        engine_acc.enet_loss_sum += sample.enet_packet_loss_pct;
        engine_acc.enet_loss_count++;
      }
    }
    catch {}
  }

  function emit_lag_spike(dt_ms, ts, extra = null) {
    try {
      if (disposed) return null;
      if (typeof dt_ms !== "number" || !Number.isFinite(dt_ms) || dt_ms <= 0) {
        return null;
      }
      let now_ts = typeof ts === "number" && Number.isFinite(ts) ? ts : clock();
      let cutoff = now_ts - LAG_SPIKE_RATE_WINDOW_MS;
      while (lag_spike_timestamps.length > 0 && lag_spike_timestamps[0] < cutoff) {
        lag_spike_timestamps.shift();
      }
      if (max_lag_spikes_per_min > 0 && lag_spike_timestamps.length >= max_lag_spikes_per_min) {
        return null;
      }
      lag_spike_timestamps.push(now_ts);

      let ctx = read_context();
      let canvas = read_canvas_metrics();
      let memory = read_memory_metrics();
      let lan = read_lan_metrics();
      let rounded_dt = round1(dt_ms);

      let payload = {
        reason: "lag_spike",
        phase: ctx.phase,
        track_ident: ctx.track_ident,
        mode_name: ctx.mode_name,
        total_karts: ctx.total_karts,
        human_players: ctx.human_players,
        in_multiplayer: ctx.in_multiplayer,
        dt_ms: rounded_dt,
        ft_max_ms: rounded_dt,
        stalls_100: 1,
        ...canvas,
        ...memory,
      };
      if (lan) {
        Object.assign(payload, lan);
      }
      if (last_engine_spike && now_ts - last_engine_spike.ts <= ENGINE_SPIKE_CORRELATION_MS) {
        Object.assign(payload, last_engine_spike.breakdown);
      }
      if (extra && typeof extra === "object") {
        if (typeof extra.tag === "string" && extra.tag) {
          payload.tag = extra.tag;
        }
        if (typeof extra.phase === "string" && extra.phase) {
          payload.phase = extra.phase;
        }
        if (typeof extra.track_ident === "string" && extra.track_ident) {
          payload.track_ident = extra.track_ident;
        }
      }

      let tel = typeof get_telemetry === "function" ? get_telemetry() : null;
      if (tel && typeof tel.record === "function") {
        tel.record({
          level: "warn",
          source: "perf",
          message: `[perf] ${JSON.stringify(payload)}`,
          metrics: payload,
        });
        if (dt_ms >= LAG_SPIKE_FLUSH_MS && typeof tel.flush === "function") {
          tel.flush();
        }
      }
      return payload;
    }
    catch {
      return null;
    }
  }

  function recordLagSpike(details) {
    try {
      if (disposed || !details || typeof details !== "object") return null;
      let dt_ms = typeof details.dt_ms === "number" && Number.isFinite(details.dt_ms)
        ? details.dt_ms
        : 0;
      if (dt_ms <= 0) return null;
      return emit_lag_spike(dt_ms, clock(), details);
    }
    catch {
      return null;
    }
  }

  function recordEngineSpike(details) {
    try {
      if (disposed || !details || typeof details !== "object") return null;
      if (!is_visible()) return null;
      let cpu_ms = typeof details.cpu_ms === "number" && Number.isFinite(details.cpu_ms)
        ? details.cpu_ms
        : 0;
      if (cpu_ms < engine_spike_ms) return null;

      let now_ts = clock();
      let breakdown = {
        cpu_ms: round1(cpu_ms),
        render_ms: round1(details.render_ms),
        resize_ms: round1(details.resize_ms),
        begin_scene_ms: round1(details.begin_scene_ms),
        draw_all_ms: round1(details.draw_all_ms),
        race_gui_ms: round1(details.race_gui_ms),
        gui_ms: round1(details.gui_ms),
        end_scene_ms: round1(details.end_scene_ms),
        input_gui_ms: round1(details.input_gui_ms),
        sfx_ms: round1(details.sfx_ms),
        physics_ms: round1(details.physics_ms),
        physics_steps: non_neg_int_or_undefined(details.physics_steps) ?? 0,
        device_run_ms: round1(details.device_run_ms),
        did_resize: Boolean(details.did_resize),
        in_pip: Boolean(details.in_pip),
      };
      last_engine_spike = {ts: now_ts, breakdown};

      let cutoff = now_ts - LAG_SPIKE_RATE_WINDOW_MS;
      while (engine_spike_timestamps.length > 0 && engine_spike_timestamps[0] < cutoff) {
        engine_spike_timestamps.shift();
      }
      if (max_engine_spikes_per_min > 0 && engine_spike_timestamps.length >= max_engine_spikes_per_min) {
        return null;
      }
      engine_spike_timestamps.push(now_ts);

      let ctx = read_context();
      let canvas = read_canvas_metrics();
      let memory = read_memory_metrics();
      let lan = read_lan_metrics();
      let rounded_cpu = round1(cpu_ms);

      let payload = {
        reason: "engine_spike",
        phase: ctx.phase,
        track_ident: ctx.track_ident,
        mode_name: ctx.mode_name,
        total_karts: ctx.total_karts,
        human_players: ctx.human_players,
        in_multiplayer: ctx.in_multiplayer,
        dt_ms: rounded_cpu,
        ft_max_ms: rounded_cpu,
        cpu_ms_max: rounded_cpu,
        render_ms_max: breakdown.render_ms,
        stalls_100: 1,
        ...breakdown,
        ...canvas,
        ...memory,
      };
      if (lan) {
        Object.assign(payload, lan);
      }

      let tel = typeof get_telemetry === "function" ? get_telemetry() : null;
      if (tel && typeof tel.record === "function") {
        tel.record({
          level: "warn",
          source: "perf",
          message: `[perf] ${JSON.stringify(payload)}`,
          metrics: payload,
        });
        if (cpu_ms >= LAG_SPIKE_FLUSH_MS && typeof tel.flush === "function") {
          tel.flush();
        }
      }
      return payload;
    }
    catch {
      return null;
    }
  }

  function setPipActive(active) {
    try {
      let next = Boolean(active);
      if (pip_active === next) return;
      if (next) {
        // Flush any partial window collected before entering PiP while still visible.
        if (running) {
          emit_window({reason: "pip", flush_telemetry: true});
        }
        pip_active = true;
        last_frame_ms = null;
      }
      else {
        pip_active = false;
        last_frame_ms = null;
        if (deltas.length === 0) {
          window_start_ms = null;
        }
      }
    }
    catch {}
  }

  function recordTrackLoad(details) {
    try {
      if (disposed || !details || typeof details !== "object") return null;
      // Synchronous World::init() blocks the main thread; clear last_frame_ms
      // so the resume frame isn't misreported as an in-race stutter.
      last_frame_ms = null;
      let track_ident = typeof details.track_ident === "string" ? details.track_ident : "";
      let track_load_ms = non_neg_int_or_undefined(details.track_load_ms) ?? 0;
      let model_load_ms = non_neg_int_or_undefined(details.model_load_ms) ?? 0;
      let karts_load_ms = non_neg_int_or_undefined(details.karts_load_ms) ?? 0;
      let total_karts = Number.isInteger(details.total_karts) ? details.total_karts : 0;
      let in_multiplayer = Boolean(details.in_multiplayer);
      let canvas = read_canvas_metrics();
      let memory = read_memory_metrics();

      let payload = {
        reason: "track_load",
        phase: "track_load",
        track_ident,
        track_load_ms,
        model_load_ms,
        karts_load_ms,
        total_karts,
        in_multiplayer,
        ...canvas,
        ...memory,
      };

      const optional_int_fields = [
        "materials_ms",
        "graph_ms",
        "main_mesh_ms",
        "physics_bvh_ms",
        "objects_ms",
        "sky_ms",
        "preload_textures",
        "preload_meshes",
      ];
      for (let field of optional_int_fields) {
        let val = non_neg_int_or_undefined(details[field]);
        if (val !== undefined) {
          payload[field] = val;
        }
      }
      if (typeof details.preload_done === "boolean") {
        payload.preload_done = details.preload_done;
      }

      let tel = typeof get_telemetry === "function" ? get_telemetry() : null;
      if (tel && typeof tel.record === "function") {
        tel.record({
          level: "info",
          source: "perf",
          message: `[perf] ${JSON.stringify(payload)}`,
          metrics: payload,
        });
        if (track_load_ms >= 1000 && typeof tel.flush === "function") {
          tel.flush();
        }
      }
      return payload;
    }
    catch {
      return null;
    }
  }

  function emit_window({reason = "periodic", context_override = null, force = false, flush_telemetry = false} = {}) {
    try {
      if (disposed) return null;
      let sample_count = deltas.length;
      if (sample_count === 0) return null;
      if (!force && sample_count < min_samples) {
        return null;
      }

      let summary = summarize_frame_times(deltas);
      let engine = summarize_engine_acc(engine_acc);
      reset_window(null);
      if (!summary) return null;

      let ctx = context_override ? normalize_context(context_override) : read_context();
      let canvas = read_canvas_metrics();
      let memory = read_memory_metrics();
      let lan = read_lan_metrics();

      let payload = {
        reason,
        phase: ctx.phase,
        track_ident: ctx.track_ident,
        mode_name: ctx.mode_name,
        total_karts: ctx.total_karts,
        human_players: ctx.human_players,
        in_multiplayer: ctx.in_multiplayer,
        ...summary,
        ...canvas,
        ...memory,
      };
      if (engine) {
        Object.assign(payload, engine);
      }
      if (lan) {
        Object.assign(payload, lan);
      }

      let tel = typeof get_telemetry === "function" ? get_telemetry() : null;
      if (tel && typeof tel.record === "function") {
        tel.record({
          level: "info",
          source: "perf",
          message: `[perf] ${JSON.stringify(payload)}`,
          metrics: payload,
        });
        if (flush_telemetry && typeof tel.flush === "function") {
          tel.flush();
        }
      }
      return payload;
    }
    catch {
      return null;
    }
  }

  function on_frame(frame_ts) {
    if (!running || disposed) return;
    raf_id = null;
    try {
      let ts = typeof frame_ts === "number" && Number.isFinite(frame_ts) ? frame_ts : clock();
      if (!is_visible()) {
        last_frame_ms = null;
      }
      else {
        if (last_frame_ms !== null) {
          let dt = ts - last_frame_ms;
          if (dt > 0 && dt <= MAX_FRAME_DT_MS) {
            if (window_start_ms === null) {
              window_start_ms = last_frame_ms;
            }
            if (deltas.length < max_samples) {
              deltas.push(dt);
            }
            if (lag_spike_ms > 0 && dt >= lag_spike_ms) {
              emit_lag_spike(dt, ts);
            }
          }
        }
        last_frame_ms = ts;

        if (
          window_start_ms !== null &&
          deltas.length >= min_samples &&
          (ts - window_start_ms >= window_ms || deltas.length >= max_samples)
        ) {
          emit_window({reason: "periodic"});
        }
      }
    }
    catch {}
    schedule_next();
  }

  function schedule_next() {
    if (!running || disposed || raf_id !== null || !raf) return;
    try {
      raf_id = raf(on_frame);
    }
    catch {
      raf_id = null;
    }
  }

  function onContextChange(next_snapshot) {
    try {
      let next = normalize_context(next_snapshot);
      let prev = current_context;
      let phase_changed = next.phase !== prev.phase;
      let track_changed = next.track_ident !== prev.track_ident;

      if (running && (phase_changed || track_changed) && deltas.length > 0) {
        let was_racing = prev.phase === "race" || prev.phase === "spectating";
        let reason = was_racing && phase_changed ? "race_end" : "phase_change";
        let force = was_racing && deltas.length >= 5;
        emit_window({
          reason,
          context_override: prev,
          force,
          flush_telemetry: was_racing,
        });
        last_frame_ms = null;
      }
      current_context = next;
    }
    catch {}
  }

  function add_listener(event, handler) {
    try {
      if (typeof scope.addEventListener === "function") {
        scope.addEventListener(event, handler);
        listeners.push({event, handler});
      }
    }
    catch {}
  }

  function install_lifecycle_listeners() {
    if (listeners.length > 0) return;
    add_listener("visibilitychange", () => {
      if (!running) return;
      if (!is_visible()) {
        // Flush any meaningful partial window collected before backgrounding,
        // and clear last_frame_ms so resume doesn't record a giant delta.
        emit_window({reason: "hidden", flush_telemetry: true});
        last_frame_ms = null;
      }
      else {
        last_frame_ms = null;
        if (deltas.length === 0) {
          window_start_ms = null;
        }
      }
    });
    add_listener("pagehide", () => {
      if (!running) return;
      emit_window({reason: "unload", force: deltas.length >= 5, flush_telemetry: true});
      last_frame_ms = null;
    });
  }

  function start() {
    if (running || disposed) return;
    running = true;
    last_frame_ms = null;
    current_context = read_context();
    reset_window(null);
    install_lifecycle_listeners();
    schedule_next();
  }

  function stop() {
    if (!running) return;
    running = false;
    if (raf_id !== null && cancel_raf) {
      try {
        cancel_raf(raf_id);
      }
      catch {}
    }
    raf_id = null;
    last_frame_ms = null;
  }

  function flush({reason = "manual", force = false, flush_telemetry = false} = {}) {
    return emit_window({reason, force, flush_telemetry});
  }

  function dispose() {
    if (disposed) return;
    emit_window({reason: "dispose", force: deltas.length >= 5, flush_telemetry: true});
    stop();
    disposed = true;
    for (let {event, handler} of listeners) {
      try {
        if (typeof scope.removeEventListener === "function") {
          scope.removeEventListener(event, handler);
        }
      }
      catch {}
    }
    listeners = [];
  }

  return {
    start,
    stop,
    flush,
    onContextChange,
    setPipActive,
    recordEngineSample,
    recordEngineSpike,
    recordTrackLoad,
    recordLagSpike,
    dispose,
  };
}
