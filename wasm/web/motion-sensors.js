// Browser DeviceMotion -> SuperTuxKart Irrlicht accelerometer & gyroscope bridge.
//
// SuperTuxKart's native Android/iOS builds read SDL_SENSOR_ACCEL (m/s^2) and
// SDL_SENSOR_GYRO (rad/s) inside CIrrDeviceSDL. On Emscripten, SDL2's sensor
// subsystem is a stub, so this module bridges W3C `devicemotion` events into a
// per-frame buffer drained synchronously by CIrrDeviceSDL::run().
//
// Key platform conventions normalized here:
// - Accelerometer: Android Chrome matches Android Sensor.TYPE_ACCELEROMETER
//   (+9.8 m/s^2 along whichever axis points up). iOS Safari/WKWebView negates
//   all three axes of `accelerationIncludingGravity`, so we flip their sign on
//   iOS. Screen orientation (0/90/180/270) is mapped identically to
//   CIrrDeviceSDL.cpp so landscape-primary and landscape-secondary steer right
//   when tilting clockwise and left when tilting counter-clockwise.
// - Gyroscope: W3C `DeviceMotionEvent.rotationRate` reports deg/s with `alpha`
//   around Z (screen normal, steering wheel axis), `beta` around X, and `gamma`
//   around Y. We convert deg/s -> rad/s into (X=beta, Y=gamma, Z=alpha) and
//   average samples arriving between frames so MultitouchDevice's wall-clock
//   integration (`m_orientation += -z * dt`) stays accurate even if a frame
//   drops.

const DEG_TO_RAD = Math.PI / 180;
export const CONTROL_MODE_STORAGE_KEY = "stk_mobile_control_mode";
const MULTITOUCH_CONTROLS_UNDEFINED = 0;
const MULTITOUCH_CONTROLS_STEERING_WHEEL = 1;
const MULTITOUCH_CONTROLS_GYROSCOPE = 3;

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

export function normalize_gyroscope_sample({alpha, beta, gamma} = {}) {
  if (typeof alpha !== "number" || !Number.isFinite(alpha)) {
    return null;
  }
  let x = typeof beta === "number" && Number.isFinite(beta) ? beta * DEG_TO_RAD : 0;
  let y = typeof gamma === "number" && Number.isFinite(gamma) ? gamma * DEG_TO_RAD : 0;
  let z = alpha * DEG_TO_RAD;
  return {x, y, z};
}

export function create_motion_sensor_bridge({
  global_scope = typeof globalThis !== "undefined" ? globalThis : {},
  is_mobile_touch = () => false,
  storage,
  logger = console,
} = {}) {
  let scope = global_scope || {};
  let accel_available = false;
  let gyro_available = false;
  let permission_denied = false;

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
      if (mode === MULTITOUCH_CONTROLS_GYROSCOPE || mode === "gyroscope") {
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

  let accel_active = false;
  let gyro_active = false;
  let listening = false;

  let has_pending_accel = false;
  let pending_ax = 0;
  let pending_ay = 0;
  let pending_az = 0;

  let pending_gyro_count = 0;
  let pending_gx_sum = 0;
  let pending_gy_sum = 0;
  let pending_gz_sum = 0;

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

  function on_device_motion(ev) {
    try {
      if (!ev) return;
      let ag = ev.accelerationIncludingGravity;
      if (ag) {
        let sample = normalize_accelerometer_sample({
          x: ag.x,
          y: ag.y,
          z: ag.z,
          angle: get_screen_orientation_angle(scope),
          is_ios: detect_ios_device(scope.navigator),
        });
        if (sample) {
          accel_available = true;
          if (accel_active) {
            has_pending_accel = true;
            pending_ax = sample.x;
            pending_ay = sample.y;
            pending_az = sample.z;
          }
        }
      }

      let rr = ev.rotationRate;
      if (rr) {
        let gyro = normalize_gyroscope_sample({
          alpha: rr.alpha,
          beta: rr.beta,
          gamma: rr.gamma,
        });
        if (gyro) {
          gyro_available = true;
          if (gyro_active) {
            pending_gyro_count += 1;
            pending_gx_sum += gyro.x;
            pending_gy_sum += gyro.y;
            pending_gz_sum += gyro.z;
          }
        }
      }
    }
    catch {}
  }

  function sync_listener() {
    let want = accel_active || gyro_active;
    if (want && !listening) {
      if (typeof scope.addEventListener === "function") {
        try {
          scope.addEventListener("devicemotion", on_device_motion);
          listening = true;
        }
        catch (err) {
          if (logger && typeof logger.warn === "function") {
            logger.warn("Failed to attach devicemotion listener:", err);
          }
        }
      }
    }
    else if (!want && listening) {
      if (typeof scope.removeEventListener === "function") {
        try {
          scope.removeEventListener("devicemotion", on_device_motion);
        }
        catch {}
      }
      listening = false;
      clear_pending();
    }
  }

  function recordProbeResult(report) {
    if (!report || typeof report !== "object") return;
    if (report.motion_permission === "denied") {
      permission_denied = true;
      accel_available = false;
      gyro_available = false;
      return;
    }
    if (report.motion_permission === "granted") {
      permission_denied = false;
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
    sync_listener();
    return listening;
  }

  function deactivateAccelerometer() {
    if (!accel_active) return false;
    accel_active = false;
    has_pending_accel = false;
    sync_listener();
    return true;
  }

  function isAccelerometerActive() {
    return accel_active && listening;
  }

  function activateGyroscope() {
    if (!isGyroscopeAvailable()) return false;
    gyro_active = true;
    sync_listener();
    return listening;
  }

  function deactivateGyroscope() {
    if (!gyro_active) return false;
    gyro_active = false;
    pending_gyro_count = 0;
    pending_gx_sum = 0;
    pending_gy_sum = 0;
    pending_gz_sum = 0;
    sync_listener();
    return true;
  }

  function isGyroscopeActive() {
    return gyro_active && listening;
  }

  // Called once per frame from CIrrDeviceSDL::run() when either sensor is active.
  // Writes [ax, ay, az, gx, gy, gz] into out_f32 at offset_floats and returns a
  // bitmask: bit 0 (1) = accelerometer ready, bit 1 (2) = gyroscope ready.
  function drain(out_f32, offset_floats) {
    if (!out_f32 || typeof offset_floats !== "number") return 0;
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
    sync_listener();
  }

  return {
    recordProbeResult,
    getSavedControlMode,
    setSavedControlMode,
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
