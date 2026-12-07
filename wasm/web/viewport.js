// Viewport sizing and safe-area inset tracker for SuperTuxKart WASM.
//
// Computes the WebGL drawing-buffer dimensions from the CSS viewport and a
// capped devicePixelRatio (default max 1.5x) so high-DPR phones (e.g. 2.625x-3x)
// and 4K/Retina laptops don't render at 2.5-8M+ pixels. CIrrDeviceSDL omits
// SDL_WINDOW_ALLOW_HIGHDPI on Emscripten so SDL2 uses these exact drawable
// dimensions (NativeScale = 1.0) while scaling CSS mouse/touch events cleanly.
// Safe-area insets are scaled by the same effective DPR into drawable pixels
// for Irrlicht's Top/Bottom/Left/RightPadding.

// Upper-bound sanity caps on safe-area insets (fraction of CSS viewport) so
// real Discord mobile top/bottom bars and landscape camera notches pass through
// unclamped while broken WebView values cannot collapse the UI to zero.
const MAX_HORIZONTAL_PADDING_FRACTION = 0.12;
const MAX_VERTICAL_PADDING_FRACTION = 0.18;
export const DEFAULT_MAX_DPR = 1.5;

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
  max_dpr = DEFAULT_MAX_DPR,
  raw_insets = {},
} = {}) {
  let w = typeof css_width === "number" && Number.isFinite(css_width) && css_width > 0
    ? Math.max(320, Math.round(css_width))
    : 1024;
  let h = typeof css_height === "number" && Number.isFinite(css_height) && css_height > 0
    ? Math.max(200, Math.round(css_height))
    : 768;
  let safe_dpr = typeof dpr === "number" && Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  let cap = typeof max_dpr === "number" && Number.isFinite(max_dpr) && max_dpr > 0
    ? max_dpr
    : DEFAULT_MAX_DPR;
  let effective_dpr = Math.min(safe_dpr, cap);

  let render_width = Math.max(320, Math.round(w * effective_dpr));
  let render_height = Math.max(200, Math.round(h * effective_dpr));

  let max_h_pad = Math.round(w * MAX_HORIZONTAL_PADDING_FRACTION);
  let max_v_pad = Math.round(h * MAX_VERTICAL_PADDING_FRACTION);

  let css_pad_top = Math.min(max_v_pad, Math.round(parse_px(raw_insets.top)));
  let css_pad_bottom = Math.min(max_v_pad, Math.round(parse_px(raw_insets.bottom)));
  let css_pad_left = Math.min(max_h_pad, Math.round(parse_px(raw_insets.left)));
  let css_pad_right = Math.min(max_h_pad, Math.round(parse_px(raw_insets.right)));

  return {
    css_width: w,
    css_height: h,
    dpr: safe_dpr,
    effective_dpr,
    render_width,
    render_height,
    pad_top: Math.round(css_pad_top * effective_dpr),
    pad_bottom: Math.round(css_pad_bottom * effective_dpr),
    pad_left: Math.round(css_pad_left * effective_dpr),
    pad_right: Math.round(css_pad_right * effective_dpr),
  };
}

export function create_viewport_tracker({
  global_scope = typeof globalThis !== "undefined" ? globalThis : {},
  max_dpr = DEFAULT_MAX_DPR,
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
      max_dpr,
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

  function markDirty() {
    dirty = true;
  }

  let on_resize = () => {
    dirty = true;
  };
  try {
    if (typeof scope.addEventListener === "function") {
      scope.addEventListener("resize", on_resize);
      scope.addEventListener("orientationchange", on_resize);
    }
    if (scope.visualViewport && typeof scope.visualViewport.addEventListener === "function") {
      scope.visualViewport.addEventListener("resize", on_resize);
    }
  }
  catch {}

  function dispose() {
    try {
      if (typeof scope.removeEventListener === "function") {
        scope.removeEventListener("resize", on_resize);
        scope.removeEventListener("orientationchange", on_resize);
      }
      if (scope.visualViewport && typeof scope.visualViewport.removeEventListener === "function") {
        scope.visualViewport.removeEventListener("resize", on_resize);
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
    markDirty,
    dispose,
  };
}
