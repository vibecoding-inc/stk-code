// Viewport sizing and safe-area inset tracker for SuperTuxKart WASM.
//
// Keeps the WebGL canvas drawing buffer matched 1:1 to the CSS viewport's
// exact aspect ratio (preventing stretching on ultrawide mobile phones and
// resized Discord Activity frames), scales short mobile landscape viewports
// uniformly up to ~640px tall so STK's UI stays crisp and above its 480px
// minimum height, and passes CSS safe-area insets into Irrlicht's native
// Top/Bottom/Left/RightPadding so the 3D world renders edge-to-edge while
// HUD controls clear cutouts and rounded corners.

const TARGET_MIN_RENDER_HEIGHT = 640;
const MAX_HORIZONTAL_PADDING_FRACTION = 0.05;
const MAX_VERTICAL_PADDING_FRACTION = 0.04;

function parse_px(value) {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value !== "string") return 0;
  let parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

export function compute_viewport_metrics({
  css_width,
  css_height,
  dpr = 1,
  raw_insets = {},
} = {}) {
  let w = typeof css_width === "number" && Number.isFinite(css_width) && css_width > 0
    ? css_width
    : 1024;
  let h = typeof css_height === "number" && Number.isFinite(css_height) && css_height > 0
    ? css_height
    : 768;
  let safe_dpr = typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;

  // On short mobile landscape viewports (e.g. 923x411 @ dpr 2.625), scale
  // uniformly up to ~640px tall (capped at devicePixelRatio) so the aspect
  // ratio stays exact (zero stretching) while staying crisp and above STK's
  // 480px minimum height without paying full native 3x retina fill-rate cost.
  let scale = 1;
  if (h < TARGET_MIN_RENDER_HEIGHT && safe_dpr > 1) {
    scale = Math.min(safe_dpr, TARGET_MIN_RENDER_HEIGHT / h);
  }

  let render_width = Math.max(320, Math.round(w * scale));
  let render_height = Math.max(200, Math.round(h * scale));

  let max_h_pad = Math.round(render_width * MAX_HORIZONTAL_PADDING_FRACTION);
  let max_v_pad = Math.round(render_height * MAX_VERTICAL_PADDING_FRACTION);

  let pad_top = Math.min(max_v_pad, Math.round(parse_px(raw_insets.top) * scale));
  let pad_bottom = Math.min(max_v_pad, Math.round(parse_px(raw_insets.bottom) * scale));
  let pad_left = Math.min(max_h_pad, Math.round(parse_px(raw_insets.left) * scale));
  let pad_right = Math.min(max_h_pad, Math.round(parse_px(raw_insets.right) * scale));

  return {
    css_width: Math.round(w),
    css_height: Math.round(h),
    scale,
    render_width,
    render_height,
    pad_top,
    pad_bottom,
    pad_left,
    pad_right,
  };
}

export function create_viewport_tracker({
  global_scope = typeof globalThis !== "undefined" ? globalThis : {},
} = {}) {
  let scope = global_scope || {};
  let probe_el = null;
  let dirty = false;
  let last_key = "";

  function read_raw_insets() {
    try {
      let doc = scope.document;
      if (!doc || !doc.body || typeof doc.createElement !== "function" ||
          typeof scope.getComputedStyle !== "function") {
        return {top: 0, bottom: 0, left: 0, right: 0};
      }
      if (!probe_el) {
        probe_el = doc.createElement("div");
        probe_el.setAttribute("aria-hidden", "true");
        probe_el.style.cssText =
          "position:fixed;inset:0;visibility:hidden;pointer-events:none;z-index:-1;" +
          "padding:var(--sait,0px) var(--sair,0px) var(--saib,0px) var(--sail,0px);";
        doc.body.appendChild(probe_el);
      }
      let cs = scope.getComputedStyle(probe_el);
      return {
        top: parse_px(cs.paddingTop),
        right: parse_px(cs.paddingRight),
        bottom: parse_px(cs.paddingBottom),
        left: parse_px(cs.paddingLeft),
      };
    }
    catch {
      return {top: 0, bottom: 0, left: 0, right: 0};
    }
  }

  function getMetrics() {
    let css_width = typeof scope.innerWidth === "number" ? scope.innerWidth : 1024;
    let css_height = typeof scope.innerHeight === "number" ? scope.innerHeight : 768;
    let dpr = typeof scope.devicePixelRatio === "number" ? scope.devicePixelRatio : 1;
    let metrics = compute_viewport_metrics({
      css_width,
      css_height,
      dpr,
      raw_insets: read_raw_insets(),
    });
    last_key = `${metrics.render_width}x${metrics.render_height}:${metrics.pad_top},${metrics.pad_bottom},${metrics.pad_left},${metrics.pad_right}`;
    return metrics;
  }

  function writeMetrics(out_i32, offset_i32) {
    if (!out_i32 || typeof offset_i32 !== "number") return 0;
    let m = getMetrics();
    out_i32[offset_i32] = m.render_width;
    out_i32[offset_i32 + 1] = m.render_height;
    out_i32[offset_i32 + 2] = m.pad_top;
    out_i32[offset_i32 + 3] = m.pad_bottom;
    out_i32[offset_i32 + 4] = m.pad_left;
    out_i32[offset_i32 + 5] = m.pad_right;
    return 1;
  }

  function consumeIfDirty(out_i32, offset_i32) {
    if (!dirty) return 0;
    dirty = false;
    let prev = last_key;
    let m = getMetrics();
    if (last_key === prev) return 0;
    if (out_i32 && typeof offset_i32 === "number") {
      out_i32[offset_i32] = m.render_width;
      out_i32[offset_i32 + 1] = m.render_height;
      out_i32[offset_i32 + 2] = m.pad_top;
      out_i32[offset_i32 + 3] = m.pad_bottom;
      out_i32[offset_i32 + 4] = m.pad_left;
      out_i32[offset_i32 + 5] = m.pad_right;
    }
    return 1;
  }

  let on_resize = () => {
    dirty = true;
  };
  try {
    if (typeof scope.addEventListener === "function") {
      scope.addEventListener("resize", on_resize);
      scope.addEventListener("orientationchange", on_resize);
    }
  }
  catch {}

  function dispose() {
    try {
      if (typeof scope.removeEventListener === "function") {
        scope.removeEventListener("resize", on_resize);
        scope.removeEventListener("orientationchange", on_resize);
      }
      if (probe_el && probe_el.parentNode) {
        probe_el.parentNode.removeChild(probe_el);
      }
      probe_el = null;
    }
    catch {}
  }

  return {
    getMetrics,
    writeMetrics,
    consumeIfDirty,
    dispose,
  };
}
