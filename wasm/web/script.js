import pako from "/vendor/pako.esm.js";
import { DiscordSDK } from "/vendor/discord-embedded-app-sdk.esm.js";
import {
  DEFAULT_CACHE_CHUNK_SIZE,
  create_chunk_accumulator,
  create_fs_tar_writer,
  create_tar_stream_parser,
  decompress_and_untar_stream,
  unpack_gzip_tar_to_fs,
} from "/asset-unpacker.js";
import {
  init_discord_activity,
  detect_mobile_touch,
  can_open_invite_dialog,
  open_discord_invite_dialog,
} from "/discord-activity.js";
import { get_discord_username, provision_discord_profile } from "/discord-profile.js";
import { create_scoreboard_sharer, is_discord_share_available } from "/discord-share.js";
import { create_discord_presence } from "/discord-presence.js";
import { create_lan_bridge, resolve_ws_url } from "/lan-bridge.js";
import {
  create_discord_avatar_cache,
  create_participant_avatar_sync,
} from "/discord-avatars.js";
import { create_time_trials_bridge } from "/time-trials.js";
import {
  init_telemetry,
  collect_environment_diagnostics,
  probe_motion_sensors,
  recommend_quality,
} from "/telemetry.js";
import { create_perf_monitor } from "/perf-telemetry.js";
import { create_motion_sensor_bridge } from "/motion-sensors.js";
import { create_keyboard_layout_store } from "/keyboard-layout.js";
import { create_viewport_tracker } from "/viewport.js";

let db = null;
let db_name = "stk_db";
let store_name = "stk_store";
let idbfs_mount = null;
// Fallback asset-cache version, only used if /game/data_version.txt is missing
// (e.g. an old deploy). Normally the version is fetched at runtime from that
// file, which the asset packer regenerates whenever the bundles change, so the
// browser's IndexedDB cache is invalidated automatically and never needs a
// manual bump here. See get_data_version() and wasm/pack_assets.sh.
let data_version = 1;

let start_button = document.getElementById("start_button");
let discord_unavailable_warning = document.getElementById("discord_unavailable_warning");
let player_badge = document.getElementById("player_badge");
let player_badge_text = document.getElementById("player_badge_text");
let status_text = document.getElementById("status_text");
let info_container = document.getElementById("info_container");
let loading_spinner = document.getElementById("loading_spinner");
let progress_fill = document.getElementById("progress_fill");
let progress_percent = document.getElementById("progress_percent");
let quality_buttons = Array.from(document.querySelectorAll(".quality-btn"));
let selected_quality = "low";
let user_selected_quality = false;
let game_started = false;

let syncing_fs = false;
let config = {};
let create_discord_sdk = (client_id) => new DiscordSDK(client_id);

function set_loading_state({text, percent = null, indeterminate = false, spinning = true}) {
  if (typeof text === "string" && status_text) {
    status_text.textContent = text;
  }
  if (loading_spinner) {
    loading_spinner.classList.toggle("is-hidden", !spinning);
  }
  if (progress_fill) {
    progress_fill.classList.toggle("is-indeterminate", Boolean(indeterminate));
    if (!indeterminate) {
      let clamped = typeof percent === "number" ? Math.max(0, Math.min(100, percent)) : 0;
      progress_fill.style.width = `${clamped}%`;
    }
    else {
      progress_fill.style.width = "";
    }
  }
  if (progress_percent) {
    progress_percent.textContent =
      !indeterminate && typeof percent === "number" ? `${Math.round(percent)}%` : "";
  }
}

function select_quality(value) {
  selected_quality = value;
  for (let btn of quality_buttons) {
    let active = btn.dataset.quality === value;
    btn.classList.toggle("is-selected", active);
    btn.setAttribute("aria-pressed", active ? "true" : "false");
  }
  if (telemetry) {
    telemetry.enrich({quality: selected_quality});
  }
}

for (let btn of quality_buttons) {
  btn.addEventListener("click", () => {
    if (!btn.disabled && btn.dataset.quality) {
      user_selected_quality = true;
      select_quality(btn.dataset.quality);
    }
  });
}

// Route credit links through Discord's openExternalLink when inside an Activity.
for (let link of document.querySelectorAll(".credits a[href]")) {
  link.addEventListener("click", (event) => {
    let sdk = globalThis.discordSdk;
    let in_discord = new URLSearchParams(window.location.search).has("frame_id");
    if (sdk && sdk.commands && typeof sdk.commands.openExternalLink === "function") {
      event.preventDefault();
      sdk.commands.openExternalLink({url: link.href}).catch((err) => {
        console.warn("Discord openExternalLink failed:", err);
      });
    }
    else if (in_discord) {
      event.preventDefault();
      console.warn("Discord SDK not ready yet; cannot open external link:", link.href);
    }
  });
}

// Telemetry collector handle. Initialized at module load (before waiting for
// Emscripten's runtime to become ready) so engine stdout/stderr, console output
// and uncaught errors are captured from the earliest point script.js controls.
let telemetry = null;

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
    diag.recommended_quality = recommended;

    if (!user_selected_quality && !game_started) {
      select_quality(recommended);
      let rec_btn = quality_buttons.find((b) => b.dataset.quality === recommended);
      let hint = rec_btn && rec_btn.querySelector(".quality-hint");
      if (hint) {
        hint.textContent = "Recommended";
      }
    }

    if (telemetry) {
      telemetry.enrich({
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
  if (typeof globalThis.stkIsMobileTouch === "function" && !globalThis.stkIsMobileTouch()) {
    return;
  }
  let needs_permission =
    (typeof DeviceOrientationEvent !== "undefined" &&
      typeof DeviceOrientationEvent.requestPermission === "function") ||
    (typeof DeviceMotionEvent !== "undefined" &&
      typeof DeviceMotionEvent.requestPermission === "function");
  if (!needs_permission) return;
  gesture_sensor_probe_started = true;
  emit_motion_sensor_probe({trigger: "user_gesture", request_permission: true});
}

// Dynamic per-batch metadata: the user agent plus best-effort available-memory
// and load-timing figures. Build/data version, quality and the Discord user id
// are attached separately via telemetry.enrich() once they are known.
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

function load_db() {
  if (db) return db;
  return new Promise((resolve, reject) => {
    let request = indexedDB.open(db_name, 1);
    request.onerror = (event) => {
      reject(event);
    };
    request.onsuccess = (event) => {
      db = event.target.result;
      resolve(db);
    };
    request.onupgradeneeded = (event) => {
      let db = event.target.result;
      db.createObjectStore(store_name);
    };
  });
}

function request_async(request) {
  return new Promise((resolve, reject) => {
    request.onerror = (event) => {
      reject(event);
    };
    request.onsuccess = () => {
      resolve(request.result);
    };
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
  let store = transaction.objectStore(store_name);
  return store;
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

async function fetch_manifest(url) {
  let path = url.split("/");
  let filename = path.pop();
  let base_url = path.join("/");

  set_loading_state({
    text: `Downloading manifest for ${filename}...`,
    indeterminate: true,
    spinning: true,
  });
  let r1 = await fetch(url + ".manifest");
  if (!r1.ok) {
    throw new Error(`Failed to fetch manifest ${url}.manifest (HTTP ${r1.status})`);
  }
  let manifest = (await r1.text()).split("\n");
  let size = parseInt(manifest.shift(), 10);
  let chunks = manifest.map((line) => line.trim()).filter(Boolean);
  return {filename, base_url, size: Number.isFinite(size) ? size : 0, chunks};
}

async function* stream_manifest_chunks({filename, base_url, size, chunks}) {
  let chunk_count = chunks.length;
  let downloaded_bytes = 0;
  let mb_total = Math.floor(size / (1024 ** 2));
  let prefetch = (chunk_name) => {
    let p = fetch(`${base_url}/${chunk_name}`);
    // Suppress unhandledrejection if an earlier chunk aborts before we await p.
    p.catch(() => {});
    return p;
  };
  let next_fetch = chunk_count > 0 ? prefetch(chunks[0]) : null;

  for (let i = 0; i < chunk_count; i++) {
    let chunk_name = chunks[i];
    let current_fetch = next_fetch;
    // Prefetch the next chunk while decompressing and unpacking the current one.
    next_fetch = i + 1 < chunk_count ? prefetch(chunks[i + 1]) : null;

    let response = await current_fetch;
    if (!response.ok) {
      throw new Error(`Failed to fetch chunk ${chunk_name} (HTTP ${response.status})`);
    }

    if (response.body && typeof response.body.getReader === "function") {
      let reader = response.body.getReader();
      while (true) {
        let {done, value} = await reader.read();
        if (done) break;
        if (!value || value.length === 0) continue;
        downloaded_bytes += value.length;
        let mb_progress = Math.floor(downloaded_bytes / (1024 ** 2));
        let pct = size > 0 ? Math.min(99, (downloaded_bytes / size) * 100) : 0;
        set_loading_state({
          text: `Downloading & unpacking ${filename}... (${mb_progress}/${mb_total} MiB, chunk ${i + 1}/${chunk_count})`,
          percent: pct,
          indeterminate: false,
          spinning: true,
        });
        yield value;
      }
    }
    else {
      let bytes = new Uint8Array(await response.arrayBuffer());
      downloaded_bytes += bytes.length;
      let mb_progress = Math.floor(downloaded_bytes / (1024 ** 2));
      let pct = size > 0 ? Math.min(99, (downloaded_bytes / size) * 100) : 0;
      set_loading_state({
        text: `Downloading & unpacking ${filename}... (${mb_progress}/${mb_total} MiB, chunk ${i + 1}/${chunk_count})`,
        percent: pct,
        indeterminate: false,
        spinning: true,
      });
      yield bytes;
    }
  }
}

async function extract_tar(url, fs_path, use_cache = false) {
  let filename = url.split("/").pop();
  let fs_writer = create_fs_tar_writer(FS, fs_path);

  if (use_cache && await check_db(url)) {
    set_loading_state({
      text: `Unpacking ${filename} from browser cache...`,
      percent: 0,
      indeterminate: false,
      spinning: true,
    });
    await wait_for_frame();
    let t_start = performance.now();
    let meta = await read_db(url);
    let chunk_count = meta && typeof meta.chunk_count === "number" ? meta.chunk_count : 0;
    let total_bytes = 0;
    let parser = create_tar_stream_parser({on_entry: fs_writer.write_entry});

    for (let i = 0; i < chunk_count; i++) {
      let pct = chunk_count > 0 ? (i / chunk_count) * 100 : 0;
      set_loading_state({
        text: `Unpacking cached assets... (${i + 1}/${chunk_count})`,
        percent: pct,
        indeterminate: false,
        spinning: true,
      });
      let chunk_array = await read_db(url + "." + i);
      if (chunk_array && chunk_array.length) {
        total_bytes += chunk_array.length;
        parser.push(chunk_array);
      }
    }

    let stats = parser.finish();
    let duration_ms = Math.round(performance.now() - t_start);
    set_loading_state({
      text: `Unpacked ${filename}`,
      percent: 100,
      indeterminate: false,
      spinning: true,
    });
    log_lifecycle("assets_cache_hit", {
      filename,
      bytes: total_bytes,
      file_count: stats.files,
      streaming: true,
      duration_ms,
    });
    return;
  }

  let manifest = await fetch_manifest(url);
  let t0 = performance.now();
  log_lifecycle("assets_download_start", {
    filename,
    size_bytes: manifest.size,
    chunk_count: manifest.chunks.length,
    streaming: true,
  });

  let cache_failed = false;
  let cache_acc = use_cache
    ? create_chunk_accumulator({
        chunk_size: DEFAULT_CACHE_CHUNK_SIZE,
        on_chunk: async (idx, slab) => {
          if (cache_failed) return;
          try {
            await write_db(url + "." + idx, slab);
          }
          catch (err) {
            cache_failed = true;
            console.warn("IndexedDB asset cache write failed (continuing without cache):", err);
          }
        },
      })
    : null;

  let result = await decompress_and_untar_stream({
    compressed_chunks: stream_manifest_chunks(manifest),
    on_entry: fs_writer.write_entry,
    on_decompressed_chunk: cache_acc ? (chunk) => cache_acc.push(chunk) : null,
    pako_impl: pako,
  });

  if (cache_acc && !cache_failed) {
    try {
      let cached_meta = await cache_acc.finish();
      if (!cache_failed) {
        await write_db(url, cached_meta);
      }
    }
    catch (err) {
      cache_failed = true;
      console.warn("IndexedDB asset cache finalize failed (continuing without cache):", err);
    }
  }

  let total_ms = Math.round(performance.now() - t0);
  set_loading_state({
    text: `Unpacked ${filename}`,
    percent: 100,
    indeterminate: false,
    spinning: true,
  });
  log_lifecycle("assets_untar_done", {
    filename,
    size_bytes: manifest.size,
    inflated_bytes: result.inflated_bytes,
    file_count: result.files,
    used_native: result.used_native,
    streaming: true,
    cached_ok: Boolean(use_cache && !cache_failed),
    duration_ms: total_ms,
  });
}

async function get_data_version() {
  // The asset packer writes a content-derived token to /game/data_version.txt
  // every time the bundles are (re)generated. Fetching it here means the cached
  // assets are invalidated automatically whenever the packed data changes, so
  // nobody has to remember to bump a constant. Fall back to data_version if the
  // file is missing (older deploy) so behaviour is unchanged in that case.
  try {
    let response = await fetch("/game/data_version.txt", { cache: "no-cache" });
    if (response.ok) {
      let version = (await response.text()).trim();
      if (version) return version;
    }
  } catch {}
  return data_version;
}

async function apply_gui_overlay(url, fs_path) {
  let response = await fetch(url, { cache: "no-cache" });
  if (response.status === 404) {
    return;
  }
  if (!response.ok) {
    throw new Error(`Failed to fetch GUI overlay (${response.status})`);
  }
  let compressed = new Uint8Array(await response.arrayBuffer());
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

async function apply_po_overlay(url, version_url, fs_path) {
  let po_version = null;
  try {
    let ver_resp = await fetch(version_url, { cache: "no-cache" });
    if (ver_resp.status === 404) {
      return;
    }
    if (ver_resp.ok) {
      po_version = (await ver_resp.text()).trim() || null;
    }
  }
  catch {
    return;
  }

  let compressed = null;
  let cached = false;
  if (po_version && await check_db("/po_version") && (await read_db("/po_version")) === po_version && await check_db(url)) {
    compressed = await read_db(url);
    cached = true;
  }

  if (!(compressed instanceof Uint8Array)) {
    let response = await fetch(url, { cache: "no-cache" });
    if (response.status === 404) {
      return;
    }
    if (!response.ok) {
      throw new Error(`Failed to fetch PO overlay (${response.status})`);
    }
    compressed = new Uint8Array(await response.arrayBuffer());
    cached = false;
    if (po_version) {
      try {
        await write_db(url, compressed);
        await write_db("/po_version", po_version);
      }
      catch {}
    }
  }

  try {
    FS.mkdir(fs_path + "/po");
  }
  catch {}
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

async function load_data() {
  //check if we need to update the assets bundle
  let version = await get_data_version();
  if (!await check_db("/version") || !(await read_db("/version") == version)) {
    await delete_db();
    await write_db("/version", version);
  }

  let quality = selected_quality;
  let data_url = `/game/data_${quality}.tar.gz`;
  await extract_tar(data_url, "/data", true);
  await apply_gui_overlay("/game/data_gui.tar.gz", "/data");
  await apply_po_overlay("/game/data_po.tar.gz", "/game/data_po_version.txt", "/data");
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
  })
}

function wait_for_frame() {
  return new Promise((resolve) => {requestAnimationFrame(resolve)});
}

function set_websocket_url(url) {
  if (typeof Module.websocket === "undefined") 
    Module.websocket = {};
  if (typeof SOCKFS.websocketArgs !== "undefined") 
    SOCKFS.websocketArgs.url = url;
  Module.websocket.url = url;
}

async function load_config() {
  let response = await fetch("/config.json");
  set_config(await response.json());
}

async function init_discord() {
  await init_discord_activity({
    config,
    search: window.location.search,
    create_discord_sdk,
    fetch_impl: fetch,
    logger: console,
    global_scope: globalThis,
  });
}

async function main() {
  globalThis.ready = true;
  // Start capturing as early as possible so engine output (once run() fires),
  // console output and uncaught errors are all funnelled into the collector.
  init_telemetry_collector();
  log_lifecycle("runtime_ready");
  set_loading_state({text: "Loading configuration...", indeterminate: true, spinning: true});
  await load_config();
  log_lifecycle("config_loaded", {ws_enabled: Boolean(config.ws_enabled)});
  // Attach build/data version and the selected texture quality now that the
  // config is loaded. get_data_version() falls back to the hard-coded version.
  try {
    let version = await get_data_version();
    if (telemetry) {
      telemetry.enrich({
        build_version: String(version),
        quality: selected_quality,
      });
    }
  }
  catch {}
  set_loading_state({text: "Connecting...", indeterminate: true, spinning: true});
  await init_discord();
  if (globalThis.stkViewport && typeof globalThis.stkViewport.markDirty === "function") {
    globalThis.stkViewport.markDirty();
  }
  // Attach the Discord user id when the Activity login succeeded.
  try {
    let auth = globalThis.discordAuth;
    if (telemetry && auth && auth.user && auth.user.id) {
      telemetry.enrich({discord_user_id: String(auth.user.id)});
    }
    log_lifecycle("discord_init_done", {
      authenticated: Boolean(auth && auth.user),
      hardware_acceleration:
        typeof globalThis.discordHardwareAccelerationEnabled === "boolean"
          ? globalThis.discordHardwareAccelerationEnabled
          : null,
    });
  }
  catch {}
  let discord_username = get_discord_username(globalThis.discordAuth);
  if (discord_username) {
    // In Discord Activities, skip mounting/reading IDBFS so stale saved
    // profiles or config files cannot override the Discord username or
    // re-trigger first-run setup dialogs.
    set_loading_state({text: `Setting up profile for ${discord_username}...`, indeterminate: true, spinning: true});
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
  if (config.ws_enabled) {
    set_websocket_url(config.ws_proxy);
  }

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
  globalThis.stkDiscordPresence.loadManifest();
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
    get_heap_u8: () => (typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8)),
    logger: console,
  });

  function call_reconnect_cpp_str(fn_name, req_id, arg1, text) {
    try {
      let alloc = Module && Module._stk_reconnect_alloc;
      let free = Module && Module._stk_reconnect_free;
      let fn = Module && Module[fn_name];
      let heap = typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8);
      if (typeof fn !== "function") return;
      if (!text) {
        if (arg1 === undefined) fn(req_id, 0);
        else fn(req_id, arg1, 0);
        return;
      }
      if (typeof alloc !== "function" || typeof free !== "function" || !heap) return;
      let bytes = new TextEncoder().encode(String(text));
      let ptr = alloc(bytes.length + 1);
      if (!ptr) return;
      try {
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
    get_heap_u8: () => (typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8)),
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
  });
  // Kick off background sync of connected Discord Activity participants so
  // multiplayer lobby & in-race avatars are ready as soon as STK boots.
  globalThis.stkDiscordParticipants.start().catch((err) => {
    console.warn("Discord participant avatar sync failed:", err);
  });

  globalThis.stkTimeTrials = create_time_trials_bridge({
    fetch_impl: (...args) => fetch(...args),
    get_session_token: () => globalThis.discordSessionToken || null,
    get_pending: () => globalThis.stkPendingTimeTrial || null,
    get_fs: () => (typeof FS !== "undefined" ? FS : null),
    get_module: () => Module,
    get_heap_u8: () => (typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8)),
    gzip_impl: (bytes) => pako.gzip(bytes),
    ungzip_impl: (bytes) => pako.ungzip(bytes),
    avatar_cache: globalThis.stkDiscordAvatars,
    logger: console,
    on_lifecycle: (event_name, details) => log_lifecycle(event_name, details),
  });

  if (discord_username && player_badge && player_badge_text) {
    player_badge_text.textContent = `Playing as ${discord_username}`;
    player_badge.classList.add("is-visible");
  }

  let pending_tt = globalThis.stkTimeTrials.getPendingChallenge();
  let can_auto_join_lobby = Boolean(
    !pending_tt &&
    globalThis.stkLanBridge &&
    typeof globalThis.stkLanBridge.isAvailable === "function" &&
    globalThis.stkLanBridge.isAvailable()
  );

  if (pending_tt) {
    let label = pending_tt.track_name || pending_tt.track || "Time Trial";
    if (pending_tt.is_daily && pending_tt.daily_number) {
      let kart_suffix = pending_tt.kart_rule_label ? ` • ${pending_tt.kart_rule_label}` : "";
      start_button.textContent = `Play Daily #${pending_tt.daily_number} — ${label}`;
      set_loading_state({
        text: `Daily #${pending_tt.daily_number} ready: ${label} (${pending_tt.laps} ${pending_tt.laps === 1 ? "lap" : "laps"}${kart_suffix})`,
        percent: 100,
        indeterminate: false,
        spinning: false,
      });
    }
    else {
      start_button.textContent = `Play Time Trial — ${label}`;
      set_loading_state({
        text: `Time Trial ready: ${label} (${pending_tt.laps} ${pending_tt.laps === 1 ? "lap" : "laps"})`,
        percent: 100,
        indeterminate: false,
        spinning: false,
      });
    }
    start_button.onclick = () => start_game({connect_to_lobby: false, time_trial: pending_tt});
    start_button.disabled = false;
  }
  else if (can_auto_join_lobby) {
    start_button.textContent = "Join Activity Lobby";
    start_button.onclick = () => start_game({connect_to_lobby: true});
    start_button.disabled = false;
    set_loading_state({
      text: "Ready to race! Choose texture quality and join your Discord Activity lobby.",
      percent: 100,
      indeterminate: false,
      spinning: false,
    });
  }
  else {
    start_button.disabled = true;
    start_button.hidden = true;
    for (let btn of quality_buttons) btn.disabled = true;
    if (discord_unavailable_warning) {
      discord_unavailable_warning.hidden = false;
    }
    set_loading_state({
      text: "Discord connection unavailable.",
      percent: 0,
      indeterminate: false,
      spinning: false,
    });
    log_lifecycle("discord_unavailable", {
      has_frame_id: new URLSearchParams(window.location.search).has("frame_id"),
      has_auth: Boolean(globalThis.discordAuth && globalThis.discordAuth.user),
      has_token: Boolean(globalThis.discordAccessToken),
      has_instance_id: Boolean(globalThis.discordSdk && globalThis.discordSdk.instanceId),
    });
  }
  if (telemetry) telemetry.flush();
}

async function start_game({connect_to_lobby = false, time_trial = null} = {}) {
  // On iOS/WKWebView, DeviceOrientationEvent.requestPermission() must run
  // synchronously inside the user-gesture stack (before the first await).
  maybe_probe_motion_sensors_on_gesture();
  game_started = true;
  start_button.disabled = true;
  for (let btn of quality_buttons) btn.disabled = true;
  set_loading_state({text: "Loading game files...", indeterminate: true, spinning: true});
  if (telemetry) {
    telemetry.enrich({quality: selected_quality});
  }
  log_lifecycle("start_clicked", {
    quality: selected_quality,
    connect_to_lobby,
    time_trial_id: time_trial ? time_trial.challenge_id : null,
    viewport: `${window.innerWidth}x${window.innerHeight}`,
  });
  try {
    await load_data();
    await wait_for_frame();

    if (time_trial && globalThis.stkTimeTrials) {
      set_loading_state({
        text: "Downloading Time Trial ghosts...",
        indeterminate: true,
        spinning: true,
      });
      await globalThis.stkTimeTrials.fetchChallengeAndGhosts(time_trial.challenge_id);
      set_loading_state({
        text: "Launching Time Trial...",
        indeterminate: true,
        spinning: true,
      });
    }
    else if (connect_to_lobby && globalThis.stkLanBridge && typeof globalThis.stkLanBridge.preconnect === "function") {
      let status_labels = {
        connecting: "Connecting to multiplayer gateway...",
        authenticating: "Authenticating with Discord...",
        starting_server: "Starting game server for this Activity (first launch takes a few seconds)...",
        waiting_for_server: "Waiting for Activity game server to finish starting...",
        ready: "Game server ready! Launching SuperTuxKart...",
      };
      set_loading_state({
        text: status_labels.connecting,
        indeterminate: true,
        spinning: true,
      });
      await globalThis.stkLanBridge.preconnect({
        on_status: (st) => {
          set_loading_state({
            text: status_labels[st] || `Preparing lobby (${st})...`,
            indeterminate: st !== "ready",
            percent: st === "ready" ? 100 : null,
            spinning: true,
          });
        },
      });
    }
    else {
      set_loading_state({
        text: "Launching SuperTuxKart...",
        indeterminate: true,
        spinning: true,
      });
    }

    if (globalThis.stkDiscordParticipants &&
        typeof globalThis.stkDiscordParticipants.waitForInitialSync === "function") {
      await globalThis.stkDiscordParticipants.waitForInitialSync(1500);
    }

    await wait_for_frame();
    let launch_args = connect_to_lobby ? ["--connect-now=10.0.0.1:2759"] : [];
    log_lifecycle("engine_launch", {
      quality: selected_quality,
      connect_to_lobby,
      mobile_touch: globalThis.stkIsMobileTouch(),
      viewport: `${window.innerWidth}x${window.innerHeight}`,
    });
    if (telemetry) telemetry.flush();
    if (globalThis.stkPerfMonitor && typeof globalThis.stkPerfMonitor.start === "function") {
      globalThis.stkPerfMonitor.start();
    }
    run(launch_args);
    info_container.style.zIndex = 0;
    info_container.style.display = "none";
    sync_idbfs();

    console.warn("Warning: Opening devtools may harm the game's performance.");
  }
  catch (err) {
    console.error("Failed to start game:", err);
    if (telemetry) {
      telemetry.record({
        level: "error",
        source: "error",
        message: `start_game failed: ${err && err.stack ? err.stack : String(err)}`,
      });
      telemetry.flush();
    }
    set_loading_state({
      text: `Failed to start: ${err && err.message ? err.message : String(err)}`,
      percent: 0,
      indeterminate: false,
      spinning: false,
    });
    start_button.disabled = false;
    for (let btn of quality_buttons) btn.disabled = false;
  }
}

Module["canvas"] = document.getElementById("canvas")
// Diagnostics: if WebGL context creation is ever attempted on the canvas and
// the browser rejects it, log the reason. If this never fires while the game
// still reports "Could not initialize display!", it means getContext was never
// called (i.e. SDL_CreateWindow failed before reaching context creation).
Module["canvas"].addEventListener("webglcontextcreationerror", (e) => {
  let message = "webglcontextcreationerror: " + e.statusMessage;
  // Route through the collector as an explicit error source, and keep printing
  // to the real console so local debugging is unaffected.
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

globalThis.stkPerfMonitor = create_perf_monitor({
  global_scope: globalThis,
  get_telemetry: () => telemetry,
  get_context: () =>
    globalThis.stkDiscordPresence && typeof globalThis.stkDiscordPresence.getSnapshot === "function"
      ? globalThis.stkDiscordPresence.getSnapshot()
      : null,
  get_canvas: () => Module["canvas"],
  get_heap_u8: () => (typeof HEAPU8 !== "undefined" ? HEAPU8 : (Module && Module.HEAPU8)),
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

// Initialize telemetry immediately on module load (before waiting for
// Emscripten's runtime to become ready) so any early abort or wasm-instantiate
// failure is drained and shipped even if main() never runs.
init_telemetry_collector();
emit_environment_diagnostics();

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
    main();
    clearInterval(poll_runtime_interval);
  }
}, 100);