import pako from "/vendor/pako.esm.js";
import { DiscordSDK } from "/vendor/discord-embedded-app-sdk.esm.js";
import { unpack_gzip_tar_to_fs } from "/asset-unpacker.js";
import {
  fetch_asset_manifest,
  resolve_asset_plan,
  estimate_quality_size_mb,
  check_plan_cached,
  load_split_assets,
} from "/asset-loader.js";
import {
  init_discord_activity,
  create_pip_controller,
  detect_mobile_touch,
  can_open_invite_dialog,
  open_discord_invite_dialog,
} from "/discord-activity.js";
import { get_discord_username, provision_discord_profile } from "/discord-profile.js";
import { create_scoreboard_sharer, is_discord_share_available } from "/discord-share.js";
import { create_discord_presence } from "/discord-presence.js";
import { create_lan_bridge, resolve_ws_url } from "/lan-bridge.js";
import {
  build_discord_avatar_url,
  create_discord_avatar_cache,
  create_participant_avatar_sync,
  resolve_discord_cdn_base,
} from "/discord-avatars.js";
import { create_time_trials_bridge } from "/time-trials.js";
import { create_achievements_bridge } from "/achievements.js";
import {
  init_telemetry,
  collect_environment_diagnostics,
  probe_motion_sensors,
  recommend_quality,
} from "/telemetry.js";
import { create_perf_monitor } from "/perf-telemetry.js";
import { create_motion_sensor_bridge } from "/motion-sensors.js";
import {
  create_keyboard_layout_store,
  KEYBOARD_LAYOUT_DEFAULT,
  KEYBOARD_LAYOUT_WASD,
} from "/keyboard-layout.js";
import { create_viewport_tracker } from "/viewport.js";
import {
  create_translator,
  resolve_launcher_locale,
} from "/launcher-i18n.js";
import {
  DEFAULT_BACKDROP_URL,
  VALID_QUALITIES,
  clear_time_trial_popout_hint,
  consume_time_trial_popout_hint,
  describe_launch_mode,
  get_saved_quality,
  has_seen_tutorial,
  mark_tutorial_seen,
  needs_ios_motion_permission,
  resolve_initial_quality,
  resolve_track_backdrop_url,
  save_time_trial_popout_hint,
  set_saved_quality,
} from "/launcher-state.js";

let db = null;
let db_name = "stk_db";
let store_name = "stk_store";
let idbfs_mount = null;
// Fallback asset-cache version, only used if /game/data_version.txt is missing
// (e.g. an old deploy). Normally the version is fetched at runtime from that
// file, which the asset packer regenerates whenever the bundles change, so the
// browser's IndexedDB cache is invalidated automatically.
let data_version = 1;
let data_version_promise = null;
let asset_manifest_cache = {};
let loaded_assets_state = null;
let overlays_applied_quality = null;

// DOM references
let info_container = document.getElementById("info_container");
let stk_backdrop = document.getElementById("stk_backdrop");
let race_transition = document.getElementById("race_transition");
let race_transition_backdrop = document.getElementById("race_transition_backdrop");
let pip_overlay = document.getElementById("pip_overlay");
let pip_backdrop = document.getElementById("pip_backdrop");
let pip_status_text = document.getElementById("pip_status_text");
let context_pill = document.getElementById("context_pill");
let context_tag = document.getElementById("context_tag");
let context_avatars = document.getElementById("context_avatars");
let context_title = document.getElementById("context_title");
let context_sub = document.getElementById("context_sub");
let quality_chip = document.getElementById("quality_chip");
let quality_chip_label = document.getElementById("quality_chip_label");
let quality_chip_value = document.getElementById("quality_chip_value");
let quality_chip_action = document.getElementById("quality_chip_action");
let help_btn = document.getElementById("help_btn");
let controls_heading = document.getElementById("controls_heading");
let saved_toast = document.getElementById("saved_toast");
let control_switcher_mount = document.getElementById("control_switcher_mount");
let controls_body = document.getElementById("controls_body");
let tip_strip = document.getElementById("tip_strip");
let tip_badge = document.getElementById("tip_badge");
let tip_text = document.getElementById("tip_text");
let tip_next_cue = document.getElementById("tip_next_cue");
let progress_block = document.getElementById("progress_block");
let status_text = document.getElementById("status_text");
let progress_percent = document.getElementById("progress_percent");
let progress_fill = document.getElementById("progress_fill");
let launch_block = document.getElementById("launch_block");
let start_button = document.getElementById("start_button");
let start_button_text = document.getElementById("start_button_text");
let error_block = document.getElementById("error_block");
let error_text = document.getElementById("error_text");
let retry_button = document.getElementById("retry_button");
let retry_button_text = document.getElementById("retry_button_text");
let credit_stk = document.getElementById("credit_stk");
let credit_wasm = document.getElementById("credit_wasm");
let credit_activity = document.getElementById("credit_activity");

// Quality picker modal elements
let quality_modal = document.getElementById("quality_modal");
let quality_modal_title = document.getElementById("quality_modal_title");
let quality_modal_badge = document.getElementById("quality_modal_badge");
let quality_modal_hint = document.getElementById("quality_modal_hint");
let quality_option_list = document.getElementById("quality_option_list");
let quality_resume_btn = document.getElementById("quality_resume_btn");
let quality_resume_text = document.getElementById("quality_resume_text");
let quality_apply_btn = document.getElementById("quality_apply_btn");
let quality_apply_text = document.getElementById("quality_apply_text");

// Tutorial modal elements
let tutorial_modal = document.getElementById("tutorial_modal");
let tutorial_modal_title = document.getElementById("tutorial_modal_title");
let tutorial_dots = document.getElementById("tutorial_dots");
let tutorial_body = document.getElementById("tutorial_body");
let tutorial_progress_label = document.getElementById("tutorial_progress_label");
let tutorial_progress_fill = document.getElementById("tutorial_progress_fill");
let tutorial_progress_pct = document.getElementById("tutorial_progress_pct");
let tutorial_skip_btn = document.getElementById("tutorial_skip_btn");
let tutorial_skip_text = document.getElementById("tutorial_skip_text");
let tutorial_back_btn = document.getElementById("tutorial_back_btn");
let tutorial_back_text = document.getElementById("tutorial_back_text");
let tutorial_next_btn = document.getElementById("tutorial_next_btn");
let tutorial_next_text = document.getElementById("tutorial_next_text");

// Runtime & UI state
let saved_initial_quality = get_saved_quality();
let recommended_quality = "low";
let selected_quality = resolve_initial_quality({saved_quality: saved_initial_quality});
let draft_quality = selected_quality;
let cached_qualities = {low: false, mid: false, high: false};
let loaded_data_quality = null;

let i18n = create_translator(resolve_launcher_locale());
let tip_index = Math.floor(Math.random() * i18n.getTips().length);
let saved_toast_timer = null;

let active_desktop_layout = "arrows"; // "wasd" | "arrows"
let active_mobile_steer = "arcade";   // "arcade" | "wheel" | "gyro"
let lobby_participants = [];
let preview_time_trial = null; // early read-only preview from /api/launch-preview
let preview_resolved = false;
let launch_context = null; // authoritative {connect_to_lobby, time_trial} after /api/token
let popout_resume_hint = null;
let active_time_trial_popout = null;
let popout_heartbeat_timer = null;
let preconnect_promise = null;
let load_abort_controller = null;
let load_generation = 0;

let is_preparing = false;
let is_paused_for_quality = false;
let is_ready_to_launch = false;
let game_launched = false;
let discord_unavailable = false;
let discord_auth_retrying = false;
let discord_context_resolved = false;
let wasm_runtime_ready = false;
let early_boot_promise = null;
let manifest_promise = null;
let retry_action = null;
let emscripten_script_el = null;
let pip_controller = null;

let tutorial_open = false;
let tutorial_step = 0;

let last_progress = {
  text: i18n.t("statusEngine"),
  percent: null,
  indeterminate: true,
  paused: false,
};

let syncing_fs = false;
let config = {};
let create_discord_sdk = (client_id) => new DiscordSDK(client_id);

// Telemetry collector handle. Initialized early so engine output, console logs,
// and uncaught errors are captured from the start.
let telemetry = null;

function is_mobile_ui() {
  return typeof globalThis.stkIsMobileTouch === "function"
    ? Boolean(globalThis.stkIsMobileTouch())
    : false;
}

function escape_html(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function get_quality_display_name(q) {
  if (q === "high") return i18n.t("qualityHigh");
  if (q === "mid") return i18n.t("qualityMid");
  return i18n.t("qualityLow");
}

function get_desktop_keys() {
  if (active_desktop_layout === "wasd") {
    return {
      move: ["W", "A", "S", "D"],
      item: i18n.t("keySpace"),
      drift: i18n.t("keyShift"),
      nitro: "Q",
      look: "E",
      rescue: i18n.t("keyBksp"),
      pause: i18n.t("keyEsc"),
    };
  }
  return {
    move: ["↑", "←", "↓", "→"],
    item: i18n.t("keySpace"),
    drift: "V",
    nitro: "N",
    look: "B",
    rescue: i18n.t("keyBksp"),
    pause: i18n.t("keyEsc"),
  };
}

function sync_saved_control_prefs() {
  try {
    if (globalThis.stkKeyboardLayout && typeof globalThis.stkKeyboardLayout.getSavedLayout === "function") {
      let saved_kbd = globalThis.stkKeyboardLayout.getSavedLayout();
      if (saved_kbd === KEYBOARD_LAYOUT_WASD) {
        active_desktop_layout = "wasd";
      }
      else if (saved_kbd === KEYBOARD_LAYOUT_DEFAULT) {
        active_desktop_layout = "arrows";
      }
    }
  }
  catch {}

  try {
    if (globalThis.stkMotionSensors && typeof globalThis.stkMotionSensors.getSavedControlMode === "function") {
      let saved_mode = globalThis.stkMotionSensors.getSavedControlMode();
      if (saved_mode === 3) {
        active_mobile_steer = "gyro";
      }
      else if (saved_mode === 1) {
        active_mobile_steer = "wheel";
      }
      else {
        active_mobile_steer = "arcade";
      }
    }
  }
  catch {}
}

function flash_saved_toast() {
  if (!saved_toast) return;
  saved_toast.textContent = i18n.t("saved");
  saved_toast.classList.add("is-shown");
  if (saved_toast_timer) clearTimeout(saved_toast_timer);
  saved_toast_timer = setTimeout(() => {
    saved_toast.classList.remove("is-shown");
  }, 1400);
}

function render_control_switcher_html() {
  if (is_mobile_ui()) {
    let arcade_active = active_mobile_steer === "arcade";
    let wheel_active = active_mobile_steer === "wheel";
    let gyro_active = active_mobile_steer === "gyro";
    return `
      <span class="switch-prompt">${escape_html(i18n.t("steeringMode"))}</span>
      <div class="stk-mode-switch" role="radiogroup" aria-label="${escape_html(i18n.t("steeringMode"))}">
        <button type="button" class="stk-mode-opt ${arcade_active ? "is-active" : ""}" data-set-steer="arcade" aria-pressed="${arcade_active}">
          <img src="/ui/gamepad.png" alt="">
          <span>${escape_html(i18n.t("arcade"))}</span>
        </button>
        <button type="button" class="stk-mode-opt ${wheel_active ? "is-active" : ""}" data-set-steer="wheel" aria-pressed="${wheel_active}">
          <img src="/ui/steering_wheel.png" alt="">
          <span>${escape_html(i18n.t("wheel"))}</span>
        </button>
        <button type="button" class="stk-mode-opt ${gyro_active ? "is-active" : ""}" data-set-steer="gyro" aria-pressed="${gyro_active}">
          <img src="/ui/gyroscope_icon.png" alt="">
          <span>${escape_html(i18n.t("gyro"))}</span>
        </button>
      </div>
    `;
  }

  let wasd_active = active_desktop_layout === "wasd";
  return `
    <span class="switch-prompt">${escape_html(i18n.t("chooseLayout"))}</span>
    <div class="stk-mode-switch" role="radiogroup" aria-label="${escape_html(i18n.t("chooseLayout"))}">
      <button type="button" class="stk-mode-opt ${wasd_active ? "is-active" : ""}" data-set-kbd="wasd" aria-pressed="${wasd_active}">
        <span>${escape_html(i18n.t("wasd"))}</span>
      </button>
      <button type="button" class="stk-mode-opt ${!wasd_active ? "is-active" : ""}" data-set-kbd="arrows" aria-pressed="${!wasd_active}">
        <span>${escape_html(i18n.t("arrows"))}</span>
      </button>
    </div>
  `;
}

function render_controls_stage() {
  let mobile = is_mobile_ui();
  if (controls_heading) {
    controls_heading.textContent = mobile ? i18n.t("touchControlsTitle") : i18n.t("controlsTitle");
  }
  if (control_switcher_mount) {
    control_switcher_mount.innerHTML = render_control_switcher_html();
  }
  if (!controls_body) return;

  if (mobile) {
    let is_gyro = active_mobile_steer === "gyro";
    let is_arcade = active_mobile_steer === "arcade";
    let steer_icon = is_gyro
      ? "/ui/gyroscope_icon.png"
      : (is_arcade ? "/ui/gamepad.png" : "/ui/steering_wheel.png");
    let steer_title = is_gyro
      ? i18n.t("gyroTitle")
      : (is_arcade ? i18n.t("arcadeTitle") : i18n.t("wheelTitle"));
    let steer_desc = is_gyro
      ? i18n.t("gyroDesc")
      : (is_arcade ? i18n.t("arcadeDesc") : i18n.t("wheelDesc"));
    controls_body.innerHTML = `
      <div class="mobile-controls-layout">
        <div class="mobile-steer-card">
          <img src="${steer_icon}" alt="">
          <div>
            <div class="mobile-steer-title">${escape_html(steer_title)}</div>
            <div class="mobile-steer-desc">${escape_html(steer_desc)}</div>
          </div>
        </div>

        <div class="mobile-right-col">
          <div class="mobile-section-caption">
            <span>${escape_html(i18n.t("brTitle"))}</span>
            <span class="mobile-top-mini">
              <span><img src="/ui/pause.png" alt="">${escape_html(i18n.t("topBarPause"))}</span>
              <span><img src="/ui/thunderbird_reset.png" alt="">${escape_html(i18n.t("topBarRescue"))}</span>
            </span>
          </div>
          <div class="mobile-br-grid">
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/gift.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(i18n.t("itemTitle"))}</span>
                <span class="br-cell-sub">${escape_html(i18n.t("itemSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/nitro.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(i18n.t("nitroTitle"))}</span>
                <span class="br-cell-sub">${escape_html(i18n.t("nitroSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/wing_mirror.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(i18n.t("mirrorTitle"))}</span>
                <span class="br-cell-sub">${escape_html(i18n.t("mirrorSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/drift.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(i18n.t("driftTitle"))}</span>
                <span class="br-cell-sub">${escape_html(i18n.t("driftSub"))}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    `;
    return;
  }

  let k = get_desktop_keys();
  controls_body.innerHTML = `
    <div class="desktop-kbd-grid">
      <div class="kbd-cluster-box">
        <div class="wasd-cluster">
          <span></span><span class="keycap is-accent">${escape_html(k.move[0])}</span><span></span>
          <span class="keycap is-accent">${escape_html(k.move[1])}</span>
          <span class="keycap is-accent">${escape_html(k.move[2])}</span>
          <span class="keycap is-accent">${escape_html(k.move[3])}</span>
        </div>
        <span class="kbd-cluster-caption">${escape_html(i18n.t("driveSteer"))}</span>
      </div>

      <div class="kbd-actions-grid">
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.item)}</span><span>${escape_html(i18n.t("firePowerup"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.drift)}</span><span>${escape_html(i18n.t("driftSkid"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.nitro)}</span><span>${escape_html(i18n.t("nitroBoost"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.look)}</span><span>${escape_html(i18n.t("lookBack"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.rescue)}</span><span>${escape_html(i18n.t("rescueKart"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.pause)}</span><span>${escape_html(i18n.t("pauseMenu"))}</span></div>
      </div>
    </div>
  `;
}

function render_tip() {
  let tips = i18n.getTips();
  if (!tips || tips.length === 0) return;
  if (tip_badge) tip_badge.textContent = i18n.t("tipBadge");
  if (tip_text) tip_text.textContent = tips[tip_index % tips.length];
  if (tip_next_cue) tip_next_cue.textContent = `${i18n.t("nextTip")} ▸`;
}

function render_quality_chip() {
  if (quality_chip_label) quality_chip_label.textContent = i18n.t("qualityLabel");
  if (quality_chip_value) quality_chip_value.textContent = get_quality_display_name(selected_quality);
  if (quality_chip_action) {
    quality_chip_action.textContent = is_paused_for_quality ? i18n.t("paused") : i18n.t("change");
  }
  if (quality_chip) {
    quality_chip.disabled = game_launched || discord_unavailable;
  }
}

function render_context_pill() {
  if ((!discord_context_resolved && !preview_resolved) || discord_unavailable) {
    if (context_pill) context_pill.hidden = true;
    return;
  }
  if (context_pill) context_pill.hidden = false;

  let pending_tt = discord_context_resolved
    ? (launch_context ? launch_context.time_trial : (globalThis.stkPendingTimeTrial || null))
    : preview_time_trial;
  let desc = describe_launch_mode(pending_tt);

  if (context_tag) {
    context_tag.classList.remove("is-daily", "is-tt");
    if (desc.kind === "daily") {
      context_tag.classList.add("is-daily");
      context_tag.textContent = i18n.t("dailyTag", {num: desc.daily_number});
    }
    else if (desc.kind === "timetrial") {
      context_tag.classList.add("is-tt");
      context_tag.textContent = i18n.t("ttTag");
    }
    else {
      context_tag.textContent = i18n.t("lobbyTag");
    }
  }

  if (desc.kind === "daily" || desc.kind === "timetrial") {
    if (context_avatars) context_avatars.hidden = true;
    if (context_title) context_title.textContent = desc.track_name || i18n.t("ttTag");
    if (context_sub) {
      let sub_parts = [];
      if (desc.laps) {
        sub_parts.push(desc.laps === 1 ? i18n.t("lapSingular") : i18n.t("lapPlural", {laps: desc.laps}));
      }
      if (desc.kart_rule_label) {
        sub_parts.push(desc.kart_rule_label);
      }
      if (sub_parts.length > 0) {
        context_sub.textContent = sub_parts.join(" / ");
        context_sub.hidden = false;
      }
      else {
        context_sub.hidden = true;
      }
    }
    return;
  }

  // Activity Lobby mode: render live Discord participant avatars when available
  if (context_sub) context_sub.hidden = true;
  if (lobby_participants.length > 0) {
    if (context_avatars) {
      context_avatars.innerHTML = "";
      let visible = lobby_participants.slice(0, 4);
      for (let p of visible) {
        let initial = (p.display_name || p.username || "?").trim().charAt(0).toUpperCase() || "?";
        if (p.avatar_url) {
          let img = document.createElement("img");
          img.className = "avatar-img";
          img.src = p.avatar_url;
          img.alt = p.display_name || "";
          img.onerror = () => {
            let span = document.createElement("span");
            span.className = "avatar-fallback";
            span.textContent = initial;
            img.replaceWith(span);
          };
          context_avatars.appendChild(img);
        }
        else {
          let span = document.createElement("span");
          span.className = "avatar-fallback";
          span.textContent = initial;
          context_avatars.appendChild(span);
        }
      }
      context_avatars.hidden = false;
    }
    if (context_title) {
      context_title.textContent = i18n.t("lobbyCount", {count: lobby_participants.length});
    }
  }
  else {
    if (context_avatars) context_avatars.hidden = true;
    if (context_title) context_title.textContent = i18n.t("lobbyWaiting");
  }
}

function render_credits() {
  if (credit_stk) credit_stk.innerHTML = i18n.t("creditsStk");
  if (credit_wasm) credit_wasm.innerHTML = i18n.t("creditsWasm");
  if (credit_activity) credit_activity.innerHTML = i18n.t("creditsActivity");
}

function get_launch_button_label() {
  let pending_tt = launch_context ? launch_context.time_trial : null;
  let desc = describe_launch_mode(pending_tt);
  if (desc.watch_best) return i18n.t("launchWatchBest");
  if (desc.kind === "daily") return i18n.t("launchDaily");
  if (desc.kind === "timetrial") return i18n.t("launchTT");
  return i18n.t("launchLobby");
}

function update_progress_ui() {
  if (status_text) status_text.textContent = last_progress.text;
  let clamped = typeof last_progress.percent === "number"
    ? Math.max(0, Math.min(100, last_progress.percent))
    : 0;
  let pct_str = !last_progress.indeterminate && typeof last_progress.percent === "number"
    ? `${Math.round(clamped)}%`
    : "";

  if (progress_percent) progress_percent.textContent = pct_str;
  if (progress_fill) {
    progress_fill.classList.toggle("is-indeterminate", Boolean(last_progress.indeterminate) && !last_progress.paused);
    progress_fill.classList.toggle("is-paused", Boolean(last_progress.paused));
    progress_fill.style.width = last_progress.indeterminate && !last_progress.paused ? "" : `${clamped}%`;
  }

  // Mirror progress into the Tutorial modal's background bar
  if (tutorial_progress_label) {
    tutorial_progress_label.textContent = is_ready_to_launch
      ? i18n.t("tutReadyBanner")
      : i18n.t("tutBgLoading");
  }
  if (tutorial_progress_pct) {
    tutorial_progress_pct.textContent = is_ready_to_launch ? "100%" : pct_str;
  }
  if (tutorial_progress_fill) {
    let indet = !is_ready_to_launch && Boolean(last_progress.indeterminate) && !last_progress.paused;
    tutorial_progress_fill.classList.toggle("is-indeterminate", indet);
    tutorial_progress_fill.classList.toggle("is-paused", Boolean(last_progress.paused));
    tutorial_progress_fill.style.width = is_ready_to_launch ? "100%" : (indet ? "" : `${clamped}%`);
  }

  if (progress_block) {
    progress_block.hidden = is_ready_to_launch || discord_unavailable;
  }
  if (launch_block) {
    launch_block.hidden = !is_ready_to_launch || discord_unavailable;
  }
  if (start_button_text) {
    start_button_text.textContent = get_launch_button_label();
  }
  if (start_button) {
    start_button.disabled = game_launched || !is_ready_to_launch;
  }
}

function set_loading_state({text, percent = null, indeterminate = false, paused = false}) {
  if (typeof text === "string") last_progress.text = text;
  last_progress.percent = percent;
  last_progress.indeterminate = indeterminate;
  last_progress.paused = paused;
  update_progress_ui();
}

function show_error_banner(message, {can_retry = false, retry_label = null, on_retry = null} = {}) {
  if (!error_block || !error_text) return;
  error_text.textContent = message;
  error_block.hidden = false;
  retry_action = can_retry ? (typeof on_retry === "function" ? on_retry : null) : null;
  if (retry_button) {
    retry_button.hidden = !can_retry;
  }
  if (retry_button_text) {
    retry_button_text.textContent = retry_label || i18n.t("retry");
  }
}

function hide_error_banner() {
  retry_action = null;
  if (error_block) error_block.hidden = true;
}

function render_pip_overlay() {
  if (!pip_overlay) return;
  let state = pip_controller ? pip_controller.getState() : {in_pip: false};
  if (pip_status_text) {
    pip_status_text.textContent = game_launched ? i18n.t("pipPaused") : i18n.t("pipLoading");
  }
  pip_overlay.hidden = !state.in_pip;
}

function apply_cpp_pip_mode(should_pause) {
  if (!game_launched) return;
  try {
    let fn = typeof Module !== "undefined" && Module && Module._stk_set_pip_mode;
    if (typeof fn !== "function") return;
    let result = fn(should_pause ? 1 : 0);
    if (result !== 0) {
      log_lifecycle("pip_cpp_applied", {should_pause: Boolean(should_pause), result});
    }
  }
  catch (err) {
    console.warn("Failed to apply C++ PIP mode:", err);
    log_lifecycle("pip_cpp_failed", {
      should_pause: Boolean(should_pause),
      message: err && err.message ? err.message : String(err),
    });
  }
}

function handle_pip_state_change(state) {
  render_pip_overlay();
  let in_pip = Boolean(state && state.in_pip);
  if (globalThis.stkViewport && typeof globalThis.stkViewport.setSuspended === "function") {
    globalThis.stkViewport.setSuspended(in_pip);
  }
  if (globalThis.stkPerfMonitor && typeof globalThis.stkPerfMonitor.setPipActive === "function") {
    globalThis.stkPerfMonitor.setPipActive(in_pip);
  }
  apply_cpp_pip_mode(Boolean(state && state.should_pause));
}

function render_quality_modal() {
  if (!quality_modal) return;
  quality_modal.hidden = !is_paused_for_quality;
  if (!is_paused_for_quality) return;

  if (quality_modal_title) quality_modal_title.textContent = i18n.t("qualityTitle");
  if (quality_modal_badge) quality_modal_badge.textContent = i18n.t("qualityPausedBadge");
  if (quality_modal_hint) quality_modal_hint.textContent = i18n.t("qualityHint");
  if (quality_resume_text) quality_resume_text.textContent = i18n.t("resume");
  if (quality_apply_text) quality_apply_text.textContent = i18n.t("applyContinue");

  if (!quality_option_list) return;
  let asset_target = get_active_asset_target();
  quality_option_list.innerHTML = VALID_QUALITIES.map((q) => {
    let is_cached = Boolean(cached_qualities[q]);
    let is_rec = q === recommended_quality;
    let tag_text = is_cached
      ? i18n.t("qualityCached")
      : (is_rec
          ? i18n.t("qualityRecommended")
          : (q === "low" ? i18n.t("qualityFastest") : i18n.t("qualitySharpest")));
    let selected = draft_quality === q;
    let size_mb = estimate_quality_size_mb({
      quality: q,
      manifest: asset_manifest_cache[q] && asset_manifest_cache[q].value ? asset_manifest_cache[q].value : null,
      target_track: asset_target.target_track,
      load_all_tracks: asset_target.load_all_tracks,
    });
    return `
      <button type="button" class="quality-opt ${selected ? "is-selected" : ""}" data-pick-quality="${q}" aria-pressed="${selected}">
        <span class="quality-opt-name">${escape_html(get_quality_display_name(q))}</span>
        <span class="quality-opt-size">${size_mb} MB</span>
        <span class="quality-opt-tag ${is_cached ? "" : "is-muted"}">${escape_html(tag_text)}</span>
      </button>
    `;
  }).join("");
}

function render_tutorial_modal() {
  if (!tutorial_modal) return;
  tutorial_modal.hidden = !tutorial_open;
  if (!tutorial_open) return;

  let mobile = is_mobile_ui();
  let k = get_desktop_keys();
  let steps = [
    {
      title: mobile ? i18n.t("touchControlsTitle") : i18n.t("controlsTitle"),
      html: `
        <p style="margin-bottom:10px">${escape_html(mobile ? i18n.t("tutStep1Mobile") : i18n.t("tutStep1Desktop"))}</p>
        <div style="display:flex;justify-content:center;margin-bottom:10px">${render_control_switcher_html()}</div>
        ${mobile
          ? `
            <div class="mobile-br-grid">
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/gift.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(i18n.t("itemTitle"))}</span><span class="br-cell-sub">${escape_html(i18n.t("itemSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/nitro.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(i18n.t("nitroTitle"))}</span><span class="br-cell-sub">${escape_html(i18n.t("nitroSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/wing_mirror.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(i18n.t("mirrorTitle"))}</span><span class="br-cell-sub">${escape_html(i18n.t("mirrorSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/drift.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(i18n.t("driftTitle"))}</span><span class="br-cell-sub">${escape_html(i18n.t("driftSub"))}</span></span>
              </div>
            </div>
          `
          : `
            <div class="kbd-actions-grid">
              <div class="kbd-action-row"><span class="keycap is-accent">${escape_html(k.move.join(""))}</span><span>${escape_html(i18n.t("driveSteer"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.item)}</span><span>${escape_html(i18n.t("firePowerup"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.drift)}</span><span>${escape_html(i18n.t("driftSkid"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.nitro)}</span><span>${escape_html(i18n.t("nitroBoost"))}</span></div>
            </div>
          `}
      `,
    },
    {
      title: i18n.t("tutStep2Title"),
      html: `
        <p style="margin-bottom:8px">${i18n.t("tutStep2Body1")}</p>
        <p>${mobile ? i18n.t("tutStep2Body2Mobile") : i18n.t("tutStep2Body2Desktop", {key: escape_html(k.drift)})}</p>
      `,
    },
    {
      title: i18n.t("tutStep3Title"),
      html: `
        <p style="margin-bottom:8px">${i18n.t("tutStep3Body1")}</p>
        <p>${mobile ? i18n.t("tutStep3Body2Mobile") : i18n.t("tutStep3Body2Desktop")}</p>
      `,
    },
  ];

  let idx = Math.max(0, Math.min(steps.length - 1, tutorial_step));
  tutorial_step = idx;
  let cur = steps[idx];
  let is_last = idx === steps.length - 1;

  if (tutorial_modal_title) tutorial_modal_title.textContent = cur.title;
  if (tutorial_body) tutorial_body.innerHTML = cur.html;
  if (tutorial_dots) {
    tutorial_dots.innerHTML = steps
      .map((_, i) => `<span class="tut-step-pill ${i === idx ? "is-active" : ""}" data-tut-step="${i}"></span>`)
      .join("");
  }
  if (tutorial_skip_text) tutorial_skip_text.textContent = i18n.t("skip");
  if (tutorial_back_btn) tutorial_back_btn.hidden = idx === 0;
  if (tutorial_back_text) tutorial_back_text.textContent = i18n.t("back");
  if (tutorial_next_btn) {
    tutorial_next_btn.classList.toggle("stk-btn-green", is_last);
  }
  if (tutorial_next_text) {
    tutorial_next_text.textContent = is_last
      ? (is_ready_to_launch ? get_launch_button_label() : i18n.t("gotIt"))
      : i18n.t("next");
  }
  update_progress_ui();
}

function render_all_ui() {
  render_context_pill();
  render_quality_chip();
  render_controls_stage();
  render_tip();
  render_credits();
  update_progress_ui();
  render_quality_modal();
  render_tutorial_modal();
  render_pip_overlay();
}

function update_locale_from_environment() {
  let next_locale = resolve_launcher_locale({
    search: window.location.search,
    discord_auth: globalThis.discordAuth || null,
    discord_sdk: globalThis.discordSdk || null,
    navigator_obj: navigator,
  });
  if (next_locale !== i18n.locale) {
    i18n = create_translator(next_locale);
    document.documentElement.lang = i18n.locale;
  }
  render_all_ui();
}

function apply_track_backdrop(pending_tt, manifest) {
  if (!stk_backdrop) return;
  let url = resolve_track_backdrop_url(pending_tt, manifest);
  if (url === DEFAULT_BACKDROP_URL) return;
  let probe = new Image();
  probe.onload = () => {
    let css_bg = `url("${url}")`;
    stk_backdrop.style.backgroundImage = css_bg;
    if (race_transition_backdrop) {
      race_transition_backdrop.style.backgroundImage = css_bg;
    }
    if (pip_backdrop) {
      pip_backdrop.style.backgroundImage = css_bg;
    }
  };
  probe.src = url;
}

const race_transition_controller = (() => {
  let hide_timer = null;
  let safety_timer = null;
  let hide_raf = null;
  let active = false;

  function clear_timers() {
    if (hide_timer !== null) {
      clearTimeout(hide_timer);
      hide_timer = null;
    }
    if (safety_timer !== null) {
      clearTimeout(safety_timer);
      safety_timer = null;
    }
    if (hide_raf !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(hide_raf);
      hide_raf = null;
    }
  }

  function show() {
    if (!race_transition) return;
    clear_timers();
    if (race_transition_backdrop && stk_backdrop && stk_backdrop.style.backgroundImage) {
      race_transition_backdrop.style.backgroundImage = stk_backdrop.style.backgroundImage;
    }
    active = true;
    race_transition.classList.remove("is-fading-out");
    race_transition.hidden = false;
    // Force layout so the opacity transition starts cleanly from 0 -> 1.
    void race_transition.offsetWidth;
    race_transition.classList.add("is-visible");
    safety_timer = setTimeout(() => {
      safety_timer = null;
      hide();
    }, 12_000);
  }

  function begin_fade_out() {
    if (!race_transition) return;
    active = false;
    race_transition.classList.remove("is-visible");
    race_transition.classList.add("is-fading-out");
    hide_timer = setTimeout(() => {
      hide_timer = null;
      race_transition.hidden = true;
      race_transition.classList.remove("is-fading-out");
    }, 240);
  }

  function hide() {
    if (!race_transition || (!active && race_transition.hidden)) return;
    clear_timers();
    // Wait one animation frame so the first 3D race frame paints underneath
    // before fading out the blurred track backdrop.
    if (typeof requestAnimationFrame === "function") {
      hide_raf = requestAnimationFrame(() => {
        hide_raf = null;
        begin_fade_out();
      });
    }
    else {
      begin_fade_out();
    }
  }

  return { show, hide };
})();

globalThis.stkRaceTransition = race_transition_controller;

function handle_set_keyboard_layout(layout_name) {
  let next = layout_name === "wasd" ? "wasd" : "arrows";
  active_desktop_layout = next;
  try {
    if (globalThis.stkKeyboardLayout && typeof globalThis.stkKeyboardLayout.setSavedLayout === "function") {
      globalThis.stkKeyboardLayout.setSavedLayout(
        next === "wasd" ? KEYBOARD_LAYOUT_WASD : KEYBOARD_LAYOUT_DEFAULT
      );
    }
  }
  catch {}
  log_lifecycle("launcher_keyboard_layout_changed", {layout: next});
  render_controls_stage();
  if (tutorial_open) render_tutorial_modal();
  flash_saved_toast();
}

function handle_set_mobile_steering(steer_name) {
  let next = steer_name === "gyro" ? "gyro" : (steer_name === "wheel" ? "wheel" : "arcade");
  active_mobile_steer = next;
  try {
    if (globalThis.stkMotionSensors && typeof globalThis.stkMotionSensors.setSavedControlMode === "function") {
      let mode_code = next === "gyro" ? 3 : (next === "wheel" ? 1 : 4);
      globalThis.stkMotionSensors.setSavedControlMode(mode_code);
    }
  }
  catch {}
  if (next === "gyro") {
    maybe_probe_motion_sensors_on_gesture();
  }
  log_lifecycle("launcher_mobile_steering_changed", {mode: next});
  render_controls_stage();
  if (tutorial_open) render_tutorial_modal();
  flash_saved_toast();
}

// ============================================================
// Telemetry & Diagnostics
// ============================================================
function log_lifecycle(event_name, details = {}) {
  try {
    if (!telemetry) return;
    let payload = {
      event: event_name,
      t_ms: Math.round(performance.now()),
      ...details,
    };
    telemetry.record({
      level: "info",
      source: "console",
      message: `[lifecycle] ${JSON.stringify(payload)}`,
    });
  }
  catch {}
}

async function emit_environment_diagnostics() {
  try {
    let diag = await collect_environment_diagnostics({global_scope: globalThis});
    let recommended = recommend_quality(diag);
    recommended_quality = recommended;
    diag.recommended_quality = recommended;

    if (!saved_initial_quality && !is_preparing && !is_ready_to_launch && !game_launched) {
      selected_quality = recommended;
      draft_quality = recommended;
      render_quality_chip();
      prefetch_asset_manifest(selected_quality);
    }

    if (telemetry) {
      telemetry.enrich({
        quality: selected_quality,
        webgl_renderer: typeof diag.webgl_renderer === "string" ? diag.webgl_renderer : "",
        platform_kind: diag.is_mobile ? "mobile" : "desktop",
      });
      telemetry.record({
        level: "info",
        source: "console",
        message: `[env] ${JSON.stringify(diag)}`,
      });
      telemetry.flush();
    }

    emit_motion_sensor_probe({trigger: "load", request_permission: false});
  }
  catch {}
}

let gesture_sensor_probe_started = false;

function emit_motion_sensor_probe({trigger = "load", request_permission = false} = {}) {
  try {
    let promise = probe_motion_sensors({
      global_scope: globalThis,
      trigger,
      request_permission,
    });
    promise.then((report) => {
      if (globalThis.stkMotionSensors &&
          typeof globalThis.stkMotionSensors.recordProbeResult === "function") {
        globalThis.stkMotionSensors.recordProbeResult(report);
      }
      if (telemetry) {
        telemetry.record({
          level: "info",
          source: "console",
          message: `[sensor_probe] ${JSON.stringify(report)}`,
        });
        telemetry.flush();
      }
    }).catch(() => {});
  }
  catch {}
}

function maybe_probe_motion_sensors_on_gesture() {
  if (gesture_sensor_probe_started) return;
  if (!needs_ios_motion_permission({
    is_mobile: is_mobile_ui(),
    mobile_steer_mode: active_mobile_steer,
    global_scope: globalThis,
  })) {
    return;
  }
  gesture_sensor_probe_started = true;
  emit_motion_sensor_probe({trigger: "user_gesture", request_permission: true});
}

function telemetry_metadata() {
  let meta = {};
  try {
    let nav = globalThis.navigator;
    if (nav && typeof nav.userAgent === "string") {
      meta.user_agent = nav.userAgent;
    }
    if (nav && typeof nav.deviceMemory === "number") {
      meta.memory_mb = Math.round(nav.deviceMemory * 1024);
    }
    let perf = globalThis.performance;
    if (perf && typeof perf.now === "function") {
      meta.load_ms = Math.round(perf.now());
    }
  }
  catch {}
  return meta;
}

function init_telemetry_collector() {
  if (telemetry) return;
  try {
    telemetry = init_telemetry({
      module: typeof Module !== "undefined" ? Module : undefined,
      get_metadata: telemetry_metadata,
    });
    globalThis.telemetry = telemetry;
  }
  catch {}
}

function set_config(next_config) {
  config = next_config;
  globalThis.config = config;
}

// ============================================================
// IndexedDB Asset Cache & Streaming Unpack (with Abort Support)
// ============================================================
function create_abort_error() {
  try {
    return new DOMException("Loading paused", "AbortError");
  }
  catch {
    let err = new Error("Loading paused");
    err.name = "AbortError";
    return err;
  }
}

function is_abort_error(err) {
  return Boolean(err && (err.name === "AbortError" || err.code === 20));
}

function check_aborted(signal) {
  if (signal && signal.aborted) {
    throw create_abort_error();
  }
}

function load_db() {
  if (db) return db;
  return new Promise((resolve, reject) => {
    let request = indexedDB.open(db_name, 1);
    request.onerror = (event) => reject(event);
    request.onsuccess = (event) => {
      db = event.target.result;
      resolve(db);
    };
    request.onupgradeneeded = (event) => {
      let next_db = event.target.result;
      next_db.createObjectStore(store_name);
    };
  });
}

function request_async(request) {
  return new Promise((resolve, reject) => {
    request.onerror = (event) => reject(event);
    request.onsuccess = () => resolve(request.result);
  });
}

async function delete_db() {
  if (db) {
    db.close();
    db = null;
  }
  await request_async(indexedDB.deleteDatabase(db_name));
}

async function load_store() {
  await load_db();
  let transaction = db.transaction(store_name, "readwrite");
  return transaction.objectStore(store_name);
}

async function check_db(key) {
  let store = await load_store();
  return await request_async(store.count(key));
}

async function read_db(key) {
  let store = await load_store();
  return await request_async(store.get(key));
}

async function write_db(key, data) {
  let store = await load_store();
  return await request_async(store.put(data, key));
}

const idb_cache = {
  has: check_db,
  get: read_db,
  put: write_db,
};

function get_active_asset_target() {
  if (launch_context) {
    if (launch_context.time_trial && launch_context.time_trial.track) {
      return {target_track: launch_context.time_trial.track, load_all_tracks: false};
    }
    return {target_track: null, load_all_tracks: true};
  }
  if (preview_time_trial && preview_time_trial.track) {
    return {target_track: preview_time_trial.track, load_all_tracks: false};
  }
  return {target_track: null, load_all_tracks: true};
}

function prefetch_asset_manifest(quality) {
  if (!quality || asset_manifest_cache[quality]) return;
  let slot = {value: null, promise: null};
  slot.promise = fetch_asset_manifest({
    quality,
    base_url: "/game",
    fetch_impl: fetch,
  }).then((manifest) => {
    slot.value = manifest;
    return manifest;
  }).catch((err) => {
    console.warn(`Asset manifest prefetch failed for ${quality}:`, err);
    if (asset_manifest_cache[quality] === slot) {
      delete asset_manifest_cache[quality];
    }
    return null;
  });
  asset_manifest_cache[quality] = slot;
}

async function get_asset_manifest(quality, signal = null) {
  check_aborted(signal);
  let existing = asset_manifest_cache[quality];
  if (existing && existing.value) {
    return existing.value;
  }
  if (existing && existing.promise) {
    let resolved = await existing.promise;
    check_aborted(signal);
    if (resolved) return resolved;
  }
  let manifest = await fetch_asset_manifest({
    quality,
    base_url: "/game",
    fetch_impl: fetch,
    signal,
  });
  asset_manifest_cache[quality] = {value: manifest, promise: Promise.resolve(manifest)};
  return manifest;
}

async function refresh_cached_qualities() {
  try {
    let version = await get_data_version();
    let stored_ver = (await check_db("/version")) ? await read_db("/version") : null;
    let version_ok = String(stored_ver) === String(version);
    let target = get_active_asset_target();

    await Promise.all(
      VALID_QUALITIES.map(async (q) => {
        let manifest = null;
        try {
          manifest = await get_asset_manifest(q);
        }
        catch {}
        if (!version_ok) {
          cached_qualities[q] = false;
          return;
        }
        if (manifest) {
          let plan = resolve_asset_plan(manifest, target);
          let status = await check_plan_cached({manifest, plan, cache: idb_cache});
          cached_qualities[q] = Boolean(status.all_cached);
        }
        else {
          cached_qualities[q] = Boolean(await check_db(`/game/data_${q}.tar.gz`));
        }
      })
    );
  }
  catch (err) {
    console.warn("Failed to refresh cached qualities:", err);
    cached_qualities = {low: false, mid: false, high: false};
  }
}

async function get_data_version() {
  if (!data_version_promise) {
    data_version_promise = (async () => {
      try {
        let response = await fetch("/game/data_version.txt", {cache: "no-cache"});
        if (response.ok) {
          let version = (await response.text()).trim();
          if (version) return version;
        }
        else {
          console.warn(`Failed to fetch /game/data_version.txt (${response.status}); using fallback version ${data_version}.`);
        }
      }
      catch (err) {
        console.warn(`Failed to fetch /game/data_version.txt; using fallback version ${data_version}:`, err);
      }
      return data_version;
    })();
  }
  return data_version_promise;
}

async function apply_gui_overlay(url, fs_path, signal) {
  check_aborted(signal);
  let response = await fetch(url, {cache: "no-cache", signal});
  if (response.status === 404) return;
  if (!response.ok) {
    throw new Error(`Failed to fetch GUI overlay (${response.status})`);
  }
  let compressed = new Uint8Array(await response.arrayBuffer());
  check_aborted(signal);
  let stats = await unpack_gzip_tar_to_fs({
    compressed,
    fs: FS,
    fs_path,
    pako_impl: pako,
  });
  log_lifecycle("gui_overlay_applied", {
    url,
    file_count: stats.files,
    used_native: stats.used_native,
  });
}

async function apply_po_overlay(url, version_url, fs_path, signal) {
  check_aborted(signal);
  let po_version = null;
  try {
    let ver_resp = await fetch(version_url, {cache: "no-cache", signal});
    if (ver_resp.status === 404) return;
    if (ver_resp.ok) {
      po_version = (await ver_resp.text()).trim() || null;
    }
  }
  catch (err) {
    if (is_abort_error(err)) throw err;
    console.warn(`PO overlay version fetch failed for ${version_url}:`, err);
    log_lifecycle("po_overlay_failed", {
      stage: "version",
      message: err && err.message ? err.message : String(err),
    });
    return;
  }

  let compressed = null;
  let cached = false;
  if (
    po_version &&
    await check_db("/po_version") &&
    (await read_db("/po_version")) === po_version &&
    await check_db(url)
  ) {
    compressed = await read_db(url);
    cached = true;
  }

  if (!(compressed instanceof Uint8Array)) {
    let response = await fetch(url, {cache: "no-cache", signal});
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(`Failed to fetch PO overlay (${response.status})`);
    }
    compressed = new Uint8Array(await response.arrayBuffer());
    check_aborted(signal);
    cached = false;
    if (po_version) {
      try {
        await write_db(url, compressed);
        await write_db("/po_version", po_version);
      }
      catch (err) {
        console.warn("PO overlay IndexedDB cache write failed:", err);
      }
    }
  }

  try { FS.mkdir(fs_path + "/po"); } catch {}
  let stats = await unpack_gzip_tar_to_fs({
    compressed,
    fs: FS,
    fs_path,
    pako_impl: pako,
  });
  log_lifecycle("po_overlay_applied", {
    url,
    version: po_version,
    file_count: stats.files,
    used_native: stats.used_native,
    cached,
  });
}

async function load_data(quality, {target_track = null, load_all_tracks = true, signal = null} = {}) {
  check_aborted(signal);
  let version = await get_data_version();
  if (!await check_db("/version") || String(await read_db("/version")) !== String(version)) {
    await delete_db();
    await write_db("/version", version);
    cached_qualities = {low: false, mid: false, high: false};
  }

  set_loading_state({
    text: i18n.t("statusAssets"),
    indeterminate: true,
  });
  let manifest = await get_asset_manifest(quality, signal);
  let plan = resolve_asset_plan(manifest, {target_track, load_all_tracks});

  let needs_unpack = true;
  if (manifest.format === 2 && loaded_assets_state && loaded_assets_state.quality === quality && loaded_assets_state.core_loaded) {
    needs_unpack = plan.track_ids.some((id) => !loaded_assets_state.loaded_tracks.has(id));
  }
  else if (manifest.format !== 2 && loaded_data_quality === quality) {
    needs_unpack = false;
  }

  if (needs_unpack) {
    if (!loaded_assets_state || loaded_assets_state.quality !== quality) {
      loaded_assets_state = {quality, core_loaded: false, loaded_tracks: new Set()};
    }
    let result = await load_split_assets({
      manifest,
      plan,
      fs: FS,
      fs_path: "/data",
      cache: idb_cache,
      fetch_impl: fetch,
      pako_impl: pako,
      signal,
      loaded_state: loaded_assets_state,
      wait_for_frame,
      on_lifecycle: log_lifecycle,
      on_progress: ({phase, percent}) => {
        set_loading_state({
          text: phase === "unpacking" ? i18n.t("statusUnpacking") : i18n.t("statusAssets"),
          percent,
          indeterminate: false,
        });
      },
    });
    if (result.state) {
      loaded_assets_state = result.state;
    }
    cached_qualities[quality] = true;
  }

  if (overlays_applied_quality !== quality) {
    await apply_gui_overlay("/game/data_gui.tar.gz", "/data", signal);
    await apply_po_overlay("/game/data_po.tar.gz", "/game/data_po_version.txt", "/data", signal);
    overlays_applied_quality = quality;
  }
  loaded_data_quality = quality;
}

async function load_idbfs() {
  idbfs_mount = FS.mount(IDBFS, {}, "/home").mount;
  await sync_idbfs(true);
}

function sync_idbfs(populate = false) {
  if (!idbfs_mount || syncing_fs) return;
  syncing_fs = true;
  return new Promise((resolve, reject) => {
    idbfs_mount.type.syncfs(idbfs_mount, populate, (err) => {
      syncing_fs = false;
      if (err) reject(err);
      else resolve();
    });
  });
}

function wait_for_frame() {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

function set_websocket_url(url) {
  if (typeof Module.websocket === "undefined") Module.websocket = {};
  if (typeof SOCKFS.websocketArgs !== "undefined") SOCKFS.websocketArgs.url = url;
  Module.websocket.url = url;
}

async function load_config() {
  let response = await fetch("/config.json");
  set_config(await response.json());
}

function get_current_discord_channel_id() {
  let sdk = globalThis.discordSdk;
  if (sdk && sdk.channelId) return String(sdk.channelId);
  try {
    let params = new URLSearchParams(window.location.search || "");
    return params.get("channel_id") || "";
  }
  catch {
    return "";
  }
}

function get_current_discord_instance_id() {
  let sdk = globalThis.discordSdk;
  if (sdk && sdk.instanceId) return String(sdk.instanceId);
  try {
    let params = new URLSearchParams(window.location.search || "");
    return params.get("instance_id") || "";
  }
  catch {
    return "";
  }
}

function start_time_trial_popout_tracking(pending_tt) {
  if (!pending_tt || !pending_tt.challenge_id) return;
  let channel_id = get_current_discord_channel_id();
  if (!channel_id) return;
  active_time_trial_popout = {
    challenge_id: String(pending_tt.challenge_id),
    channel_id,
    instance_id: get_current_discord_instance_id() || null,
    preview: pending_tt,
  };
  save_time_trial_popout_hint({...active_time_trial_popout, unloaded_at: null});
  if (popout_heartbeat_timer !== null) {
    clearInterval(popout_heartbeat_timer);
  }
  popout_heartbeat_timer = setInterval(() => {
    if (!active_time_trial_popout) return;
    save_time_trial_popout_hint({...active_time_trial_popout, unloaded_at: null});
  }, 3000);
}

function stop_time_trial_popout_tracking({clear_storage = false} = {}) {
  active_time_trial_popout = null;
  if (popout_heartbeat_timer !== null) {
    clearInterval(popout_heartbeat_timer);
    popout_heartbeat_timer = null;
  }
  if (clear_storage) {
    let channel_id = get_current_discord_channel_id();
    if (channel_id) {
      clear_time_trial_popout_hint({channel_id});
    }
  }
}

function flush_time_trial_popout_on_unload() {
  if (!active_time_trial_popout) return;
  let now = Date.now();
  save_time_trial_popout_hint({
    ...active_time_trial_popout,
    active_at: now,
    unloaded_at: now,
  });
}

window.addEventListener("pagehide", flush_time_trial_popout_on_unload);
window.addEventListener("beforeunload", flush_time_trial_popout_on_unload);

async function init_discord(on_token_result = null) {
  await init_discord_activity({
    config,
    search: window.location.search,
    create_discord_sdk,
    fetch_impl: fetch,
    logger: console,
    global_scope: globalThis,
    on_token_result,
    on_sdk_ready: () => {
      if (pip_controller) {
        pip_controller.attach().catch((err) => {
          console.warn("PIP controller attach failed:", err);
        });
      }
    },
    on_error: (status) => {
      log_lifecycle("discord_auth_failed", {
        reason: status && status.reason ? status.reason : "unknown",
        stage: status && status.stage ? status.stage : "unknown",
        code: status && status.code !== undefined ? status.code : null,
        retryable: Boolean(status && status.retryable),
        message: status && status.message ? status.message : null,
      });
      if (telemetry) telemetry.flush();
    },
    resume_challenge_id: popout_resume_hint ? popout_resume_hint.challenge_id : null,
  });
}

// ============================================================
// Preparation (Auto-Load) & Launch Pipeline
// ============================================================
function start_preconnect_if_needed() {
  if (
    !launch_context ||
    !launch_context.connect_to_lobby ||
    preconnect_promise ||
    !globalThis.stkLanBridge ||
    typeof globalThis.stkLanBridge.preconnect !== "function"
  ) {
    return;
  }
  preconnect_promise = globalThis.stkLanBridge.preconnect({
    on_status: (st) => {
      if (is_paused_for_quality || !wasm_runtime_ready || loaded_data_quality !== selected_quality) {
        return;
      }
      if (st === "ready") {
        set_loading_state({text: i18n.t("statusServer"), percent: 99, indeterminate: false});
      }
      else {
        set_loading_state({text: i18n.t("statusServer"), percent: 96, indeterminate: true});
      }
    },
  }).catch((err) => {
    preconnect_promise = null;
    throw err;
  });
}

function get_early_loading_label() {
  let pending_tt = discord_context_resolved
    ? (launch_context ? launch_context.time_trial : (globalThis.stkPendingTimeTrial || null))
    : preview_time_trial;
  let desc = describe_launch_mode(pending_tt);
  if (desc.watch_best) return i18n.t("statusWatchBest");
  if (desc.kind === "daily") return i18n.t("statusDaily");
  if (desc.kind === "timetrial") return i18n.t("statusTT");
  return i18n.t("statusEngine");
}

async function prepare_game() {
  if (!wasm_runtime_ready || !launch_context || game_launched || discord_unavailable) return;

  let my_gen = ++load_generation;
  if (load_abort_controller) {
    try { load_abort_controller.abort(); } catch {}
  }
  let controller = new AbortController();
  load_abort_controller = controller;
  let signal = controller.signal;

  is_preparing = true;
  is_ready_to_launch = false;
  hide_error_banner();
  render_quality_chip();

  let quality = selected_quality;
  if (telemetry) {
    telemetry.enrich({quality});
  }

  let {connect_to_lobby, time_trial} = launch_context;
  log_lifecycle("prepare_start", {
    quality,
    connect_to_lobby,
    time_trial_id: time_trial ? time_trial.challenge_id : null,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
  });

  // Warm the multiplayer Activity server in parallel with asset unpacking
  // (if early Discord boot did not already start it).
  start_preconnect_if_needed();

  try {
    // Time Trial & Daily launches only unpack core + the single target track;
    // Multiplayer Lobby launches keep all playable tracks ready for voting.
    let target_track = time_trial && typeof time_trial.track === "string" ? time_trial.track : null;
    let load_all_tracks = Boolean(connect_to_lobby || !target_track);
    await load_data(quality, {target_track, load_all_tracks, signal});
    check_aborted(signal);
    await wait_for_frame();
    check_aborted(signal);

    if (time_trial && globalThis.stkTimeTrials) {
      set_loading_state({
        text: time_trial.watch_best ? i18n.t("statusWatchBest") : i18n.t("statusGhosts"),
        percent: 96,
        indeterminate: true,
      });
      await globalThis.stkTimeTrials.fetchChallengeAndGhosts(time_trial.challenge_id);
      check_aborted(signal);
    }
    else if (connect_to_lobby && preconnect_promise) {
      set_loading_state({
        text: i18n.t("statusServer"),
        percent: 96,
        indeterminate: true,
      });
      await preconnect_promise;
      check_aborted(signal);
    }

    if (globalThis.stkDiscordParticipants &&
        typeof globalThis.stkDiscordParticipants.waitForInitialSync === "function") {
      await globalThis.stkDiscordParticipants.waitForInitialSync(1500);
    }
    check_aborted(signal);

    if (load_generation !== my_gen) return;

    is_preparing = false;
    is_ready_to_launch = true;
    set_loading_state({
      text: get_launch_button_label(),
      percent: 100,
      indeterminate: false,
    });
    if (tutorial_open) render_tutorial_modal();
    log_lifecycle("prepare_ready", {
      quality,
      connect_to_lobby,
      time_trial_id: time_trial ? time_trial.challenge_id : null,
    });
    if (telemetry) telemetry.flush();
  }
  catch (err) {
    if (load_generation !== my_gen) return;
    is_preparing = false;
    if (is_abort_error(err)) {
      log_lifecycle("prepare_paused", {quality});
      return;
    }
    console.error("Failed to prepare game:", err);
    if (telemetry) {
      telemetry.record({
        level: "error",
        source: "error",
        message: `prepare_game failed: ${err && err.stack ? err.stack : String(err)}`,
      });
      telemetry.flush();
    }
    set_loading_state({
      text: i18n.t("statusFailed"),
      percent: 0,
      indeterminate: false,
      paused: true,
    });
    show_error_banner(
      `${i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
      {can_retry: true}
    );
  }
}

async function launch_wasm() {
  if (!is_ready_to_launch || game_launched || !launch_context) return;

  // On iOS/WKWebView, DeviceOrientationEvent.requestPermission() must run
  // synchronously inside the user-gesture stack (before the first await),
  // and only when the user actually selected gyroscope steering.
  maybe_probe_motion_sensors_on_gesture();

  game_launched = true;
  tutorial_open = false;
  is_paused_for_quality = false;
  if (quality_modal) quality_modal.hidden = true;
  if (tutorial_modal) tutorial_modal.hidden = true;
  render_quality_chip();
  if (start_button) start_button.disabled = true;

  let {connect_to_lobby, time_trial} = launch_context;
  set_loading_state({
    text: i18n.t("statusLaunching"),
    percent: 100,
    indeterminate: false,
  });
  log_lifecycle("start_clicked", {
    quality: selected_quality,
    connect_to_lobby,
    time_trial_id: time_trial ? time_trial.challenge_id : null,
    desktop_layout: active_desktop_layout,
    mobile_steering: active_mobile_steer,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
  });

  try {
    await wait_for_frame();
    let launch_args = connect_to_lobby ? ["--connect-now=10.0.0.1:2759"] : [];
    log_lifecycle("engine_launch", {
      quality: selected_quality,
      connect_to_lobby,
      mobile_touch: is_mobile_ui(),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });
    if (telemetry) telemetry.flush();
    if (globalThis.stkPerfMonitor && typeof globalThis.stkPerfMonitor.start === "function") {
      globalThis.stkPerfMonitor.start();
      if (pip_controller && pip_controller.getState().in_pip &&
          typeof globalThis.stkPerfMonitor.setPipActive === "function") {
        globalThis.stkPerfMonitor.setPipActive(true);
      }
    }
    run(launch_args);
    render_pip_overlay();
    if (pip_controller && pip_controller.getState().should_pause) {
      apply_cpp_pip_mode(true);
    }
    if (info_container) {
      info_container.classList.add("is-fading");
      setTimeout(() => {
        info_container.style.zIndex = 0;
        info_container.style.display = "none";
      }, 240);
    }
    Promise.resolve(sync_idbfs()).catch((err) => {
      console.warn("IDBFS sync failed:", err);
      log_lifecycle("idbfs_sync_failed", {
        message: err && err.message ? err.message : String(err),
      });
    });
    console.warn("Warning: Opening devtools may harm the game's performance.");
  }
  catch (err) {
    game_launched = false;
    console.error("Failed to launch game:", err);
    if (telemetry) {
      telemetry.record({
        level: "error",
        source: "error",
        message: `launch_wasm failed: ${err && err.stack ? err.stack : String(err)}`,
      });
      telemetry.flush();
    }
    if (start_button) start_button.disabled = false;
    render_quality_chip();
    show_error_banner(
      `${i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
      {can_retry: true}
    );
  }
}

async function open_quality_picker() {
  if (game_launched || discord_unavailable) return;
  is_paused_for_quality = true;
  draft_quality = selected_quality;

  if (is_preparing && load_abort_controller) {
    try { load_abort_controller.abort(); } catch {}
    is_preparing = false;
  }

  if (!is_ready_to_launch) {
    set_loading_state({
      text: i18n.t("statusPaused"),
      percent: last_progress.percent,
      indeterminate: false,
      paused: true,
    });
  }
  render_quality_chip();
  await refresh_cached_qualities();
  render_quality_modal();
}

function close_quality_picker({apply = false} = {}) {
  if (!is_paused_for_quality) return;
  let changed = apply && draft_quality !== selected_quality;
  if (apply) {
    selected_quality = draft_quality;
    set_saved_quality(selected_quality);
    if (telemetry) telemetry.enrich({quality: selected_quality});
    log_lifecycle("quality_changed", {quality: selected_quality});
  }

  is_paused_for_quality = false;
  render_quality_chip();
  render_quality_modal();

  if (!wasm_runtime_ready) {
    set_loading_state({
      text: get_early_loading_label(),
      indeterminate: true,
      paused: false,
    });
    return;
  }

  if (changed) {
    is_ready_to_launch = false;
    update_progress_ui();
    prepare_game();
  }
  else if (!is_ready_to_launch && launch_context) {
    prepare_game();
  }
}

function open_tutorial(step = 0) {
  tutorial_step = step;
  tutorial_open = true;
  render_tutorial_modal();
}

function close_tutorial({launch_if_ready = false} = {}) {
  tutorial_open = false;
  mark_tutorial_seen();
  render_tutorial_modal();
  if (launch_if_ready && is_ready_to_launch && !game_launched) {
    launch_wasm();
  }
}

// ============================================================
// Event Listeners for Launcher UI
// ============================================================
if (quality_chip) {
  quality_chip.addEventListener("click", () => open_quality_picker());
}
if (quality_resume_btn) {
  quality_resume_btn.addEventListener("click", () => close_quality_picker({apply: false}));
}
if (quality_apply_btn) {
  quality_apply_btn.addEventListener("click", () => close_quality_picker({apply: true}));
}
if (quality_option_list) {
  quality_option_list.addEventListener("click", (e) => {
    let btn = e.target.closest("[data-pick-quality]");
    if (!btn) return;
    draft_quality = btn.dataset.pickQuality;
    render_quality_modal();
  });
}

if (help_btn) {
  help_btn.addEventListener("click", () => open_tutorial(0));
}
if (tutorial_skip_btn) {
  tutorial_skip_btn.addEventListener("click", () => close_tutorial({launch_if_ready: false}));
}
if (tutorial_back_btn) {
  tutorial_back_btn.addEventListener("click", () => {
    tutorial_step = Math.max(0, tutorial_step - 1);
    render_tutorial_modal();
  });
}
if (tutorial_next_btn) {
  tutorial_next_btn.addEventListener("click", () => {
    if (tutorial_step >= 2) {
      close_tutorial({launch_if_ready: true});
    }
    else {
      tutorial_step += 1;
      render_tutorial_modal();
    }
  });
}
if (tutorial_dots) {
  tutorial_dots.addEventListener("click", (e) => {
    let pill = e.target.closest("[data-tut-step]");
    if (!pill) return;
    tutorial_step = Number(pill.dataset.tutStep) || 0;
    render_tutorial_modal();
  });
}

// Delegated control-switcher clicks (works in both main card and tutorial modal)
if (info_container) {
  info_container.addEventListener("click", (e) => {
    let kbd_btn = e.target.closest("[data-set-kbd]");
    if (kbd_btn) {
      handle_set_keyboard_layout(kbd_btn.dataset.setKbd);
      return;
    }
    let steer_btn = e.target.closest("[data-set-steer]");
    if (steer_btn) {
      handle_set_mobile_steering(steer_btn.dataset.setSteer);
    }
  });
}

if (tip_strip) {
  let cycle_tip = () => {
    let tips = i18n.getTips();
    if (tips.length > 0) {
      tip_index = (tip_index + 1) % tips.length;
      render_tip();
    }
  };
  tip_strip.addEventListener("click", cycle_tip);
  tip_strip.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      cycle_tip();
    }
  });
}

if (start_button) {
  start_button.addEventListener("click", () => launch_wasm());
}

if (retry_button) {
  retry_button.addEventListener("click", () => {
    let action = retry_action;
    hide_error_banner();
    if (typeof action === "function") {
      action();
    }
    else {
      prepare_game();
    }
  });
}

// Allow Enter / Space to launch on desktop when ready and no modal is open.
window.addEventListener("keydown", (e) => {
  if (game_launched || !is_ready_to_launch || is_paused_for_quality || tutorial_open) return;
  if (e.target && (e.target.tagName === "BUTTON" || e.target.tagName === "A")) return;
  if (e.key === "Enter" || e.key === " ") {
    e.preventDefault();
    launch_wasm();
  }
});

function get_live_heap_u8() {
  return typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8);
}

// ============================================================
// Early Discord Auth & UI Context Boot (Parallel with WASM)
// ============================================================
async function preview_lobby_participants_early() {
  try {
    let sdk = globalThis.discordSdk;
    if (!sdk || !sdk.commands || typeof sdk.commands.getInstanceConnectedParticipants !== "function") {
      return;
    }
    let res = await sdk.commands.getInstanceConnectedParticipants();
    if (!res || !Array.isArray(res.participants) || res.participants.length === 0) {
      return;
    }
    if (lobby_participants.length > 0) return;
    let cdn_base = resolve_discord_cdn_base();
    lobby_participants = res.participants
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
    render_context_pill();
  }
  catch (err) {
    console.warn("Early lobby participant preview failed:", err);
  }
}

async function fetch_launch_preview_early() {
  try {
    let params = new URLSearchParams(window.location.search || "");
    if (!params.has("frame_id")) return;
    let channel_id = params.get("channel_id") || "";
    let instance_id = params.get("instance_id") || "";
    if (!channel_id) return;

    let q = new URLSearchParams({channel_id});
    if (instance_id) q.set("instance_id", instance_id);
    let resp = await fetch(`/api/launch-preview?${q.toString()}`, {cache: "no-store"});
    if (!resp.ok) {
      console.warn(`Early launch preview returned HTTP ${resp.status}.`);
      return;
    }
    let data = await resp.json();
    if (discord_context_resolved) return;

    let preview = (data && data.pending_time_trial) || null;
    if (!preview && popout_resume_hint && popout_resume_hint.preview) {
      preview = popout_resume_hint.preview;
    }
    preview_time_trial = preview;
    preview_resolved = true;
    render_context_pill();
    if (!wasm_runtime_ready && !is_paused_for_quality) {
      set_loading_state({text: get_early_loading_label(), indeterminate: true});
    }
    if (preview_time_trial && manifest_promise && typeof manifest_promise.then === "function") {
      manifest_promise.then((manifest) => apply_track_backdrop(preview_time_trial, manifest)).catch(() => {});
    }
    log_lifecycle("launch_preview_resolved", {
      has_pending_tt: Boolean(preview_time_trial),
      is_daily: Boolean(preview_time_trial && preview_time_trial.is_daily),
    });
  }
  catch (err) {
    console.warn("Early launch preview failed:", err);
    log_lifecycle("launch_preview_failed", {
      message: err && err.message ? err.message : String(err),
    });
  }
}

function handle_early_token_result(token_result) {
  // Update the UI immediately as soon as /api/token returns, before waiting
  // on discordSdk.commands.authenticate().
  if (token_result && token_result.pending_time_trial) {
    start_time_trial_popout_tracking(token_result.pending_time_trial);
    preview_time_trial = token_result.pending_time_trial;
    preview_resolved = true;
    render_context_pill();
    if (!wasm_runtime_ready && !is_paused_for_quality) {
      set_loading_state({text: get_early_loading_label(), indeterminate: true});
    }
    if (manifest_promise && typeof manifest_promise.then === "function") {
      manifest_promise
        .then((manifest) => apply_track_backdrop(token_result.pending_time_trial, manifest))
        .catch(() => {});
    }
  }
}

function provision_player_profile_if_ready() {
  if (!wasm_runtime_ready || typeof FS === "undefined") return;
  let discord_username = get_discord_username(globalThis.discordAuth);
  if (!discord_username) return;
  let profile = provision_discord_profile({
    fs: FS,
    discord_auth: globalThis.discordAuth,
    env: typeof ENV !== "undefined" ? ENV : undefined,
  });
  log_lifecycle("discord_profile_provisioned", {
    applied: profile.applied,
    idbfs_skipped: true,
  });
}

function finalize_discord_boot({is_retry = false} = {}) {
  discord_context_resolved = true;

  if (globalThis.stkViewport && typeof globalThis.stkViewport.markDirty === "function") {
    globalThis.stkViewport.markDirty();
  }

  // Re-sync authoritative Discord platform & user locale immediately.
  sync_saved_control_prefs();
  update_locale_from_environment();

  let auth_status = globalThis.discordAuthStatus || null;
  try {
    let auth = globalThis.discordAuth;
    if (telemetry && auth && auth.user && auth.user.id) {
      telemetry.enrich({discord_user_id: String(auth.user.id)});
    }
    log_lifecycle("discord_init_done", {
      authenticated: Boolean(auth && auth.user),
      auth_reason: auth_status ? auth_status.reason : null,
      is_retry,
      locale: i18n.locale,
      early_boot: !is_retry,
      wasm_ready: wasm_runtime_ready,
      hardware_acceleration:
        typeof globalThis.discordHardwareAccelerationEnabled === "boolean"
          ? globalThis.discordHardwareAccelerationEnabled
          : null,
    });
  }
  catch {}

  globalThis.stkDiscordPresence.update({phase: "loading"}, {force: true});

  globalThis.stkDiscordInvite = {
    isAvailable: () => can_open_invite_dialog(globalThis),
    open: async () => {
      let ok = await open_discord_invite_dialog({
        global_scope: globalThis,
        logger: console,
      });
      log_lifecycle("discord_invite_dialog", {opened: ok});
      return ok;
    },
  };

  globalThis.stkLanBridge = create_lan_bridge({
    get_url: () => resolve_ws_url(config.lan_gateway_url || "/api/lan", globalThis.location),
    get_credentials: () => {
      let token = globalThis.discordAccessToken;
      let instance_id = globalThis.discordSdk && globalThis.discordSdk.instanceId;
      if (!token || !instance_id) return null;
      return {access_token: token, instance_id};
    },
    get_heap_u8: get_live_heap_u8,
    logger: console,
  });

  let pending_tt = globalThis.stkPendingTimeTrial || null;
  let can_auto_join_lobby = Boolean(
    !pending_tt &&
    globalThis.stkLanBridge &&
    typeof globalThis.stkLanBridge.isAvailable === "function" &&
    globalThis.stkLanBridge.isAvailable()
  );

  if (pending_tt) {
    discord_unavailable = false;
    hide_error_banner();
    start_time_trial_popout_tracking(pending_tt);
    let resume_source = globalThis.stkTimeTrialResumeSource || null;
    if (resume_source) {
      let current_instance_id = get_current_discord_instance_id();
      log_lifecycle("time_trial_popout_resumed", {
        resume_source,
        challenge_id: pending_tt.challenge_id || null,
        track: pending_tt.track || null,
        watch_best: Boolean(pending_tt.watch_best),
        had_local_hint: Boolean(popout_resume_hint),
        same_instance_as_hint:
          popout_resume_hint && popout_resume_hint.instance_id && current_instance_id
            ? popout_resume_hint.instance_id === current_instance_id
            : null,
        hint_age_ms: popout_resume_hint ? popout_resume_hint.age_ms : null,
        hint_had_unload: popout_resume_hint ? popout_resume_hint.had_unload : null,
      });
    }
    launch_context = {connect_to_lobby: false, time_trial: pending_tt};
    render_context_pill();
    render_quality_chip();
    update_progress_ui();
    if (!wasm_runtime_ready && !is_paused_for_quality) {
      set_loading_state({text: get_early_loading_label(), indeterminate: true});
    }
    if (manifest_promise && typeof manifest_promise.then === "function") {
      manifest_promise.then((manifest) => apply_track_backdrop(pending_tt, manifest)).catch(() => {});
    }
    if (!has_seen_tutorial()) {
      open_tutorial(0);
    }
    if (is_retry && wasm_runtime_ready) {
      provision_player_profile_if_ready();
      if (globalThis.stkDiscordParticipants && typeof globalThis.stkDiscordParticipants.start === "function") {
        globalThis.stkDiscordParticipants.start().catch((err) => {
          console.warn("Discord participant avatar sync failed:", err);
        });
      }
      if (!is_paused_for_quality) {
        prepare_game();
      }
    }
  }
  else if (can_auto_join_lobby) {
    discord_unavailable = false;
    hide_error_banner();
    stop_time_trial_popout_tracking({clear_storage: true});
    launch_context = {connect_to_lobby: true, time_trial: null};
    render_context_pill();
    render_quality_chip();
    update_progress_ui();
    if (!wasm_runtime_ready && !is_paused_for_quality) {
      set_loading_state({text: get_early_loading_label(), indeterminate: true});
    }
    preview_lobby_participants_early();
    // Start warming the Activity game server while WASM is still compiling.
    start_preconnect_if_needed();
    if (!has_seen_tutorial()) {
      open_tutorial(0);
    }
    if (is_retry && wasm_runtime_ready) {
      provision_player_profile_if_ready();
      if (globalThis.stkDiscordParticipants && typeof globalThis.stkDiscordParticipants.start === "function") {
        globalThis.stkDiscordParticipants.start().catch((err) => {
          console.warn("Discord participant avatar sync failed:", err);
        });
      }
      if (!is_paused_for_quality) {
        prepare_game();
      }
    }
  }
  else {
    discord_unavailable = true;
    render_context_pill();
    render_quality_chip();
    update_progress_ui();

    let has_frame_id = new URLSearchParams(window.location.search).has("frame_id");
    let reason = auth_status && auth_status.reason
      ? auth_status.reason
      : (has_frame_id ? "authorize_failed" : "not_in_discord");
    let retryable = Boolean(has_frame_id && (!auth_status || auth_status.retryable !== false));

    if (reason === "oauth_declined") {
      show_error_banner(i18n.t("discordAuthDeclinedBody"), {
        can_retry: true,
        retry_label: i18n.t("discordAuthRetry"),
        on_retry: retry_discord_auth,
      });
    }
    else if (retryable) {
      show_error_banner(i18n.t("discordAuthFailedBody"), {
        can_retry: true,
        retry_label: i18n.t("discordAuthRetry"),
        on_retry: retry_discord_auth,
      });
    }
    else {
      show_error_banner(i18n.t("discordUnavailableBody"), {can_retry: false});
    }

    log_lifecycle("discord_unavailable", {
      reason,
      stage: auth_status ? auth_status.stage : null,
      code: auth_status ? auth_status.code : null,
      retryable,
      is_retry,
      has_frame_id,
      has_auth: Boolean(globalThis.discordAuth && globalThis.discordAuth.user),
      has_token: Boolean(globalThis.discordAccessToken),
      has_instance_id: Boolean(globalThis.discordSdk && globalThis.discordSdk.instanceId),
    });
  }

  if (telemetry) telemetry.flush();
}

async function retry_discord_auth() {
  if (discord_auth_retrying || game_launched) return;
  discord_auth_retrying = true;
  discord_unavailable = false;
  hide_error_banner();
  render_quality_chip();
  set_loading_state({text: i18n.t("statusConnecting"), indeterminate: true});
  log_lifecycle("discord_auth_retry");

  try {
    if (!config.discord_client_id) {
      try {
        await load_config();
        log_lifecycle("config_loaded", {ws_enabled: Boolean(config.ws_enabled), is_retry: true});
      }
      catch (err) {
        console.error("Failed to reload /config.json:", err);
        log_lifecycle("config_load_failed", {
          is_retry: true,
          message: err && err.message ? err.message : String(err),
        });
      }
    }

    await init_discord(handle_early_token_result);
    finalize_discord_boot({is_retry: true});
  }
  catch (err) {
    console.error("Unexpected error while retrying Discord auth:", err);
    log_lifecycle("discord_auth_retry_error", {
      message: err && err.message ? err.message : String(err),
    });
    discord_unavailable = true;
    render_quality_chip();
    update_progress_ui();
    show_error_banner(i18n.t("discordAuthFailedBody"), {
      can_retry: true,
      retry_label: i18n.t("discordAuthRetry"),
      on_retry: retry_discord_auth,
    });
    if (telemetry) telemetry.flush();
  }
  finally {
    discord_auth_retrying = false;
  }
}

async function run_early_discord_boot() {
  set_loading_state({text: i18n.t("statusConnecting"), indeterminate: true});

  globalThis.stkDiscordPresence = create_discord_presence({
    get_discord_sdk: () => globalThis.discordSdk || null,
    get_discord_auth: () => globalThis.discordAuth || null,
    get_public_origin: () => globalThis.stkPublicOrigin || null,
    fetch_impl: (...args) => fetch(...args),
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
    on_snapshot: (snapshot) => {
      if (globalThis.stkPerfMonitor && typeof globalThis.stkPerfMonitor.onContextChange === "function") {
        globalThis.stkPerfMonitor.onContextChange(snapshot);
      }
    },
  });
  // Fire manifest, launch preview, asset index, data version, and config all at t = 0ms.
  manifest_promise = globalThis.stkDiscordPresence.loadManifest();
  fetch_launch_preview_early();
  prefetch_asset_manifest(selected_quality);
  let version_promise = get_data_version().catch(() => data_version);

  try {
    await load_config();
    log_lifecycle("config_loaded", {ws_enabled: Boolean(config.ws_enabled)});
  }
  catch (err) {
    console.error("Failed to load /config.json:", err);
    log_lifecycle("config_load_failed", {
      message: err && err.message ? err.message : String(err),
    });
    if (telemetry) telemetry.flush();
  }

  version_promise.then((version) => {
    try {
      if (telemetry) {
        telemetry.enrich({
          build_version: String(version),
          quality: selected_quality,
        });
      }
    }
    catch {}
  });

  await init_discord(handle_early_token_result);
  finalize_discord_boot({is_retry: false});
}

// ============================================================
// Emscripten Runtime Bootstrap (main)
// ============================================================
async function main() {
  globalThis.ready = true;
  wasm_runtime_ready = true;
  init_telemetry_collector();
  log_lifecycle("runtime_ready");

  if (!early_boot_promise) {
    early_boot_promise = run_early_discord_boot();
  }
  await early_boot_promise;

  provision_player_profile_if_ready();
  if (config.ws_enabled) {
    set_websocket_url(config.ws_proxy);
  }

  function call_reconnect_cpp_str(fn_name, req_id, arg1, text) {
    try {
      let alloc = Module && Module._stk_reconnect_alloc;
      let free = Module && Module._stk_reconnect_free;
      let fn = Module && Module[fn_name];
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
        let heap = get_live_heap_u8();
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
      console.warn("[lan-bridge] reconnect callback failed:", err);
    }
  }

  globalThis.stkReconnectLanBridge = (req_id) => {
    if (!globalThis.stkLanBridge || typeof globalThis.stkLanBridge.reconnect !== "function") {
      call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 0, "Discord multiplayer bridge is unavailable.");
      return;
    }
    log_lifecycle("lan_reconnect_start", {req_id});
    globalThis.stkLanBridge.reconnect({
      on_status: (st) => {
        call_reconnect_cpp_str("_stk_reconnect_on_status", req_id, undefined, st);
      },
    }).then(() => {
      log_lifecycle("lan_reconnect_ready", {req_id});
      call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 1, "");
    }).catch((err) => {
      let msg = err && err.message ? err.message : String(err);
      log_lifecycle("lan_reconnect_failed", {req_id, error: msg});
      if (telemetry) telemetry.flush();
      call_reconnect_cpp_str("_stk_reconnect_on_done", req_id, 0, msg);
    });
  };

  globalThis.stkDiscordAvatars = create_discord_avatar_cache({
    fetch_impl: (...args) => fetch(...args),
    get_fs: () => (typeof FS !== "undefined" ? FS : null),
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
  });

  globalThis.stkDiscordParticipants = create_participant_avatar_sync({
    avatar_cache: globalThis.stkDiscordAvatars,
    fetch_impl: (...args) => fetch(...args),
    get_discord_sdk: () => globalThis.discordSdk || null,
    get_discord_auth: () => globalThis.discordAuth || null,
    get_session_token: () => globalThis.discordSessionToken || null,
    get_guild_member: () => globalThis.discordGuildMember || null,
    get_module: () => Module,
    get_heap_u8: get_live_heap_u8,
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
    on_participants: (participants) => {
      lobby_participants = Array.isArray(participants) ? participants : [];
      render_context_pill();
    },
  });
  globalThis.stkDiscordParticipants.start().catch((err) => {
    console.warn("Discord participant avatar sync failed:", err);
  });

  globalThis.stkTimeTrials = create_time_trials_bridge({
    fetch_impl: (...args) => fetch(...args),
    get_session_token: () => globalThis.discordSessionToken || null,
    get_pending: () => globalThis.stkPendingTimeTrial || null,
    get_fs: () => (typeof FS !== "undefined" ? FS : null),
    get_module: () => Module,
    get_heap_u8: get_live_heap_u8,
    gzip_impl: (bytes) => pako.gzip(bytes),
    ungzip_impl: (bytes) => pako.ungzip(bytes),
    avatar_cache: globalThis.stkDiscordAvatars,
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
  });

  globalThis.stkAchievements = create_achievements_bridge({
    fetch_impl: (...args) => fetch(...args),
    get_session_token: () => globalThis.discordSessionToken || null,
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
  });

  if (launch_context && !discord_unavailable && !is_paused_for_quality) {
    prepare_game();
  }
}

// ============================================================
// Global Bridges & Early Initialization
// ============================================================
Module["canvas"] = document.getElementById("canvas");
Module["canvas"].addEventListener("webglcontextcreationerror", (e) => {
  let message = "webglcontextcreationerror: " + e.statusMessage;
  if (telemetry) {
    telemetry.record({level: "error", source: "error", message});
    telemetry.flush();
  }
  console.error(message);
}, false);
Module["canvas"].addEventListener("webglcontextlost", () => {
  if (telemetry) {
    telemetry.record({level: "error", source: "error", message: "webglcontextlost"});
    telemetry.flush();
  }
}, false);
Module["canvas"].addEventListener("webglcontextrestored", () => {
  if (telemetry) {
    telemetry.record({level: "info", source: "engine", message: "webglcontextrestored"});
  }
}, false);

globalThis.main = main;
globalThis.sync_idbfs = sync_idbfs;
globalThis.load_idbfs = load_idbfs;
globalThis.stkIsMobileTouch = () =>
  detect_mobile_touch({
    search: window.location.search,
    global_scope: globalThis,
    navigator_obj: navigator,
  });

globalThis.stkMotionSensors = create_motion_sensor_bridge({
  global_scope: globalThis,
  is_mobile_touch: () => globalThis.stkIsMobileTouch(),
  logger: console,
  on_stats: (stats) => {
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

globalThis.stkKeyboardLayout = create_keyboard_layout_store({
  global_scope: globalThis,
});

globalThis.stkViewport = create_viewport_tracker({
  global_scope: globalThis,
});

pip_controller = create_pip_controller({
  get_discord_sdk: () => globalThis.discordSdk || null,
  document_obj: document,
  on_state_change: handle_pip_state_change,
  logger: console,
  on_lifecycle: log_lifecycle,
});
pip_controller.attach().catch((err) => {
  console.warn("PIP visibility listener attach failed:", err);
});
globalThis.stkPipController = pip_controller;

globalThis.stkPerfMonitor = create_perf_monitor({
  global_scope: globalThis,
  get_telemetry: () => telemetry,
  get_context: () =>
    globalThis.stkDiscordPresence && typeof globalThis.stkDiscordPresence.getSnapshot === "function"
      ? globalThis.stkDiscordPresence.getSnapshot()
      : null,
  get_canvas: () => Module["canvas"],
  get_heap_u8: get_live_heap_u8,
  get_lan_stats: () =>
    globalThis.stkLanBridge && typeof globalThis.stkLanBridge.getStats === "function"
      ? globalThis.stkLanBridge.getStats()
      : null,
});

let scoreboard_sharer = create_scoreboard_sharer({
  get_canvas: () => Module["canvas"],
  global_scope: globalThis,
  fetch_impl: (...args) => fetch(...args),
  logger: console,
  on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
});
globalThis.stkShareScoreboard = () => scoreboard_sharer.capture_and_share();
globalThis.stkIsDiscordShareAvailable = () => is_discord_share_available(globalThis);

// Render initial UI immediately so players see the STK stage before WASM compiles.
sync_saved_control_prefs();
document.documentElement.lang = i18n.locale;
render_all_ui();

init_telemetry_collector();
emit_environment_diagnostics();

function load_emscripten_runtime() {
  if (emscripten_script_el && emscripten_script_el.parentNode) {
    emscripten_script_el.parentNode.removeChild(emscripten_script_el);
  }
  let script = document.createElement("script");
  script.src = "/game/supertuxkart.js";
  script.async = true;
  script.onload = () => {
    if (typeof globalThis.run === "function") {
      let real_run = globalThis.run;
      globalThis.run = (args) => {
        if (globalThis.ready) {
          real_run(args);
        }
        globalThis.ready = true;
      };
    }
  };
  script.onerror = () => {
    if (telemetry) {
      telemetry.record({
        level: "error",
        source: "error",
        message: "Failed to load /game/supertuxkart.js",
      });
      telemetry.flush();
    }
    show_error_banner(i18n.t("statusFailed"), {
      can_retry: true,
      on_retry: () => {
        set_loading_state({text: i18n.t("statusEngine"), indeterminate: true});
        load_emscripten_runtime();
      },
    });
  };
  emscripten_script_el = script;
  document.head.appendChild(script);
}

// Consume any short-lived Time Trial pop-out resume hint at t = 0ms before
// OAuth/WASM startup so reload latency is measured accurately at iframe boot.
{
  let boot_channel_id = get_current_discord_channel_id();
  if (boot_channel_id) {
    popout_resume_hint = consume_time_trial_popout_hint({channel_id: boot_channel_id});
  }
}

// Start /api/launch-preview, presence manifest, config, and Discord auth FIRST
// so they enter the network queue ahead of supertuxkart.js / supertuxkart.wasm.
early_boot_promise = run_early_discord_boot();
load_emscripten_runtime();

let runtime_ready_watchdog = setTimeout(() => {
  if (!globalThis.ready && telemetry) {
    telemetry.record({
      level: "error",
      source: "error",
      message: "Emscripten runtime did not become ready within 20s (possible wasm-instantiate stall or abort).",
    });
    telemetry.flush();
  }
}, 20000);

let poll_runtime_interval = setInterval(() => {
  if (globalThis.ready) {
    clearTimeout(runtime_ready_watchdog);
    clearInterval(poll_runtime_interval);
    main().catch((err) => {
      console.error("Fatal error during WASM bootstrap:", err);
      if (telemetry) {
        telemetry.record({
          level: "error",
          source: "error",
          message: `main() failed: ${err && err.stack ? err.stack : String(err)}`,
        });
        telemetry.flush();
      }
      show_error_banner(
        `${i18n.t("statusFailed")}: ${err && err.message ? err.message : String(err)}`,
        {can_retry: true}
      );
    });
  }
}, 100);
