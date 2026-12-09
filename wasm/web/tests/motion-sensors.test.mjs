import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTROL_MODE_STORAGE_KEY,
  create_motion_sensor_bridge,
  detect_chromium_engine,
  detect_ios_device,
  get_screen_orientation_angle,
  normalize_accelerometer_sample,
  normalize_gyroscope_sample,
  orient_gyroscope_sample,
} from "../motion-sensors.js";

function make_scope(overrides = {}) {
  let listeners = {};
  let scope = {
    screen: {orientation: {type: "landscape-primary", angle: 90}},
    navigator: {userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)"},
    addEventListener(event, handler) {
      (listeners[event] = listeners[event] || []).push(handler);
    },
    removeEventListener(event, handler) {
      if (!listeners[event]) return;
      listeners[event] = listeners[event].filter((h) => h !== handler);
    },
    ...overrides,
  };
  let dispatch = (event, payload) => {
    for (let handler of [...(listeners[event] || [])]) {
      handler(payload);
    }
  };
  return {scope, listeners, dispatch};
}

test("detect_ios_device distinguishes iOS/iPadOS from Android and desktop", () => {
  assert.equal(detect_ios_device({userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)"}), true);
  assert.equal(detect_ios_device({userAgent: "Mozilla/5.0 (iPad; CPU OS 17_5 like Mac OS X)"}), true);
  assert.equal(detect_ios_device({userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 5}), true);
  assert.equal(detect_ios_device({userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X)", platform: "MacIntel", maxTouchPoints: 0}), false);
  assert.equal(detect_ios_device({userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8)"}), false);
  assert.equal(detect_ios_device(null), false);
});

test("detect_chromium_engine identifies Android Chrome/WebView but not iOS or Firefox", () => {
  assert.equal(detect_chromium_engine({userAgent: "Mozilla/5.0 (Linux; Android 17; Pixel 9; wv) AppleWebKit/537.36 Chrome/134.0"}), true);
  assert.equal(detect_chromium_engine({userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) CriOS/134.0"}), false);
  assert.equal(detect_chromium_engine({userAgent: "Mozilla/5.0 (Android 14; Mobile; rv:130.0) Gecko/130.0 Firefox/130.0"}), false);
  assert.equal(detect_chromium_engine(null), false);
});

test("get_screen_orientation_angle reads screen.orientation, window.orientation, and viewport fallback", () => {
  assert.equal(get_screen_orientation_angle({screen: {orientation: {angle: 90}}}), 90);
  assert.equal(get_screen_orientation_angle({screen: {orientation: {angle: 270}}}), 270);
  assert.equal(get_screen_orientation_angle({orientation: -90}), 270);
  assert.equal(get_screen_orientation_angle({innerWidth: 900, innerHeight: 400}), 90);
  assert.equal(get_screen_orientation_angle({innerWidth: 400, innerHeight: 900}), 0);
});

test("normalize_accelerometer_sample matches CIrrDeviceSDL landscape, flipped landscape, and iOS sign conventions", () => {
  // Android landscape-primary (angle 90), tilted right -> +Y -> steer right
  let android_right = normalize_accelerometer_sample({
    x: 7.0,
    y: 2.5,
    z: 6.4,
    angle: 90,
    is_ios: false,
  });
  assert.deepEqual(android_right, {x: 7.0, y: 2.5, z: 6.4});

  // Android landscape-secondary (angle 270), tilted right -> raw X negative, raw Y negative
  // -> X flipped positive, Y negated -> positive Y -> steer right
  let android_flipped_right = normalize_accelerometer_sample({
    x: -7.0,
    y: -2.5,
    z: 6.4,
    angle: 270,
    is_ios: false,
  });
  assert.deepEqual(android_flipped_right, {x: 7.0, y: 2.5, z: 6.4});

  // iOS landscape-primary (angle 90), tilted right -> iOS negates raw axes
  // -> normalized back to +X, +Y matching Android
  let ios_right = normalize_accelerometer_sample({
    x: -7.0,
    y: -2.5,
    z: -6.4,
    angle: 90,
    is_ios: true,
  });
  assert.deepEqual(ios_right, {x: 7.0, y: 2.5, z: 6.4});

  // Portrait mode maps X=-ay, Y=-ax (with X >= 0)
  let portrait = normalize_accelerometer_sample({
    x: -2.0,
    y: 9.5,
    z: 0.0,
    angle: 0,
    is_ios: false,
  });
  assert.deepEqual(portrait, {x: 9.5, y: 2.0, z: 0.0});

  assert.equal(normalize_accelerometer_sample({x: null, y: 1, z: 2}), null);
});

test("normalize_gyroscope_sample handles both W3C spec (iOS/Firefox) and Chromium (alpha=x, beta=y, gamma=z) mappings", () => {
  // W3C spec (iOS WebKit / Firefox): alpha=Z, beta=X, gamma=Y
  let w3c = normalize_gyroscope_sample({alpha: -90, beta: 45, gamma: 180, is_chromium: false});
  assert.ok(Math.abs(w3c.z - (-Math.PI / 2)) < 1e-6);
  assert.ok(Math.abs(w3c.x - (Math.PI / 4)) < 1e-6);
  assert.ok(Math.abs(w3c.y - Math.PI) < 1e-6);
  assert.equal(normalize_gyroscope_sample({alpha: null, beta: 0, gamma: 0, is_chromium: false}), null);

  // Chromium Blink DeviceMotionEventPump: alpha=X, beta=Y, gamma=Z
  let chromium = normalize_gyroscope_sample({alpha: 45, beta: 180, gamma: -90, is_chromium: true});
  assert.ok(Math.abs(chromium.x - (Math.PI / 4)) < 1e-6);
  assert.ok(Math.abs(chromium.y - Math.PI) < 1e-6);
  assert.ok(Math.abs(chromium.z - (-Math.PI / 2)) < 1e-6);
  assert.equal(normalize_gyroscope_sample({alpha: 10, beta: 20, gamma: null, is_chromium: true}), null);
});

test("orient_gyroscope_sample aligns gyro X/Y with landscape-primary and landscape-secondary", () => {
  assert.deepEqual(
    orient_gyroscope_sample({x: 1.2, y: -0.4, z: 0.8, angle: 90}),
    {x: 1.2, y: -0.4, z: 0.8}
  );
  // Flipped landscape (270) negates X and Y while preserving Z (screen normal).
  assert.deepEqual(
    orient_gyroscope_sample({x: 1.2, y: -0.4, z: 0.8, angle: 270}),
    {x: -1.2, y: 0.4, z: 0.8}
  );
  assert.equal(orient_gyroscope_sample({x: 1, y: 2, z: null, angle: 90}), null);
});

test("bridge stays unavailable on desktop even if probe reports values", () => {
  let {scope} = make_scope();
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => false,
  });
  bridge.recordProbeResult({accel_has_values: true, gyro_has_values: true});
  assert.equal(bridge.isAccelerometerAvailable(), false);
  assert.equal(bridge.isGyroscopeAvailable(), false);
  assert.equal(bridge.activateAccelerometer(), false);
  assert.equal(bridge.activateGyroscope(), false);
});

test("bridge prefers Generic Sensor API (60 Hz device frame) when probe confirms it, and cleans up on deactivate", () => {
  let instances = {};
  let stopped = [];
  function make_sensor(name) {
    return function FakeGenericSensor(opts) {
      this.opts = opts;
      this.x = 0;
      this.y = 0;
      this.z = 0;
      let handlers = {};
      this.addEventListener = (ev, fn) => {
        handlers[ev] = fn;
      };
      this.start = () => {
        instances[name] = {
          sensor: this,
          fire_reading: (x, y, z) => {
            this.x = x;
            this.y = y;
            this.z = z;
            if (handlers.reading) handlers.reading();
          },
          fire_error: () => {
            if (handlers.error) handlers.error({error: new Error("sensor error")});
          },
        };
      };
      this.stop = () => {
        stopped.push(name);
      };
    };
  }

  let {scope, listeners} = make_scope({
    Accelerometer: make_sensor("accel"),
    Gyroscope: make_sensor("gyro"),
  });
  let stats_received = null;
  let scheduled_stats = null;
  let fake_time = 1000;
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => true,
    on_stats: (s) => {
      stats_received = s;
    },
    now: () => fake_time,
    set_timeout: (fn) => {
      scheduled_stats = fn;
      return 7;
    },
    clear_timeout: () => {},
  });

  bridge.recordProbeResult({
    accel_has_values: true,
    gyro_has_values: true,
    accelerometer_api: {status: "reading", x: 7.1, y: 0.1, z: 7.0},
    gyroscope_api: {status: "reading", x: 0, y: 0, z: 0},
  });

  assert.equal(bridge.activateAccelerometer(), true);
  assert.equal(bridge.activateGyroscope(), true);
  assert.equal(bridge.getActiveBackend(), "generic_sensor");
  assert.equal((listeners.devicemotion || []).length, 0);
  assert.deepEqual(instances.accel.sensor.opts, {frequency: 60, referenceFrame: "device"});
  assert.deepEqual(instances.gyro.sensor.opts, {frequency: 60, referenceFrame: "device"});

  instances.accel.fire_reading(7.0, 1.8, 6.6);
  instances.gyro.fire_reading(0.1, -0.2, -0.5);
  instances.gyro.fire_reading(0.1, -0.2, -1.5);

  let heap = new Float32Array(8);
  let mask = bridge.drain(heap, 0);
  assert.equal(mask, 3);
  assert.ok(Math.abs(heap[0] - 7.0) < 1e-5);
  assert.ok(Math.abs(heap[1] - 1.8) < 1e-5);
  assert.ok(Math.abs(heap[2] - 6.6) < 1e-5);
  // Average gyro z = (-0.5 + -1.5) / 2 = -1.0 rad/s
  assert.ok(Math.abs(heap[5] - (-1.0)) < 1e-5);

  // Trigger stats timer at +2 seconds.
  fake_time = 3000;
  scheduled_stats();
  assert.equal(stats_received.backend, "generic_sensor");
  assert.equal(stats_received.angle, 90);
  assert.equal(stats_received.gyro_hz, 1);
  assert.equal(stats_received.max_abs_gz, 1.5);

  assert.equal(bridge.deactivateGyroscope(), true);
  assert.equal(bridge.deactivateAccelerometer(), true);
  assert.equal(bridge.getActiveBackend(), "none");
  assert.ok(stopped.includes("gyro"));
  assert.ok(stopped.includes("accel"));
});

test("bridge falls back to devicemotion with engine-correct gyro axes when Generic Sensor is unavailable", () => {
  // iOS Safari UA -> no Generic Sensor API -> uses devicemotion with W3C alpha=Z and negated accel.
  let {scope, listeners, dispatch} = make_scope({
    navigator: {userAgent: "Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X)"},
  });
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => true,
  });

  bridge.recordProbeResult({
    accel_has_values: true,
    gyro_has_values: true,
    motion_permission: "granted",
  });
  assert.equal(bridge.activateAccelerometer(), true);
  assert.equal(bridge.activateGyroscope(), true);
  assert.equal(bridge.getActiveBackend(), "devicemotion");
  assert.equal(listeners.devicemotion.length, 1);

  dispatch("devicemotion", {
    accelerationIncludingGravity: {x: -7.0, y: -2.0, z: -6.8},
    rotationRate: {alpha: -60, beta: 10, gamma: -20},
  });

  let heap = new Float32Array(12);
  let mask = bridge.drain(heap, 4);
  assert.equal(mask, 3);
  assert.ok(Math.abs(heap[4] - 7.0) < 1e-5);
  assert.ok(Math.abs(heap[5] - 2.0) < 1e-5);
  assert.ok(Math.abs(heap[6] - 6.8) < 1e-5);
  assert.ok(Math.abs(heap[9] - (-Math.PI / 3)) < 1e-5);

  // Deactivating only gyro keeps listener attached for accel.
  assert.equal(bridge.deactivateGyroscope(), true);
  assert.equal(bridge.isGyroscopeActive(), false);
  assert.equal(bridge.isAccelerometerActive(), true);
  assert.equal(listeners.devicemotion.length, 1);

  // Deactivating accel removes devicemotion listener completely.
  assert.equal(bridge.deactivateAccelerometer(), true);
  assert.equal(bridge.isAccelerometerActive(), false);
  assert.equal(listeners.devicemotion.length, 0);
});

test("bridge disables availability when permission is denied", () => {
  let {scope} = make_scope();
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => true,
  });
  bridge.recordProbeResult({accel_has_values: true, gyro_has_values: true});
  assert.equal(bridge.isGyroscopeAvailable(), true);

  bridge.recordProbeResult({motion_permission: "denied"});
  assert.equal(bridge.isAccelerometerAvailable(), false);
  assert.equal(bridge.isGyroscopeAvailable(), false);
});

test("bridge persists steering wheel and gyroscope control mode in localStorage", () => {
  let store = new Map();
  let fake_storage = {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
  };
  let {scope} = make_scope({localStorage: fake_storage});
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => true,
  });

  // Unset initially -> 0 (UNDEFINED, triggers first-run picker)
  assert.equal(bridge.getSavedControlMode(), 0);

  assert.equal(bridge.setSavedControlMode(3), true);
  assert.equal(store.get(CONTROL_MODE_STORAGE_KEY), "gyroscope");
  assert.equal(bridge.getSavedControlMode(), 3);

  assert.equal(bridge.setSavedControlMode(1), true);
  assert.equal(store.get(CONTROL_MODE_STORAGE_KEY), "steering_wheel");
  assert.equal(bridge.getSavedControlMode(), 1);

  assert.equal(bridge.setSavedControlMode(4), true);
  assert.equal(store.get(CONTROL_MODE_STORAGE_KEY), "arcade");
  assert.equal(bridge.getSavedControlMode(), 4);

  // Invalid / unsupported values (like 2 = accelerometer) are ignored.
  assert.equal(bridge.setSavedControlMode(2), false);
  assert.equal(bridge.getSavedControlMode(), 4);

  // Throwing localStorage fails open cleanly.
  let broken_bridge = create_motion_sensor_bridge({
    global_scope: {},
    storage: {
      getItem() {
        throw new Error("SecurityError");
      },
      setItem() {
        throw new Error("SecurityError");
      },
    },
  });
  assert.equal(broken_bridge.getSavedControlMode(), 0);
  assert.equal(broken_bridge.setSavedControlMode(3), false);
});
