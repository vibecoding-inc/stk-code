// SuperTuxKart WASM Discord Activity launcher entrypoint.
// Wires launcher state, DOM view, IndexedDB asset cache, Discord Activity boot,
// prepare/launch pipeline, and Emscripten runtime bridges.

import pako from "./vendor/pako.esm.js";
import { DiscordSDK } from "./vendor/discord-embedded-app-sdk.esm.js";
import { create_pip_controller } from "./discord-activity.js";
import {
  create_translator,
  resolve_launcher_locale,
} from "./launcher-i18n.js";
import { create_launcher_store } from "./launcher/store.js";
import { create_diagnostics } from "./launcher/diagnostics.js";
import { create_popout_tracker } from "./launcher/popout-tracker.js";
import {
  apply_cpp_pip_mode,
  create_pip_state_handler,
  create_race_transition_controller,
} from "./launcher/race-transition.js";
import { create_asset_cache } from "./launcher/idb-cache.js";
import { create_launcher_view } from "./launcher/view.js";
import { create_prepare_launch_controller } from "./launcher/prepare-launch.js";
import { create_discord_boot_controller } from "./launcher/discord-boot.js";
import {
  create_runtime_bridges,
  get_live_heap_u8,
} from "./launcher/runtime-bridges.js";

let store = create_launcher_store({
  i18n: create_translator(resolve_launcher_locale()),
});

let pip_controller = null;
let view = null;
let asset_cache = null;
let discord_boot = null;
let prepare_launch = null;

function is_mobile_ui() {
  return typeof globalThis.stkIsMobileTouch === "function"
    ? Boolean(globalThis.stkIsMobileTouch())
    : false;
}

function wait_for_frame() {
  return new Promise((resolve) => requestAnimationFrame(resolve));
}

let diagnostics = create_diagnostics({
  store,
  global_scope: globalThis,
  is_mobile_ui,
  on_quality_recommended: () => {
    if (view) view.render_quality_chip();
  },
  on_prefetch_manifest: (quality) => {
    if (asset_cache) asset_cache.prefetch_asset_manifest(quality);
  },
});

let popout_tracker = create_popout_tracker({
  global_scope: globalThis,
  window_obj: window,
});
popout_tracker.attach_unload_listeners();

asset_cache = create_asset_cache({
  store,
  pako_impl: pako,
  wait_for_frame,
  log_lifecycle: diagnostics.log_lifecycle,
  on_loading_state: (next) => {
    if (view) view.set_loading_state(next);
  },
});

view = create_launcher_view({
  store,
  document_obj: document,
  window_obj: window,
  global_scope: globalThis,
  is_mobile_ui,
  get_pip_state: () => (pip_controller ? pip_controller.getState() : {in_pip: false}),
  get_cached_manifest_value: (q) => asset_cache.get_cached_manifest_value(q),
  log_lifecycle: diagnostics.log_lifecycle,
  on_gyro_selected: () => diagnostics.maybe_probe_motion_sensors_on_gesture(),
});

globalThis.stkRaceTransition = create_race_transition_controller({
  race_transition_el: view.els.race_transition,
  race_transition_backdrop_el: view.els.race_transition_backdrop,
  stk_backdrop_el: view.els.stk_backdrop,
});

let handle_pip_state_change = create_pip_state_handler({
  store,
  global_scope: globalThis,
  render_pip_overlay: () => view.render_pip_overlay(),
  log_lifecycle: diagnostics.log_lifecycle,
});

pip_controller = create_pip_controller({
  get_discord_sdk: () => globalThis.discordSdk || null,
  document_obj: document,
  on_state_change: handle_pip_state_change,
  logger: console,
  on_lifecycle: diagnostics.log_lifecycle,
});
pip_controller.attach().catch((err) => {
  console.warn("PIP visibility listener attach failed:", err);
});

prepare_launch = create_prepare_launch_controller({
  store,
  view,
  asset_cache,
  diagnostics,
  global_scope: globalThis,
  window_obj: window,
  wait_for_frame,
  get_pip_controller: () => pip_controller,
  apply_cpp_pip_mode: (should_pause) =>
    apply_cpp_pip_mode({
      should_pause,
      game_launched: store.game_launched,
      log_lifecycle: diagnostics.log_lifecycle,
    }),
});

let runtime_bridges = create_runtime_bridges({
  store,
  view,
  asset_cache,
  diagnostics,
  get_discord_boot: () => discord_boot,
  get_prepare_launch: () => prepare_launch,
  pako_impl: pako,
  global_scope: globalThis,
  document_obj: document,
  window_obj: window,
});

discord_boot = create_discord_boot_controller({
  store,
  view,
  asset_cache,
  popout_tracker,
  diagnostics,
  prepare_launch,
  create_discord_sdk: (client_id) => new DiscordSDK(client_id),
  get_pip_controller: () => pip_controller,
  get_live_heap_u8: () => get_live_heap_u8(globalThis),
  provision_player_profile_if_ready: () => runtime_bridges.provision_player_profile_if_ready(),
  global_scope: globalThis,
  window_obj: window,
});

view.bind_events({
  on_open_quality_picker: () => prepare_launch.open_quality_picker(),
  on_close_quality_picker: (opts) => prepare_launch.close_quality_picker(opts),
  on_open_tutorial: (step) => prepare_launch.open_tutorial(step),
  on_close_tutorial: (opts) => prepare_launch.close_tutorial(opts),
  on_launch: () => prepare_launch.launch_wasm(),
  on_prepare_game: () => prepare_launch.prepare_game(),
});

runtime_bridges.attach_canvas_webgl_listeners(document.getElementById("canvas"));
runtime_bridges.register_early_bridges({pip_controller});

// Render initial UI immediately so players see the STK stage before WASM compiles.
view.sync_saved_control_prefs();
document.documentElement.lang = store.i18n.locale;
view.render_all_ui();

diagnostics.init_telemetry_collector();
diagnostics.emit_environment_diagnostics();

// Consume any short-lived Time Trial pop-out resume hint at t = 0ms before
// OAuth/WASM startup so reload latency is measured accurately at iframe boot.
store.popout_resume_hint = popout_tracker.consume_initial_hint();

// Start /api/launch-preview, presence manifest, config, and Discord auth FIRST
// so they enter the network queue ahead of supertuxkart.js / supertuxkart.wasm.
store.early_boot_promise = discord_boot.run_early_discord_boot();
runtime_bridges.load_emscripten_runtime();
runtime_bridges.start_runtime_poll();
