// Persistence and pure UI state helpers for the SuperTuxKart WASM launcher.

export const QUALITY_STORAGE_KEY = "stk_texture_quality";
export const TUTORIAL_SEEN_STORAGE_KEY = "stk_launcher_tutorial_seen";
export const TT_POPOUT_RESUME_STORAGE_KEY = "stk_tt_popout_resume";
export const TT_POPOUT_RESUME_TTL_MS = 8_000;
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
  mobile_steer_mode = "arcade",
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

function sanitize_popout_preview(preview) {
  if (!preview || typeof preview !== "object") return null;
  let track = typeof preview.track === "string" ? preview.track.trim() : "";
  if (!track) return null;
  return {
    track,
    track_name: typeof preview.track_name === "string" && preview.track_name ? preview.track_name : track,
    laps: Number.isFinite(Number(preview.laps)) && Number(preview.laps) > 0 ? Number(preview.laps) : null,
    is_daily: Boolean(preview.is_daily),
    daily_number: Number.isFinite(Number(preview.daily_number)) ? Number(preview.daily_number) : null,
    kart_rule_label: typeof preview.kart_rule_label === "string" ? preview.kart_rule_label : "",
    watch_best: Boolean(preview.watch_best),
  };
}

export function save_time_trial_popout_hint(
  hint,
  {storage, global_scope, now_ms = Date.now()} = {}
) {
  if (!hint || typeof hint !== "object") return false;
  let challenge_id = typeof hint.challenge_id === "string" ? hint.challenge_id.trim() : "";
  let channel_id = hint.channel_id != null ? String(hint.channel_id).trim() : "";
  if (!challenge_id || challenge_id.length > 64 || !channel_id) return false;
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.setItem !== "function") return false;
    let payload = {
      challenge_id,
      channel_id,
      instance_id: typeof hint.instance_id === "string" && hint.instance_id ? hint.instance_id : null,
      active_at: Number.isFinite(hint.active_at) ? hint.active_at : now_ms,
      unloaded_at: Number.isFinite(hint.unloaded_at) ? hint.unloaded_at : null,
      preview: sanitize_popout_preview(hint.preview),
    };
    store.setItem(TT_POPOUT_RESUME_STORAGE_KEY, JSON.stringify(payload));
    return true;
  }
  catch {
    return false;
  }
}

export function clear_time_trial_popout_hint({channel_id = null, storage, global_scope} = {}) {
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.removeItem !== "function") return false;
    if (channel_id != null && typeof store.getItem === "function") {
      let raw = store.getItem(TT_POPOUT_RESUME_STORAGE_KEY);
      if (!raw) return true;
      try {
        let parsed = JSON.parse(raw);
        if (parsed && parsed.channel_id && String(parsed.channel_id) !== String(channel_id)) {
          return false;
        }
      }
      catch {
        // Malformed entry: fall through and remove it.
      }
    }
    store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
    return true;
  }
  catch {
    return false;
  }
}

export function consume_time_trial_popout_hint({
  channel_id,
  storage,
  global_scope,
  now_ms = Date.now(),
  ttl_ms = TT_POPOUT_RESUME_TTL_MS,
} = {}) {
  let target_channel = channel_id != null ? String(channel_id).trim() : "";
  if (!target_channel) return null;
  try {
    let store = resolve_storage(storage, global_scope);
    if (!store || typeof store.getItem !== "function") return null;
    let raw = store.getItem(TT_POPOUT_RESUME_STORAGE_KEY);
    if (!raw) return null;

    let entry = null;
    try {
      entry = JSON.parse(raw);
    }
    catch {
      if (typeof store.removeItem === "function") store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
      return null;
    }

    if (!entry || typeof entry !== "object" || typeof entry.challenge_id !== "string" || !entry.challenge_id) {
      if (typeof store.removeItem === "function") store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
      return null;
    }

    let had_unload = Number.isFinite(entry.unloaded_at);
    let ref_ts = had_unload ? entry.unloaded_at : entry.active_at;
    if (!Number.isFinite(ref_ts)) {
      if (typeof store.removeItem === "function") store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
      return null;
    }

    let delta_ms = now_ms - ref_ts;
    if (delta_ms > ttl_ms || delta_ms < -2000) {
      if (typeof store.removeItem === "function") store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
      return null;
    }

    if (String(entry.channel_id || "") !== target_channel) {
      return null;
    }

    if (typeof store.removeItem === "function") {
      store.removeItem(TT_POPOUT_RESUME_STORAGE_KEY);
    }
    return {
      challenge_id: entry.challenge_id,
      channel_id: String(entry.channel_id),
      instance_id: typeof entry.instance_id === "string" && entry.instance_id ? entry.instance_id : null,
      preview: sanitize_popout_preview(entry.preview),
      had_unload,
      age_ms: Math.max(0, Math.round(delta_ms)),
    };
  }
  catch {
    return null;
  }
}
