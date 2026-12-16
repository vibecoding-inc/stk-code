// Client-side telemetry collector for the WebAssembly web build.
//
// This module mirrors the dependency-injected style of discord-activity.js so
// it can be unit tested with fake console/sendBeacon/Module/timers. It captures
// engine stdout/stderr, JS console output, and uncaught errors, buffers them,
// and ships batched entries to the same-origin /api/telemetry Worker route.
//
// Everything here is fail-open: any internal error is swallowed so telemetry
// can never break game startup.

let CONSOLE_LEVELS = ["log", "info", "warn", "error"];
let KNOWN_LEVELS = ["log", "info", "warn", "error"];
let KNOWN_SOURCES = ["engine", "console", "error", "perf"];
// Cloudflare Workers Analytics Engine caps writeDataPoint() at 25 data points
// per Worker invocation, so keep each POST batch at <= 25 entries.
const DEFAULT_MAX_BATCH_ENTRIES = 25;

function safe_stringify(value) {
  if (typeof value === "string") return value;
  if (value instanceof Error) {
    return value.stack || `${value.name}: ${value.message}`;
  }
  try {
    return JSON.stringify(value);
  }
  catch {
    try {
      return String(value);
    }
    catch {
      return "[unserializable]";
    }
  }
}

function format_args(args) {
  try {
    return args.map(safe_stringify).join(" ");
  }
  catch {
    return "";
  }
}

export function init_telemetry({
  module,
  console_impl,
  send_beacon,
  fetch_impl,
  get_metadata,
  now,
  flush_interval_ms,
  global_scope,
  generate_id,
  set_interval,
  clear_interval,
  endpoint,
  max_entries,
  max_batch_size,
} = {}) {
  let scope = global_scope || (typeof globalThis !== "undefined" ? globalThis : {});
  let console_target = console_impl || scope.console || {};
  let timestamp = typeof now === "function" ? now : () => Date.now();
  let interval_ms = typeof flush_interval_ms === "number" ? flush_interval_ms : 5000;
  let buffer_cap = typeof max_entries === "number" ? max_entries : DEFAULT_MAX_BATCH_ENTRIES;
  let batch_limit =
    typeof max_batch_size === "number" && max_batch_size > 0
      ? Math.floor(max_batch_size)
      : Math.max(1, Math.min(DEFAULT_MAX_BATCH_ENTRIES, buffer_cap));
  let target_url = endpoint || "/api/telemetry";

  let start_timer =
    typeof set_interval === "function"
      ? set_interval
      : typeof scope.setInterval === "function"
        ? scope.setInterval.bind(scope)
        : typeof setInterval === "function"
          ? setInterval
          : null;
  let stop_timer =
    typeof clear_interval === "function"
      ? clear_interval
      : typeof scope.clearInterval === "function"
        ? scope.clearInterval.bind(scope)
        : typeof clearInterval === "function"
          ? clearInterval
          : null;

  let make_id =
    typeof generate_id === "function"
      ? generate_id
      : () => {
          try {
            if (scope.crypto && typeof scope.crypto.randomUUID === "function") {
              return scope.crypto.randomUUID();
            }
          }
          catch {}
          return `sess-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
        };

  let beacon =
    typeof send_beacon === "function"
      ? send_beacon
      : scope.navigator && typeof scope.navigator.sendBeacon === "function"
        ? scope.navigator.sendBeacon.bind(scope.navigator)
        : null;
  let fetcher =
    typeof fetch_impl === "function"
      ? fetch_impl
      : typeof scope.fetch === "function"
        ? scope.fetch.bind(scope)
        : null;

  let session = make_id();
  let buffer = [];
  let enriched = {};
  let disposed = false;

  let restore_console = [];
  let restore_module = [];
  let listeners = [];
  let previous_onerror = null;
  let onerror_installed = false;
  let timer_id = null;

  function coerce_level(level) {
    return KNOWN_LEVELS.includes(level) ? level : "log";
  }

  function coerce_source(source) {
    return KNOWN_SOURCES.includes(source) ? source : "console";
  }

  function record(entry) {
    try {
      if (disposed || !entry) return;
      let item = {
        ts: typeof entry.ts === "number" ? entry.ts : timestamp(),
        level: coerce_level(entry.level),
        source: coerce_source(entry.source),
        message: typeof entry.message === "string" ? entry.message : safe_stringify(entry.message),
      };
      if (entry.metrics && typeof entry.metrics === "object" && !Array.isArray(entry.metrics)) {
        item.metrics = {...entry.metrics};
      }
      buffer.push(item);
      if (buffer.length >= buffer_cap) {
        flush();
      }
    }
    catch {}
  }

  function build_meta() {
    let dynamic = {};
    try {
      if (typeof get_metadata === "function") {
        let value = get_metadata();
        if (value && typeof value === "object") dynamic = value;
      }
    }
    catch {}
    return {...dynamic, ...enriched};
  }

  function send_batch(entries, meta) {
    let payload = {
      session,
      meta,
      entries,
    };
    let body = JSON.stringify(payload);

    let sent = false;
    if (beacon) {
      try {
        let blob = typeof Blob !== "undefined"
          ? new Blob([body], {type: "application/json"})
          : body;
        sent = beacon(target_url, blob) === true;
      }
      catch {
        sent = false;
      }
    }

    if (!sent && fetcher) {
      try {
        let result = fetcher(target_url, {
          method: "POST",
          headers: {"Content-Type": "application/json"},
          body,
          keepalive: true,
        });
        // Swallow async rejections so a failed send never surfaces.
        if (result && typeof result.catch === "function") {
          result.catch(() => {});
        }
      }
      catch {}
    }
  }

  function flush() {
    try {
      if (buffer.length === 0) return;
      let entries = buffer;
      buffer = [];
      let meta = build_meta();

      for (let i = 0; i < entries.length; i += batch_limit) {
        send_batch(entries.slice(i, i + batch_limit), meta);
      }
    }
    catch {}
  }

  function enrich(metadata) {
    try {
      if (metadata && typeof metadata === "object") {
        Object.assign(enriched, metadata);
      }
    }
    catch {}
  }

  function wrap_console() {
    try {
      for (let level of CONSOLE_LEVELS) {
        let original =
          typeof console_target[level] === "function"
            ? console_target[level].bind(console_target)
            : null;
        restore_console.push({level, original: console_target[level]});
        console_target[level] = (...args) => {
          record({level, source: "console", message: format_args(args)});
          if (original) {
            try {
              original(...args);
            }
            catch {}
          }
        };
      }
    }
    catch {}
  }

  function wrap_module() {
    try {
      if (!module || typeof module !== "object") return;
      // index.html pre-wires Module.print/printErr/onAbort before
      // supertuxkart.js loads so Emscripten binds out/err directly and never
      // installs ASSERTIONS getter traps; don't double-wrap in that case.
      if (module.__stkTelemetryHooked) return;
      let pairs = [
        {key: "print", level: "log", source: "engine", urgent: false},
        {key: "printErr", level: "error", source: "engine", urgent: false},
        {key: "onAbort", level: "error", source: "error", urgent: true},
      ];
      for (let {key, level, source, urgent} of pairs) {
        // Never invoke an accessor getter on Module: with -sASSERTIONS=1,
        // Emscripten installs getter traps on unexported runtime methods
        // (including print/printErr) that call abort() when read.
        let desc = Object.getOwnPropertyDescriptor(module, key);
        if (desc && (typeof desc.get === "function" || typeof desc.set === "function")) {
          continue;
        }
        let previous =
          typeof module[key] === "function" ? module[key].bind(module) : null;
        restore_module.push({key, original: module[key]});
        module[key] = (text) => {
          let rendered = typeof text === "string" ? text : safe_stringify(text);
          let message = key === "onAbort" ? `Emscripten abort: ${rendered}` : rendered;
          record({level, source, message});
          if (urgent) {
            flush();
          }
          if (previous) {
            try {
              previous(text);
            }
            catch {}
          }
        };
      }
    }
    catch {}
  }

  function drain_early_queue() {
    try {
      let queue = scope.__stkEarlyTelemetry;
      if (!Array.isArray(queue) || queue.length === 0) return;
      let entries = queue.splice(0, queue.length);
      let should_flush = false;
      for (let entry of entries) {
        if (!entry || typeof entry !== "object") continue;
        record(entry);
        if (entry.urgent) should_flush = true;
      }
      if (should_flush) {
        flush();
      }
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

  function install_error_handlers() {
    try {
      previous_onerror = scope.onerror || null;
      scope.onerror = (message, source, lineno, colno, error) => {
        record({
          level: "error",
          source: "error",
          message: error ? safe_stringify(error) : safe_stringify(message),
        });
        flush();
        if (typeof previous_onerror === "function") {
          try {
            return previous_onerror(message, source, lineno, colno, error);
          }
          catch {}
        }
        return false;
      };
      onerror_installed = true;
    }
    catch {}

    add_listener("unhandledrejection", (event) => {
      let reason = event && "reason" in event ? event.reason : event;
      record({level: "error", source: "error", message: safe_stringify(reason)});
      flush();
    });
  }

  function install_unload_handlers() {
    add_listener("pagehide", () => {
      flush();
    });
    add_listener("visibilitychange", () => {
      try {
        let doc = scope.document;
        if (!doc || doc.visibilityState === "hidden") {
          flush();
        }
      }
      catch {
        flush();
      }
    });
  }

  function start_flush_timer() {
    try {
      if (start_timer && interval_ms > 0) {
        timer_id = start_timer(() => {
          flush();
        }, interval_ms);
      }
    }
    catch {}
  }

  function dispose() {
    try {
      if (disposed) return;
      flush();
      disposed = true;

      if (timer_id !== null && stop_timer) {
        try {
          stop_timer(timer_id);
        }
        catch {}
        timer_id = null;
      }

      for (let {level, original} of restore_console) {
        try {
          console_target[level] = original;
        }
        catch {}
      }
      restore_console = [];

      for (let {key, original} of restore_module) {
        try {
          module[key] = original;
        }
        catch {}
      }
      restore_module = [];

      for (let {event, handler} of listeners) {
        try {
          if (typeof scope.removeEventListener === "function") {
            scope.removeEventListener(event, handler);
          }
        }
        catch {}
      }
      listeners = [];

      if (onerror_installed) {
        try {
          scope.onerror = previous_onerror;
        }
        catch {}
        onerror_installed = false;
      }
    }
    catch {}
  }

  wrap_console();
  wrap_module();
  install_error_handlers();
  install_unload_handlers();
  start_flush_timer();
  drain_early_queue();

  return {
    session,
    record,
    flush,
    enrich,
    dispose,
  };
}

// Gather browser, iframe/Discord, threading, WebGL, and storage diagnostics
// using a temporary detached canvas (so the game's #canvas is never touched).
// Always fail-open: returns whatever subset of fields could be read.
export async function collect_environment_diagnostics({global_scope} = {}) {
  let scope = global_scope || (typeof globalThis !== "undefined" ? globalThis : {});
  let nav = scope.navigator || {};
  let loc = scope.location || {};
  let doc = scope.document || null;

  let is_discord_activity = false;
  let discord_platform = null;
  try {
    let params = new URLSearchParams(loc.search || "");
    is_discord_activity = params.has("frame_id");
    let platform_param = params.get("platform");
    if (platform_param) {
      discord_platform = platform_param.toLowerCase();
    }
  }
  catch {}

  let in_iframe = false;
  try {
    in_iframe = Boolean(scope.self && scope.top && scope.self !== scope.top);
  }
  catch {
    // Cross-origin access to window.top throws -> definitely inside an iframe.
    in_iframe = true;
  }

  let is_mobile = false;
  try {
    if (discord_platform === "mobile" || discord_platform === "desktop") {
      is_mobile = discord_platform === "mobile";
    }
    else if (nav.userAgentData && typeof nav.userAgentData.mobile === "boolean") {
      is_mobile = nav.userAgentData.mobile;
    }
    else if (typeof nav.userAgent === "string") {
      is_mobile = /Android|iPhone|iPad|iPod|Mobile/i.test(nav.userAgent);
    }
  }
  catch {}

  let diag = {
    is_discord_activity,
    discord_platform,
    in_iframe,
    is_mobile,
    cross_origin_isolated: scope.crossOriginIsolated === true,
    shared_array_buffer: typeof scope.SharedArrayBuffer !== "undefined",
    atomics: typeof scope.Atomics !== "undefined",
    webassembly: typeof scope.WebAssembly !== "undefined",
    indexed_db: typeof scope.indexedDB !== "undefined",
    hardware_concurrency: typeof nav.hardwareConcurrency === "number" ? nav.hardwareConcurrency : null,
    device_memory_gb: typeof nav.deviceMemory === "number" ? nav.deviceMemory : null,
    platform: typeof nav.platform === "string" ? nav.platform : null,
    language: typeof nav.language === "string" ? nav.language : null,
    viewport:
      typeof scope.innerWidth === "number" && typeof scope.innerHeight === "number"
        ? `${scope.innerWidth}x${scope.innerHeight}`
        : null,
    dpr: typeof scope.devicePixelRatio === "number" ? scope.devicePixelRatio : null,
    webgl2: false,
    webgl1: false,
    webgl_vendor: null,
    webgl_renderer: null,
    webgl_version: null,
    webgl_max_texture_size: null,
    storage_quota_mb: null,
    storage_usage_mb: null,
  };

  try {
    if (doc && typeof doc.createElement === "function") {
      let probe = doc.createElement("canvas");
      let gl = probe && typeof probe.getContext === "function" ? probe.getContext("webgl2") : null;
      if (gl) {
        diag.webgl2 = true;
      }
      else if (probe && typeof probe.getContext === "function") {
        gl = probe.getContext("webgl");
        if (gl) diag.webgl1 = true;
      }
      if (gl) {
        try {
          diag.webgl_version = gl.getParameter(gl.VERSION) || null;
          diag.webgl_max_texture_size = gl.getParameter(gl.MAX_TEXTURE_SIZE) || null;
          let dbg = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_debug_renderer_info") : null;
          if (dbg) {
            diag.webgl_vendor = gl.getParameter(dbg.UNMASKED_VENDOR_WEBGL) || null;
            diag.webgl_renderer = gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) || null;
          }
          else {
            diag.webgl_vendor = gl.getParameter(gl.VENDOR) || null;
            diag.webgl_renderer = gl.getParameter(gl.RENDERER) || null;
          }
        }
        catch {}
        try {
          let lose = typeof gl.getExtension === "function" ? gl.getExtension("WEBGL_lose_context") : null;
          if (lose && typeof lose.loseContext === "function") lose.loseContext();
        }
        catch {}
      }
    }
  }
  catch {}

  try {
    if (nav.storage && typeof nav.storage.estimate === "function") {
      let est = await nav.storage.estimate();
      if (est && typeof est.quota === "number") {
        diag.storage_quota_mb = Math.round(est.quota / (1024 * 1024));
      }
      if (est && typeof est.usage === "number") {
        diag.storage_usage_mb = Math.round(est.usage / (1024 * 1024));
      }
    }
  }
  catch {}

  return diag;
}

// Pick a sensible default texture quality ("low" | "mid" | "high") from the
// environment diagnostics gathered at startup. Never auto-starts the game;
// simply pre-selects the best matching quality button for the device.
export function recommend_quality(diag) {
  if (!diag || typeof diag !== "object") return "low";

  // Mobile devices, missing WebGL2, or software renderers stay on "low".
  if (diag.is_mobile) return "low";
  if (!diag.webgl2) return "low";

  let renderer = typeof diag.webgl_renderer === "string" ? diag.webgl_renderer : "";
  if (/swiftshader|llvmpipe|software|microsoft basic render|lavapipe/i.test(renderer)) {
    return "low";
  }

  let cores = typeof diag.hardware_concurrency === "number" ? diag.hardware_concurrency : null;
  let mem = typeof diag.device_memory_gb === "number" ? diag.device_memory_gb : null;
  let max_tex = typeof diag.webgl_max_texture_size === "number" ? diag.webgl_max_texture_size : null;
  let quota = typeof diag.storage_quota_mb === "number" ? diag.storage_quota_mb : null;

  if (mem !== null && mem <= 4) return "low";
  if (cores !== null && cores <= 2) return "low";
  if (max_tex !== null && max_tex < 4096) return "low";
  if (quota !== null && quota < 600) return "low";

  // Good desktop/laptop: >= 8 GB RAM (or >= 8 cores when deviceMemory is hidden)
  // with hardware WebGL2, >= 8192 max texture size, and >= 1 GB storage quota.
  let strong_memory_or_cpu =
    (mem !== null && mem >= 8 && (cores === null || cores >= 4)) ||
    (mem === null && cores !== null && cores >= 8);
  let strong_gpu = max_tex === null || max_tex >= 8192;
  let ample_storage = quota === null || quota >= 1024;

  if (strong_memory_or_cpu && strong_gpu && ample_storage) {
    return "high";
  }

  // Mid-range desktop / laptop.
  if (cores !== null && cores >= 4) {
    return "mid";
  }

  return "low";
}

function round1(value) {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.round(value * 10) / 10
    : null;
}

function format_err(err) {
  if (!err) return "error";
  let name = err && typeof err.name === "string" ? err.name : "";
  let message = err && typeof err.message === "string" ? err.message : String(err);
  return name && !message.startsWith(name) ? `${name}: ${message}` : message;
}

// Probe gyroscope / accelerometer / DeviceOrientation / DeviceMotion support
// and live event delivery. Designed to determine empirically whether Discord's
// mobile WebView/iframe allows motion sensors on Android and iOS.
//
// When request_permission is true, DeviceOrientationEvent.requestPermission()
// and DeviceMotionEvent.requestPermission() are invoked synchronously before
// the first await so iOS user-gesture requirements are preserved.
// Always fail-open: never throws and always cleans up listeners and sensors.
export async function probe_motion_sensors({
  global_scope,
  trigger = "load",
  request_permission = false,
  timeout_ms = 1500,
  set_timeout,
  clear_timeout,
} = {}) {
  let scope = global_scope || (typeof globalThis !== "undefined" ? globalThis : {});
  let nav = scope.navigator || {};
  let doc = scope.document || null;
  let schedule_timeout =
    typeof set_timeout === "function"
      ? set_timeout
      : typeof scope.setTimeout === "function"
        ? scope.setTimeout.bind(scope)
        : setTimeout;
  let cancel_timeout =
    typeof clear_timeout === "function"
      ? clear_timeout
      : typeof scope.clearTimeout === "function"
        ? scope.clearTimeout.bind(scope)
        : clearTimeout;

  let orientation_ctor = scope.DeviceOrientationEvent;
  let motion_ctor = scope.DeviceMotionEvent;
  let has_orientation_req = Boolean(
    orientation_ctor && typeof orientation_ctor.requestPermission === "function"
  );
  let has_motion_req = Boolean(
    motion_ctor && typeof motion_ctor.requestPermission === "function"
  );

  // Kick off iOS permission prompts synchronously inside the caller's gesture
  // stack before any await yields to the microtask queue.
  let orientation_req_promise = null;
  let orientation_req_sync_error = null;
  let motion_req_promise = null;
  let motion_req_sync_error = null;
  if (request_permission) {
    if (has_orientation_req) {
      try {
        orientation_req_promise = orientation_ctor.requestPermission();
      }
      catch (err) {
        orientation_req_sync_error = format_err(err);
      }
    }
    if (has_motion_req) {
      try {
        motion_req_promise = motion_ctor.requestPermission();
      }
      catch (err) {
        motion_req_sync_error = format_err(err);
      }
    }
  }

  let in_iframe = false;
  try {
    in_iframe = Boolean(scope.self && scope.top && scope.self !== scope.top);
  }
  catch {
    in_iframe = true;
  }

  let screen_orientation = null;
  try {
    let so = scope.screen && scope.screen.orientation;
    if (so) {
      screen_orientation = {
        type: typeof so.type === "string" ? so.type : null,
        angle: typeof so.angle === "number" ? so.angle : null,
      };
    }
    else if (typeof scope.orientation === "number") {
      screen_orientation = {type: null, angle: scope.orientation};
    }
  }
  catch {}

  let policy_gyroscope = null;
  let policy_accelerometer = null;
  try {
    let policy = (doc && (doc.permissionsPolicy || doc.featurePolicy)) || null;
    if (policy && typeof policy.allowsFeature === "function") {
      try {
        policy_gyroscope = Boolean(policy.allowsFeature("gyroscope"));
      }
      catch {}
      try {
        policy_accelerometer = Boolean(policy.allowsFeature("accelerometer"));
      }
      catch {}
    }
  }
  catch {}

  let result = {
    trigger,
    is_secure_context: scope.isSecureContext === true,
    in_iframe,
    screen_orientation,
    has_device_orientation: typeof orientation_ctor !== "undefined",
    has_device_motion: typeof motion_ctor !== "undefined",
    has_orientation_request_permission: has_orientation_req,
    has_motion_request_permission: has_motion_req,
    has_gyroscope_api: typeof scope.Gyroscope === "function",
    has_accelerometer_api: typeof scope.Accelerometer === "function",
    policy_gyroscope,
    policy_accelerometer,
    perm_gyroscope: null,
    perm_accelerometer: null,
    orientation_permission: orientation_req_sync_error ? `error:${orientation_req_sync_error}` : null,
    motion_permission: motion_req_sync_error ? `error:${motion_req_sync_error}` : null,
    orientation_events: 0,
    orientation_has_values: false,
    orientation_sample: null,
    motion_events: 0,
    accel_has_values: false,
    gyro_has_values: false,
    motion_sample: null,
    gyroscope_api: null,
    accelerometer_api: null,
  };

  if (orientation_req_promise) {
    try {
      result.orientation_permission = String(await orientation_req_promise);
    }
    catch (err) {
      result.orientation_permission = `error:${format_err(err)}`;
    }
  }
  if (motion_req_promise) {
    try {
      result.motion_permission = String(await motion_req_promise);
    }
    catch (err) {
      result.motion_permission = `error:${format_err(err)}`;
    }
  }

  try {
    if (nav.permissions && typeof nav.permissions.query === "function") {
      for (let [name, field] of [
        ["gyroscope", "perm_gyroscope"],
        ["accelerometer", "perm_accelerometer"],
      ]) {
        try {
          let status = await nav.permissions.query({name});
          result[field] = status && typeof status.state === "string" ? status.state : null;
        }
        catch (err) {
          result[field] = `error:${format_err(err)}`;
        }
      }
    }
  }
  catch {}

  let active_sensors = [];
  let on_generic_settled = null;
  let probe_generic_sensor = (ctor_name, field) => {
    let Ctor = scope[ctor_name];
    if (typeof Ctor !== "function") return;
    try {
      let sensor = new Ctor({frequency: 10});
      let settled = false;
      let finish = (value) => {
        if (settled) return;
        settled = true;
        result[field] = value;
        try {
          if (typeof sensor.stop === "function") sensor.stop();
        }
        catch {}
        if (typeof on_generic_settled === "function") {
          on_generic_settled();
        }
      };
      if (typeof sensor.addEventListener === "function") {
        sensor.addEventListener("reading", () => {
          finish({
            status: "reading",
            x: round1(sensor.x),
            y: round1(sensor.y),
            z: round1(sensor.z),
          });
        });
        sensor.addEventListener("error", (ev) => {
          finish({status: "error", error: format_err(ev && ev.error ? ev.error : ev)});
        });
      }
      if (typeof sensor.start === "function") {
        sensor.start();
        active_sensors.push({sensor, field});
      }
    }
    catch (err) {
      result[field] = {status: "construct_error", error: format_err(err)};
    }
  };

  probe_generic_sensor("Gyroscope", "gyroscope_api");
  probe_generic_sensor("Accelerometer", "accelerometer_api");

  let can_listen =
    typeof scope.addEventListener === "function" &&
    typeof scope.removeEventListener === "function";

  if (can_listen && (result.has_device_orientation || result.has_device_motion || active_sensors.length > 0)) {
    await new Promise((resolve) => {
      let done = false;
      let timer_id = null;

      let cleanup = () => {
        if (done) return;
        done = true;
        on_generic_settled = null;
        if (timer_id !== null) {
          try {
            cancel_timeout(timer_id);
          }
          catch {}
          timer_id = null;
        }
        try {
          scope.removeEventListener("deviceorientation", on_orientation);
        }
        catch {}
        try {
          scope.removeEventListener("devicemotion", on_motion);
        }
        catch {}
        for (let entry of active_sensors) {
          try {
            if (typeof entry.sensor.stop === "function") entry.sensor.stop();
          }
          catch {}
        }
        resolve();
      };

      let maybe_finish_early = () => {
        let orientation_ready = !result.has_device_orientation || result.orientation_has_values;
        let motion_ready =
          !result.has_device_motion || (result.accel_has_values && result.gyro_has_values);
        let generic_ready = active_sensors.every((entry) => result[entry.field] !== null);
        if (orientation_ready && motion_ready && generic_ready) {
          cleanup();
        }
      };
      on_generic_settled = maybe_finish_early;

      let on_orientation = (ev) => {
        try {
          result.orientation_events += 1;
          let alpha = round1(ev && ev.alpha);
          let beta = round1(ev && ev.beta);
          let gamma = round1(ev && ev.gamma);
          if (alpha !== null || beta !== null || gamma !== null) {
            result.orientation_has_values = true;
            if (!result.orientation_sample) {
              result.orientation_sample = {
                alpha,
                beta,
                gamma,
                absolute: Boolean(ev && ev.absolute),
              };
            }
          }
          maybe_finish_early();
        }
        catch {}
      };

      let on_motion = (ev) => {
        try {
          result.motion_events += 1;
          let ag = ev && ev.accelerationIncludingGravity;
          let rr = ev && ev.rotationRate;
          let ax = round1(ag && ag.x);
          let ay = round1(ag && ag.y);
          let az = round1(ag && ag.z);
          let ra = round1(rr && rr.alpha);
          let rb = round1(rr && rr.beta);
          let rg = round1(rr && rr.gamma);
          if (ax !== null || ay !== null || az !== null) {
            result.accel_has_values = true;
          }
          if (ra !== null || rb !== null || rg !== null) {
            result.gyro_has_values = true;
          }
          if (!result.motion_sample && (result.accel_has_values || result.gyro_has_values)) {
            result.motion_sample = {
              accel: {x: ax, y: ay, z: az},
              rot: {a: ra, b: rb, g: rg},
              interval: round1(ev && ev.interval),
            };
          }
          maybe_finish_early();
        }
        catch {}
      };

      try {
        if (result.has_device_orientation) {
          scope.addEventListener("deviceorientation", on_orientation);
        }
        if (result.has_device_motion) {
          scope.addEventListener("devicemotion", on_motion);
        }
      }
      catch {}

      timer_id = schedule_timeout(cleanup, Math.max(0, timeout_ms));
    });
  }
  else {
    for (let entry of active_sensors) {
      try {
        if (typeof entry.sensor.stop === "function") entry.sensor.stop();
      }
      catch {}
    }
  }

  return result;
}
