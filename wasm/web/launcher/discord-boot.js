// Early Discord Activity boot sequence: /api/launch-preview, /config.json,
// OAuth2 token exchange + retry recovery, early lobby participants, and
// Time Trial / Daily pop-out resume finalization.

import {
  can_open_invite_dialog,
  init_discord_activity,
  open_discord_invite_dialog,
} from "../discord-activity.js";
import { create_discord_presence } from "../discord-presence.js";
import { create_lan_bridge, resolve_ws_url } from "../lan-bridge.js";
import {
  build_discord_avatar_url,
  resolve_discord_cdn_base,
} from "../discord-avatars.js";
import { has_seen_tutorial } from "../launcher-state.js";
import { get_early_loading_label } from "./store.js";

export function create_discord_boot_controller({
  store,
  view,
  asset_cache,
  popout_tracker,
  diagnostics,
  prepare_launch,
  create_discord_sdk,
  get_pip_controller = () => null,
  get_live_heap_u8 = () => null,
  provision_player_profile_if_ready = () => {},
  global_scope = globalThis,
  window_obj = typeof window !== "undefined" ? window : null,
  fetch_impl = (...args) => fetch(...args),
  logger = console,
} = {}) {
  function get_search() {
    return window_obj && window_obj.location ? window_obj.location.search : "";
  }

  function set_config(next_config) {
    store.config = next_config;
    global_scope.config = next_config;
  }

  async function load_config() {
    let response = await fetch_impl("/config.json");
    set_config(await response.json());
  }

  async function init_discord(on_token_result = null) {
    await init_discord_activity({
      config: store.config,
      search: get_search(),
      create_discord_sdk,
      fetch_impl,
      logger,
      global_scope,
      on_token_result,
      on_sdk_ready: () => {
        let pip_controller = get_pip_controller();
        if (pip_controller) {
          pip_controller.attach().catch((err) => {
            logger.warn("PIP controller attach failed:", err);
          });
        }
      },
      on_error: (status) => {
        diagnostics.log_lifecycle("discord_auth_failed", {
          reason: status && status.reason ? status.reason : "unknown",
          stage: status && status.stage ? status.stage : "unknown",
          code: status && status.code !== undefined ? status.code : null,
          retryable: Boolean(status && status.retryable),
          message: status && status.message ? status.message : null,
        });
        let telemetry = diagnostics.get_telemetry();
        if (telemetry) telemetry.flush();
      },
      resume_challenge_id: store.popout_resume_hint ? store.popout_resume_hint.challenge_id : null,
    });
  }

  async function preview_lobby_participants_early() {
    try {
      let sdk = global_scope.discordSdk;
      if (!sdk || !sdk.commands || typeof sdk.commands.getInstanceConnectedParticipants !== "function") {
        return;
      }
      let res = await sdk.commands.getInstanceConnectedParticipants();
      if (!res || !Array.isArray(res.participants) || res.participants.length === 0) {
        return;
      }
      if (store.lobby_participants.length > 0) return;
      let cdn_base = resolve_discord_cdn_base();
      store.lobby_participants = res.participants
        .filter((u) => u && u.id)
        .map((u) => {
          let user_id = String(u.id);
          let display_name = u.nickname || u.global_name || u.username || "Player";
          return {
            user_id,
            username: u.username || "Player",
            display_name,
            avatar_url: build_discord_avatar_url({
              user_id,
              avatar: u.avatar ? String(u.avatar) : null,
              cdn_base,
              size: 64,
            }),
          };
        });
      view.render_context_pill();
    }
    catch (err) {
      logger.warn("Early lobby participant preview failed:", err);
    }
  }

  async function fetch_launch_preview_early() {
    try {
      let params = new URLSearchParams(get_search() || "");
      if (!params.has("frame_id")) return;
      let channel_id = params.get("channel_id") || "";
      let instance_id = params.get("instance_id") || "";
      if (!channel_id) return;

      let q = new URLSearchParams({channel_id});
      if (instance_id) q.set("instance_id", instance_id);
      let resp = await fetch_impl(`/api/launch-preview?${q.toString()}`, {cache: "no-store"});
      if (!resp.ok) {
        logger.warn(`Early launch preview returned HTTP ${resp.status}.`);
        return;
      }
      let data = await resp.json();
      if (store.discord_context_resolved) return;

      let preview = (data && data.pending_time_trial) || null;
      if (!preview && store.popout_resume_hint && store.popout_resume_hint.preview) {
        preview = store.popout_resume_hint.preview;
      }
      store.preview_time_trial = preview;
      store.preview_resolved = true;
      view.render_context_pill();
      if (!store.wasm_runtime_ready && !store.is_paused_for_quality) {
        view.set_loading_state({text: get_early_loading_label(store, global_scope), indeterminate: true});
      }
      if (store.preview_time_trial && store.manifest_promise && typeof store.manifest_promise.then === "function") {
        store.manifest_promise
          .then((manifest) => view.apply_track_backdrop(store.preview_time_trial, manifest))
          .catch(() => {});
      }
      diagnostics.log_lifecycle("launch_preview_resolved", {
        has_pending_tt: Boolean(store.preview_time_trial),
        is_daily: Boolean(store.preview_time_trial && store.preview_time_trial.is_daily),
      });
    }
    catch (err) {
      logger.warn("Early launch preview failed:", err);
      diagnostics.log_lifecycle("launch_preview_failed", {
        message: err && err.message ? err.message : String(err),
      });
    }
  }

  function handle_early_token_result(token_result) {
    // Update the UI immediately as soon as /api/token returns, before waiting
    // on discordSdk.commands.authenticate().
    if (token_result && token_result.pending_time_trial) {
      popout_tracker.start(token_result.pending_time_trial);
      store.preview_time_trial = token_result.pending_time_trial;
      store.preview_resolved = true;
      view.render_context_pill();
      if (!store.wasm_runtime_ready && !store.is_paused_for_quality) {
        view.set_loading_state({text: get_early_loading_label(store, global_scope), indeterminate: true});
      }
      if (store.manifest_promise && typeof store.manifest_promise.then === "function") {
        store.manifest_promise
          .then((manifest) => view.apply_track_backdrop(token_result.pending_time_trial, manifest))
          .catch(() => {});
      }
    }
  }

  function finalize_discord_boot({is_retry = false} = {}) {
    store.discord_context_resolved = true;

    if (global_scope.stkViewport && typeof global_scope.stkViewport.markDirty === "function") {
      global_scope.stkViewport.markDirty();
    }

    // Re-sync authoritative Discord platform & user locale immediately.
    view.sync_saved_control_prefs();
    view.update_locale_from_environment();

    let auth_status = global_scope.discordAuthStatus || null;
    let telemetry = diagnostics.get_telemetry();
    try {
      let auth = global_scope.discordAuth;
      if (telemetry && auth && auth.user && auth.user.id) {
        telemetry.enrich({discord_user_id: String(auth.user.id)});
      }
      diagnostics.log_lifecycle("discord_init_done", {
        authenticated: Boolean(auth && auth.user),
        auth_reason: auth_status ? auth_status.reason : null,
        is_retry,
        locale: store.i18n.locale,
        early_boot: !is_retry,
        wasm_ready: store.wasm_runtime_ready,
        hardware_acceleration:
          typeof global_scope.discordHardwareAccelerationEnabled === "boolean"
            ? global_scope.discordHardwareAccelerationEnabled
            : null,
      });
    }
    catch {}

    global_scope.stkDiscordPresence.update({phase: "loading"}, {force: true});

    global_scope.stkDiscordInvite = {
      isAvailable: () => can_open_invite_dialog(global_scope),
      open: async () => {
        let ok = await open_discord_invite_dialog({
          global_scope,
          logger,
        });
        diagnostics.log_lifecycle("discord_invite_dialog", {opened: ok});
        return ok;
      },
    };

    global_scope.stkLanBridge = create_lan_bridge({
      get_url: () => resolve_ws_url(store.config.lan_gateway_url || "/api/lan", global_scope.location),
      get_credentials: () => {
        let token = global_scope.discordAccessToken;
        let instance_id = global_scope.discordSdk && global_scope.discordSdk.instanceId;
        if (!token || !instance_id) return null;
        return {access_token: token, instance_id};
      },
      get_heap_u8: get_live_heap_u8,
      logger,
    });

    let pending_tt = global_scope.stkPendingTimeTrial || null;
    let can_auto_join_lobby = Boolean(
      !pending_tt &&
      global_scope.stkLanBridge &&
      typeof global_scope.stkLanBridge.isAvailable === "function" &&
      global_scope.stkLanBridge.isAvailable()
    );

    if (pending_tt) {
      store.discord_unavailable = false;
      view.hide_error_banner();
      popout_tracker.start(pending_tt);
      let resume_source = global_scope.stkTimeTrialResumeSource || null;
      if (resume_source) {
        let current_instance_id = popout_tracker.get_instance_id();
        diagnostics.log_lifecycle("time_trial_popout_resumed", {
          resume_source,
          challenge_id: pending_tt.challenge_id || null,
          track: pending_tt.track || null,
          watch_best: Boolean(pending_tt.watch_best),
          had_local_hint: Boolean(store.popout_resume_hint),
          same_instance_as_hint:
            store.popout_resume_hint && store.popout_resume_hint.instance_id && current_instance_id
              ? store.popout_resume_hint.instance_id === current_instance_id
              : null,
          hint_age_ms: store.popout_resume_hint ? store.popout_resume_hint.age_ms : null,
          hint_had_unload: store.popout_resume_hint ? store.popout_resume_hint.had_unload : null,
        });
      }
      store.launch_context = {connect_to_lobby: false, time_trial: pending_tt};
      view.render_context_pill();
      view.render_quality_chip();
      view.update_progress_ui();
      if (!store.wasm_runtime_ready && !store.is_paused_for_quality) {
        view.set_loading_state({text: get_early_loading_label(store, global_scope), indeterminate: true});
      }
      if (store.manifest_promise && typeof store.manifest_promise.then === "function") {
        store.manifest_promise
          .then((manifest) => view.apply_track_backdrop(pending_tt, manifest))
          .catch(() => {});
      }
      if (!has_seen_tutorial()) {
        prepare_launch.open_tutorial(0);
      }
      if (is_retry && store.wasm_runtime_ready) {
        provision_player_profile_if_ready();
        if (global_scope.stkDiscordParticipants && typeof global_scope.stkDiscordParticipants.start === "function") {
          global_scope.stkDiscordParticipants.start().catch((err) => {
            logger.warn("Discord participant avatar sync failed:", err);
          });
        }
        if (!store.is_paused_for_quality) {
          prepare_launch.prepare_game();
        }
      }
    }
    else if (can_auto_join_lobby) {
      store.discord_unavailable = false;
      view.hide_error_banner();
      popout_tracker.stop({clear_storage: true});
      store.launch_context = {connect_to_lobby: true, time_trial: null};
      view.render_context_pill();
      view.render_quality_chip();
      view.update_progress_ui();
      if (!store.wasm_runtime_ready && !store.is_paused_for_quality) {
        view.set_loading_state({text: get_early_loading_label(store, global_scope), indeterminate: true});
      }
      preview_lobby_participants_early();
      // Start warming the Activity game server while WASM is still compiling.
      prepare_launch.start_preconnect_if_needed();
      if (!has_seen_tutorial()) {
        prepare_launch.open_tutorial(0);
      }
      if (is_retry && store.wasm_runtime_ready) {
        provision_player_profile_if_ready();
        if (global_scope.stkDiscordParticipants && typeof global_scope.stkDiscordParticipants.start === "function") {
          global_scope.stkDiscordParticipants.start().catch((err) => {
            logger.warn("Discord participant avatar sync failed:", err);
          });
        }
        if (!store.is_paused_for_quality) {
          prepare_launch.prepare_game();
        }
      }
    }
    else {
      store.discord_unavailable = true;
      view.render_context_pill();
      view.render_quality_chip();
      view.update_progress_ui();

      let has_frame_id = new URLSearchParams(get_search()).has("frame_id");
      let reason = auth_status && auth_status.reason
        ? auth_status.reason
        : (has_frame_id ? "authorize_failed" : "not_in_discord");
      let retryable = Boolean(has_frame_id && (!auth_status || auth_status.retryable !== false));

      if (reason === "oauth_declined") {
        view.show_error_banner(store.i18n.t("discordAuthDeclinedBody"), {
          can_retry: true,
          retry_label: store.i18n.t("discordAuthRetry"),
          on_retry: retry_discord_auth,
        });
      }
      else if (retryable) {
        view.show_error_banner(store.i18n.t("discordAuthFailedBody"), {
          can_retry: true,
          retry_label: store.i18n.t("discordAuthRetry"),
          on_retry: retry_discord_auth,
        });
      }
      else {
        view.show_error_banner(store.i18n.t("discordUnavailableBody"), {can_retry: false});
      }

      diagnostics.log_lifecycle("discord_unavailable", {
        reason,
        stage: auth_status ? auth_status.stage : null,
        code: auth_status ? auth_status.code : null,
        retryable,
        is_retry,
        has_frame_id,
        has_auth: Boolean(global_scope.discordAuth && global_scope.discordAuth.user),
        has_token: Boolean(global_scope.discordAccessToken),
        has_instance_id: Boolean(global_scope.discordSdk && global_scope.discordSdk.instanceId),
      });
    }

    if (telemetry) telemetry.flush();
  }

  async function retry_discord_auth() {
    if (store.discord_auth_retrying || store.game_launched) return;
    store.discord_auth_retrying = true;
    store.discord_unavailable = false;
    view.hide_error_banner();
    view.render_quality_chip();
    view.set_loading_state({text: store.i18n.t("statusConnecting"), indeterminate: true});
    diagnostics.log_lifecycle("discord_auth_retry");

    let telemetry = diagnostics.get_telemetry();
    try {
      if (!store.config.discord_client_id) {
        try {
          await load_config();
          diagnostics.log_lifecycle("config_loaded", {ws_enabled: Boolean(store.config.ws_enabled), is_retry: true});
        }
        catch (err) {
          logger.error("Failed to reload /config.json:", err);
          diagnostics.log_lifecycle("config_load_failed", {
            is_retry: true,
            message: err && err.message ? err.message : String(err),
          });
        }
      }

      await init_discord(handle_early_token_result);
      finalize_discord_boot({is_retry: true});
    }
    catch (err) {
      logger.error("Unexpected error while retrying Discord auth:", err);
      diagnostics.log_lifecycle("discord_auth_retry_error", {
        message: err && err.message ? err.message : String(err),
      });
      store.discord_unavailable = true;
      view.render_quality_chip();
      view.update_progress_ui();
      view.show_error_banner(store.i18n.t("discordAuthFailedBody"), {
        can_retry: true,
        retry_label: store.i18n.t("discordAuthRetry"),
        on_retry: retry_discord_auth,
      });
      if (telemetry) telemetry.flush();
    }
    finally {
      store.discord_auth_retrying = false;
    }
  }

  async function run_early_discord_boot() {
    view.set_loading_state({text: store.i18n.t("statusConnecting"), indeterminate: true});

    global_scope.stkDiscordPresence = create_discord_presence({
      get_discord_sdk: () => global_scope.discordSdk || null,
      get_discord_auth: () => global_scope.discordAuth || null,
      get_public_origin: () => global_scope.stkPublicOrigin || null,
      fetch_impl,
      logger,
      on_lifecycle: (event_name, details) => diagnostics.log_lifecycle(event_name, details),
      on_snapshot: (snapshot) => {
        if (global_scope.stkPerfMonitor && typeof global_scope.stkPerfMonitor.onContextChange === "function") {
          global_scope.stkPerfMonitor.onContextChange(snapshot);
        }
      },
    });

    // Fire manifest, launch preview, asset index, data version, and config all at t = 0ms.
    store.manifest_promise = global_scope.stkDiscordPresence.loadManifest();
    fetch_launch_preview_early();
    asset_cache.prefetch_asset_manifest(store.selected_quality);
    let version_promise = asset_cache.get_data_version().catch(() => 1);

    try {
      await load_config();
      diagnostics.log_lifecycle("config_loaded", {ws_enabled: Boolean(store.config.ws_enabled)});
    }
    catch (err) {
      logger.error("Failed to load /config.json:", err);
      diagnostics.log_lifecycle("config_load_failed", {
        message: err && err.message ? err.message : String(err),
      });
      let telemetry = diagnostics.get_telemetry();
      if (telemetry) telemetry.flush();
    }

    version_promise.then((version) => {
      try {
        let telemetry = diagnostics.get_telemetry();
        if (telemetry) {
          telemetry.enrich({
            build_version: String(version),
            quality: store.selected_quality,
          });
        }
      }
      catch {}
    });

    await init_discord(handle_early_token_result);
    finalize_discord_boot({is_retry: false});
  }

  return {
    load_config,
    fetch_launch_preview_early,
    preview_lobby_participants_early,
    handle_early_token_result,
    finalize_discord_boot,
    retry_discord_auth,
    run_early_discord_boot,
  };
}
