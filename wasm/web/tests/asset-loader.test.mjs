import test from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import {
  core_cache_key,
  track_cache_key,
  fetch_asset_manifest,
  resolve_asset_plan,
  estimate_quality_size_mb,
  check_plan_cached,
  load_split_assets,
} from "../asset-loader.js";

function make_tar(entries) {
  let blocks = [];
  let enc = new TextEncoder();

  for (let {name, content} of entries) {
    let data = typeof content === "string" ? enc.encode(content) : new Uint8Array(content);
    let hdr = new Uint8Array(512);
    let name_bytes = enc.encode(name);
    hdr.set(name_bytes.subarray(0, 100), 0);
    hdr.set(enc.encode("0000644\0"), 100);
    hdr.set(enc.encode("0000000\0"), 108);
    hdr.set(enc.encode("0000000\0"), 116);
    hdr.set(enc.encode(data.length.toString(8).padStart(11, "0") + "\0"), 124);
    hdr.set(enc.encode("00000000000\0"), 136);
    hdr.fill(0x20, 148, 156);
    hdr[156] = 0x30; // regular file
    hdr.set(enc.encode("ustar\0"), 257);
    hdr.set(enc.encode("00"), 263);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += hdr[i];
    hdr.set(enc.encode(sum.toString(8).padStart(6, "0") + "\0 "), 148);
    blocks.push(hdr);

    if (data.length > 0) {
      blocks.push(data);
      let pad = (512 - (data.length % 512)) % 512;
      if (pad > 0) blocks.push(new Uint8Array(pad));
    }
  }
  blocks.push(new Uint8Array(1024)); // EOF

  let total = blocks.reduce((acc, b) => acc + b.length, 0);
  let out = new Uint8Array(total);
  let off = 0;
  for (let b of blocks) {
    out.set(b, off);
    off += b.length;
  }
  return out;
}

function make_gz_tar(entries) {
  return new Uint8Array(gzipSync(make_tar(entries)));
}

function create_mem_cache() {
  let map = new Map();
  return {
    map,
    async has(k) {
      return map.has(k);
    },
    async get(k) {
      return map.get(k);
    },
    async put(k, v) {
      map.set(k, v);
    },
  };
}

function create_memfs() {
  let files = new Map();
  let dirs = new Set(["/"]);
  return {
    files,
    dirs,
    mkdir(p) {
      if (dirs.has(p)) throw new Error("EEXIST");
      dirs.add(p);
    },
    writeFile(p, bytes) {
      files.set(p, new Uint8Array(bytes));
    },
  };
}

function build_split_fixture() {
  let core_gz = make_gz_tar([
    {name: "./stk_config.xml", content: "<config/>"},
    {name: "./karts/tux/kart.xml", content: "<kart name='Tux'/>"},
  ]);
  let abyss_gz = make_gz_tar([
    {name: "./tracks/abyss/track.xml", content: "<track name='Abyss'/>"},
  ]);
  let hacienda_gz = make_gz_tar([
    {name: "./tracks/hacienda/track.xml", content: "<track name='Hacienda'/>"},
  ]);
  let mines_gz = make_gz_tar([
    {name: "./tracks/mines/track.xml", content: "<track name='Old Mine'/>"},
  ]);

  let mid = Math.floor(mines_gz.length / 2);
  let mines_part0 = mines_gz.slice(0, mid);
  let mines_part1 = mines_gz.slice(mid);

  let manifest = {
    format: 2,
    quality: "low",
    core: {
      size: core_gz.length,
      sha256: "sha-core",
      chunks: ["data_low_core.tar.gz.00"],
    },
    tracks: {
      abyss: {size: abyss_gz.length, sha256: "sha-abyss", chunks: ["tracks_low/abyss.tar.gz"]},
      hacienda: {size: hacienda_gz.length, sha256: "sha-hacienda", chunks: ["tracks_low/hacienda.tar.gz"]},
      mines: {
        size: mines_gz.length,
        sha256: "sha-mines",
        chunks: ["tracks_low/mines.tar.gz.00", "tracks_low/mines.tar.gz.01"],
      },
    },
    total_size: core_gz.length + abyss_gz.length + hacienda_gz.length + mines_gz.length,
  };

  let responses = {
    "/game/data_low.json": () =>
      new Response(JSON.stringify(manifest), {status: 200, headers: {"Content-Type": "application/json"}}),
    "/game/data_low_core.tar.gz.00": () => new Response(core_gz, {status: 200}),
    "/game/tracks_low/abyss.tar.gz": () => new Response(abyss_gz, {status: 200}),
    "/game/tracks_low/hacienda.tar.gz": () => new Response(hacienda_gz, {status: 200}),
    "/game/tracks_low/mines.tar.gz.00": () => new Response(mines_part0, {status: 200}),
    "/game/tracks_low/mines.tar.gz.01": () => new Response(mines_part1, {status: 200}),
  };

  let fetched_urls = [];
  let fetch_impl = async (url, init) => {
    if (init && init.signal && init.signal.aborted) {
      let err = new Error("Aborted");
      err.name = "AbortError";
      throw err;
    }
    fetched_urls.push(url);
    let factory = responses[url];
    if (!factory) return new Response("Not Found", {status: 404});
    return factory();
  };

  return {manifest, fetch_impl, fetched_urls};
}

test("resolve_asset_plan selects single track for Time Trial / Daily and all tracks for Lobby", () => {
  let manifest = {
    format: 2,
    quality: "low",
    core: {size: 40 * 1024 * 1024, sha256: "c", chunks: ["data_low_core.tar.gz.00"]},
    tracks: {
      abyss: {size: 4 * 1024 * 1024, sha256: "a", chunks: ["tracks_low/abyss.tar.gz"]},
      mines: {size: 6 * 1024 * 1024, sha256: "m", chunks: ["tracks_low/mines.tar.gz"]},
    },
    total_size: 50 * 1024 * 1024,
  };

  let single = resolve_asset_plan(manifest, {target_track: "abyss", load_all_tracks: false});
  assert.equal(single.mode, "single_track");
  assert.deepEqual(single.track_ids, ["abyss"]);
  assert.equal(single.total_bytes, 44 * 1024 * 1024);
  assert.equal(estimate_quality_size_mb({quality: "low", manifest, target_track: "abyss"}), 44);

  let lobby = resolve_asset_plan(manifest, {target_track: "abyss", load_all_tracks: true});
  assert.equal(lobby.mode, "all_tracks");
  assert.deepEqual(lobby.track_ids, ["abyss", "mines"]);
  assert.equal(lobby.total_bytes, 50 * 1024 * 1024);
  assert.equal(estimate_quality_size_mb({quality: "low", manifest, load_all_tracks: true}), 50);

  let fallback = resolve_asset_plan(manifest, {target_track: "nonexistent", load_all_tracks: false});
  assert.equal(fallback.mode, "all_tracks_fallback");
  assert.deepEqual(fallback.track_ids, ["abyss", "mines"]);

  // Fallback estimates before manifest loads
  assert.ok(estimate_quality_size_mb({quality: "low", target_track: "abyss"}) <
    estimate_quality_size_mb({quality: "low", load_all_tracks: true}));
});

test("Daily #1 -> Daily #2 -> Multiplayer Lobby shares core & per-track IndexedDB cache", async () => {
  let {fetch_impl, fetched_urls} = build_split_fixture();
  let cache = create_mem_cache();
  let manifest = await fetch_asset_manifest({quality: "low", fetch_impl});
  assert.equal(manifest.format, 2);

  // 1. Daily #1 (abyss): fetches ONLY core + abyss
  fetched_urls.length = 0;
  let fs1 = create_memfs();
  let plan1 = resolve_asset_plan(manifest, {target_track: "abyss"});
  let res1 = await load_split_assets({
    manifest,
    plan: plan1,
    fs: fs1,
    cache,
    fetch_impl,
    cache_chunk_size: 4096,
  });

  assert.equal(res1.mode, "single_track");
  assert.equal(res1.core_cached, false);
  assert.equal(res1.tracks_downloaded, 1);
  assert.equal(res1.tracks_cached, 0);
  assert.deepEqual(fetched_urls, [
    "/game/data_low_core.tar.gz.00",
    "/game/tracks_low/abyss.tar.gz",
  ]);
  assert.ok(fs1.files.has("/data/stk_config.xml"));
  assert.ok(fs1.files.has("/data/tracks/abyss/track.xml"));
  assert.equal(fs1.files.has("/data/tracks/hacienda/track.xml"), false);
  assert.equal(fs1.files.has("/data/tracks/mines/track.xml"), false);
  assert.ok(await cache.has(core_cache_key("low")));
  assert.ok(await cache.has(track_cache_key("low", "abyss")));

  // check_plan_cached: true for abyss, false for hacienda, false for lobby
  let c_abyss = await check_plan_cached({manifest, plan: plan1, cache});
  assert.equal(c_abyss.all_cached, true);
  let plan2 = resolve_asset_plan(manifest, {target_track: "hacienda"});
  let c_hacienda = await check_plan_cached({manifest, plan: plan2, cache});
  assert.equal(c_hacienda.all_cached, false);
  assert.equal(c_hacienda.core_cached, true);
  assert.deepEqual(c_hacienda.missing_tracks, ["hacienda"]);

  // 2. Daily #2 (hacienda): reuses cached core, downloads ONLY hacienda
  fetched_urls.length = 0;
  let fs2 = create_memfs();
  let res2 = await load_split_assets({
    manifest,
    plan: plan2,
    fs: fs2,
    cache,
    fetch_impl,
  });
  assert.equal(res2.core_cached, true);
  assert.equal(res2.tracks_downloaded, 1);
  assert.deepEqual(fetched_urls, ["/game/tracks_low/hacienda.tar.gz"]);
  assert.ok(fs2.files.has("/data/stk_config.xml"));
  assert.ok(fs2.files.has("/data/tracks/hacienda/track.xml"));
  assert.equal(fs2.files.has("/data/tracks/abyss/track.xml"), false);

  // 3. Multiplayer Lobby (all tracks): reuses cached core + abyss + hacienda, downloads ONLY multi-chunk mines
  fetched_urls.length = 0;
  let fs3 = create_memfs();
  let plan_lobby = resolve_asset_plan(manifest, {load_all_tracks: true});
  let res3 = await load_split_assets({
    manifest,
    plan: plan_lobby,
    fs: fs3,
    cache,
    fetch_impl,
    track_concurrency: 2,
  });
  assert.equal(res3.mode, "all_tracks");
  assert.equal(res3.core_cached, true);
  assert.equal(res3.tracks_cached, 2);
  assert.equal(res3.tracks_downloaded, 1);
  assert.deepEqual(fetched_urls, [
    "/game/tracks_low/mines.tar.gz.00",
    "/game/tracks_low/mines.tar.gz.01",
  ]);
  assert.ok(fs3.files.has("/data/stk_config.xml"));
  assert.ok(fs3.files.has("/data/tracks/abyss/track.xml"));
  assert.ok(fs3.files.has("/data/tracks/hacienda/track.xml"));
  assert.ok(fs3.files.has("/data/tracks/mines/track.xml"));

  // 4. Second Multiplayer Lobby launch: 100% cache hit, 0 network requests
  fetched_urls.length = 0;
  let fs4 = create_memfs();
  let phases = [];
  let res4 = await load_split_assets({
    manifest,
    plan: plan_lobby,
    fs: fs4,
    cache,
    fetch_impl,
    on_progress: ({phase}) => phases.push(phase),
  });
  assert.equal(res4.tracks_cached, 3);
  assert.equal(res4.tracks_downloaded, 0);
  assert.equal(fetched_urls.length, 0);
  assert.ok(phases.every((p) => p === "unpacking"));
  assert.ok(fs4.files.has("/data/tracks/mines/track.xml"));
});

test("load_split_assets respects AbortSignal cancellation", async () => {
  let {fetch_impl} = build_split_fixture();
  let manifest = await fetch_asset_manifest({quality: "low", fetch_impl});
  let plan = resolve_asset_plan(manifest, {load_all_tracks: true});
  let controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () =>
      load_split_assets({
        manifest,
        plan,
        fs: create_memfs(),
        cache: create_mem_cache(),
        fetch_impl,
        signal: controller.signal,
      }),
    (err) => err && err.name === "AbortError"
  );
});

test("fetch_asset_manifest and load_split_assets fall back to legacy monolithic manifest on 404", async () => {
  let mono_gz = make_gz_tar([
    {name: "./stk_config.xml", content: "<legacy/>"},
    {name: "./tracks/abyss/track.xml", content: "<track name='Abyss'/>"},
  ]);
  let fetch_impl = async (url) => {
    if (url === "/game/data_low.json") return new Response("Not Found", {status: 404});
    if (url === "/game/data_low.tar.gz.manifest") {
      return new Response(`${mono_gz.length}\ndata_low.tar.gz.00\n`, {status: 200});
    }
    if (url === "/game/data_low.tar.gz.00") {
      return new Response(mono_gz, {status: 200});
    }
    return new Response("Not Found", {status: 404});
  };

  let manifest = await fetch_asset_manifest({quality: "low", fetch_impl});
  assert.equal(manifest.format, 1);
  let plan = resolve_asset_plan(manifest, {target_track: "abyss"});
  assert.equal(plan.mode, "legacy");

  let fs1 = create_memfs();
  let cache = create_mem_cache();
  let res1 = await load_split_assets({manifest, plan, fs: fs1, cache, fetch_impl});
  assert.equal(res1.format, 1);
  assert.equal(res1.core_cached, false);
  assert.ok(fs1.files.has("/data/stk_config.xml"));
  assert.ok(fs1.files.has("/data/tracks/abyss/track.xml"));

  // Warm legacy cache hit
  let fs2 = create_memfs();
  let res2 = await load_split_assets({manifest, plan, fs: fs2, cache, fetch_impl});
  assert.equal(res2.core_cached, true);
  assert.ok(fs2.files.has("/data/tracks/abyss/track.xml"));
});

test("load_split_assets re-downloads core if an IndexedDB slab was evicted", async () => {
  let {fetch_impl, fetched_urls} = build_split_fixture();
  let cache = create_mem_cache();
  let manifest = await fetch_asset_manifest({quality: "low", fetch_impl});
  let plan = resolve_asset_plan(manifest, {target_track: "abyss"});

  await load_split_assets({manifest, plan, fs: create_memfs(), cache, fetch_impl});
  // Simulate partial IndexedDB eviction of slab 0 while metadata still exists
  cache.map.delete(`${core_cache_key("low")}.0`);

  let check = await check_plan_cached({manifest, plan, cache});
  assert.equal(check.core_cached, false);
  assert.equal(check.all_cached, false);

  fetched_urls.length = 0;
  let fs2 = create_memfs();
  let res2 = await load_split_assets({manifest, plan, fs: fs2, cache, fetch_impl});
  assert.equal(res2.core_cached, false);
  assert.equal(res2.tracks_cached, 1);
  assert.deepEqual(fetched_urls, ["/game/data_low_core.tar.gz.00"]);
  assert.ok(fs2.files.has("/data/stk_config.xml"));
  assert.ok(fs2.files.has("/data/tracks/abyss/track.xml"));
});
