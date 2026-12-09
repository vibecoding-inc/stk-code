// Browser Motion Sensors -> SuperTuxKart Irrlicht accelerometer & gyroscope bridge.
//
// SuperTuxKart's native Android/iOS builds read SDL_SENSOR_ACCEL (m/s^2) and
// SDL_SENSOR_GYRO (rad/s) inside CIrrDeviceSDL. On Emscripten, SDL2's sensor
// subsystem is a stub, so this module bridges browser motion sensors into a
// per-frame buffer drained synchronously by CIrrDeviceSDL::run().
//
// Backend preference:
// 1. W3C Generic Sensor API (`Accelerometer` + `Gyroscope` with
//    `referenceFrame: "device"`, 60 Hz) when available (Android Chromium /
//    Discord Android WebView). Gives direct, unambiguous hardware (x, y, z)
//    in m/s^2 and rad/s matching Android SensorManager / SDL2 1:1.
// 2. Fallback to W3C `devicemotion` (iOS Safari/WKWebView, Firefox, or if
//    Generic Sensor API errors):
//    - Accelerometer: iOS negates all three axes of
//      `accelerationIncludingGravity` relative to Android/W3C, so we flip
//      their sign on iOS.
//    - Gyroscope: Chromium's Blink `DeviceMotionEventPump` historically passes
//      `(gyro.x, gyro.y, gyro.z)` into `Create(alpha, beta, gamma)` (so Z-axis
//      steering rotation is on `gamma`, NOT `alpha`!), whereas WebKit/iOS and
//      Firefox follow the W3C spec (`alpha = Z, beta = X, gamma = Y`). We
//      handle both so the fallback stays accurate on every engine.

const DEG_TO_RAD = Math.PI / 180;
export const CONTROL_MODE_STORAGE_KEY = "stk_mobile_control_mode";
const MULTITOUCH_CONTROLS_UNDEFINED = 0;
const MULTITOUCH_CONTROLS_STEERING_WHEEL = 1;
const MULTITOUCH_CONTROLS_GYROSCOPE = 3;
const MULTITOUCH_CONTROLS_ARCADE = 4;

export function detect_ios_device(navigator_obj = typeof navigator !== "undefined" ? navigator : null) {
  try {
    if (!navigator_obj) return false;
    let ua = typeof navigator_obj.userAgent === "string" ? navigator_obj.userAgent : "";
    if (/iPhone|iPad|iPod/i.test(ua)) return true;
    let platform = typeof navigator_obj.platform === "string" ? navigator_obj.platform : "";
    let touch_points =
      typeof navigator_obj.maxTouchPoints === "number" ? navigator_obj.maxTouchPoints : 0;
    if (platform === "MacIntel" && touch_points > 1) return true;
  }
  catch {}
  return false;
}

export function detect_chromium_engine(navigator_obj = typeof navigator !== "undefined" ? navigator : null) {
  try {
    if (!navigator_obj || detect_ios_device(navigator_obj)) return false;
    let ua = typeof navigator_obj.userAgent === "string" ? navigator_obj.userAgent : "";
    return /Chrome|Chromium|Edg|wv/i.test(ua);
  }
  catch {}
  return false;
}

export function get_screen_orientation_angle(scope = typeof globalThis !== "undefined" ? globalThis : {}) {
  try {
    let so = scope && scope.screen && scope.screen.orientation;
    if (so && typeof so.angle === "number" && Number.isFinite(so.angle)) {
      return ((Math.round(so.angle) % 360) + 360) % 360;
    }
    if (scope && typeof scope.orientation === "number" && Number.isFinite(scope.orientation)) {
      return ((Math.round(scope.orientation) % 360) + 360) % 360;
    }
    if (
      scope &&
      typeof scope.innerWidth === "number" &&
      typeof scope.innerHeight === "number" &&
      scope.innerWidth >= scope.innerHeight
    ) {
      return 90;
    }
  }
  catch {}
  return 0;
}

export function normalize_accelerometer_sample({x, y, z, angle = 90, is_ios = false} = {}) {
  if (
    typeof x !== "number" || !Number.isFinite(x) ||
    typeof y !== "number" || !Number.isFinite(y)
  ) {
    return null;
  }
  let raw_z = typeof z === "number" && Number.isFinite(z) ? z : 0;
  let sign = is_ios ? -1 : 1;
  let ax = x * sign;
  let ay = y * sign;
  let az = raw_z * sign;

  let norm_angle = ((Math.round(angle) % 360) + 360) % 360;
  let out_x;
  let out_y;
  if (norm_angle === 90 || norm_angle === 270) {
    out_x = ax;
    out_y = ay;
  }
  else {
    // Portrait / portrait-flipped: mirrors CIrrDeviceSDL.cpp multi-window path.
    out_x = -ay;
    out_y = -ax;
  }

  // Mobile STK convention (CIrrDeviceSDL.cpp): keep X non-negative so
  // atan2(Y, X) stays in [-pi/2, +pi/2], and invert Y when flipped 180 deg.
  if (out_x < 0) {
    out_x = -out_x;
  }
  if (norm_angle === 270 || norm_angle === 180) {
    out_y = -out_y;
  }

  return {x: out_x, y: out_y, z: az};
}

export function normalize_gyroscope_sample({alpha, beta, gamma, is_chromium = false} = {}) {
  if (is_chromium) {
    // Blink's DeviceMotionEventPump passes (gyro.x, gyro.y, gyro.z) into
    // DeviceMotionEventRotationRate::Create(alpha, beta, gamma).
    if (typeof gamma !== "number" || !Number.isFinite(gamma)) {
      return null;
    }
    let x = typeof alpha === "number" && Number.isFinite(alpha) ? alpha * DEG_TO_RAD : 0;
    let y = typeof beta === "number" && Number.isFinite(beta) ? beta * DEG_TO_RAD : 0;
    let z = gamma * DEG_TO_RAD;
    return {x, y, z};
  }
  if (typeof alpha !== "number" || !Number.isFinite(alpha)) {
    return null;
  }
  let x = typeof beta === "number" && Number.isFinite(beta) ? beta * DEG_TO_RAD : 0;
  let y = typeof gamma === "number" && Number.isFinite(gamma) ? gamma * DEG_TO_RAD : 0;
  let z = alpha * DEG_TO_RAD;
  return {x, y, z};
}

export function orient_gyroscope_sample({x = 0, y = 0, z, angle = 90} = {}) {
  if (typeof z !== "number" || !Number.isFinite(z)) {
    return null;
  }
  let gx = typeof x === "number" && Number.isFinite(x) ? x : 0;
  let gy = typeof y === "number" && Number.isFinite(y) ? y : 0;
  let norm_angle = ((Math.round(angle) % 360) + 360) % 360;

  let out_x = gx;
  let out_y = gy;
  if (norm_angle === 270) {
    // Flipped landscape: screen +X points opposite to angle=90 while +Z
    // (out of screen) keeps the same sign, so negate X to match the
    // normalized accelerometer frame.
    out_x = -gx;
    out_y = -gy;
  }
  else if (norm_angle === 0) {
    out_x = -gy;
    out_y = gx;
  }
  else if (norm_angle === 180) {
    out_x = gy;
    out_y = -gx;
  }
  return {x: out_x, y: out_y, z};
}

function round2(v) {
  return typeof v === "number" && Number.isFinite(v) ? Math.round(v * 100) / 100 : null;
}

export function create_motion_sensor_bridge({
  global_scope = typeof globalThis !== "undefined" ? globalThis : {},
  is_mobile_touch = () => false,
  storage,
  logger = console,
  on_stats = null,
  stats_delay_ms = 3000,
  now = () => Date.now(),
  set_timeout,
  clear_timeout,
} = {}) {
  let scope = global_scope || {};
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

  let accel_available = false;
  let gyro_available = false;
  let generic_accel_supported = false;
  let generic_gyro_supported = false;
  let permission_denied = false;

  let accel_active = false;
  let gyro_active = false;

  // Active backend state: prefer Generic Sensor API when supported, else devicemotion.
  let backend = "none";
  let generic_accel = null;
  let generic_gyro = null;
  let listening_devicemotion = false;

  let has_pending_accel = false;
  let pending_ax = 0;
  let pending_ay = 0;
  let pending_az = 0;

  let pending_gyro_count = 0;
  let pending_gx_sum = 0;
  let pending_gy_sum = 0;
  let pending_gz_sum = 0;

  // Lightweight one-shot runtime stats per activation so telemetry can verify
  // live sample rates and axis values without per-frame logging overhead.
  let stats_timer = null;
  let stats_started_at = 0;
  let stats_emitted = false;
  let stats_accel_samples = 0;
  let stats_gyro_samples = 0;
  let stats_drains = 0;
  let stats_max_abs_ay = 0;
  let stats_max_abs_gz = 0;
  let stats_last_accel = null;
  let stats_last_gyro = null;

  function resolve_storage() {
    if (storage !== undefined) return storage;
    try {
      return scope && scope.localStorage ? scope.localStorage : null;
    }
    catch {
      return null;
    }
  }

  function getSavedControlMode() {
    try {
      let store = resolve_storage();
      if (!store || typeof store.getItem !== "function") {
        return MULTITOUCH_CONTROLS_UNDEFINED;
      }
      let raw = store.getItem(CONTROL_MODE_STORAGE_KEY);
      if (raw === "arcade") return MULTITOUCH_CONTROLS_ARCADE;
      if (raw === "gyroscope") return MULTITOUCH_CONTROLS_GYROSCOPE;
      if (raw === "steering_wheel") return MULTITOUCH_CONTROLS_STEERING_WHEEL;
    }
    catch {}
    return MULTITOUCH_CONTROLS_UNDEFINED;
  }

  function setSavedControlMode(mode) {
    try {
      let store = resolve_storage();
      if (!store || typeof store.setItem !== "function") return false;
      let value = null;
      if (mode === MULTITOUCH_CONTROLS_ARCADE || mode === "arcade") {
        value = "arcade";
      }
      else if (mode === MULTITOUCH_CONTROLS_GYROSCOPE || mode === "gyroscope") {
        value = "gyroscope";
      }
      else if (mode === MULTITOUCH_CONTROLS_STEERING_WHEEL || mode === "steering_wheel") {
        value = "steering_wheel";
      }
      if (!value) return false;
      store.setItem(CONTROL_MODE_STORAGE_KEY, value);
      return true;
    }
    catch {
      return false;
    }
  }

  function mobile_enabled() {
    try {
      return Boolean(is_mobile_touch());
    }
    catch {
      return false;
    }
  }

  function clear_pending() {
    has_pending_accel = false;
    pending_ax = 0;
    pending_ay = 0;
    pending_az = 0;
    pending_gyro_count = 0;
    pending_gx_sum = 0;
    pending_gy_sum = 0;
    pending_gz_sum = 0;
  }

  function cancel_stats_timer() {
    if (stats_timer !== null) {
      try {
        cancel_timeout(stats_timer);
      }
      catch {}
      stats_timer = null;
    }
  }

  function schedule_stats_report() {
    if (stats_emitted || typeof on_stats !== "function" || stats_timer !== null) return;
    stats_started_at = now();
    stats_accel_samples = 0;
    stats_gyro_samples = 0;
    stats_drains = 0;
    stats_max_abs_ay = 0;
    stats_max_abs_gz = 0;
    stats_last_accel = null;
    stats_last_gyro = null;
    try {
      stats_timer = schedule_timeout(() => {
        stats_timer = null;
        if (stats_emitted || (!accel_active && !gyro_active)) return;
        stats_emitted = true;
        let elapsed_s = Math.max(0.001, (now() - stats_started_at) / 1000);
        try {
          on_stats({
            backend,
            angle: get_screen_orientation_angle(scope),
            accel_hz: round2(stats_accel_samples / elapsed_s),
            gyro_hz: round2(stats_gyro_samples / elapsed_s),
            drain_hz: round2(stats_drains / elapsed_s),
            max_abs_ay: round2(stats_max_abs_ay),
            max_abs_gz: round2(stats_max_abs_gz),
            last_accel: stats_last_accel,
            last_gyro: stats_last_gyro,
          });
        }
        catch {}
      }, Math.max(0, stats_delay_ms));
    }
    catch {}
  }

  function push_accel_sample(raw_x, raw_y, raw_z, is_ios) {
    let sample = normalize_accelerometer_sample({
      x: raw_x,
      y: raw_y,
      z: raw_z,
      angle: get_screen_orientation_angle(scope),
      is_ios,
    });
    if (!sample) return;
    accel_available = true;
    if (accel_active) {
      has_pending_accel = true;
      pending_ax = sample.x;
      pending_ay = sample.y;
      pending_az = sample.z;
      stats_accel_samples += 1;
      if (Math.abs(sample.y) > stats_max_abs_ay) {
        stats_max_abs_ay = Math.abs(sample.y);
      }
      stats_last_accel = {
        x: round2(sample.x),
        y: round2(sample.y),
        z: round2(sample.z),
      };
    }
  }

  function push_gyro_rad_sample(gx, gy, gz) {
    let sample = orient_gyroscope_sample({
      x: gx,
      y: gy,
      z: gz,
      angle: get_screen_orientation_angle(scope),
    });
    if (!sample) return;
    let x = sample.x;
    let y = sample.y;
    let z = sample.z;
    gyro_available = true;
    if (gyro_active) {
      pending_gyro_count += 1;
      pending_gx_sum += x;
      pending_gy_sum += y;
      pending_gz_sum += z;
      stats_gyro_samples += 1;
      if (Math.abs(z) > stats_max_abs_gz) {
        stats_max_abs_gz = Math.abs(z);
      }
      stats_last_gyro = {
        x: round2(x),
        y: round2(y),
        z: round2(z),
      };
    }
  }

  function on_device_motion(ev) {
    try {
      if (!ev) return;
      let is_ios = detect_ios_device(scope.navigator);
      let ag = ev.accelerationIncludingGravity;
      if (ag) {
        push_accel_sample(ag.x, ag.y, ag.z, is_ios);
      }
      let rr = ev.rotationRate;
      if (rr) {
        let gyro = normalize_gyroscope_sample({
          alpha: rr.alpha,
          beta: rr.beta,
          gamma: rr.gamma,
          is_chromium: detect_chromium_engine(scope.navigator),
        });
        if (gyro) {
          push_gyro_rad_sample(gyro.x, gyro.y, gyro.z);
        }
      }
    }
    catch {}
  }

  function stop_generic_sensors() {
    if (generic_accel) {
      try {
        if (typeof generic_accel.stop === "function") generic_accel.stop();
      }
      catch {}
      generic_accel = null;
    }
    if (generic_gyro) {
      try {
        if (typeof generic_gyro.stop === "function") generic_gyro.stop();
      }
      catch {}
      generic_gyro = null;
    }
  }

  function stop_devicemotion() {
    if (listening_devicemotion) {
      if (typeof scope.removeEventListener === "function") {
        try {
          scope.removeEventListener("devicemotion", on_device_motion);
        }
        catch {}
      }
      listening_devicemotion = false;
    }
  }

  function start_devicemotion() {
    if (listening_devicemotion) return true;
    if (typeof scope.addEventListener !== "function") return false;
    try {
      scope.addEventListener("devicemotion", on_device_motion);
      listening_devicemotion = true;
      backend = "devicemotion";
      return true;
    }
    catch (err) {
      if (logger && typeof logger.warn === "function") {
        logger.warn("Failed to attach devicemotion listener:", err);
      }
      return false;
    }
  }

  function try_start_generic_sensors() {
    let want_accel = accel_active;
    let want_gyro = gyro_active;
    let can_accel =
      !want_accel || (generic_accel_supported && typeof scope.Accelerometer === "function");
    let can_gyro =
      !want_gyro || (generic_gyro_supported && typeof scope.Gyroscope === "function");
    if (!can_accel || !can_gyro) return false;

    try {
      if (want_accel && !generic_accel) {
        let s = new scope.Accelerometer({frequency: 60, referenceFrame: "device"});
        s.addEventListener("reading", () => {
          push_accel_sample(s.x, s.y, s.z, false);
        });
        s.addEventListener("error", () => {
          generic_accel_supported = false;
          stop_generic_sensors();
          if (accel_active || gyro_active) start_devicemotion();
        });
        s.start();
        generic_accel = s;
      }
      else if (!want_accel && generic_accel) {
        try { generic_accel.stop(); } catch {}
        generic_accel = null;
      }

      if (want_gyro && !generic_gyro) {
        let s = new scope.Gyroscope({frequency: 60, referenceFrame: "device"});
        s.addEventListener("reading", () => {
          push_gyro_rad_sample(s.x, s.y, s.z);
        });
        s.addEventListener("error", () => {
          generic_gyro_supported = false;
          stop_generic_sensors();
          if (accel_active || gyro_active) start_devicemotion();
        });
        s.start();
        generic_gyro = s;
      }
      else if (!want_gyro && generic_gyro) {
        try { generic_gyro.stop(); } catch {}
        generic_gyro = null;
      }

      stop_devicemotion();
      backend = "generic_sensor";
      return true;
    }
    catch {
      stop_generic_sensors();
      return false;
    }
  }

  function is_any_listener_active() {
    return listening_devicemotion || generic_accel !== null || generic_gyro !== null;
  }

  function sync_sensors() {
    let want = accel_active || gyro_active;
    if (!want) {
      stop_generic_sensors();
      stop_devicemotion();
      cancel_stats_timer();
      backend = "none";
      clear_pending();
      return;
    }
    if (!try_start_generic_sensors()) {
      stop_generic_sensors();
      start_devicemotion();
    }
    if (is_any_listener_active()) {
      schedule_stats_report();
    }
  }

  function recordProbeResult(report) {
    if (!report || typeof report !== "object") return;
    if (report.motion_permission === "denied") {
      permission_denied = true;
      accel_available = false;
      gyro_available = false;
      generic_accel_supported = false;
      generic_gyro_supported = false;
      return;
    }
    if (report.motion_permission === "granted") {
      permission_denied = false;
    }
    if (report.accelerometer_api && report.accelerometer_api.status === "reading") {
      generic_accel_supported = true;
      accel_available = true;
    }
    if (report.gyroscope_api && report.gyroscope_api.status === "reading") {
      generic_gyro_supported = true;
      gyro_available = true;
    }
    if (report.accel_has_values) {
      accel_available = true;
    }
    if (report.gyro_has_values) {
      gyro_available = true;
    }
  }

  function isAccelerometerAvailable() {
    return mobile_enabled() && !permission_denied && accel_available;
  }

  function isGyroscopeAvailable() {
    return mobile_enabled() && !permission_denied && accel_available && gyro_available;
  }

  function activateAccelerometer() {
    if (!isAccelerometerAvailable()) return false;
    accel_active = true;
    sync_sensors();
    return is_any_listener_active();
  }

  function deactivateAccelerometer() {
    if (!accel_active) return false;
    accel_active = false;
    has_pending_accel = false;
    sync_sensors();
    return true;
  }

  function isAccelerometerActive() {
    return accel_active && is_any_listener_active();
  }

  function activateGyroscope() {
    if (!isGyroscopeAvailable()) return false;
    gyro_active = true;
    sync_sensors();
    return is_any_listener_active();
  }

  function deactivateGyroscope() {
    if (!gyro_active) return false;
    gyro_active = false;
    pending_gyro_count = 0;
    pending_gx_sum = 0;
    pending_gy_sum = 0;
    pending_gz_sum = 0;
    sync_sensors();
    return true;
  }

  function isGyroscopeActive() {
    return gyro_active && is_any_listener_active();
  }

  function getActiveBackend() {
    return backend;
  }

  // Called once per frame from CIrrDeviceSDL::run() when either sensor is active.
  // Writes [ax, ay, az, gx, gy, gz] into out_f32 at offset_floats and returns a
  // bitmask: bit 0 (1) = accelerometer ready, bit 1 (2) = gyroscope ready.
  function drain(out_f32, offset_floats) {
    if (!out_f32 || typeof offset_floats !== "number") return 0;
    stats_drains += 1;
    let mask = 0;
    if (accel_active && has_pending_accel) {
      out_f32[offset_floats] = pending_ax;
      out_f32[offset_floats + 1] = pending_ay;
      out_f32[offset_floats + 2] = pending_az;
      has_pending_accel = false;
      mask |= 1;
    }
    if (gyro_active && pending_gyro_count > 0) {
      let inv = 1 / pending_gyro_count;
      out_f32[offset_floats + 3] = pending_gx_sum * inv;
      out_f32[offset_floats + 4] = pending_gy_sum * inv;
      out_f32[offset_floats + 5] = pending_gz_sum * inv;
      pending_gyro_count = 0;
      pending_gx_sum = 0;
      pending_gy_sum = 0;
      pending_gz_sum = 0;
      mask |= 2;
    }
    return mask;
  }

  function dispose() {
    accel_active = false;
    gyro_active = false;
    sync_sensors();
  }

  return {
    recordProbeResult,
    getSavedControlMode,
    setSavedControlMode,
    getActiveBackend,
    isAccelerometerAvailable,
    isGyroscopeAvailable,
    activateAccelerometer,
    deactivateAccelerometer,
    isAccelerometerActive,
    activateGyroscope,
    deactivateGyroscope,
    isGyroscopeActive,
    drain,
    dispose,
  };
}
