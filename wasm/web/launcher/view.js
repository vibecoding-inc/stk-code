// Launcher DOM view controller: renders the controls stage, context pill,
// progress bar, error banner, PiP overlay, quality & tutorial modals, and
// binds all launcher UI interactions.

import { estimate_quality_size_mb } from "../asset-loader.js";
import {
  KEYBOARD_LAYOUT_DEFAULT,
  KEYBOARD_LAYOUT_WASD,
} from "../keyboard-layout.js";
import {
  create_translator,
  resolve_launcher_locale,
} from "../launcher-i18n.js";
import {
  DEFAULT_BACKDROP_URL,
  VALID_QUALITIES,
  describe_launch_mode,
  resolve_track_backdrop_url,
} from "../launcher-state.js";
import {
  get_active_asset_target,
  get_launch_button_label,
} from "./store.js";

export function escape_html(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function create_launcher_view({
  store,
  document_obj = typeof document !== "undefined" ? document : null,
  window_obj = typeof window !== "undefined" ? window : null,
  global_scope = globalThis,
  is_mobile_ui = () => false,
  get_pip_state = () => ({in_pip: false}),
  get_cached_manifest_value = () => null,
  log_lifecycle = () => {},
  on_gyro_selected = () => {},
  image_factory = () => new Image(),
} = {}) {
  const by_id = (id) => (document_obj ? document_obj.getElementById(id) : null);

  let els = {
    info_container: by_id("info_container"),
    stk_backdrop: by_id("stk_backdrop"),
    race_transition: by_id("race_transition"),
    race_transition_backdrop: by_id("race_transition_backdrop"),
    pip_overlay: by_id("pip_overlay"),
    pip_backdrop: by_id("pip_backdrop"),
    pip_status_text: by_id("pip_status_text"),
    context_pill: by_id("context_pill"),
    context_tag: by_id("context_tag"),
    context_avatars: by_id("context_avatars"),
    context_title: by_id("context_title"),
    context_sub: by_id("context_sub"),
    quality_chip: by_id("quality_chip"),
    quality_chip_label: by_id("quality_chip_label"),
    quality_chip_value: by_id("quality_chip_value"),
    quality_chip_action: by_id("quality_chip_action"),
    help_btn: by_id("help_btn"),
    controls_heading: by_id("controls_heading"),
    saved_toast: by_id("saved_toast"),
    control_switcher_mount: by_id("control_switcher_mount"),
    controls_body: by_id("controls_body"),
    tip_strip: by_id("tip_strip"),
    tip_badge: by_id("tip_badge"),
    tip_text: by_id("tip_text"),
    tip_next_cue: by_id("tip_next_cue"),
    progress_block: by_id("progress_block"),
    status_text: by_id("status_text"),
    progress_percent: by_id("progress_percent"),
    progress_fill: by_id("progress_fill"),
    launch_block: by_id("launch_block"),
    start_button: by_id("start_button"),
    start_button_text: by_id("start_button_text"),
    error_block: by_id("error_block"),
    error_text: by_id("error_text"),
    retry_button: by_id("retry_button"),
    retry_button_text: by_id("retry_button_text"),
    credit_stk: by_id("credit_stk"),
    credit_wasm: by_id("credit_wasm"),
    credit_activity: by_id("credit_activity"),

    quality_modal: by_id("quality_modal"),
    quality_modal_title: by_id("quality_modal_title"),
    quality_modal_badge: by_id("quality_modal_badge"),
    quality_modal_hint: by_id("quality_modal_hint"),
    quality_option_list: by_id("quality_option_list"),
    quality_resume_btn: by_id("quality_resume_btn"),
    quality_resume_text: by_id("quality_resume_text"),
    quality_apply_btn: by_id("quality_apply_btn"),
    quality_apply_text: by_id("quality_apply_text"),

    tutorial_modal: by_id("tutorial_modal"),
    tutorial_modal_title: by_id("tutorial_modal_title"),
    tutorial_dots: by_id("tutorial_dots"),
    tutorial_body: by_id("tutorial_body"),
    tutorial_progress_label: by_id("tutorial_progress_label"),
    tutorial_progress_fill: by_id("tutorial_progress_fill"),
    tutorial_progress_pct: by_id("tutorial_progress_pct"),
    tutorial_skip_btn: by_id("tutorial_skip_btn"),
    tutorial_skip_text: by_id("tutorial_skip_text"),
    tutorial_back_btn: by_id("tutorial_back_btn"),
    tutorial_back_text: by_id("tutorial_back_text"),
    tutorial_next_btn: by_id("tutorial_next_btn"),
    tutorial_next_text: by_id("tutorial_next_text"),
  };

  let saved_toast_timer = null;

  function get_quality_display_name(q) {
    if (q === "high") return store.i18n.t("qualityHigh");
    if (q === "mid") return store.i18n.t("qualityMid");
    return store.i18n.t("qualityLow");
  }

  function get_desktop_keys() {
    if (store.active_desktop_layout === "wasd") {
      return {
        move: ["W", "A", "S", "D"],
        item: store.i18n.t("keySpace"),
        drift: store.i18n.t("keyShift"),
        nitro: "Q",
        look: "E",
        rescue: store.i18n.t("keyBksp"),
        pause: store.i18n.t("keyEsc"),
      };
    }
    return {
      move: ["↑", "←", "↓", "→"],
      item: store.i18n.t("keySpace"),
      drift: "V",
      nitro: "N",
      look: "B",
      rescue: store.i18n.t("keyBksp"),
      pause: store.i18n.t("keyEsc"),
    };
  }

  function sync_saved_control_prefs() {
    try {
      if (global_scope.stkKeyboardLayout && typeof global_scope.stkKeyboardLayout.getSavedLayout === "function") {
        let saved_kbd = global_scope.stkKeyboardLayout.getSavedLayout();
        if (saved_kbd === KEYBOARD_LAYOUT_WASD) {
          store.active_desktop_layout = "wasd";
        }
        else if (saved_kbd === KEYBOARD_LAYOUT_DEFAULT) {
          store.active_desktop_layout = "arrows";
        }
      }
    }
    catch {}

    try {
      if (global_scope.stkMotionSensors && typeof global_scope.stkMotionSensors.getSavedControlMode === "function") {
        let saved_mode = global_scope.stkMotionSensors.getSavedControlMode();
        if (saved_mode === 3) {
          store.active_mobile_steer = "gyro";
        }
        else if (saved_mode === 1) {
          store.active_mobile_steer = "wheel";
        }
        else {
          store.active_mobile_steer = "arcade";
        }
      }
    }
    catch {}
  }

  function flash_saved_toast() {
    if (!els.saved_toast) return;
    els.saved_toast.textContent = store.i18n.t("saved");
    els.saved_toast.classList.add("is-shown");
    if (saved_toast_timer) clearTimeout(saved_toast_timer);
    saved_toast_timer = setTimeout(() => {
      els.saved_toast.classList.remove("is-shown");
    }, 1400);
  }

  function render_control_switcher_html() {
    if (is_mobile_ui()) {
      let arcade_active = store.active_mobile_steer === "arcade";
      let wheel_active = store.active_mobile_steer === "wheel";
      let gyro_active = store.active_mobile_steer === "gyro";
      return `
      <span class="switch-prompt">${escape_html(store.i18n.t("steeringMode"))}</span>
      <div class="stk-mode-switch" role="radiogroup" aria-label="${escape_html(store.i18n.t("steeringMode"))}">
        <button type="button" class="stk-mode-opt ${arcade_active ? "is-active" : ""}" data-set-steer="arcade" aria-pressed="${arcade_active}">
          <img src="/ui/gamepad.png" alt="">
          <span>${escape_html(store.i18n.t("arcade"))}</span>
        </button>
        <button type="button" class="stk-mode-opt ${wheel_active ? "is-active" : ""}" data-set-steer="wheel" aria-pressed="${wheel_active}">
          <img src="/ui/steering_wheel.png" alt="">
          <span>${escape_html(store.i18n.t("wheel"))}</span>
        </button>
        <button type="button" class="stk-mode-opt ${gyro_active ? "is-active" : ""}" data-set-steer="gyro" aria-pressed="${gyro_active}">
          <img src="/ui/gyroscope_icon.png" alt="">
          <span>${escape_html(store.i18n.t("gyro"))}</span>
        </button>
      </div>
    `;
    }

    let wasd_active = store.active_desktop_layout === "wasd";
    return `
    <span class="switch-prompt">${escape_html(store.i18n.t("chooseLayout"))}</span>
    <div class="stk-mode-switch" role="radiogroup" aria-label="${escape_html(store.i18n.t("chooseLayout"))}">
      <button type="button" class="stk-mode-opt ${wasd_active ? "is-active" : ""}" data-set-kbd="wasd" aria-pressed="${wasd_active}">
        <span>${escape_html(store.i18n.t("wasd"))}</span>
      </button>
      <button type="button" class="stk-mode-opt ${!wasd_active ? "is-active" : ""}" data-set-kbd="arrows" aria-pressed="${!wasd_active}">
        <span>${escape_html(store.i18n.t("arrows"))}</span>
      </button>
    </div>
  `;
  }

  function render_controls_stage() {
    let mobile = is_mobile_ui();
    if (els.controls_heading) {
      els.controls_heading.textContent = mobile ? store.i18n.t("touchControlsTitle") : store.i18n.t("controlsTitle");
    }
    if (els.control_switcher_mount) {
      els.control_switcher_mount.innerHTML = render_control_switcher_html();
    }
    if (!els.controls_body) return;

    if (mobile) {
      let is_gyro = store.active_mobile_steer === "gyro";
      let is_arcade = store.active_mobile_steer === "arcade";
      let steer_icon = is_gyro
        ? "/ui/gyroscope_icon.png"
        : (is_arcade ? "/ui/gamepad.png" : "/ui/steering_wheel.png");
      let steer_title = is_gyro
        ? store.i18n.t("gyroTitle")
        : (is_arcade ? store.i18n.t("arcadeTitle") : store.i18n.t("wheelTitle"));
      let steer_desc = is_gyro
        ? store.i18n.t("gyroDesc")
        : (is_arcade ? store.i18n.t("arcadeDesc") : store.i18n.t("wheelDesc"));
      els.controls_body.innerHTML = `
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
            <span>${escape_html(store.i18n.t("brTitle"))}</span>
            <span class="mobile-top-mini">
              <span><img src="/ui/pause.png" alt="">${escape_html(store.i18n.t("topBarPause"))}</span>
              <span><img src="/ui/thunderbird_reset.png" alt="">${escape_html(store.i18n.t("topBarRescue"))}</span>
            </span>
          </div>
          <div class="mobile-br-grid">
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/gift.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(store.i18n.t("itemTitle"))}</span>
                <span class="br-cell-sub">${escape_html(store.i18n.t("itemSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/nitro.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(store.i18n.t("nitroTitle"))}</span>
                <span class="br-cell-sub">${escape_html(store.i18n.t("nitroSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/wing_mirror.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(store.i18n.t("mirrorTitle"))}</span>
                <span class="br-cell-sub">${escape_html(store.i18n.t("mirrorSub"))}</span>
              </span>
            </div>
            <div class="mobile-br-cell">
              <span class="touch-icon-circle"><img src="/ui/drift.png" alt=""></span>
              <span class="br-cell-text">
                <span class="br-cell-title">${escape_html(store.i18n.t("driftTitle"))}</span>
                <span class="br-cell-sub">${escape_html(store.i18n.t("driftSub"))}</span>
              </span>
            </div>
          </div>
        </div>
      </div>
    `;
      return;
    }

    let k = get_desktop_keys();
    els.controls_body.innerHTML = `
    <div class="desktop-kbd-grid">
      <div class="kbd-cluster-box">
        <div class="wasd-cluster">
          <span></span><span class="keycap is-accent">${escape_html(k.move[0])}</span><span></span>
          <span class="keycap is-accent">${escape_html(k.move[1])}</span>
          <span class="keycap is-accent">${escape_html(k.move[2])}</span>
          <span class="keycap is-accent">${escape_html(k.move[3])}</span>
        </div>
        <span class="kbd-cluster-caption">${escape_html(store.i18n.t("driveSteer"))}</span>
      </div>

      <div class="kbd-actions-grid">
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.item)}</span><span>${escape_html(store.i18n.t("firePowerup"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.drift)}</span><span>${escape_html(store.i18n.t("driftSkid"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.nitro)}</span><span>${escape_html(store.i18n.t("nitroBoost"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.look)}</span><span>${escape_html(store.i18n.t("lookBack"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.rescue)}</span><span>${escape_html(store.i18n.t("rescueKart"))}</span></div>
        <div class="kbd-action-row"><span class="keycap">${escape_html(k.pause)}</span><span>${escape_html(store.i18n.t("pauseMenu"))}</span></div>
      </div>
    </div>
  `;
  }

  function render_tip() {
    let tips = store.i18n.getTips();
    if (!tips || tips.length === 0) return;
    if (els.tip_badge) els.tip_badge.textContent = store.i18n.t("tipBadge");
    if (els.tip_text) els.tip_text.textContent = tips[store.tip_index % tips.length];
    if (els.tip_next_cue) els.tip_next_cue.textContent = `${store.i18n.t("nextTip")} ▸`;
  }

  function render_quality_chip() {
    if (els.quality_chip_label) els.quality_chip_label.textContent = store.i18n.t("qualityLabel");
    if (els.quality_chip_value) els.quality_chip_value.textContent = get_quality_display_name(store.selected_quality);
    if (els.quality_chip_action) {
      els.quality_chip_action.textContent = store.is_paused_for_quality
        ? store.i18n.t("paused")
        : store.i18n.t("change");
    }
    if (els.quality_chip) {
      els.quality_chip.disabled = store.game_launched || store.discord_unavailable;
    }
  }

  function render_context_pill() {
    if ((!store.discord_context_resolved && !store.preview_resolved) || store.discord_unavailable) {
      if (els.context_pill) els.context_pill.hidden = true;
      return;
    }
    if (els.context_pill) els.context_pill.hidden = false;

    let pending_tt = store.discord_context_resolved
      ? (store.launch_context ? store.launch_context.time_trial : (global_scope.stkPendingTimeTrial || null))
      : store.preview_time_trial;
    let desc = describe_launch_mode(pending_tt);

    if (els.context_tag) {
      els.context_tag.classList.remove("is-daily", "is-tt");
      if (desc.kind === "daily") {
        els.context_tag.classList.add("is-daily");
        els.context_tag.textContent = store.i18n.t("dailyTag", {num: desc.daily_number});
      }
      else if (desc.kind === "timetrial") {
        els.context_tag.classList.add("is-tt");
        els.context_tag.textContent = store.i18n.t("ttTag");
      }
      else {
        els.context_tag.textContent = store.i18n.t("lobbyTag");
      }
    }

    if (desc.kind === "daily" || desc.kind === "timetrial") {
      if (els.context_avatars) els.context_avatars.hidden = true;
      if (els.context_title) els.context_title.textContent = desc.track_name || store.i18n.t("ttTag");
      if (els.context_sub) {
        let sub_parts = [];
        if (desc.laps) {
          sub_parts.push(desc.laps === 1 ? store.i18n.t("lapSingular") : store.i18n.t("lapPlural", {laps: desc.laps}));
        }
        if (desc.kart_rule_label) {
          sub_parts.push(desc.kart_rule_label);
        }
        if (sub_parts.length > 0) {
          els.context_sub.textContent = sub_parts.join(" / ");
          els.context_sub.hidden = false;
        }
        else {
          els.context_sub.hidden = true;
        }
      }
      return;
    }

    // Activity Lobby mode: render live Discord participant avatars when available
    if (els.context_sub) els.context_sub.hidden = true;
    if (store.lobby_participants.length > 0) {
      if (els.context_avatars && document_obj) {
        els.context_avatars.innerHTML = "";
        let visible = store.lobby_participants.slice(0, 4);
        for (let p of visible) {
          let initial = (p.display_name || p.username || "?").trim().charAt(0).toUpperCase() || "?";
          if (p.avatar_url) {
            let img = document_obj.createElement("img");
            img.className = "avatar-img";
            img.src = p.avatar_url;
            img.alt = p.display_name || "";
            img.onerror = () => {
              let span = document_obj.createElement("span");
              span.className = "avatar-fallback";
              span.textContent = initial;
              img.replaceWith(span);
            };
            els.context_avatars.appendChild(img);
          }
          else {
            let span = document_obj.createElement("span");
            span.className = "avatar-fallback";
            span.textContent = initial;
            els.context_avatars.appendChild(span);
          }
        }
        els.context_avatars.hidden = false;
      }
      if (els.context_title) {
        els.context_title.textContent = store.i18n.t("lobbyCount", {count: store.lobby_participants.length});
      }
    }
    else {
      if (els.context_avatars) els.context_avatars.hidden = true;
      if (els.context_title) els.context_title.textContent = store.i18n.t("lobbyWaiting");
    }
  }

  function render_credits() {
    if (els.credit_stk) els.credit_stk.innerHTML = store.i18n.t("creditsStk");
    if (els.credit_wasm) els.credit_wasm.innerHTML = store.i18n.t("creditsWasm");
    if (els.credit_activity) els.credit_activity.innerHTML = store.i18n.t("creditsActivity");
  }

  function update_progress_ui() {
    if (els.status_text) els.status_text.textContent = store.last_progress.text;
    let clamped = typeof store.last_progress.percent === "number"
      ? Math.max(0, Math.min(100, store.last_progress.percent))
      : 0;
    let pct_str = !store.last_progress.indeterminate && typeof store.last_progress.percent === "number"
      ? `${Math.round(clamped)}%`
      : "";

    if (els.progress_percent) els.progress_percent.textContent = pct_str;
    if (els.progress_fill) {
      els.progress_fill.classList.toggle(
        "is-indeterminate",
        Boolean(store.last_progress.indeterminate) && !store.last_progress.paused
      );
      els.progress_fill.classList.toggle("is-paused", Boolean(store.last_progress.paused));
      els.progress_fill.style.width = store.last_progress.indeterminate && !store.last_progress.paused ? "" : `${clamped}%`;
    }

    // Mirror progress into the Tutorial modal's background bar
    if (els.tutorial_progress_label) {
      els.tutorial_progress_label.textContent = store.is_ready_to_launch
        ? store.i18n.t("tutReadyBanner")
        : store.i18n.t("tutBgLoading");
    }
    if (els.tutorial_progress_pct) {
      els.tutorial_progress_pct.textContent = store.is_ready_to_launch ? "100%" : pct_str;
    }
    if (els.tutorial_progress_fill) {
      let indet = !store.is_ready_to_launch && Boolean(store.last_progress.indeterminate) && !store.last_progress.paused;
      els.tutorial_progress_fill.classList.toggle("is-indeterminate", indet);
      els.tutorial_progress_fill.classList.toggle("is-paused", Boolean(store.last_progress.paused));
      els.tutorial_progress_fill.style.width = store.is_ready_to_launch ? "100%" : (indet ? "" : `${clamped}%`);
    }

    if (els.progress_block) {
      els.progress_block.hidden = store.is_ready_to_launch || store.discord_unavailable;
    }
    if (els.launch_block) {
      els.launch_block.hidden = !store.is_ready_to_launch || store.discord_unavailable;
    }
    if (els.start_button_text) {
      els.start_button_text.textContent = get_launch_button_label(store);
    }
    if (els.start_button) {
      els.start_button.disabled = store.game_launched || !store.is_ready_to_launch;
    }
  }

  function set_loading_state({text, percent = null, indeterminate = false, paused = false}) {
    if (typeof text === "string") store.last_progress.text = text;
    store.last_progress.percent = percent;
    store.last_progress.indeterminate = indeterminate;
    store.last_progress.paused = paused;
    update_progress_ui();
  }

  function show_error_banner(message, {can_retry = false, retry_label = null, on_retry = null} = {}) {
    if (!els.error_block || !els.error_text) return;
    els.error_text.textContent = message;
    els.error_block.hidden = false;
    store.retry_action = can_retry ? (typeof on_retry === "function" ? on_retry : null) : null;
    if (els.retry_button) {
      els.retry_button.hidden = !can_retry;
    }
    if (els.retry_button_text) {
      els.retry_button_text.textContent = retry_label || store.i18n.t("retry");
    }
  }

  function hide_error_banner() {
    store.retry_action = null;
    if (els.error_block) els.error_block.hidden = true;
  }

  function render_pip_overlay() {
    if (!els.pip_overlay) return;
    let state = get_pip_state() || {in_pip: false};
    if (els.pip_status_text) {
      els.pip_status_text.textContent = store.game_launched ? store.i18n.t("pipPaused") : store.i18n.t("pipLoading");
    }
    els.pip_overlay.hidden = !state.in_pip;
  }

  function render_quality_modal() {
    if (!els.quality_modal) return;
    els.quality_modal.hidden = !store.is_paused_for_quality;
    if (!store.is_paused_for_quality) return;

    if (els.quality_modal_title) els.quality_modal_title.textContent = store.i18n.t("qualityTitle");
    if (els.quality_modal_badge) els.quality_modal_badge.textContent = store.i18n.t("qualityPausedBadge");
    if (els.quality_modal_hint) els.quality_modal_hint.textContent = store.i18n.t("qualityHint");
    if (els.quality_resume_text) els.quality_resume_text.textContent = store.i18n.t("resume");
    if (els.quality_apply_text) els.quality_apply_text.textContent = store.i18n.t("applyContinue");

    if (!els.quality_option_list) return;
    let asset_target = get_active_asset_target(store);
    els.quality_option_list.innerHTML = VALID_QUALITIES.map((q) => {
      let is_cached = Boolean(store.cached_qualities[q]);
      let is_rec = q === store.recommended_quality;
      let tag_text = is_cached
        ? store.i18n.t("qualityCached")
        : (is_rec
            ? store.i18n.t("qualityRecommended")
            : (q === "low" ? store.i18n.t("qualityFastest") : store.i18n.t("qualitySharpest")));
      let selected = store.draft_quality === q;
      let size_mb = estimate_quality_size_mb({
        quality: q,
        manifest: get_cached_manifest_value(q),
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
    if (!els.tutorial_modal) return;
    els.tutorial_modal.hidden = !store.tutorial_open;
    if (!store.tutorial_open) return;

    let mobile = is_mobile_ui();
    let k = get_desktop_keys();
    let steps = [
      {
        title: mobile ? store.i18n.t("touchControlsTitle") : store.i18n.t("controlsTitle"),
        html: `
        <p style="margin-bottom:10px">${escape_html(mobile ? store.i18n.t("tutStep1Mobile") : store.i18n.t("tutStep1Desktop"))}</p>
        <div style="display:flex;justify-content:center;margin-bottom:10px">${render_control_switcher_html()}</div>
        ${mobile
          ? `
            <div class="mobile-br-grid">
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/gift.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(store.i18n.t("itemTitle"))}</span><span class="br-cell-sub">${escape_html(store.i18n.t("itemSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/nitro.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(store.i18n.t("nitroTitle"))}</span><span class="br-cell-sub">${escape_html(store.i18n.t("nitroSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/wing_mirror.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(store.i18n.t("mirrorTitle"))}</span><span class="br-cell-sub">${escape_html(store.i18n.t("mirrorSub"))}</span></span>
              </div>
              <div class="mobile-br-cell">
                <span class="touch-icon-circle" style="width:30px;height:30px"><img src="/ui/drift.png" alt=""></span>
                <span class="br-cell-text"><span class="br-cell-title">${escape_html(store.i18n.t("driftTitle"))}</span><span class="br-cell-sub">${escape_html(store.i18n.t("driftSub"))}</span></span>
              </div>
            </div>
          `
          : `
            <div class="kbd-actions-grid">
              <div class="kbd-action-row"><span class="keycap is-accent">${escape_html(k.move.join(""))}</span><span>${escape_html(store.i18n.t("driveSteer"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.item)}</span><span>${escape_html(store.i18n.t("firePowerup"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.drift)}</span><span>${escape_html(store.i18n.t("driftSkid"))}</span></div>
              <div class="kbd-action-row"><span class="keycap">${escape_html(k.nitro)}</span><span>${escape_html(store.i18n.t("nitroBoost"))}</span></div>
            </div>
          `}
      `,
      },
      {
        title: store.i18n.t("tutStep2Title"),
        html: `
        <p style="margin-bottom:8px">${store.i18n.t("tutStep2Body1")}</p>
        <p>${mobile ? store.i18n.t("tutStep2Body2Mobile") : store.i18n.t("tutStep2Body2Desktop", {key: escape_html(k.drift)})}</p>
      `,
      },
      {
        title: store.i18n.t("tutStep3Title"),
        html: `
        <p style="margin-bottom:8px">${store.i18n.t("tutStep3Body1")}</p>
        <p>${mobile ? store.i18n.t("tutStep3Body2Mobile") : store.i18n.t("tutStep3Body2Desktop")}</p>
      `,
      },
    ];

    let idx = Math.max(0, Math.min(steps.length - 1, store.tutorial_step));
    store.tutorial_step = idx;
    let cur = steps[idx];
    let is_last = idx === steps.length - 1;

    if (els.tutorial_modal_title) els.tutorial_modal_title.textContent = cur.title;
    if (els.tutorial_body) els.tutorial_body.innerHTML = cur.html;
    if (els.tutorial_dots) {
      els.tutorial_dots.innerHTML = steps
        .map((_, i) => `<span class="tut-step-pill ${i === idx ? "is-active" : ""}" data-tut-step="${i}"></span>`)
        .join("");
    }
    if (els.tutorial_skip_text) els.tutorial_skip_text.textContent = store.i18n.t("skip");
    if (els.tutorial_back_btn) els.tutorial_back_btn.hidden = idx === 0;
    if (els.tutorial_back_text) els.tutorial_back_text.textContent = store.i18n.t("back");
    if (els.tutorial_next_btn) {
      els.tutorial_next_btn.classList.toggle("stk-btn-green", is_last);
    }
    if (els.tutorial_next_text) {
      els.tutorial_next_text.textContent = is_last
        ? (store.is_ready_to_launch ? get_launch_button_label(store) : store.i18n.t("gotIt"))
        : store.i18n.t("next");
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
      search: window_obj && window_obj.location ? window_obj.location.search : "",
      discord_auth: global_scope.discordAuth || null,
      discord_sdk: global_scope.discordSdk || null,
      navigator_obj: global_scope.navigator || null,
    });
    if (next_locale !== store.i18n.locale) {
      store.i18n = create_translator(next_locale);
      if (document_obj && document_obj.documentElement) {
        document_obj.documentElement.lang = store.i18n.locale;
      }
    }
    render_all_ui();
  }

  function apply_track_backdrop(pending_tt, manifest) {
    if (!els.stk_backdrop) return;
    let url = resolve_track_backdrop_url(pending_tt, manifest);
    if (url === DEFAULT_BACKDROP_URL) return;
    let probe = image_factory();
    probe.onload = () => {
      let css_bg = `url("${url}")`;
      els.stk_backdrop.style.backgroundImage = css_bg;
      if (els.race_transition_backdrop) {
        els.race_transition_backdrop.style.backgroundImage = css_bg;
      }
      if (els.pip_backdrop) {
        els.pip_backdrop.style.backgroundImage = css_bg;
      }
    };
    probe.src = url;
  }

  function handle_set_keyboard_layout(layout_name) {
    let next = layout_name === "wasd" ? "wasd" : "arrows";
    store.active_desktop_layout = next;
    try {
      if (global_scope.stkKeyboardLayout && typeof global_scope.stkKeyboardLayout.setSavedLayout === "function") {
        global_scope.stkKeyboardLayout.setSavedLayout(
          next === "wasd" ? KEYBOARD_LAYOUT_WASD : KEYBOARD_LAYOUT_DEFAULT
        );
      }
    }
    catch {}
    log_lifecycle("launcher_keyboard_layout_changed", {layout: next});
    render_controls_stage();
    if (store.tutorial_open) render_tutorial_modal();
    flash_saved_toast();
  }

  function handle_set_mobile_steering(steer_name) {
    let next = steer_name === "gyro" ? "gyro" : (steer_name === "wheel" ? "wheel" : "arcade");
    store.active_mobile_steer = next;
    try {
      if (global_scope.stkMotionSensors && typeof global_scope.stkMotionSensors.setSavedControlMode === "function") {
        let mode_code = next === "gyro" ? 3 : (next === "wheel" ? 1 : 4);
        global_scope.stkMotionSensors.setSavedControlMode(mode_code);
      }
    }
    catch {}
    if (next === "gyro") {
      on_gyro_selected();
    }
    log_lifecycle("launcher_mobile_steering_changed", {mode: next});
    render_controls_stage();
    if (store.tutorial_open) render_tutorial_modal();
    flash_saved_toast();
  }

  function hide_modals() {
    if (els.quality_modal) els.quality_modal.hidden = true;
    if (els.tutorial_modal) els.tutorial_modal.hidden = true;
  }

  function set_start_button_disabled(disabled) {
    if (els.start_button) els.start_button.disabled = Boolean(disabled);
  }

  function fade_out_launcher() {
    if (!els.info_container) return;
    els.info_container.classList.add("is-fading");
    setTimeout(() => {
      els.info_container.style.zIndex = 0;
      els.info_container.style.display = "none";
    }, 240);
  }

  function bind_events({
    on_open_quality_picker,
    on_close_quality_picker,
    on_open_tutorial,
    on_close_tutorial,
    on_launch,
    on_prepare_game,
  }) {
    if (els.quality_chip) {
      els.quality_chip.addEventListener("click", () => on_open_quality_picker());
    }
    if (els.quality_resume_btn) {
      els.quality_resume_btn.addEventListener("click", () => on_close_quality_picker({apply: false}));
    }
    if (els.quality_apply_btn) {
      els.quality_apply_btn.addEventListener("click", () => on_close_quality_picker({apply: true}));
    }
    if (els.quality_option_list) {
      els.quality_option_list.addEventListener("click", (e) => {
        let btn = e.target.closest("[data-pick-quality]");
        if (!btn) return;
        store.draft_quality = btn.dataset.pickQuality;
        render_quality_modal();
      });
    }

    if (els.help_btn) {
      els.help_btn.addEventListener("click", () => on_open_tutorial(0));
    }
    if (els.tutorial_skip_btn) {
      els.tutorial_skip_btn.addEventListener("click", () => on_close_tutorial({launch_if_ready: false}));
    }
    if (els.tutorial_back_btn) {
      els.tutorial_back_btn.addEventListener("click", () => {
        store.tutorial_step = Math.max(0, store.tutorial_step - 1);
        render_tutorial_modal();
      });
    }
    if (els.tutorial_next_btn) {
      els.tutorial_next_btn.addEventListener("click", () => {
        if (store.tutorial_step >= 2) {
          on_close_tutorial({launch_if_ready: true});
        }
        else {
          store.tutorial_step += 1;
          render_tutorial_modal();
        }
      });
    }
    if (els.tutorial_dots) {
      els.tutorial_dots.addEventListener("click", (e) => {
        let pill = e.target.closest("[data-tut-step]");
        if (!pill) return;
        store.tutorial_step = Number(pill.dataset.tutStep) || 0;
        render_tutorial_modal();
      });
    }

    // Delegated control-switcher clicks (works in both main card and tutorial modal)
    if (els.info_container) {
      els.info_container.addEventListener("click", (e) => {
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

    if (els.tip_strip) {
      let cycle_tip = () => {
        let tips = store.i18n.getTips();
        if (tips.length > 0) {
          store.tip_index = (store.tip_index + 1) % tips.length;
          render_tip();
        }
      };
      els.tip_strip.addEventListener("click", cycle_tip);
      els.tip_strip.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          cycle_tip();
        }
      });
    }

    if (els.start_button) {
      els.start_button.addEventListener("click", () => on_launch());
    }

    if (els.retry_button) {
      els.retry_button.addEventListener("click", () => {
        let action = store.retry_action;
        hide_error_banner();
        if (typeof action === "function") {
          action();
        }
        else {
          on_prepare_game();
        }
      });
    }

    // Allow Enter / Space to launch on desktop when ready and no modal is open.
    if (window_obj && typeof window_obj.addEventListener === "function") {
      window_obj.addEventListener("keydown", (e) => {
        if (store.game_launched || !store.is_ready_to_launch || store.is_paused_for_quality || store.tutorial_open) return;
        if (e.target && (e.target.tagName === "BUTTON" || e.target.tagName === "A")) return;
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          on_launch();
        }
      });
    }
  }

  return {
    els,
    sync_saved_control_prefs,
    flash_saved_toast,
    render_control_switcher_html,
    render_controls_stage,
    render_tip,
    render_quality_chip,
    render_context_pill,
    render_credits,
    update_progress_ui,
    set_loading_state,
    show_error_banner,
    hide_error_banner,
    render_pip_overlay,
    render_quality_modal,
    render_tutorial_modal,
    render_all_ui,
    update_locale_from_environment,
    apply_track_backdrop,
    handle_set_keyboard_layout,
    handle_set_mobile_steering,
    hide_modals,
    set_start_button_disabled,
    fade_out_launcher,
    bind_events,
  };
}
