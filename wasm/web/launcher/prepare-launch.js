// Preparation (abortable asset load + ghost/server warmup), WASM launch,
// quality picker pause/resume, and first-time tutorial lifecycle.

import {
  mark_tutorial_seen,
  set_saved_quality,
} from "../launcher-state.js";
import {
  check_aborted,
  get_early_loading_label,
  get_launch_button_label,
  is_abort_error,
} from "./store.js";

export function create_prepare_launch_controller({
  store,
  view,
  asset_cache,
  diagnostics,
  global_scope = globalThis,
  window_obj = typeof window !== "undefined" ? window : null,
  wait_for_frame = () => new Promise((resolve) => requestAnimationFrame(resolve)),
  get_pip_controller = () => null,
  apply_cpp_pip_mode = () => {},
  run_wasm = (args) => global_scope.run(args),
  logger = console,
} = {}) {
  function get_viewport_label() {
    if (!window_obj) return "0x0";
    return `${window_obj.innerWidth}x${window_obj.innerHeight}`;
  }

  function is_mobile_ui() {
    return typeof global_scope.stkIsMobileTouch === "function"
      ? Boolean(global_scope.stkIsMobileTouch())
      : false;
  }

  function start_preconnect_if_needed() {
    if (
      !store.launch_context ||
      !store.launch_context.connect_to_lobby ||
      store.preconnect_promise ||
      !global_scope.stkLanBridge ||
      typeof global_scope.stkLanBridge.preconnect !== "function"
    ) {
      return;
    }
    store.preconnect_promise = global_scope.stkLanBridge.preconnect({
      on_status: (st) => {
        if (store.is_paused_for_quality || !store.wasm_runtime_ready || store.loaded_data_quality !== store.selected_quality) {
          return;
        }
        if (st === "ready") {
          view.set_loading_state({text: store.i18n.t("statusServer"), percent: 99, indeterminate: false});
        }
        else {
          view.set_loading_state({text: store.i18n.t("statusServer"), percent: 96, indeterminate: true});
        }
      },
    }).catch((err) => {
      store.preconnect_promise = null;
      throw err;
    });
  }

  async function prepare_game() {
    if (!store.wasm_runtime_ready || !store.launch_context || store.game_launched || store.discord_unavailable) {
      return;
    }

    let my_gen = ++store.load_generation;
    if (store.load_abort_controller) {
      try { store.load_abort_controller.abort(); } catch {}
    }
    let controller = new AbortController();
    store.load_abort_controller = controller;
    let signal = controller.signal;

    store.is_preparing = true;
    store.is_ready_to_launch = false;
    view.hide_error_banner();
    view.render_quality_chip();

    let quality = store.selected_quality;
    let telemetry = diagnostics.get_telemetry();
    if (telemetry) {
      telemetry.enrich({quality});
    }

    let {connect_to_lobby, time_trial} = store.launch_context;
    diagnostics.log_lifecycle("prepare_start", {
      quality,
      connect_to_lobby,
      time_trial_id: time_trial ? time_trial.challenge_id : null,
      viewport: get_viewport_label(),
    });

    // Warm the multiplayer Activity server in parallel with asset unpacking
    // (if early Discord boot did not already start it).
    start_preconnect_if_needed();

    try {
      // Time Trial & Daily launches only unpack core + the single target track;
      // Multiplayer Lobby launches keep all playable tracks ready for voting.
      let target_track = time_trial && typeof time_trial.track === "string" ? time_trial.track : null;
      let load_all_tracks = Boolean(connect_to_lobby || !target_track);
      await asset_cache.load_data(quality, {target_track, load_all_tracks, signal});
      check_aborted(signal);
      await wait_for_frame();
      check_aborted(signal);

      if (time_trial && global_scope.stkTimeTrials) {
        view.set_loading_state({
          text: time_trial.watch_best ? store.i18n.t("statusWatchBest") : store.i18n.t("statusGhosts"),
          percent: 96,
          indeterminate: true,
        });
        await global_scope.stkTimeTrials.fetchChallengeAndGhosts(time_trial.challenge_id);
        check_aborted(signal);
      }
      else if (connect_to_lobby && store.preconnect_promise) {
        view.set_loading_state({
          text: store.i18n.t("statusServer"),
          percent: 96,
          indeterminate: true,
        });
        await store.preconnect_promise;
        check_aborted(signal);
      }

      if (global_scope.stkDiscordParticipants &&
          typeof global_scope.stkDiscordParticipants.waitForInitialSync === "function") {
        await global_scope.stkDiscordParticipants.waitForInitialSync(1500);
      }
      check_aborted(signal);

      if (store.load_generation !== my_gen) return;

      store.is_preparing = false;
      store.is_ready_to_launch = true;
      view.set_loading_state({
        text: get_launch_button_label(store),
        percent: 100,
        indeterminate: false,
      });
      if (store.tutorial_open) view.render_tutorial_modal();
      diagnostics.log_lifecycle("prepare_ready", {
        quality,
        connect_to_lobby,
        time_trial_id: time_trial ? time_trial.challenge_id : null,
      });
      if (telemetry) telemetry.flush();
    }
    catch (err) {
      if (store.load_generation !== my_gen) return;
      store.is_preparing = false;
      if (is_abort_error(err)) {
        diagnostics.log_lifecycle("prepare_paused", {quality});
        return;
      }
      logger.error("Failed to prepare game:", err);
      if (telemetry) {
        telemetry.record({
          level: "error",
          source: "error",
          message: `prepare_game failed: ${err && err.stack ? err.stack : String(err)}`,
        });
        telemetry.flush();
      }
      view.set_loading_state({
        text: store.i18n.t("statusFailed"),
        percent: 0,
        indeterminate: false,
        paused: true,
      });
      view.show_error_banner(
        `${store.i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
        {can_retry: true}
      );
    }
  }

  async function launch_wasm() {
    if (!store.is_ready_to_launch || store.game_launched || !store.launch_context) return;

    // On iOS/WKWebView, DeviceOrientationEvent.requestPermission() must run
    // synchronously inside the user-gesture stack (before the first await),
    // and only when the user actually selected gyroscope steering.
    diagnostics.maybe_probe_motion_sensors_on_gesture();

    store.game_launched = true;
    store.tutorial_open = false;
    store.is_paused_for_quality = false;
    view.hide_modals();
    view.render_quality_chip();
    view.set_start_button_disabled(true);

    let {connect_to_lobby, time_trial} = store.launch_context;
    let telemetry = diagnostics.get_telemetry();
    view.set_loading_state({
      text: store.i18n.t("statusLaunching"),
      percent: 100,
      indeterminate: false,
    });
    diagnostics.log_lifecycle("start_clicked", {
      quality: store.selected_quality,
      connect_to_lobby,
      time_trial_id: time_trial ? time_trial.challenge_id : null,
      desktop_layout: store.active_desktop_layout,
      mobile_steering: store.active_mobile_steer,
      viewport: get_viewport_label(),
    });

    try {
      await wait_for_frame();
      let launch_args = connect_to_lobby ? ["--connect-now=10.0.0.1:2759"] : [];
      diagnostics.log_lifecycle("engine_launch", {
        quality: store.selected_quality,
        connect_to_lobby,
        mobile_touch: is_mobile_ui(),
        viewport: get_viewport_label(),
      });
      if (telemetry) telemetry.flush();

      let pip_controller = get_pip_controller();
      if (global_scope.stkPerfMonitor && typeof global_scope.stkPerfMonitor.start === "function") {
        global_scope.stkPerfMonitor.start();
        if (pip_controller && pip_controller.getState().in_pip &&
            typeof global_scope.stkPerfMonitor.setPipActive === "function") {
          global_scope.stkPerfMonitor.setPipActive(true);
        }
      }
      run_wasm(launch_args);
      view.render_pip_overlay();
      if (pip_controller && pip_controller.getState().should_pause) {
        apply_cpp_pip_mode(true);
      }
      view.fade_out_launcher();
      Promise.resolve(asset_cache.sync_idbfs()).catch((err) => {
        logger.warn("IDBFS sync failed:", err);
        diagnostics.log_lifecycle("idbfs_sync_failed", {
          message: err && err.message ? err.message : String(err),
        });
      });
      logger.warn("Warning: Opening devtools may harm the game's performance.");
    }
    catch (err) {
      store.game_launched = false;
      logger.error("Failed to launch game:", err);
      if (telemetry) {
        telemetry.record({
          level: "error",
          source: "error",
          message: `launch_wasm failed: ${err && err.stack ? err.stack : String(err)}`,
        });
        telemetry.flush();
      }
      view.set_start_button_disabled(false);
      view.render_quality_chip();
      view.show_error_banner(
        `${store.i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
        {can_retry: true}
      );
    }
  }

  async function open_quality_picker() {
    if (store.game_launched || store.discord_unavailable) return;
    store.is_paused_for_quality = true;
    store.draft_quality = store.selected_quality;

    if (store.is_preparing && store.load_abort_controller) {
      try { store.load_abort_controller.abort(); } catch {}
      store.is_preparing = false;
    }

    if (!store.is_ready_to_launch) {
      view.set_loading_state({
        text: store.i18n.t("statusPaused"),
        percent: store.last_progress.percent,
        indeterminate: false,
        paused: true,
      });
    }
    view.render_quality_chip();
    await asset_cache.refresh_cached_qualities();
    view.render_quality_modal();
  }

  function close_quality_picker({apply = false} = {}) {
    if (!store.is_paused_for_quality) return;
    let changed = apply && store.draft_quality !== store.selected_quality;
    if (apply) {
      store.selected_quality = store.draft_quality;
      set_saved_quality(store.selected_quality);
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) telemetry.enrich({quality: store.selected_quality});
      diagnostics.log_lifecycle("quality_changed", {quality: store.selected_quality});
    }

    store.is_paused_for_quality = false;
    view.render_quality_chip();
    view.render_quality_modal();

    if (!store.wasm_runtime_ready) {
      view.set_loading_state({
        text: get_early_loading_label(store, global_scope),
        indeterminate: true,
        paused: false,
      });
      return;
    }

    if (changed) {
      store.is_ready_to_launch = false;
      view.update_progress_ui();
      prepare_game();
    }
    else if (!store.is_ready_to_launch && store.launch_context) {
      prepare_game();
    }
  }

  function open_tutorial(step = 0) {
    store.tutorial_step = step;
    store.tutorial_open = true;
    view.render_tutorial_modal();
  }

  function close_tutorial({launch_if_ready = false} = {}) {
    store.tutorial_open = false;
    mark_tutorial_seen();
    view.render_tutorial_modal();
    if (launch_if_ready && store.is_ready_to_launch && !store.game_launched) {
      launch_wasm();
    }
  }

  return {
    start_preconnect_if_needed,
    prepare_game,
    launch_wasm,
    open_quality_picker,
    close_quality_picker,
    open_tutorial,
    close_tutorial,
  };
}
