// Persistence and pure UI state helpers for the SuperTuxKart WASM launcher.

export const QUALITY_STORAGE_KEY = "stk_texture_quality";
export const TUTORIAL_SEEN_STORAGE_KEY = "stk_launcher_tutorial_seen";
export const VALID_QUALITIES = ["low", "mid", "high"];
export const DEFAULT_BACKDROP_URL = "/ui/background.jpg";

function resolve_storage(storage, global_scope) {
  if (storage !== undefined) return storage;
  try {
    let scope = global_scope || (typeof globalThis !== "undefined" ? globalThis : null);
    return scope && scope.localStorage ? scope.localStorage : null;
  }
  catch {
    return null;
  }
}

export function is_valid_quality(value) {
  return typeof value === "string" && VALID_QUALITIES.includes(value);
}

export function get_saved_quality({storage, global_scope} = {}) {
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.getItem !== "function") return null;
    let raw = store.getItem(QUALITY_STORAGE_KEY);
    return is_valid_quality(raw) ? raw : null;
  }
  catch {
    return null;
  }
}

export function set_saved_quality(quality, {storage, global_scope} = {}) {
  if (!is_valid_quality(quality)) return false;
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.setItem !== "function") return false;
    store.setItem(QUALITY_STORAGE_KEY, quality);
    return true;
  }
  catch {
    return false;
  }
}

export function resolve_initial_quality({saved_quality = null, recommended_quality = null} = {}) {
  if (is_valid_quality(saved_quality)) return saved_quality;
  if (is_valid_quality(recommended_quality)) return recommended_quality;
  return "low";
}

export function has_seen_tutorial({storage, global_scope} = {}) {
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.getItem !== "function") return false;
    return store.getItem(TUTORIAL_SEEN_STORAGE_KEY) === "1";
  }
  catch {
    return false;
  }
}

export function mark_tutorial_seen({storage, global_scope} = {}) {
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.setItem !== "function") return false;
    store.setItem(TUTORIAL_SEEN_STORAGE_KEY, "1");
    return true;
  }
  catch {
    return false;
  }
}

export function resolve_track_backdrop_url(pending_tt, manifest) {
  let track_id = pending_tt && typeof pending_tt.track === "string"
    ? pending_tt.track.trim()
    : "";
  if (
    track_id &&
    manifest &&
    manifest.tracks &&
    typeof manifest.tracks === "object" &&
    typeof manifest.tracks[track_id] === "string" &&
    manifest.tracks[track_id].trim()
  ) {
    let rel = manifest.tracks[track_id].trim().replace(/^\/+/, "");
    return `/game/presence/${rel}`;
  }
  return DEFAULT_BACKDROP_URL;
}

export function needs_ios_motion_permission({
  is_mobile = false,
  mobile_steer_mode = "wheel",
  global_scope = typeof globalThis !== "undefined" ? globalThis : null,
} = {}) {
  if (!is_mobile || mobile_steer_mode !== "gyro") return false;
  let scope = global_scope || {};
  let has_orient_req = Boolean(
    scope.DeviceOrientationEvent &&
    typeof scope.DeviceOrientationEvent.requestPermission === "function"
  );
  let has_motion_req = Boolean(
    scope.DeviceMotionEvent &&
    typeof scope.DeviceMotionEvent.requestPermission === "function"
  );
  return has_orient_req || has_motion_req;
}

export function describe_launch_mode(pending_tt) {
  if (!pending_tt) {
    return {
      kind: "lobby",
      track_name: "",
      laps: null,
      daily_number: null,
      kart_rule_label: "",
      watch_best: false,
    };
  }
  let track_name = pending_tt.track_name || pending_tt.track || "";
  let laps = Number.isFinite(pending_tt.laps) && pending_tt.laps > 0 ? pending_tt.laps : null;
  let watch_best = Boolean(pending_tt.watch_best);
  if (pending_tt.is_daily && pending_tt.daily_number) {
    return {
      kind: "daily",
      track_name,
      laps,
      daily_number: pending_tt.daily_number,
      kart_rule_label: pending_tt.kart_rule_label || "",
      watch_best,
    };
  }
  return {
    kind: "timetrial",
    track_name,
    laps,
    daily_number: null,
    kart_rule_label: "",
    watch_best,
  };
}
