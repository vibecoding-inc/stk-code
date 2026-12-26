// Emscripten runtime loader, 20s startup watchdog, WebGL context hooks,
// `main()` bootstrap, and `globalThis.stk*` bridge registration.

import { detect_mobile_touch } from "../discord-activity.js";
import { get_discord_username, provision_discord_profile } from "../discord-profile.js";
import { create_scoreboard_sharer, is_discord_share_available } from "../discord-share.js";
import {
  create_discord_avatar_cache,
  create_participant_avatar_sync,
} from "../discord-avatars.js";
import { create_time_trials_bridge } from "../time-trials.js";
import { create_achievements_bridge } from "../achievements.js";
import { create_perf_monitor } from "../perf-telemetry.js";
import { create_motion_sensor_bridge } from "../motion-sensors.js";
import { create_keyboard_layout_store } from "../keyboard-layout.js";
import { create_viewport_tracker } from "../viewport.js";

export function get_live_heap_u8(global_scope = globalThis) {
  if (typeof HEAPU8 !== "undefined") return HEAPU8;
  return global_scope.Module && global_scope.Module.HEAPU8;
}

export function set_websocket_url(url, global_scope = globalThis) {
  let mod = global_scope.Module;
  if (!mod) return;
  if (typeof mod.websocket === "undefined") mod.websocket = {};
  if (typeof SOCKFS !== "undefined" && typeof SOCKFS.websocketArgs !== "undefined") {
    SOCKFS.websocketArgs.url = url;
  }
  mod.websocket.url = url;
}

export function create_runtime_bridges({
  store,
  view,
  asset_cache,
  diagnostics,
  get_discord_boot = () => null,
  get_prepare_launch = () => null,
  pako_impl = null,
  global_scope = globalThis,
  document_obj = typeof document !== "undefined" ? document : null,
  window_obj = typeof window !== "undefined" ? window : null,
  fetch_impl = (...args) => fetch(...args),
  logger = console,
} = {}) {
  let emscripten_script_el = null;

  function get_module() {
    return global_scope.Module;
  }

  function get_fs() {
    return typeof FS !== "undefined" ? FS : null;
  }

  function provision_player_profile_if_ready() {
    let fs = get_fs();
    if (!store.wasm_runtime_ready || !fs) return;
    let discord_username = get_discord_username(global_scope.discordAuth);
    if (!discord_username) return;
    let profile = provision_discord_profile({
      fs,
      discord_auth: global_scope.discordAuth,
      env: typeof ENV !== "undefined" ? ENV : undefined,
    });
    diagnostics.log_lifecycle("discord_profile_provisioned", {
      applied: profile.applied,
      idbfs_skipped: true,
    });
  }

  function call_reconnect_cpp_str(fn_name, req_id, arg1, text) {
    try {
      let mod = get_module();
      let alloc = mod && mod._stk_reconnect_alloc;
      let free = mod && mod._stk_reconnect_free;
      let fn = mod && mod[fn_name];
      if (typeof fn !== "function") return;
      if (!text) {
        if (arg1 === undefined) fn(req_id, 0);
        else fn(req_id, arg1, 0);
        return;
      }
      if (typeof alloc !== "function" || typeof free !== "function") return;
      let bytes = new TextEncoder().encode(String(text));
      let ptr = alloc(bytes.length + 1);
      if (!ptr) return;
      try {
        // Re-read HEAPU8 *after* alloc() because ALLOW_MEMORY_GROWTH can
        // replace the underlying ArrayBuffer during allocation.
        let heap = get_live_heap_u8(global_scope);
        if (!heap) return;
        heap.set(bytes, ptr);
        heap[ptr + bytes.length] = 0;
        if (arg1 === undefined) fn(req_id, ptr);
        else fn(req_id, arg1, ptr);
      }
      finally {
        free(ptr);
      }
    }
    catch (err) {
      logger.warn("[lan-bridge] reconnect callback failed:", err);
    }
  }

  async function main() {
    global_scope.ready = true;
    store.wasm_runtime_ready = true;
    diagnostics.init_telemetry_collector();
    diagnostics.log_lifecycle("runtime_ready");

    let discord_boot = get_discord_boot();
    if (!store.early_boot_promise && discord_boot) {
      store.early_boot_promise = discord_boot.run_early_discord_boot();
    }
    if (store.early_boot_promise) {
      await store.early_boot_promise;
    }

    provision_player_profile_if_ready();
    if (store.config.ws_enabled) {
      set_websocket_url(store.config.ws_proxy, global_scope);
    }

    global_scope.stkReconnectLanBridge = (req_id) => {
      if (!global_scope.stkLanBridge || typeof global_scope.stkLanBridge.reconnect !== "function") {
        call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 0, "Discord multiplayer bridge is unavailable.");
        return;
      }
      diagnostics.log_lifecycle("lan_reconnect_start", {req_id});
      global_scope.stkLanBridge.reconnect({
        on_status: (st) => {
          call_reconnect_cpp_str("_stk_reconnect_on_status", req_id, undefined, st);
        },
      }).then(() => {
        diagnostics.log_lifecycle("lan_reconnect_ready", {req_id});
        call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 1, "");
      }).catch((err) => {
        let msg = err && err.message ? err.message : String(err);
        diagnostics.log_lifecycle("lan_reconnect_failed", {req_id, error: msg});
        let telemetry = diagnostics.get_telemetry();
        if (telemetry) telemetry.flush();
        call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 0, msg);
      });
    };

    global_scope.stkDiscordAvatars = create_discord_avatar_cache({
      fetch_impl,
      get_fs,
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
    });

    global_scope.stkDiscordParticipants = create_participant_avatar_sync({
      avatar_cache: global_scope.stkDiscordAvatars,
      fetch_impl,
      get_discord_sdk: () => global_scope.discordSdk || null,
      get_discord_auth: () => global_scope.discordAuth || null,
      get_session_token: () => global_scope.discordSessionToken || null,
      get_guild_member: () => global_scope.discordGuildMember || null,
      get_module,
      get_heap_u8: () => get_live_heap_u8(global_scope),
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
      on_participants: (participants) => {
        store.lobby_participants = Array.isArray(participants) ? participants : [];
        view.render_context_pill();
      },
    });
    global_scope.stkDiscordParticipants.start().catch((err) => {
      logger.warn("Discord participant avatar sync failed:", err);
    });

    global_scope.stkTimeTrials = create_time_trials_bridge({
      fetch_impl,
      get_session_token: () => global_scope.discordSessionToken || null,
      get_pending: () => global_scope.stkPendingTimeTrial || null,
      get_fs,
      get_module,
      get_heap_u8: () => get_live_heap_u8(global_scope),
      gzip_impl: (bytes) => pako_impl.gzip(bytes),
      ungzip_impl: (bytes) => pako_impl.ungzip(bytes),
      avatar_cache: global_scope.stkDiscordAvatars,
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
    });

    global_scope.stkAchievements = create_achievements_bridge({
      fetch_impl,
      get_session_token: () => global_scope.discordSessionToken || null,
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
    });

    let prepare_launch = get_prepare_launch();
    if (store.launch_context && !store.discord_unavailable && !store.is_paused_for_quality && prepare_launch) {
      prepare_launch.prepare_game();
    }
  }

  function attach_canvas_webgl_listeners(canvas) {
    if (!canvas) return;
    let mod = get_module();
    if (mod) {
      mod["canvas"] = canvas;
    }
    canvas.addEventListener("webglcontextcreationerror", (e) => {
      let message = "webglcontextcreationerror: " + e.statusMessage;
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) {
        telemetry.record({level: "error", source: "error", message});
        telemetry.flush();
      }
      logger.error(message);
    }, false);
    canvas.addEventListener("webglcontextlost", () => {
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) {
        telemetry.record({level: "error", source: "error", message: "webglcontextlost"});
        telemetry.flush();
      }
    }, false);
    canvas.addEventListener("webglcontextrestored", () => {
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) {
        telemetry.record({level: "info", source: "engine", message: "webglcontextrestored"});
      }
    }, false);
  }

  function register_early_bridges({pip_controller}) {
    global_scope.main = main;
    global_scope.sync_idbfs = asset_cache.sync_idbfs;
    global_scope.load_idbfs = asset_cache.load_idbfs;
    global_scope.stkIsMobileTouch = () =>
      detect_mobile_touch({
        search: window_obj && window_obj.location ? window_obj.location.search : "",
        global_scope,
        navigator_obj: global_scope.navigator,
      });

    global_scope.stkMotionSensors = create_motion_sensor_bridge({
      global_scope,
      is_mobile_touch: () => global_scope.stkIsMobileTouch(),
      logger,
      on_stats: (stats) => {
        let telemetry = diagnostics.get_telemetry();
        if (telemetry) {
          telemetry.record({
            level: "info",
            source: "console",
            message: `[sensor_stats] ${JSON.stringify(stats)}`,
          });
          telemetry.flush();
        }
      },
    });

    global_scope.stkKeyboardLayout = create_keyboard_layout_store({
      global_scope,
    });

    global_scope.stkViewport = create_viewport_tracker({
      global_scope,
    });

    global_scope.stkPipController = pip_controller;

    global_scope.stkPerfMonitor = create_perf_monitor({
      global_scope,
      get_telemetry: () => diagnostics.get_telemetry(),
      get_context: () =>
        global_scope.stkDiscordPresence && typeof global_scope.stkDiscordPresence.getSnapshot === "function"
          ? global_scope.stkDiscordPresence.getSnapshot()
          : null,
      get_canvas: () => (get_module() ? get_module()["canvas"] : null),
      get_heap_u8: () => get_live_heap_u8(global_scope),
      get_lan_stats: () =>
        global_scope.stkLanBridge && typeof global_scope.stkLanBridge.getStats === "function"
          ? global_scope.stkLanBridge.getStats()
          : null,
    });

    let scoreboard_sharer = create_scoreboard_sharer({
      get_canvas: () => (get_module() ? get_module()["canvas"] : null),
      global_scope,
      fetch_impl,
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
    });
    global_scope.stkShareScoreboard = () => scoreboard_sharer.capture_and_share();
    global_scope.stkIsDiscordShareAvailable = () => is_discord_share_available(global_scope);

    // Unified runtime namespace consumed by C++ WasmBridge (`src/utils/wasm_bridge.cpp`).
    // Dynamic getters reflect bridges initialized later during Discord boot / main().
    global_scope.stkRuntime = {
      storage: {
        syncIdbfs: () => asset_cache.sync_idbfs(),
        loadIdbfs: () => asset_cache.load_idbfs(),
      },
      get viewport() { return global_scope.stkViewport || null; },
      controls: {
        get motionSensors() { return global_scope.stkMotionSensors || null; },
        get keyboardLayout() { return global_scope.stkKeyboardLayout || null; },
      },
      discord: {
        get presence() { return global_scope.stkDiscordPresence || null; },
        get participants() { return global_scope.stkDiscordParticipants || null; },
        get avatars() { return global_scope.stkDiscordAvatars || null; },
        get invite() { return global_scope.stkDiscordInvite || null; },
        share: {
          isAvailable: () => is_discord_share_available(global_scope),
          captureAndShare: () => scoreboard_sharer.capture_and_share(),
        },
      },
      get transition() { return global_scope.stkRaceTransition || null; },
      lan: {
        get bridge() { return global_scope.stkLanBridge || null; },
        reconnect: (req_id) => {
          if (typeof global_scope.stkReconnectLanBridge === "function") {
            global_scope.stkReconnectLanBridge(req_id);
          }
          else {
            let mod = get_module();
            if (mod && typeof mod._stk_reconnect_on_done === "function") {
              mod._stk_reconnect_on_done(req_id, 0, 0);
            }
          }
        },
      },
      get timeTrials() { return global_scope.stkTimeTrials || null; },
      get achievements() { return global_scope.stkAchievements || null; },
      get perf() { return global_scope.stkPerfMonitor || null; },
      get telemetry() { return diagnostics.get_telemetry() || global_scope.telemetry || null; },
    };
  }

  function load_emscripten_runtime() {
    if (!document_obj) return;
    if (emscripten_script_el && emscripten_script_el.parentNode) {
      emscripten_script_el.parentNode.removeChild(emscripten_script_el);
    }
    let script = document_obj.createElement("script");
    script.src = "/game/supertuxkart.js";
    script.async = true;
    script.onload = () => {
      if (typeof global_scope.run === "function") {
        let real_run = global_scope.run;
        global_scope.run = (args) => {
          if (global_scope.ready) {
            real_run(args);
          }
          global_scope.ready = true;
        };
      }
    };
    script.onerror = () => {
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) {
        telemetry.record({
          level: "error",
          source: "error",
          message: "Failed to load /game/supertuxkart.js",
        });
        telemetry.flush();
      }
      view.show_error_banner(store.i18n.t("statusFailed"), {
        can_retry: true,
        on_retry: () => {
          view.set_loading_state({text: store.i18n.t("statusEngine"), indeterminate: true});
          load_emscripten_runtime();
        },
      });
    };
    emscripten_script_el = script;
    document_obj.head.appendChild(script);
  }

  function start_runtime_poll({watchdog_ms = 20_000, poll_ms = 100} = {}) {
    let runtime_ready_watchdog = setTimeout(() => {
      let telemetry = diagnostics.get_telemetry();
      if (!global_scope.ready && telemetry) {
        telemetry.record({
          level: "error",
          source: "error",
          message: "Emscripten runtime did not become ready within 20s (possible wasm-instantiate stall or abort).",
        });
        telemetry.flush();
      }
    }, watchdog_ms);

    let poll_runtime_interval = setInterval(() => {
      if (global_scope.ready) {
        clearTimeout(runtime_ready_watchdog);
        clearInterval(poll_runtime_interval);
        main().catch((err) => {
          logger.error("Fatal error during WASM bootstrap:", err);
          let telemetry = diagnostics.get_telemetry();
          if (telemetry) {
            telemetry.record({
              level: "error",
              source: "error",
              message: `main() failed: ${err && err.stack ? err.stack : String(err)}`,
            });
            telemetry.flush();
          }
          view.show_error_banner(
            `${store.i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
            {can_retry: true}
          );
        });
      }
    }, poll_ms);
  }

  return {
    provision_player_profile_if_ready,
    attach_canvas_webgl_listeners,
    register_early_bridges,
    main,
    load_emscripten_runtime,
    start_runtime_poll,
  };
}
