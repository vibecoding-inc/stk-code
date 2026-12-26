// Explicit shared state container, selectors, and abort helpers for the WASM launcher.

import {
  describe_launch_mode,
  get_saved_quality,
  resolve_initial_quality,
} from "../launcher-state.js";

export function create_abort_error() {
  try {
    return new DOMException("Loading paused", "AbortError");
  }
  catch {
    let err = new Error("Loading paused");
    err.name = "AbortError";
    return err;
  }
}

export function is_abort_error(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === 20));
}

export function check_aborted(signal) {
  if (signal && signal.aborted) {
    throw create_abort_error();
  }
}

export function create_launcher_store({
  i18n,
  saved_initial_quality = get_saved_quality(),
  random_fn = Math.random,
} = {}) {
  let initial_quality = resolve_initial_quality({saved_quality: saved_initial_quality});
  let tips = i18n && typeof i18n.getTips === "function" ? i18n.getTips() : [];
  let tip_index = tips.length > 0 ? Math.floor(random_fn() * tips.length) : 0;

  return {
    saved_initial_quality,
    recommended_quality: "low",
    selected_quality: initial_quality,
    draft_quality: initial_quality,
    cached_qualities: {low: false, mid: false, high: false},
    loaded_data_quality: null,

    i18n,
    tip_index,

    active_desktop_layout: "arrows", // "wasd" | "arrows"
    active_mobile_steer: "arcade",   // "arcade" | "wheel" | "gyro"
    lobby_participants: [],
    preview_time_trial: null,
    preview_resolved: false,
    launch_context: null,
    popout_resume_hint: null,
    preconnect_promise: null,
    load_abort_controller: null,
    load_generation: 0,

    is_preparing: false,
    is_paused_for_quality: false,
    is_ready_to_launch: false,
    game_launched: false,
    discord_unavailable: false,
    discord_auth_retrying: false,
    discord_context_resolved: false,
    wasm_runtime_ready: false,
    early_boot_promise: null,
    manifest_promise: null,
    retry_action: null,

    tutorial_open: false,
    tutorial_step: 0,

    last_progress: {
      text: i18n ? i18n.t("statusEngine") : "Starting engine",
      percent: null,
      indeterminate: true,
      paused: false,
    },

    config: {},
  };
}

export function get_active_asset_target(store) {
  if (store.launch_context) {
    if (store.launch_context.time_trial && store.launch_context.time_trial.track) {
      return {target_track: store.launch_context.time_trial.track, load_all_tracks: false};
    }
    return {target_track: null, load_all_tracks: true};
  }
  if (store.preview_time_trial && store.preview_time_trial.track) {
    return {target_track: store.preview_time_trial.track, load_all_tracks: false};
  }
  return {target_track: null, load_all_tracks: true};
}

export function get_early_loading_label(store, global_scope = globalThis) {
  let pending_tt = store.discord_context_resolved
    ? (store.launch_context ? store.launch_context.time_trial : (global_scope.stkPendingTimeTrial || null))
    : store.preview_time_trial;
  let desc = describe_launch_mode(pending_tt);
  if (desc.watch_best) return store.i18n.t("statusWatchBest");
  if (desc.kind === "daily") return store.i18n.t("statusDaily");
  if (desc.kind === "timetrial") return store.i18n.t("statusTT");
  return store.i18n.t("statusEngine");
}

export function get_launch_button_label(store) {
  let pending_tt = store.launch_context ? store.launch_context.time_trial : null;
  let desc = describe_launch_mode(pending_tt);
  if (desc.watch_best) return store.i18n.t("launchWatchBest");
  if (desc.kind === "daily") return store.i18n.t("launchDaily");
  if (desc.kind === "timetrial") return store.i18n.t("launchTT");
  return store.i18n.t("launchLobby");
}
