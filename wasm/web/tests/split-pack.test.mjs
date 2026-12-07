import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  create_fs_tar_writer,
  decompress_and_untar_stream,
} from "../asset-unpacker.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WASM_DIR = path.resolve(__dirname, "../..");
const SPLIT_PACK = path.join(WASM_DIR, "split_pack_data.py");
const EXTRACT_PRESENCE = path.join(WASM_DIR, "extract_presence_assets.sh");

function write_fixture_file(root, rel, content) {
  let full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), {recursive: true});
  fs.writeFileSync(full, content);
}

function create_memfs_mock() {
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

test("split_pack_data.py lists playable tracks, packs split core + tracks, unpacks cleanly in JS, and works with extract_presence_assets.sh", async () => {
  let tmp = fs.mkdtempSync(path.join(os.tmpdir(), "stk-split-pack-test-"));
  try {
    let data_dir = path.join(tmp, "data");
    let out_dir = path.join(tmp, "game");
    let version_parts = path.join(tmp, "version_parts.txt");

    // Core files
    write_fixture_file(data_dir, "stk_config.xml", "<config/>\n");
    write_fixture_file(
      data_dir,
      "karts/tux/kart.xml",
      '<kart name="Tux" icon-file="tuxicon.png"/>\n'
    );
    write_fixture_file(data_dir, "karts/tux/tuxicon.png", Buffer.from([137, 80, 78, 71, 1, 2, 3]));
    write_fixture_file(data_dir, "library/tree/tree.spm", "SP-mesh-data");

    // Playable track 1 (small, fits in single file)
    write_fixture_file(
      data_dir,
      "tracks/abyss/track.xml",
      '<track name="Abyss" screenshot="screenshot.jpg"/>\n'
    );
    write_fixture_file(data_dir, "tracks/abyss/screenshot.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]));
    write_fixture_file(data_dir, "tracks/abyss/track.spm", "abyss-mesh");

    // Playable track 2 (incompressible random-ish payload to exercise multi-chunk track splitting)
    write_fixture_file(
      data_dir,
      "tracks/hacienda/track.xml",
      '<track name="Hacienda" screenshot="sshot.png"/>\n'
    );
    // Simulate converted jpg matching png stem (android/generate_assets.sh behavior)
    write_fixture_file(data_dir, "tracks/hacienda/sshot.jpg", Buffer.from([0xff, 0xd8, 0xff, 0xe0, 2]));
    write_fixture_file(data_dir, "tracks/hacienda/track.spm", crypto.randomBytes(4096));

    // Internal tracks that must be excluded
    write_fixture_file(
      data_dir,
      "tracks/overworld/track.xml",
      '<track name="Overworld" internal="Y" screenshot="overworld.jpg"/>\n'
    );
    write_fixture_file(data_dir, "tracks/overworld/overworld.jpg", "ignored");
    write_fixture_file(
      data_dir,
      "tracks/introcutscene/track.xml",
      '<track name="Intro" internal="true"/>\n'
    );

    // 1. list-playable-tracks
    let playable_stdout = execFileSync("python3", [SPLIT_PACK, "list-playable-tracks", data_dir], {
      encoding: "utf8",
    }).trim();
    assert.equal(playable_stdout, "abyss hacienda");

    // 2. pack with a small chunk limit (1500 bytes) to force chunking on hacienda
    execFileSync(
      "python3",
      [
        SPLIT_PACK,
        "pack",
        "--data-dir",
        data_dir,
        "--quality",
        "low",
        "--out-dir",
        out_dir,
        "--chunk-bytes",
        "1500",
        "--version-parts",
        version_parts,
      ],
      {encoding: "utf8"}
    );

    let manifest = JSON.parse(fs.readFileSync(path.join(out_dir, "data_low.json"), "utf8"));
    assert.equal(manifest.format, 2);
    assert.equal(manifest.quality, "low");
    assert.ok(manifest.core.size > 0);
    assert.ok(manifest.core.chunks.length >= 1);
    assert.ok(manifest.core.chunks[0].startsWith("data_low_core.tar.gz."));
    assert.deepEqual(Object.keys(manifest.tracks).sort(), ["abyss", "hacienda"]);
    assert.equal(manifest.tracks.abyss.chunks.length, 1);
    assert.equal(manifest.tracks.abyss.chunks[0], "tracks_low/abyss.tar.gz");
    assert.ok(manifest.tracks.hacienda.chunks.length >= 2);
    assert.equal(
      manifest.total_size,
      manifest.core.size + manifest.tracks.abyss.size + manifest.tracks.hacienda.size
    );
    assert.ok(fs.readFileSync(version_parts, "utf8").trim().length === 64);

    // 3. Unpack core + single track ("abyss") through the JS streaming tar unpacker
    let memfs = create_memfs_mock();
    let writer = create_fs_tar_writer(memfs, "/data");

    async function* read_chunks(rel_list) {
      for (let rel of rel_list) {
        yield new Uint8Array(fs.readFileSync(path.join(out_dir, rel)));
      }
    }

    await decompress_and_untar_stream({
      compressed_chunks: read_chunks(manifest.core.chunks),
      on_entry: writer.write_entry,
    });
    await decompress_and_untar_stream({
      compressed_chunks: read_chunks(manifest.tracks.abyss.chunks),
      on_entry: writer.write_entry,
    });

    assert.ok(memfs.files.has("/data/stk_config.xml"));
    assert.ok(memfs.files.has("/data/karts/tux/kart.xml"));
    assert.ok(memfs.files.has("/data/library/tree/tree.spm"));
    assert.ok(memfs.files.has("/data/tracks/abyss/track.xml"));
    assert.equal(new TextDecoder().decode(memfs.files.get("/data/tracks/abyss/track.spm")), "abyss-mesh");
    assert.equal(memfs.files.has("/data/tracks/hacienda/track.xml"), false);
    assert.equal(memfs.files.has("/data/tracks/overworld/track.xml"), false);

    // 4. Verify extract_presence_assets.sh works against split output
    execFileSync("bash", [EXTRACT_PRESENCE], {
      env: {...process.env, STK_GAME_DIR: out_dir},
      encoding: "utf8",
    });
    let presence = JSON.parse(fs.readFileSync(path.join(out_dir, "presence/manifest.json"), "utf8"));
    assert.deepEqual(presence, {
      karts: {tux: "karts/tux.png"},
      tracks: {abyss: "tracks/abyss.jpg", hacienda: "tracks/hacienda.jpg"},
    });
    assert.ok(fs.existsSync(path.join(out_dir, "presence/tracks/abyss.jpg")));
    assert.ok(fs.existsSync(path.join(out_dir, "presence/tracks/hacienda.jpg")));
    assert.ok(fs.existsSync(path.join(out_dir, "presence/karts/tux.png")));
  }
  finally {
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
