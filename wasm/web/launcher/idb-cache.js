// IndexedDB asset cache, manifest prefetch/resolution, GUI/PO overlay patching,
// split asset loading, and Emscripten IDBFS persistence.

import { unpack_gzip_tar_to_fs } from "../asset-unpacker.js";
import {
  check_plan_cached,
  fetch_asset_manifest,
  load_split_assets,
  resolve_asset_plan,
} from "../asset-loader.js";
import { VALID_QUALITIES } from "../launcher-state.js";
import {
  check_aborted,
  get_active_asset_target,
  is_abort_error,
} from "./store.js";

function request_async(request) {
  return new Promise((resolve, reject) => {
    request.onerror = (event) => reject(event);
    request.onsuccess = () => resolve(request.result);
  });
}

export function create_asset_cache({
  store,
  get_fs = () => (typeof FS !== "undefined" ? FS : null),
  get_idbfs = () => (typeof IDBFS !== "undefined" ? IDBFS : null),
  fetch_impl = (...args) => fetch(...args),
  pako_impl = null,
  idb_factory = typeof indexedDB !== "undefined" ? indexedDB : null,
  cache_override = null,
  wait_for_frame = () => new Promise((resolve) => requestAnimationFrame(resolve)),
  log_lifecycle = () => {},
  on_loading_state = () => {},
  logger = console,
  db_name = "stk_db",
  store_name = "stk_store",
  fallback_version = 1,
} = {}) {
  let db = null;
  let idbfs_mount = null;
  let syncing_fs = false;
  let data_version_promise = null;
  let asset_manifest_cache = {};
  let loaded_assets_state = null;
  let overlays_applied_quality = null;

  function load_db() {
    if (db) return db;
    return new Promise((resolve, reject) => {
      let request = idb_factory.open(db_name, 1);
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

  async function delete_db() {
    if (cache_override && typeof cache_override.clear === "function") {
      await cache_override.clear();
      return;
    }
    if (db) {
      db.close();
      db = null;
    }
    await request_async(idb_factory.deleteDatabase(db_name));
  }

  async function load_store() {
    await load_db();
    let transaction = db.transaction(store_name, "readwrite");
    return transaction.objectStore(store_name);
  }

  async function check_db(key) {
    if (cache_override) return await cache_override.has(key);
    let object_store = await load_store();
    return await request_async(object_store.count(key));
  }

  async function read_db(key) {
    if (cache_override) return await cache_override.get(key);
    let object_store = await load_store();
    return await request_async(object_store.get(key));
  }

  async function write_db(key, data) {
    if (cache_override) return await cache_override.put(key, data);
    let object_store = await load_store();
    return await request_async(object_store.put(data, key));
  }

  const idb_cache = {
    has: check_db,
    get: read_db,
    put: write_db,
  };

  async function get_data_version() {
    if (!data_version_promise) {
      data_version_promise = (async () => {
        try {
          let response = await fetch_impl("/game/data_version.txt", {cache: "no-cache"});
          if (response.ok) {
            let version = (await response.text()).trim();
            if (version) return version;
          }
          else {
            logger.warn(
              `Failed to fetch /game/data_version.txt (${response.status}); using fallback version ${fallback_version}.`
            );
          }
        }
        catch (err) {
          logger.warn(
            `Failed to fetch /game/data_version.txt; using fallback version ${fallback_version}:`,
            err
          );
        }
        return fallback_version;
      })();
    }
    return data_version_promise;
  }

  function prefetch_asset_manifest(quality) {
    if (!quality || asset_manifest_cache[quality]) return;
    let slot = {value: null, promise: null};
    slot.promise = fetch_asset_manifest({
      quality,
      base_url: "/game",
      fetch_impl,
    }).then((manifest) => {
      slot.value = manifest;
      return manifest;
    }).catch((err) => {
      logger.warn(`Asset manifest prefetch failed for ${quality}:`, err);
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
      fetch_impl,
      signal,
    });
    asset_manifest_cache[quality] = {value: manifest, promise: Promise.resolve(manifest)};
    return manifest;
  }

  function get_cached_manifest_value(quality) {
    let slot = asset_manifest_cache[quality];
    return slot && slot.value ? slot.value : null;
  }

  async function refresh_cached_qualities() {
    try {
      let version = await get_data_version();
      let stored_ver = (await check_db("/version")) ? await read_db("/version") : null;
      let version_ok = String(stored_ver) === String(version);
      let target = get_active_asset_target(store);

      await Promise.all(
        VALID_QUALITIES.map(async (q) => {
          let manifest = null;
          try {
            manifest = await get_asset_manifest(q);
          }
          catch {}
          if (!version_ok) {
            store.cached_qualities[q] = false;
            return;
          }
          if (manifest) {
            let plan = resolve_asset_plan(manifest, target);
            let status = await check_plan_cached({manifest, plan, cache: idb_cache});
            store.cached_qualities[q] = Boolean(status.all_cached);
          }
          else {
            store.cached_qualities[q] = Boolean(await check_db(`/game/data_${q}.tar.gz`));
          }
        })
      );
    }
    catch (err) {
      logger.warn("Failed to refresh cached qualities:", err);
      store.cached_qualities = {low: false, mid: false, high: false};
    }
  }

  async function apply_gui_overlay(url, fs_path, signal) {
    check_aborted(signal);
    let response = await fetch_impl(url, {cache: "no-cache", signal});
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(`Failed to fetch GUI overlay (${response.status})`);
    }
    let compressed = new Uint8Array(await response.arrayBuffer());
    check_aborted(signal);
    let stats = await unpack_gzip_tar_to_fs({
      compressed,
      fs: get_fs(),
      fs_path,
      pako_impl,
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
      let ver_resp = await fetch_impl(version_url, {cache: "no-cache", signal});
      if (ver_resp.status === 404) return;
      if (ver_resp.ok) {
        po_version = (await ver_resp.text()).trim() || null;
      }
    }
    catch (err) {
      if (is_abort_error(err)) throw err;
      logger.warn(`PO overlay version fetch failed for ${version_url}:`, err);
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
      let response = await fetch_impl(url, {cache: "no-cache", signal});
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
          logger.warn("PO overlay IndexedDB cache write failed:", err);
        }
      }
    }

    let fs = get_fs();
    try { fs.mkdir(fs_path + "/po"); } catch {}
    let stats = await unpack_gzip_tar_to_fs({
      compressed,
      fs,
      fs_path,
      pako_impl,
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
      store.cached_qualities = {low: false, mid: false, high: false};
    }

    on_loading_state({
      text: store.i18n.t("statusAssets"),
      indeterminate: true,
    });
    let manifest = await get_asset_manifest(quality, signal);
    let plan = resolve_asset_plan(manifest, {target_track, load_all_tracks});

    let needs_unpack = true;
    if (
      manifest.format === 2 &&
      loaded_assets_state &&
      loaded_assets_state.quality === quality &&
      loaded_assets_state.core_loaded
    ) {
      needs_unpack = plan.track_ids.some((id) => !loaded_assets_state.loaded_tracks.has(id));
    }
    else if (manifest.format !== 2 && store.loaded_data_quality === quality) {
      needs_unpack = false;
    }

    if (needs_unpack) {
      if (!loaded_assets_state || loaded_assets_state.quality !== quality) {
        loaded_assets_state = {quality, core_loaded: false, loaded_tracks: new Set()};
      }
      let result = await load_split_assets({
        manifest,
        plan,
        fs: get_fs(),
        fs_path: "/data",
        cache: idb_cache,
        fetch_impl,
        pako_impl,
        signal,
        loaded_state: loaded_assets_state,
        wait_for_frame,
        on_lifecycle: log_lifecycle,
        on_progress: ({phase, percent}) => {
          on_loading_state({
            text: phase === "unpacking" ? store.i18n.t("statusUnpacking") : store.i18n.t("statusAssets"),
            percent,
            indeterminate: false,
          });
        },
      });
      if (result.state) {
        loaded_assets_state = result.state;
      }
      store.cached_qualities[quality] = true;
    }

    if (overlays_applied_quality !== quality) {
      await apply_gui_overlay("/game/data_gui.tar.gz", "/data", signal);
      await apply_po_overlay("/game/data_po.tar.gz", "/game/data_po_version.txt", "/data", signal);
      overlays_applied_quality = quality;
    }
    store.loaded_data_quality = quality;
  }

  async function load_idbfs() {
    let fs = get_fs();
    idbfs_mount = fs.mount(get_idbfs(), {}, "/home").mount;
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

  return {
    get_data_version,
    prefetch_asset_manifest,
    get_asset_manifest,
    get_cached_manifest_value,
    refresh_cached_qualities,
    apply_gui_overlay,
    apply_po_overlay,
    load_data,
    load_idbfs,
    sync_idbfs,
    delete_db,
  };
}
