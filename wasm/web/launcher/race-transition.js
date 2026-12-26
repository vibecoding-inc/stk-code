// Blurred track-backdrop race transition controller and C++ PiP pause wiring.

export function create_race_transition_controller({
  race_transition_el,
  race_transition_backdrop_el = null,
  stk_backdrop_el = null,
  raf = typeof requestAnimationFrame === "function" ? requestAnimationFrame : null,
  cancel_raf = typeof cancelAnimationFrame === "function" ? cancelAnimationFrame : null,
  set_timeout = setTimeout,
  clear_timeout = clearTimeout,
  safety_ms = 12_000,
  fade_ms = 240,
} = {}) {
  let hide_timer = null;
  let safety_timer = null;
  let hide_raf = null;
  let active = false;

  function clear_timers() {
    if (hide_timer !== null) {
      clear_timeout(hide_timer);
      hide_timer = null;
    }
    if (safety_timer !== null) {
      clear_timeout(safety_timer);
      safety_timer = null;
    }
    if (hide_raf !== null && typeof cancel_raf === "function") {
      cancel_raf(hide_raf);
      hide_raf = null;
    }
  }

  function show() {
    if (!race_transition_el) return;
    clear_timers();
    if (
      race_transition_backdrop_el &&
      stk_backdrop_el &&
      stk_backdrop_el.style &&
      stk_backdrop_el.style.backgroundImage
    ) {
      race_transition_backdrop_el.style.backgroundImage = stk_backdrop_el.style.backgroundImage;
    }
    active = true;
    race_transition_el.classList.remove("is-fading-out");
    race_transition_el.hidden = false;
    // Force layout so the opacity transition starts cleanly from 0 -> 1.
    void race_transition_el.offsetWidth;
    race_transition_el.classList.add("is-visible");
    safety_timer = set_timeout(() => {
      safety_timer = null;
      hide();
    }, safety_ms);
  }

  function begin_fade_out() {
    if (!race_transition_el) return;
    active = false;
    race_transition_el.classList.remove("is-visible");
    race_transition_el.classList.add("is-fading-out");
    hide_timer = set_timeout(() => {
      hide_timer = null;
      race_transition_el.hidden = true;
      race_transition_el.classList.remove("is-fading-out");
    }, fade_ms);
  }

  function hide() {
    if (!race_transition_el || (!active && race_transition_el.hidden)) return;
    clear_timers();
    // Wait one animation frame so the first 3D race frame paints underneath
    // before fading out the blurred track backdrop.
    if (typeof raf === "function") {
      hide_raf = raf(() => {
        hide_raf = null;
        begin_fade_out();
      });
    }
    else {
      begin_fade_out();
    }
  }

  return {show, hide};
}

export function apply_cpp_pip_mode({
  should_pause,
  game_launched,
  get_module = () => (typeof globalThis.Module !== "undefined" ? globalThis.Module : null),
  log_lifecycle = () => {},
  logger = console,
}) {
  if (!game_launched) return;
  try {
    let mod = get_module();
    let fn = mod && mod._stk_set_pip_mode;
    if (typeof fn !== "function") return;
    let result = fn(should_pause ? 1 : 0);
    if (result !== 0) {
      log_lifecycle("pip_cpp_applied", {should_pause: Boolean(should_pause), result});
    }
  }
  catch (err) {
    logger.warn("Failed to apply C++ PIP mode:", err);
    log_lifecycle("pip_cpp_failed", {
      should_pause: Boolean(should_pause),
      message: err && err.message ? err.message : String(err),
    });
  }
}

export function create_pip_state_handler({
  store,
  global_scope = globalThis,
  get_module = () => (typeof global_scope.Module !== "undefined" ? global_scope.Module : null),
  render_pip_overlay = () => {},
  log_lifecycle = () => {},
  logger = console,
}) {
  return function handle_pip_state_change(state) {
    render_pip_overlay();
    let in_pip = Boolean(state && state.in_pip);
    if (global_scope.stkViewport && typeof global_scope.stkViewport.setSuspended === "function") {
      global_scope.stkViewport.setSuspended(in_pip);
    }
    if (global_scope.stkPerfMonitor && typeof global_scope.stkPerfMonitor.setPipActive === "function") {
      global_scope.stkPerfMonitor.setPipActive(in_pip);
    }
    apply_cpp_pip_mode({
      should_pause: Boolean(state && state.should_pause),
      game_launched: store.game_launched,
      get_module,
      log_lifecycle,
      logger,
    });
  };
}
