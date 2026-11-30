import assert from "node:assert/strict";
import test from "node:test";

import {
  CONTROL_MODE_STORAGE_KEY,
  create_motion_sensor_bridge,
  detect_ios_device,
  get_screen_orientation_angle,
  normalize_accelerometer_sample,
  normalize_gyroscope_sample,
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

test("normalize_gyroscope_sample converts W3C rotationRate deg/s to SDL rad/s (X=beta, Y=gamma, Z=alpha)", () => {
  let gyro = normalize_gyroscope_sample({alpha: -90, beta: 45, gamma: 180});
  assert.ok(Math.abs(gyro.z - (-Math.PI / 2)) < 1e-6);
  assert.ok(Math.abs(gyro.x - (Math.PI / 4)) < 1e-6);
  assert.ok(Math.abs(gyro.y - Math.PI) < 1e-6);
  assert.equal(normalize_gyroscope_sample({alpha: null, beta: 0, gamma: 0}), null);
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

test("bridge activates devicemotion on mobile, averages multi-sample gyro per frame, and cleans up on deactivate", () => {
  let {scope, listeners, dispatch} = make_scope();
  let bridge = create_motion_sensor_bridge({
    global_scope: scope,
    is_mobile_touch: () => true,
  });

  // Unavailable until probe confirms live readings.
  assert.equal(bridge.isAccelerometerAvailable(), false);
  assert.equal(bridge.isGyroscopeAvailable(), false);

  bridge.recordProbeResult({
    accel_has_values: true,
    gyro_has_values: true,
    motion_permission: "granted",
  });
  assert.equal(bridge.isAccelerometerAvailable(), true);
  assert.equal(bridge.isGyroscopeAvailable(), true);
  assert.equal((listeners.devicemotion || []).length, 0);

  assert.equal(bridge.activateAccelerometer(), true);
  assert.equal(bridge.activateGyroscope(), true);
  assert.equal(bridge.isAccelerometerActive(), true);
  assert.equal(bridge.isGyroscopeActive(), true);
  assert.equal(listeners.devicemotion.length, 1);

  // Two devicemotion samples arrive before the next animation frame:
  // accel should use latest, gyro should average both samples.
  dispatch("devicemotion", {
    accelerationIncludingGravity: {x: 6.5, y: 1.0, z: 7.0},
    rotationRate: {alpha: -30, beta: 0, gamma: 0},
  });
  dispatch("devicemotion", {
    accelerationIncludingGravity: {x: 7.0, y: 2.0, z: 6.8},
    rotationRate: {alpha: -90, beta: 10, gamma: -20},
  });

  let heap = new Float32Array(12);
  let mask = bridge.drain(heap, 4);
  assert.equal(mask, 3);
  assert.ok(Math.abs(heap[4] - 7.0) < 1e-5);
  assert.ok(Math.abs(heap[5] - 2.0) < 1e-5);
  assert.ok(Math.abs(heap[6] - 6.8) < 1e-5);
  // Average alpha = (-30 + -90)/2 = -60 deg/s = -pi/3 rad/s
  assert.ok(Math.abs(heap[9] - (-Math.PI / 3)) < 1e-5);

  // Second drain with no new events returns 0.
  assert.equal(bridge.drain(heap, 4), 0);

  // Deactivating only gyro keeps listener attached for accel.
  assert.equal(bridge.deactivateGyroscope(), true);
  assert.equal(bridge.isGyroscopeActive(), false);
  assert.equal(bridge.isAccelerometerActive(), true);
  assert.equal(listeners.devicemotion.length, 1);

  dispatch("devicemotion", {
    accelerationIncludingGravity: {x: 7.0, y: -1.5, z: 6.8},
    rotationRate: {alpha: 45, beta: 0, gamma: 0},
  });
  assert.equal(bridge.drain(heap, 0), 1);
  assert.ok(Math.abs(heap[1] - (-1.5)) < 1e-5);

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

  // Invalid / unsupported values (like 2 = accelerometer) are ignored.
  assert.equal(bridge.setSavedControlMode(2), false);
  assert.equal(bridge.getSavedControlMode(), 1);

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
