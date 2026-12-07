// On-demand split asset loader for SuperTuxKart WASM.
//
// Supports v2 split bundles produced by wasm/split_pack_data.py:
//   - Core pack (data_<q>_core.tar.gz.00, .01, ...) cached as streaming 20 MB
//     decompressed tar slabs in IndexedDB so warm starts skip re-inflation.
//   - Per-track packs (tracks_<q>/<track_id>.tar.gz) cached individually as
//     compressed gzip chunks in IndexedDB and shared seamlessly across Daily,
//     Time Trial, and Multiplayer Lobby sessions.
//
// Launch modes:
//   - Time Trial / Daily (target_track provided and present in manifest):
//     downloads and unpacks ONLY core + the single selected track.
//   - Multiplayer Lobby (load_all_tracks=true or no target_track):
//     downloads and unpacks core + all playable tracks in parallel so every
//     map is ready for lobby voting.
//
// Falls back transparently to legacy monolithic data_<q>.tar.gz.manifest if
// data_<q>.json returns HTTP 404.

import {
  DEFAULT_CACHE_CHUNK_SIZE,
  create_chunk_accumulator,
  create_fs_tar_writer,
  create_tar_stream_parser,
  decompress_and_untar_stream,
} from "./asset-unpacker.js";

export const DEFAULT_TRACK_CONCURRENCY = 4;

export const FALLBACK_LOBBY_SIZES_MB = {
  low: 105,
  mid: 150,
  high: 220,
};

export const FALLBACK_SINGLE_TRACK_SIZES_MB = {
  low: 45,
  mid: 60,
  high: 85,
};

export function core_cache_key(quality) {
  return `/v2/core/${quality}`;
}

export function track_cache_key(quality, track_id) {
  return `/v2/track/${quality}/${track_id}`;
}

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

function check_aborted(signal) {
  if (signal && signal.aborted) {
    throw create_abort_error();
  }
}

function concat_uint8_arrays(parts) {
  if (!parts || parts.length === 0) return new Uint8Array(0);
  if (parts.length === 1) return parts[0];
  let total = 0;
  for (let p of parts) total += p.length;
  let out = new Uint8Array(total);
  let off = 0;
  for (let p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

export async function fetch_asset_manifest({
  quality,
  base_url = "/game",
  fetch_impl = fetch,
  signal = null,
} = {}) {
  check_aborted(signal);
  let clean_base = String(base_url || "/game").replace(/\/+$/, "");
  let json_url = `${clean_base}/data_${quality}.json`;
  let resp = await fetch_impl(json_url, {cache: "no-cache", signal});
  check_aborted(signal);

  if (resp.ok) {
    let raw = await resp.json();
    if (!raw || raw.format !== 2 || !raw.core || !Array.isArray(raw.core.chunks)) {
      throw new Error(`Invalid split asset manifest at ${json_url}`);
    }
    let tracks = raw.tracks && typeof raw.tracks === "object" ? raw.tracks : {};
    return {
      format: 2,
      quality,
      base_url: clean_base,
      core: {
        size: Number(raw.core.size) || 0,
        sha256: typeof raw.core.sha256 === "string" ? raw.core.sha256 : "",
        chunks: raw.core.chunks.map((c) => String(c)),
      },
      tracks,
      total_size: Number(raw.total_size) || 0,
    };
  }

  if (resp.status !== 404) {
    throw new Error(`Failed to fetch asset manifest ${json_url} (HTTP ${resp.status})`);
  }

  // Legacy monolithic bundle fallback (data_<quality>.tar.gz.manifest)
  let legacy_url = `${clean_base}/data_${quality}.tar.gz`;
  let legacy_resp = await fetch_impl(`${legacy_url}.manifest`, {signal});
  check_aborted(signal);
  if (!legacy_resp.ok) {
    throw new Error(`Failed to fetch manifest ${legacy_url}.manifest (HTTP ${legacy_resp.status})`);
  }
  let lines = (await legacy_resp.text()).split("\n");
  let size = parseInt(lines.shift(), 10);
  let chunks = lines.map((line) => line.trim()).filter(Boolean);
  return {
    format: 1,
    quality,
    base_url: clean_base,
    legacy_url,
    size: Number.isFinite(size) ? size : 0,
    chunks,
  };
}

export function resolve_asset_plan(manifest, {target_track = null, load_all_tracks = false} = {}) {
  if (!manifest || manifest.format !== 2) {
    let size = manifest && typeof manifest.size === "number" ? manifest.size : 0;
    return {
      format: 1,
      mode: "legacy",
      target_track: null,
      track_ids: [],
      core_bytes: size,
      tracks_bytes: 0,
      total_bytes: size,
    };
  }

  let tracks_map = manifest.tracks || {};
  let clean_target = typeof target_track === "string" ? target_track.trim() : "";
  let core_bytes = Number(manifest.core && manifest.core.size) || 0;

  if (!load_all_tracks && clean_target && Object.prototype.hasOwnProperty.call(tracks_map, clean_target)) {
    let t_bytes = Number(tracks_map[clean_target].size) || 0;
    return {
      format: 2,
      mode: "single_track",
      target_track: clean_target,
      track_ids: [clean_target],
      core_bytes,
      tracks_bytes: t_bytes,
      total_bytes: core_bytes + t_bytes,
    };
  }

  let track_ids = Object.keys(tracks_map).sort();
  let tracks_bytes = 0;
  for (let id of track_ids) {
    tracks_bytes += Number(tracks_map[id] && tracks_map[id].size) || 0;
  }

  return {
    format: 2,
    mode: !load_all_tracks && clean_target ? "all_tracks_fallback" : "all_tracks",
    target_track: clean_target || null,
    track_ids,
    core_bytes,
    tracks_bytes,
    total_bytes: core_bytes + tracks_bytes,
  };
}

export function estimate_quality_size_mb({
  quality,
  manifest = null,
  target_track = null,
  load_all_tracks = false,
} = {}) {
  if (manifest) {
    let plan = resolve_asset_plan(manifest, {target_track, load_all_tracks});
    if (plan.total_bytes > 0) {
      return Math.max(1, Math.round(plan.total_bytes / (1024 * 1024)));
    }
  }
  let is_single = Boolean(!load_all_tracks && typeof target_track === "string" && target_track.trim());
  let table = is_single ? FALLBACK_SINGLE_TRACK_SIZES_MB : FALLBACK_LOBBY_SIZES_MB;
  return table[quality] || table.low;
}

function is_core_meta_valid(meta, expected_sha256) {
  if (!meta || typeof meta !== "object") return false;
  if (typeof meta.chunk_count !== "number" || meta.chunk_count < 0) return false;
  if (expected_sha256 && meta.sha256 && meta.sha256 !== expected_sha256) return false;
  return true;
}

function is_track_entry_valid(entry, expected_sha256) {
  if (!entry || typeof entry !== "object") return false;
  if (!Array.isArray(entry.chunks) || entry.chunks.length === 0) return false;
  if (expected_sha256 && entry.sha256 && entry.sha256 !== expected_sha256) return false;
  return true;
}

export async function check_plan_cached({manifest, plan, cache} = {}) {
  if (!manifest || !cache) {
    return {
      all_cached: false,
      core_cached: false,
      cached_tracks: [],
      missing_tracks: plan ? [...plan.track_ids] : [],
      remaining_bytes: plan ? plan.total_bytes : 0,
    };
  }

  if (manifest.format !== 2) {
    let hit = Boolean(await cache.has(manifest.legacy_url));
    return {
      all_cached: hit,
      core_cached: hit,
      cached_tracks: [],
      missing_tracks: [],
      remaining_bytes: hit ? 0 : (manifest.size || 0),
    };
  }

  let quality = manifest.quality;
  let core_key = core_cache_key(quality);
  let core_meta = (await cache.has(core_key)) ? await cache.get(core_key) : null;
  let core_cached = is_core_meta_valid(core_meta, manifest.core.sha256);
  if (core_cached && core_meta.chunk_count > 0) {
    let slab_checks = [];
    for (let i = 0; i < core_meta.chunk_count; i++) {
      slab_checks.push(cache.has(`${core_key}.${i}`));
    }
    let results = await Promise.all(slab_checks);
    if (results.some((ok) => !ok)) {
      core_cached = false;
    }
  }

  let cached_tracks = [];
  let missing_tracks = [];
  let remaining_bytes = core_cached ? 0 : (manifest.core.size || 0);

  await Promise.all(
    plan.track_ids.map(async (track_id) => {
      let info = manifest.tracks[track_id];
      let t_key = track_cache_key(quality, track_id);
      let entry = (await cache.has(t_key)) ? await cache.get(t_key) : null;
      if (is_track_entry_valid(entry, info && info.sha256)) {
        cached_tracks.push(track_id);
      }
      else {
        missing_tracks.push(track_id);
        remaining_bytes += (info && info.size) || 0;
      }
    })
  );

  cached_tracks.sort();
  missing_tracks.sort();

  return {
    all_cached: core_cached && missing_tracks.length === 0,
    core_cached,
    cached_tracks,
    missing_tracks,
    remaining_bytes,
  };
}

async function* stream_url_chunks({base_url, chunks, fetch_impl, signal, on_bytes}) {
  let chunk_count = chunks.length;
  let prefetch = (chunk_name) => {
    let p = fetch_impl(`${base_url}/${chunk_name}`, {signal});
    p.catch(() => {});
    return p;
  };
  let next_fetch = chunk_count > 0 ? prefetch(chunks[0]) : null;

  for (let i = 0; i < chunk_count; i++) {
    check_aborted(signal);
    let chunk_name = chunks[i];
    let current_fetch = next_fetch;
    next_fetch = i + 1 < chunk_count ? prefetch(chunks[i + 1]) : null;

    let response = await current_fetch;
    check_aborted(signal);
    if (!response.ok) {
      throw new Error(`Failed to fetch chunk ${chunk_name} (HTTP ${response.status})`);
    }

    if (response.body && typeof response.body.getReader === "function") {
      let reader = response.body.getReader();
      try {
        while (true) {
          check_aborted(signal);
          let {done, value} = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          let bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
          if (typeof on_bytes === "function") on_bytes(bytes.length);
          yield bytes;
        }
      }
      catch (err) {
        try { reader.cancel(); } catch {}
        throw err;
      }
    }
    else {
      let bytes = new Uint8Array(await response.arrayBuffer());
      check_aborted(signal);
      if (typeof on_bytes === "function") on_bytes(bytes.length);
      yield bytes;
    }
  }
}

async function fetch_and_collect_chunks({base_url, chunks, fetch_impl, signal, on_bytes}) {
  let collected_chunks = [];
  for (let chunk_name of chunks) {
    check_aborted(signal);
    let response = await fetch_impl(`${base_url}/${chunk_name}`, {signal});
    check_aborted(signal);
    if (!response.ok) {
      throw new Error(`Failed to fetch track chunk ${chunk_name} (HTTP ${response.status})`);
    }
    if (response.body && typeof response.body.getReader === "function") {
      let reader = response.body.getReader();
      let parts = [];
      try {
        while (true) {
          check_aborted(signal);
          let {done, value} = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          let bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
          parts.push(bytes);
          if (typeof on_bytes === "function") on_bytes(bytes.length);
        }
      }
      catch (err) {
        try { reader.cancel(); } catch {}
        throw err;
      }
      collected_chunks.push(concat_uint8_arrays(parts));
    }
    else {
      let bytes = new Uint8Array(await response.arrayBuffer());
      check_aborted(signal);
      if (typeof on_bytes === "function") on_bytes(bytes.length);
      collected_chunks.push(bytes);
    }
  }
  return collected_chunks;
}

async function run_with_concurrency(items, concurrency, worker_fn, signal) {
  let limit = Math.max(1, Math.min(concurrency || 1, items.length || 1));
  let cursor = 0;

  async function worker() {
    while (cursor < items.length) {
      check_aborted(signal);
      let idx = cursor++;
      await worker_fn(items[idx], idx);
    }
  }

  let workers = [];
  for (let i = 0; i < limit; i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

export async function load_split_assets({
  manifest,
  plan,
  fs,
  fs_path = "/data",
  cache = null,
  fetch_impl = fetch,
  pako_impl = null,
  DecompressionStreamImpl = typeof DecompressionStream === "function" ? DecompressionStream : null,
  signal = null,
  on_progress = null,
  on_lifecycle = null,
  wait_for_frame = null,
  loaded_state = null,
  track_concurrency = DEFAULT_TRACK_CONCURRENCY,
  cache_chunk_size = DEFAULT_CACHE_CHUNK_SIZE,
  logger = console,
} = {}) {
  check_aborted(signal);
  let t_start = performance.now();
  let fs_writer = create_fs_tar_writer(fs, fs_path);
  let emit_lifecycle = typeof on_lifecycle === "function" ? on_lifecycle : () => {};
  let emit_progress = typeof on_progress === "function" ? on_progress : () => {};

  if (manifest.format !== 2) {
    // Legacy monolithic tarball fallback
    let url = manifest.legacy_url;
    let filename = url.split("/").pop();
    let total_size = manifest.size || 0;
    let cached = Boolean(cache && await cache.has(url));

    if (cached) {
      emit_progress({phase: "unpacking", percent: 0, bytes_done: 0, bytes_total: total_size});
      if (typeof wait_for_frame === "function") await wait_for_frame();
      check_aborted(signal);
      let meta = await cache.get(url);
      let chunk_count = meta && typeof meta.chunk_count === "number" ? meta.chunk_count : 0;
      let total_bytes = 0;
      let parser = create_tar_stream_parser({on_entry: fs_writer.write_entry});
      for (let i = 0; i < chunk_count; i++) {
        check_aborted(signal);
        let pct = chunk_count > 0 ? (i / chunk_count) * 92 : 0;
        emit_progress({phase: "unpacking", percent: pct, bytes_done: total_bytes, bytes_total: total_size});
        let slab = await cache.get(`${url}.${i}`);
        check_aborted(signal);
        if (slab && slab.length) {
          total_bytes += slab.length;
          parser.push(slab);
        }
      }
      let stats = parser.finish();
      emit_progress({phase: "unpacking", percent: 94, bytes_done: total_size, bytes_total: total_size});
      let duration_ms = Math.round(performance.now() - t_start);
      emit_lifecycle("assets_cache_hit", {
        filename,
        bytes: total_bytes,
        file_count: stats.files,
        streaming: true,
        duration_ms,
      });
      return {
        format: 1,
        quality: manifest.quality,
        mode: "legacy",
        target_track: null,
        core_cached: true,
        tracks_requested: 0,
        tracks_cached: 0,
        tracks_downloaded: 0,
        bytes_downloaded: 0,
        bytes_from_cache: total_bytes,
        files_unpacked: stats.files,
        duration_ms,
      };
    }

    let downloaded = 0;
    let cache_failed = false;
    let cache_acc = cache
      ? create_chunk_accumulator({
          chunk_size: cache_chunk_size,
          on_chunk: async (idx, slab) => {
            if (cache_failed || (signal && signal.aborted)) return;
            try {
              await cache.put(`${url}.${idx}`, slab);
            }
            catch (err) {
              cache_failed = true;
              logger.warn("IndexedDB asset cache write failed:", err);
            }
          },
        })
      : null;

    let result = await decompress_and_untar_stream({
      compressed_chunks: stream_url_chunks({
        base_url: manifest.base_url,
        chunks: manifest.chunks,
        fetch_impl,
        signal,
        on_bytes: (n) => {
          downloaded += n;
          let pct = total_size > 0 ? Math.min(92, (downloaded / total_size) * 92) : 0;
          emit_progress({phase: "downloading", percent: pct, bytes_done: downloaded, bytes_total: total_size});
        },
      }),
      on_entry: fs_writer.write_entry,
      on_decompressed_chunk: cache_acc ? (chunk) => cache_acc.push(chunk) : null,
      DecompressionStreamImpl,
      pako_impl,
    });
    check_aborted(signal);
    if (cache_acc && !cache_failed) {
      try {
        let meta = await cache_acc.finish();
        if (!cache_failed && !(signal && signal.aborted)) {
          await cache.put(url, meta);
        }
      }
      catch (err) {
        cache_failed = true;
        logger.warn("IndexedDB asset cache finalize failed:", err);
      }
    }
    emit_progress({phase: "downloading", percent: 94, bytes_done: total_size, bytes_total: total_size});
    let duration_ms = Math.round(performance.now() - t_start);
    emit_lifecycle("assets_untar_done", {
      filename,
      size_bytes: total_size,
      inflated_bytes: result.inflated_bytes,
      file_count: result.files,
      used_native: result.used_native,
      streaming: true,
      cached_ok: Boolean(cache && !cache_failed),
      duration_ms,
    });
    return {
      format: 1,
      quality: manifest.quality,
      mode: "legacy",
      target_track: null,
      core_cached: false,
      tracks_requested: 0,
      tracks_cached: 0,
      tracks_downloaded: 0,
      bytes_downloaded: downloaded,
      bytes_from_cache: 0,
      files_unpacked: result.files,
      duration_ms,
    };
  }

  // ---- v2 split loader (core + selected/all tracks) ----
  let quality = manifest.quality;
  let state = loaded_state && loaded_state.quality === quality
    ? loaded_state
    : {quality, core_loaded: false, loaded_tracks: new Set()};

  let need_core = !state.core_loaded;
  let needed_tracks = plan.track_ids.filter((id) => !state.loaded_tracks.has(id));

  let core_key = core_cache_key(quality);
  let core_meta = need_core && cache && (await cache.has(core_key))
    ? await cache.get(core_key)
    : null;
  let core_cache_hit = need_core && is_core_meta_valid(core_meta, manifest.core.sha256);
  if (core_cache_hit && core_meta.chunk_count > 0) {
    let slab_checks = [];
    for (let i = 0; i < core_meta.chunk_count; i++) {
      slab_checks.push(cache.has(`${core_key}.${i}`));
    }
    let results = await Promise.all(slab_checks);
    if (results.some((ok) => !ok)) {
      core_cache_hit = false;
    }
  }

  let track_cache_entries = new Map();
  if (cache && needed_tracks.length > 0) {
    await Promise.all(
      needed_tracks.map(async (track_id) => {
        let info = manifest.tracks[track_id];
        let t_key = track_cache_key(quality, track_id);
        let entry = (await cache.has(t_key)) ? await cache.get(t_key) : null;
        if (is_track_entry_valid(entry, info && info.sha256)) {
          track_cache_entries.set(track_id, entry);
        }
      })
    );
  }
  check_aborted(signal);

  let any_network = (need_core && !core_cache_hit) || (track_cache_entries.size < needed_tracks.length);
  let active_phase = any_network ? "downloading" : "unpacking";

  let work_total_bytes = (need_core ? (manifest.core.size || 0) : 0);
  for (let id of needed_tracks) {
    work_total_bytes += (manifest.tracks[id] && manifest.tracks[id].size) || 0;
  }
  let work_done_bytes = 0;

  function report_progress(delta_bytes = 0) {
    if (delta_bytes > 0) work_done_bytes += delta_bytes;
    let pct = work_total_bytes > 0
      ? Math.min(92, (work_done_bytes / work_total_bytes) * 92)
      : 92;
    emit_progress({
      phase: active_phase,
      percent: pct,
      bytes_done: Math.min(work_done_bytes, work_total_bytes),
      bytes_total: work_total_bytes,
    });
  }

  emit_progress({
    phase: active_phase,
    percent: 0,
    bytes_done: 0,
    bytes_total: work_total_bytes,
  });

  let bytes_downloaded = 0;
  let bytes_from_cache = 0;
  let files_unpacked = 0;
  let tracks_cached_count = 0;
  let tracks_downloaded_count = 0;

  // 1. Core bundle
  if (need_core) {
    let core_size = manifest.core.size || 0;
    if (core_cache_hit) {
      if (typeof wait_for_frame === "function") await wait_for_frame();
      check_aborted(signal);
      let chunk_count = core_meta.chunk_count;
      let parser = create_tar_stream_parser({on_entry: fs_writer.write_entry});
      let per_slab_weight = chunk_count > 0 ? core_size / chunk_count : core_size;
      for (let i = 0; i < chunk_count; i++) {
        check_aborted(signal);
        let slab = await cache.get(`${core_key}.${i}`);
        check_aborted(signal);
        if (slab && slab.length) {
          bytes_from_cache += slab.length;
          parser.push(slab);
        }
        report_progress(per_slab_weight);
      }
      let stats = parser.finish();
      files_unpacked += stats.files;
      state.core_loaded = true;
    }
    else {
      emit_lifecycle("assets_download_start", {
        bundle: "core",
        quality,
        mode: plan.mode,
        size_bytes: core_size,
        chunk_count: manifest.core.chunks.length,
        tracks_requested: plan.track_ids.length,
        streaming: true,
      });

      let cache_failed = false;
      let cache_acc = cache
        ? create_chunk_accumulator({
            chunk_size: cache_chunk_size,
            on_chunk: async (idx, slab) => {
              if (cache_failed || (signal && signal.aborted)) return;
              try {
                await cache.put(`${core_key}.${idx}`, slab);
              }
              catch (err) {
                cache_failed = true;
                logger.warn("IndexedDB core cache write failed:", err);
              }
            },
          })
        : null;

      let result = await decompress_and_untar_stream({
        compressed_chunks: stream_url_chunks({
          base_url: manifest.base_url,
          chunks: manifest.core.chunks,
          fetch_impl,
          signal,
          on_bytes: (n) => {
            bytes_downloaded += n;
            report_progress(n);
          },
        }),
        on_entry: fs_writer.write_entry,
        on_decompressed_chunk: cache_acc ? (chunk) => cache_acc.push(chunk) : null,
        DecompressionStreamImpl,
        pako_impl,
      });
      check_aborted(signal);
      files_unpacked += result.files;
      state.core_loaded = true;

      if (cache_acc && !cache_failed) {
        try {
          let meta = await cache_acc.finish();
          if (!cache_failed && !(signal && signal.aborted)) {
            await cache.put(core_key, {...meta, sha256: manifest.core.sha256});
          }
        }
        catch (err) {
          cache_failed = true;
          logger.warn("IndexedDB core cache finalize failed:", err);
        }
      }
    }
  }

  // 2. Track bundles (single track for Time Trial / Daily, all tracks for Multiplayer Lobby)
  if (needed_tracks.length > 0) {
    let track_cache_failed = false;
    await run_with_concurrency(
      needed_tracks,
      track_concurrency,
      async (track_id) => {
        check_aborted(signal);
        let info = manifest.tracks[track_id];
        let t_size = (info && info.size) || 0;
        let cached_entry = track_cache_entries.get(track_id);

        if (cached_entry) {
          let result = await decompress_and_untar_stream({
            compressed_chunks: cached_entry.chunks,
            on_entry: fs_writer.write_entry,
            DecompressionStreamImpl,
            pako_impl,
          });
          check_aborted(signal);
          let cached_len = 0;
          for (let c of cached_entry.chunks) cached_len += c.length;
          bytes_from_cache += cached_len;
          files_unpacked += result.files;
          tracks_cached_count++;
          state.loaded_tracks.add(track_id);
          report_progress(t_size);
          return;
        }

        let fetched_chunks = await fetch_and_collect_chunks({
          base_url: manifest.base_url,
          chunks: info.chunks,
          fetch_impl,
          signal,
          on_bytes: (n) => {
            bytes_downloaded += n;
            report_progress(n);
          },
        });
        check_aborted(signal);

        let result = await decompress_and_untar_stream({
          compressed_chunks: fetched_chunks,
          on_entry: fs_writer.write_entry,
          DecompressionStreamImpl,
          pako_impl,
        });
        check_aborted(signal);
        files_unpacked += result.files;
        tracks_downloaded_count++;
        state.loaded_tracks.add(track_id);

        if (cache && !track_cache_failed && !(signal && signal.aborted)) {
          try {
            await cache.put(track_cache_key(quality, track_id), {
              sha256: info.sha256 || "",
              chunks: fetched_chunks,
            });
          }
          catch (err) {
            track_cache_failed = true;
            logger.warn(`IndexedDB track cache write failed for ${track_id}:`, err);
          }
        }
      },
      signal
    );
  }

  check_aborted(signal);
  emit_progress({
    phase: active_phase,
    percent: 94,
    bytes_done: work_total_bytes,
    bytes_total: work_total_bytes,
  });

  let duration_ms = Math.round(performance.now() - t_start);
  let summary = {
    format: 2,
    quality,
    mode: plan.mode,
    target_track: plan.target_track,
    core_cached: !need_core || core_cache_hit,
    tracks_requested: plan.track_ids.length,
    tracks_cached: tracks_cached_count + (plan.track_ids.length - needed_tracks.length),
    tracks_downloaded: tracks_downloaded_count,
    bytes_downloaded,
    bytes_from_cache,
    files_unpacked,
    duration_ms,
    state,
  };

  emit_lifecycle(any_network ? "assets_untar_done" : "assets_cache_hit", {
    quality,
    mode: plan.mode,
    target_track: plan.target_track,
    core_cached: summary.core_cached,
    tracks_requested: summary.tracks_requested,
    tracks_cached: summary.tracks_cached,
    tracks_downloaded: summary.tracks_downloaded,
    bytes_downloaded,
    bytes_from_cache,
    file_count: files_unpacked,
    streaming: true,
    duration_ms,
  });

  return summary;
}
