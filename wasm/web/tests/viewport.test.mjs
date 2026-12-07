import assert from "node:assert/strict";
import test from "node:test";

import {
  DEFAULT_MAX_DPR,
  compute_viewport_metrics,
  create_viewport_tracker,
} from "../viewport.js";

test("compute_viewport_metrics caps DPR and preserves realistic mobile safe-area insets", () => {
  // Pixel 9 Discord mobile Activity landscape: 923x411 @ dpr 2.625 -> capped at 1.5x
  // Realistic Discord top overlay (48px), bottom home bar (24px), and side notch (56px)
  // should pass through unclamped (scaled by effective_dpr).
  let m = compute_viewport_metrics({
    css_width: 923,
    css_height: 411,
    dpr: 2.625,
    raw_insets: {top: 48, bottom: 24, left: 56, right: 56},
  });

  assert.equal(m.css_width, 923);
  assert.equal(m.css_height, 411);
  assert.equal(m.dpr, 2.625);
  assert.equal(m.effective_dpr, DEFAULT_MAX_DPR);
  assert.equal(m.render_width, Math.round(923 * DEFAULT_MAX_DPR));
  assert.equal(m.render_height, Math.round(411 * DEFAULT_MAX_DPR));

  assert.equal(m.pad_top, Math.round(48 * DEFAULT_MAX_DPR));
  assert.equal(m.pad_bottom, Math.round(24 * DEFAULT_MAX_DPR));
  assert.equal(m.pad_left, Math.round(56 * DEFAULT_MAX_DPR));
  assert.equal(m.pad_right, Math.round(56 * DEFAULT_MAX_DPR));

  // Extreme / broken insets are still sanity-capped at 12% horizontal / 18% vertical.
  let extreme = compute_viewport_metrics({
    css_width: 923,
    css_height: 411,
    dpr: 2.625,
    raw_insets: {top: 200, bottom: 200, left: 300, right: 300},
  });
  assert.equal(extreme.pad_left, Math.round(Math.round(923 * 0.12) * DEFAULT_MAX_DPR));
  assert.equal(extreme.pad_top, Math.round(Math.round(411 * 0.18) * DEFAULT_MAX_DPR));
});

test("compute_viewport_metrics keeps 1x desktop 1:1 and caps 2x Retina at max_dpr", () => {
  let d1 = compute_viewport_metrics({
    css_width: 1716,
    css_height: 914,
    dpr: 1,
    raw_insets: {top: 0, bottom: 0, left: 0, right: 0},
  });
  assert.equal(d1.effective_dpr, 1);
  assert.equal(d1.render_width, 1716);
  assert.equal(d1.render_height, 914);
  assert.equal(d1.pad_top, 0);
  assert.equal(d1.pad_left, 0);

  let d2 = compute_viewport_metrics({
    css_width: 1280,
    css_height: 720,
    dpr: 2,
    raw_insets: {top: 0, bottom: 0, left: 0, right: 0},
  });
  assert.equal(d2.effective_dpr, DEFAULT_MAX_DPR);
  assert.equal(d2.render_width, 1920);
  assert.equal(d2.render_height, 1080);
});

test("create_viewport_tracker detects resize events and writes capped drawable metrics into Int32Array", () => {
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
  assert.equal(buf[0], Math.round(923 * DEFAULT_MAX_DPR));
  assert.equal(buf[1], Math.round(411 * DEFAULT_MAX_DPR));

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
  tracker.dispose();
});
