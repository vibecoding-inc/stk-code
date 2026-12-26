import test from "node:test";
import assert from "node:assert/strict";

import { create_translator } from "../launcher-i18n.js";
import {
  check_aborted,
  create_abort_error,
  create_launcher_store,
  get_active_asset_target,
  get_early_loading_label,
  get_launch_button_label,
  is_abort_error,
} from "../launcher/store.js";
import {
  create_popout_tracker,
  get_current_discord_channel_id,
  get_current_discord_instance_id,
} from "../launcher/popout-tracker.js";
import {
  create_pip_state_handler,
  create_race_transition_controller,
} from "../launcher/race-transition.js";
import { create_asset_cache } from "../launcher/idb-cache.js";
import { create_prepare_launch_controller } from "../launcher/prepare-launch.js";
import { create_runtime_bridges } from "../launcher/runtime-bridges.js";

function create_memory_storage() {
  let map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
    _map: map,
  };
}

function create_fake_el() {
  let classes = new Set();
  return {
    hidden: true,
    offsetWidth: 100,
    style: {},
    classList: {
      add: (...cs) => cs.forEach((c) => classes.add(c)),
      remove: (...cs) => cs.forEach((c) => classes.delete(c)),
      contains: (c) => classes.has(c),
    },
    _classes: classes,
  };
}

function create_stub_view(store) {
  let calls = [];
  return {
    calls,
    set_loading_state(next) {
      if (typeof next.text === "string") store.last_progress.text = next.text;
      store.last_progress.percent = next.percent ?? null;
      store.last_progress.indeterminate = Boolean(next.indeterminate);
      store.last_progress.paused = Boolean(next.paused);
      calls.push(["set_loading_state", next]);
    },
    hide_error_banner: () => calls.push(["hide_error_banner"]),
    show_error_banner: (msg, opts) => calls.push(["show_error_banner", msg, opts]),
    render_quality_chip: () => calls.push(["render_quality_chip"]),
    render_quality_modal: () => calls.push(["render_quality_modal"]),
    render_tutorial_modal: () => calls.push(["render_tutorial_modal"]),
    render_pip_overlay: () => calls.push(["render_pip_overlay"]),
    update_progress_ui: () => calls.push(["update_progress_ui"]),
    hide_modals: () => calls.push(["hide_modals"]),
    set_start_button_disabled: (v) => calls.push(["set_start_button_disabled", v]),
    fade_out_launcher: () => calls.push(["fade_out_launcher"]),
  };
}

test("launcher store selectors resolve asset target and mode-specific labels", () => {
  let i18n = create_translator("en");
  let store = create_launcher_store({i18n, saved_initial_quality: "mid"});

  assert.equal(store.selected_quality, "mid");
  assert.deepEqual(get_active_asset_target(store), {target_track: null, load_all_tracks: true});

  store.preview_time_trial = {track: "abyss", is_daily: true, daily_number: 5};
  assert.deepEqual(get_active_asset_target(store), {target_track: "abyss", load_all_tracks: false});
  assert.equal(get_early_loading_label(store, {}), i18n.t("statusDaily"));

  store.discord_context_resolved = true;
  store.launch_context = {
    connect_to_lobby: false,
    time_trial: {challenge_id: "ch1", track: "mines", watch_best: true},
  };
  assert.deepEqual(get_active_asset_target(store), {target_track: "mines", load_all_tracks: false});
  assert.equal(get_launch_button_label(store), i18n.t("launchWatchBest"));

  let err = create_abort_error();
  assert.equal(is_abort_error(err), true);
  assert.throws(() => check_aborted({aborted: true}), (e) => is_abort_error(e));
});

test("popout tracker prioritizes SDK IDs, persists hints on unload, and clears on stop", () => {
  let storage = create_memory_storage();
  let now = 1_700_000_000_000;
  let cleared_intervals = [];
  let fake_timer_id = 42;
  let global_scope = {
    discordSdk: {channelId: "chan_sdk", instanceId: "inst_sdk"},
    location: {search: "?channel_id=chan_url&instance_id=inst_url"},
  };

  assert.equal(get_current_discord_channel_id({global_scope}), "chan_sdk");
  assert.equal(get_current_discord_instance_id({global_scope}), "inst_sdk");
  assert.equal(
    get_current_discord_channel_id({global_scope: {}, location_search: "?channel_id=chan_url"}),
    "chan_url"
  );

  let tracker = create_popout_tracker({
    global_scope,
    window_obj: null,
    storage,
    now_fn: () => now,
    set_interval: () => fake_timer_id,
    clear_interval: (id) => cleared_intervals.push(id),
  });

  tracker.start({challenge_id: "ch_daily", track: "abyss", is_daily: true});
  now += 500;
  tracker.flush_on_unload();

  let consumed = tracker.consume_initial_hint();
  assert.ok(consumed);
  assert.equal(consumed.challenge_id, "ch_daily");
  assert.equal(consumed.channel_id, "chan_sdk");
  assert.equal(consumed.had_unload, true);

  tracker.start({challenge_id: "ch_daily_2", track: "abyss"});
  tracker.stop({clear_storage: true});
  assert.deepEqual(cleared_intervals, [42, 42]);
  assert.equal(tracker.consume_initial_hint(), null);
});

test("race transition controller copies backdrop, fades after one rAF, and PiP pauses C++ only once launched", () => {
  let race_el = create_fake_el();
  let race_bg = {style: {backgroundImage: ""}};
  let stk_bg = {style: {backgroundImage: 'url("/game/presence/tracks/abyss.jpg")'}};
  let raf_callbacks = [];
  let timeouts = [];

  let ctrl = create_race_transition_controller({
    race_transition_el: race_el,
    race_transition_backdrop_el: race_bg,
    stk_backdrop_el: stk_bg,
    raf: (fn) => {
      raf_callbacks.push(fn);
      return raf_callbacks.length;
    },
    cancel_raf: () => {},
    set_timeout: (fn, ms) => {
      let entry = {fn, ms, cleared: false};
      timeouts.push(entry);
      return entry;
    },
    clear_timeout: (entry) => {
      if (entry) entry.cleared = true;
    },
  });

  ctrl.show();
  assert.equal(race_el.hidden, false);
  assert.equal(race_el.classList.contains("is-visible"), true);
  assert.equal(race_bg.style.backgroundImage, 'url("/game/presence/tracks/abyss.jpg")');

  ctrl.hide();
  assert.equal(raf_callbacks.length, 1);
  raf_callbacks[0]();
  assert.equal(race_el.classList.contains("is-visible"), false);
  assert.equal(race_el.classList.contains("is-fading-out"), true);

  let fade_timer = timeouts[timeouts.length - 1];
  fade_timer.fn();
  assert.equal(race_el.hidden, true);
  assert.equal(race_el.classList.contains("is-fading-out"), false);

  // PiP state handler
  let store = {game_launched: false};
  let calls = [];
  let global_scope = {
    stkViewport: {setSuspended: (v) => calls.push(["viewport", v])},
    stkPerfMonitor: {setPipActive: (v) => calls.push(["perf", v])},
    Module: {_stk_set_pip_mode: (v) => { calls.push(["cpp_pip", v]); return 1; }},
  };
  let on_pip = create_pip_state_handler({
    store,
    global_scope,
    render_pip_overlay: () => calls.push(["render_pip"]),
  });

  on_pip({in_pip: true, should_pause: true});
  assert.deepEqual(calls, [["render_pip"], ["viewport", true], ["perf", true]]);

  calls.length = 0;
  store.game_launched = true;
  on_pip({in_pip: true, should_pause: true});
  assert.deepEqual(calls, [["render_pip"], ["viewport", true], ["perf", true], ["cpp_pip", 1]]);
});

test("asset cache invalidates stale IndexedDB version and probes cached qualities", async () => {
  let i18n = create_translator("en");
  let store = create_launcher_store({i18n, saved_initial_quality: "low"});
  let kv = new Map([["/version", "old_ver"], ["/game/data_low.tar.gz", new Uint8Array([1])]]);
  let cleared = 0;
  let cache_override = {
    has: async (k) => kv.has(k),
    get: async (k) => kv.get(k),
    put: async (k, v) => kv.set(k, v),
    clear: async () => { cleared++; kv.clear(); },
  };

  let fetch_impl = async (url) => {
    if (url === "/game/data_version.txt") {
      return new Response("v2_abc", {status: 200});
    }
    if (url.endsWith(".json")) {
      return new Response("Not Found", {status: 404});
    }
    return new Response("Not Found", {status: 404});
  };

  let cache = create_asset_cache({
    store,
    fetch_impl,
    cache_override,
    logger: {warn: () => {}},
  });

  assert.equal(await cache.get_data_version(), "v2_abc");
  await cache.refresh_cached_qualities();
  assert.deepEqual(store.cached_qualities, {low: false, mid: false, high: false});

  // Matching version + legacy tarball key marks low as cached
  kv.set("/version", "v2_abc");
  kv.set("/game/data_low.tar.gz", new Uint8Array([1, 2, 3]));
  await cache.refresh_cached_qualities();
  assert.equal(store.cached_qualities.low, true);
  assert.equal(store.cached_qualities.mid, false);
  assert.equal(cleared, 0);
});

test("prepare-launch handles Time Trial single-track load, quality-picker abort/resume, and synchronous iOS gesture probe", async () => {
  let i18n = create_translator("en");
  let store = create_launcher_store({i18n, saved_initial_quality: "low"});
  store.wasm_runtime_ready = true;
  store.launch_context = {
    connect_to_lobby: false,
    time_trial: {challenge_id: "ch_42", track: "abyss", watch_best: false},
  };

  let view = create_stub_view(store);
  let events = [];
  let load_calls = [];
  let release_first_load = null;
  let asset_cache = {
    load_data: (quality, opts) => {
      load_calls.push({quality, ...opts});
      if (load_calls.length === 1) {
        return new Promise((resolve, reject) => {
          opts.signal.addEventListener("abort", () => reject(create_abort_error()));
          release_first_load = resolve;
        });
      }
      return Promise.resolve();
    },
    refresh_cached_qualities: async () => {},
    sync_idbfs: async () => { events.push("sync_idbfs"); },
  };
  let diagnostics = {
    get_telemetry: () => ({enrich: () => {}, flush: () => {}, record: () => {}}),
    log_lifecycle: (ev, data) => events.push([ev, data]),
    maybe_probe_motion_sensors_on_gesture: () => events.push("gesture_probe"),
  };

  let global_scope = {
    stkTimeTrials: {
      fetchChallengeAndGhosts: async (id) => { events.push(["fetch_ghosts", id]); },
    },
    stkPerfMonitor: {start: () => events.push("perf_start")},
  };

  let ran_args = null;
  let ctrl = create_prepare_launch_controller({
    store,
    view,
    asset_cache,
    diagnostics,
    global_scope,
    window_obj: {innerWidth: 1280, innerHeight: 720},
    wait_for_frame: async () => { events.push("wait_for_frame"); },
    run_wasm: (args) => { ran_args = args; events.push("run_wasm"); },
    logger: {warn: () => {}, error: () => {}},
  });

  // Start first prepare, then pause via quality picker -> must abort cleanly with zero error banner.
  let first_prepare = ctrl.prepare_game();
  assert.equal(store.is_preparing, true);
  assert.equal(load_calls[0].target_track, "abyss");
  assert.equal(load_calls[0].load_all_tracks, false);

  await ctrl.open_quality_picker();
  await first_prepare;
  assert.equal(store.is_paused_for_quality, true);
  assert.equal(view.calls.some((c) => c[0] === "show_error_banner"), false);

  // Switch quality to mid & apply -> restarts prepare_game cleanly to ready state.
  store.draft_quality = "mid";
  ctrl.close_quality_picker({apply: true});
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(store.selected_quality, "mid");
  assert.equal(store.is_ready_to_launch, true);
  assert.equal(load_calls.length, 2);
  assert.equal(load_calls[1].quality, "mid");
  assert.ok(events.some((e) => Array.isArray(e) && e[0] === "fetch_ghosts" && e[1] === "ch_42"));

  // Launch WASM -> iOS gesture probe MUST happen before first wait_for_frame.
  events.length = 0;
  await ctrl.launch_wasm();
  assert.equal(store.game_launched, true);
  assert.deepEqual(ran_args, []);
  assert.ok(events.indexOf("gesture_probe") >= 0);
  assert.ok(events.indexOf("gesture_probe") < events.indexOf("wait_for_frame"));
  assert.ok(events.includes("perf_start"));
  assert.ok(events.includes("run_wasm"));
  assert.ok(events.includes("sync_idbfs"));
  void release_first_load;
});

test("runtime bridges expose unified globalThis.stkRuntime namespace with dynamic getters and legacy aliases", () => {
  let i18n = create_translator("en");
  let store = create_launcher_store({i18n, saved_initial_quality: "mid"});
  let view = create_stub_view(store);
  let calls = [];
  let telemetry_stub = {record: (e) => calls.push(["tel", e]), flush: () => calls.push(["tel_flush"])};
  let asset_cache = {
    sync_idbfs: () => calls.push("sync_idbfs"),
    load_idbfs: () => calls.push("load_idbfs"),
  };
  let diagnostics = {
    get_telemetry: () => telemetry_stub,
    log_lifecycle: (ev, data) => calls.push(["lifecycle", ev, data]),
  };
  let global_scope = {
    localStorage: create_memory_storage(),
    Module: {
      _stk_reconnect_on_done: (req_id, ok, ptr) => calls.push(["reconnect_done", req_id, ok, ptr]),
    },
  };

  let bridges = create_runtime_bridges({
    store,
    view,
    asset_cache,
    diagnostics,
    global_scope,
    window_obj: {location: {search: ""}},
    logger: {warn: () => {}, error: () => {}},
  });

  bridges.register_early_bridges({pip_controller: {isInPip: () => false}});

  let rt = global_scope.stkRuntime;
  assert.ok(rt);

  // Storage facade delegates to asset_cache
  rt.storage.syncIdbfs();
  rt.storage.loadIdbfs();
  assert.deepEqual(calls.slice(0, 2), ["sync_idbfs", "load_idbfs"]);

  // Early-initialized bridges are wired on both stkRuntime and legacy globals
  assert.strictEqual(rt.viewport, global_scope.stkViewport);
  assert.strictEqual(rt.controls.motionSensors, global_scope.stkMotionSensors);
  assert.strictEqual(rt.controls.keyboardLayout, global_scope.stkKeyboardLayout);
  assert.strictEqual(rt.perf, global_scope.stkPerfMonitor);
  assert.strictEqual(rt.telemetry, telemetry_stub);
  assert.equal(typeof rt.discord.share.isAvailable, "function");
  assert.equal(typeof rt.discord.share.captureAndShare, "function");

  // Lazy bridges return null before boot and reflect assignments afterward
  assert.equal(rt.discord.presence, null);
  assert.equal(rt.discord.invite, null);
  assert.equal(rt.transition, null);
  assert.equal(rt.lan.bridge, null);
  assert.equal(rt.timeTrials, null);
  assert.equal(rt.achievements, null);

  // lan.reconnect before main() invokes C++ fallback callback instead of stalling
  rt.lan.reconnect(7);
  assert.deepEqual(calls[calls.length - 1], ["reconnect_done", 7, 0, 0]);

  // Assigning lazy bridges updates stkRuntime getters live
  let fake_presence = {update: () => {}};
  let fake_lan = {isAvailable: () => true};
  let fake_tt = {getPreparedChallengeJson: () => "{}"};
  let fake_ach = {reportRace: () => {}};
  let fake_transition = {show: () => {}, hide: () => {}};
  global_scope.stkDiscordPresence = fake_presence;
  global_scope.stkLanBridge = fake_lan;
  global_scope.stkTimeTrials = fake_tt;
  global_scope.stkAchievements = fake_ach;
  global_scope.stkRaceTransition = fake_transition;
  global_scope.stkReconnectLanBridge = (id) => calls.push(["reconnect_live", id]);

  assert.strictEqual(rt.discord.presence, fake_presence);
  assert.strictEqual(rt.lan.bridge, fake_lan);
  assert.strictEqual(rt.timeTrials, fake_tt);
  assert.strictEqual(rt.achievements, fake_ach);
  assert.strictEqual(rt.transition, fake_transition);

  rt.lan.reconnect(9);
  assert.deepEqual(calls[calls.length - 1], ["reconnect_live", 9]);
});
