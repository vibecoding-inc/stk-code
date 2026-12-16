import assert from "node:assert/strict";
import test from "node:test";

import {
  compute_viewport_metrics,
  create_viewport_tracker,
} from "../viewport.js";

test("compute_viewport_metrics keeps logical CSS viewport 1:1 and preserves realistic mobile safe-area insets", () => {
  // Pixel 9 Discord mobile Activity landscape: 923x411 @ dpr 2.625.
  // SDL_WINDOW_ALLOW_HIGHDPI handles native DPR scaling in C++; viewport.js
  // reports CSS pixels so CIrrDeviceSDL multiplies padding by NativeScale.
  let m = compute_viewport_metrics({
    css_width: 923,
    css_height: 411,
    dpr: 2.625,
    raw_insets: {top: 48, bottom: 24, left: 56, right: 56},
  });

  assert.equal(m.css_width, 923);
  assert.equal(m.css_height, 411);
  assert.equal(m.dpr, 2.625);

  assert.equal(m.pad_top, 48);
  assert.equal(m.pad_bottom, 24);
  assert.equal(m.pad_left, 56);
  assert.equal(m.pad_right, 56);

  // Extreme / broken insets are still sanity-capped at 12% horizontal / 18% vertical.
  let extreme = compute_viewport_metrics({
    css_width: 923,
    css_height: 411,
    dpr: 2.625,
    raw_insets: {top: 200, bottom: 200, left: 300, right: 300},
  });
  assert.equal(extreme.pad_left, Math.round(923 * 0.12));
  assert.equal(extreme.pad_top, Math.round(411 * 0.18));
});

test("compute_viewport_metrics keeps desktop viewports 1:1 with zero padding", () => {
  let d1 = compute_viewport_metrics({
    css_width: 1716,
    css_height: 914,
    dpr: 1,
    raw_insets: {top: 0, bottom: 0, left: 0, right: 0},
  });
  assert.equal(d1.css_width, 1716);
  assert.equal(d1.css_height, 914);
  assert.equal(d1.dpr, 1);
  assert.equal(d1.pad_top, 0);
  assert.equal(d1.pad_left, 0);
});

test("create_viewport_tracker detects resize events and writes CSS metrics into Int32Array", () => {
  let listeners = {};
  let scope = {
    innerWidth: 923,
    innerHeight: 411,
    devicePixelRatio: 2.625,
    addEventListener(ev, fn) {
      listeners[ev] = fn;
    },
    removeEventListener(ev) {
      delete listeners[ev];
    },
  };

  let tracker = create_viewport_tracker({global_scope: scope});
  let buf = new Int32Array(6);
  assert.equal(tracker.writeMetrics(buf, 0), 1);
  assert.equal(buf[0], 923);
  assert.equal(buf[1], 411);

  // Not dirty until resize fires.
  assert.equal(tracker.consumeIfDirty(buf, 0), 0);

  // Resize to a different viewport triggers consumeIfDirty.
  scope.innerWidth = 1280;
  scope.innerHeight = 720;
  scope.devicePixelRatio = 1;
  listeners.resize();
  assert.equal(tracker.consumeIfDirty(buf, 0), 1);
  assert.equal(buf[0], 1280);
  assert.equal(buf[1], 720);

  // Consumed -> returns 0 again.
  assert.equal(tracker.consumeIfDirty(buf, 0), 0);

  // While suspended (e.g. PIP mode), resizes are held back until resumed.
  assert.equal(tracker.isSuspended(), false);
  tracker.setSuspended(true);
  assert.equal(tracker.isSuspended(), true);
  scope.innerWidth = 240;
  scope.innerHeight = 135;
  listeners.resize();
  assert.equal(tracker.consumeIfDirty(buf, 0), 0);

  // Resuming from PIP marks dirty so Irrlicht picks up the focused viewport.
  scope.innerWidth = 1440;
  scope.innerHeight = 900;
  tracker.setSuspended(false);
  assert.equal(tracker.isSuspended(), false);
  assert.equal(tracker.consumeIfDirty(buf, 0), 1);
  assert.equal(buf[0], 1440);
  assert.equal(buf[1], 900);

  tracker.dispose();
});
