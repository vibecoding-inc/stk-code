// Time Trial / Daily pop-out resume heartbeat & Discord channel/instance query helpers.

import {
  clear_time_trial_popout_hint,
  consume_time_trial_popout_hint,
  save_time_trial_popout_hint,
} from "../launcher-state.js";

export function get_current_discord_channel_id({
  global_scope = globalThis,
  location_search = null,
} = {}) {
  let sdk = global_scope && global_scope.discordSdk;
  if (sdk && sdk.channelId) return String(sdk.channelId);
  try {
    let search = location_search !== null
      ? location_search
      : (global_scope && global_scope.location ? global_scope.location.search : "");
    let params = new URLSearchParams(search || "");
    return params.get("channel_id") || "";
  }
  catch {
    return "";
  }
}

export function get_current_discord_instance_id({
  global_scope = globalThis,
  location_search = null,
} = {}) {
  let sdk = global_scope && global_scope.discordSdk;
  if (sdk && sdk.instanceId) return String(sdk.instanceId);
  try {
    let search = location_search !== null
      ? location_search
      : (global_scope && global_scope.location ? global_scope.location.search : "");
    let params = new URLSearchParams(search || "");
    return params.get("instance_id") || "";
  }
  catch {
    return "";
  }
}

export function create_popout_tracker({
  global_scope = globalThis,
  window_obj = typeof window !== "undefined" ? window : null,
  storage = undefined,
  now_fn = () => Date.now(),
  set_interval = setInterval,
  clear_interval = clearInterval,
  heartbeat_ms = 3000,
} = {}) {
  let active_time_trial_popout = null;
  let popout_heartbeat_timer = null;

  function storage_opts() {
    let opts = {now_ms: now_fn()};
    if (storage !== undefined) opts.storage = storage;
    return opts;
  }

  function get_channel_id() {
    return get_current_discord_channel_id({global_scope});
  }

  function get_instance_id() {
    return get_current_discord_instance_id({global_scope});
  }

  function consume_initial_hint() {
    let channel_id = get_channel_id();
    if (!channel_id) return null;
    return consume_time_trial_popout_hint({channel_id, ...storage_opts()});
  }

  function start(pending_tt) {
    if (!pending_tt || !pending_tt.challenge_id) return;
    let channel_id = get_channel_id();
    if (!channel_id) return;
    active_time_trial_popout = {
      challenge_id: String(pending_tt.challenge_id),
      channel_id,
      instance_id: get_instance_id() || null,
      preview: pending_tt,
    };
    save_time_trial_popout_hint({...active_time_trial_popout, unloaded_at: null}, storage_opts());
    if (popout_heartbeat_timer !== null) {
      clear_interval(popout_heartbeat_timer);
    }
    popout_heartbeat_timer = set_interval(() => {
      if (!active_time_trial_popout) return;
      save_time_trial_popout_hint({...active_time_trial_popout, unloaded_at: null}, storage_opts());
    }, heartbeat_ms);
  }

  function stop({clear_storage = false} = {}) {
    active_time_trial_popout = null;
    if (popout_heartbeat_timer !== null) {
      clear_interval(popout_heartbeat_timer);
      popout_heartbeat_timer = null;
    }
    if (clear_storage) {
      let channel_id = get_channel_id();
      if (channel_id) {
        let opts = {channel_id};
        if (storage !== undefined) opts.storage = storage;
        clear_time_trial_popout_hint(opts);
      }
    }
  }

  function flush_on_unload() {
    if (!active_time_trial_popout) return;
    let now = now_fn();
    let opts = {now_ms: now};
    if (storage !== undefined) opts.storage = storage;
    save_time_trial_popout_hint(
      {
        ...active_time_trial_popout,
        active_at: now,
        unloaded_at: now,
      },
      opts
    );
  }

  function attach_unload_listeners() {
    if (!window_obj || typeof window_obj.addEventListener !== "function") return;
    window_obj.addEventListener("pagehide", flush_on_unload);
    window_obj.addEventListener("beforeunload", flush_on_unload);
  }

  return {
    get_channel_id,
    get_instance_id,
    consume_initial_hint,
    start,
    stop,
    flush_on_unload,
    attach_unload_listeners,
  };
}
