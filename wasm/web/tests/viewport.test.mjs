import assert from "node:assert/strict";
import test from "node:test";

import { compute_viewport_metrics, create_viewport_tracker } from "../viewport.js";

test("compute_viewport_metrics preserves exact aspect ratio on ultrawide mobile and caps safe-area padding", () => {
  // Pixel 9 Discord mobile Activity landscape: 923x411 @ dpr 2.625
  let m = compute_viewport_metrics({
    css_width: 923,
    css_height: 411,
    dpr: 2.625,
    raw_insets: {top: 24, bottom: 24, left: 48, right: 48},
  });

  // Scaled up cleanly to 640px tall preserving the exact 2.2457 aspect ratio.
  assert.equal(m.render_height, 640);
  assert.equal(m.render_width, 1437);
  let css_aspect = 923 / 411;
  let render_aspect = m.render_width / m.render_height;
  assert.ok(Math.abs(css_aspect - render_aspect) < 0.005);

  // Safe area padding capped at 5% horizontal / 4% vertical so HUD doesn't crowd center.
  assert.equal(m.pad_left, Math.round(1437 * 0.05));
  assert.equal(m.pad_right, Math.round(1437 * 0.05));
  assert.equal(m.pad_top, Math.round(640 * 0.04));
  assert.equal(m.pad_bottom, Math.round(640 * 0.04));
});

test("compute_viewport_metrics keeps desktop 1:1 CSS pixels", () => {
  let m = compute_viewport_metrics({
    css_width: 1280,
    css_height: 720,
    dpr: 2,
    raw_insets: {top: 0, bottom: 0, left: 0, right: 0},
  });
  assert.equal(m.render_width, 1280);
  assert.equal(m.render_height, 720);
  assert.equal(m.pad_top, 0);
  assert.equal(m.pad_left, 0);
});

test("create_viewport_tracker detects resize events and writes metrics into Int32Array", () => {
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
  assert.equal(buf[0], 1437);
  assert.equal(buf[1], 640);

  // Not dirty until resize fires.
  assert.equal(tracker.consumeIfDirty(buf, 0), 0);

  // Resize to a different viewport triggers consumeIfDirty.
  scope.innerWidth = 1280;
  scope.innerHeight = 720;
  listeners.resize();
  assert.equal(tracker.consumeIfDirty(buf, 0), 1);
  assert.equal(buf[0], 1280);
  assert.equal(buf[1], 720);

  // Consumed -> returns 0 again.
  assert.equal(tracker.consumeIfDirty(buf, 0), 0);
  tracker.dispose();
});
