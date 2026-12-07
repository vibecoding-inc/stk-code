import assert from "node:assert/strict";
import test from "node:test";
import zlib from "node:zlib";

import {
  create_chunk_accumulator,
  create_fs_tar_writer,
  create_tar_stream_parser,
  decompress_and_untar_stream,
  unpack_gzip_tar_to_fs,
} from "../asset-unpacker.js";

function make_tar_header({name, size = 0, typeflag = "0", prefix = ""}) {
  let hdr = new Uint8Array(512);
  let enc = new TextEncoder();
  let write_str = (str, offset, max_len) => {
    let bytes = enc.encode(str);
    hdr.set(bytes.subarray(0, max_len), offset);
  };
  write_str(name, 0, 100);
  write_str("0000644\0", 100, 8);
  write_str("0000000\0", 108, 8);
  write_str("0000000\0", 116, 8);
  write_str(size.toString(8).padStart(11, "0") + "\0", 124, 12);
  write_str("00000000000\0", 136, 12);
  hdr.fill(0x20, 148, 156); // checksum placeholder
  hdr[156] = typeflag.charCodeAt(0);
  write_str("ustar\0", 257, 6);
  write_str("00", 263, 2);
  if (prefix) write_str(prefix, 345, 155);

  let sum = 0;
  for (let i = 0; i < 512; i++) sum += hdr[i];
  write_str(sum.toString(8).padStart(6, "0") + "\0 ", 148, 8);
  return hdr;
}

function make_tar_entry({name, data = new Uint8Array(0), typeflag = "0", prefix = ""}) {
  let body = data instanceof Uint8Array ? data : new TextEncoder().encode(String(data));
  let hdr = make_tar_header({name, size: body.length, typeflag, prefix});
  let pad_len = (512 - (body.length % 512)) % 512;
  let out = new Uint8Array(512 + body.length + pad_len);
  out.set(hdr, 0);
  out.set(body, 512);
  return out;
}

function build_tar(entries) {
  let parts = [];
  for (let e of entries) {
    if (e.gnu_long_name) {
      let name_bytes = new TextEncoder().encode(e.gnu_long_name + "\0");
      parts.push(make_tar_entry({name: "././@LongLink", data: name_bytes, typeflag: "L"}));
      parts.push(make_tar_entry({name: e.gnu_long_name.slice(0, 99), data: e.data || "", typeflag: e.typeflag || "0"}));
    }
    else if (e.pax_path) {
      let rec_body = ` path=${e.pax_path}\n`;
      let total_len = rec_body.length + String(rec_body.length + 2).length;
      while (String(total_len).length + rec_body.length !== total_len) {
        total_len = String(total_len).length + rec_body.length;
      }
      let pax_rec = `${total_len}${rec_body}`;
      parts.push(make_tar_entry({name: "PaxHeader", data: pax_rec, typeflag: "x"}));
      parts.push(make_tar_entry({name: "truncated", data: e.data || "", typeflag: e.typeflag || "0"}));
    }
    else {
      parts.push(make_tar_entry(e));
    }
  }
  // Standard 2x 512-byte zero blocks at end of archive.
  parts.push(new Uint8Array(1024));

  let total = parts.reduce((acc, p) => acc + p.length, 0);
  let tar = new Uint8Array(total);
  let off = 0;
  for (let p of parts) {
    tar.set(p, off);
    off += p.length;
  }
  return tar;
}

function slice_chunks(bytes, chunk_size) {
  let out = [];
  for (let i = 0; i < bytes.length; i += chunk_size) {
    out.push(bytes.subarray(i, Math.min(i + chunk_size, bytes.length)));
  }
  return out;
}

function make_mock_fs() {
  let dirs = new Set();
  let files = new Map();
  return {
    dirs,
    files,
    mkdir(path) {
      if (dirs.has(path)) throw new Error(`EEXIST: ${path}`);
      dirs.add(path);
    },
    writeFile(path, data) {
      files.set(path, new Uint8Array(data));
    },
  };
}

test("create_tar_stream_parser handles arbitrary tiny chunks, dirs, empty files, USTAR prefix, GNU LongName, and PAX path", () => {
  let long_gnu = "./tracks/very_long_directory_name_for_testing_gnu_longlink_behavior/assets/sub/" +
    "texture_with_an_extraordinarily_long_filename_exceeding_100_chars.jpg";
  let long_pax = "./tracks/pax_directory/nested/another_very_long_path_over_100_bytes_" +
    "encoded_in_pax_extended_header_format.spm";
  let payload_bin = new Uint8Array(1337);
  for (let i = 0; i < payload_bin.length; i++) payload_bin[i] = (i * 37) & 0xff;

  let tar = build_tar([
    {name: "./", typeflag: "5"},
    {name: "./gui/", typeflag: "5"},
    {name: "./gui/main.stkgui", data: "<stkgui/>"},
    {name: "./empty.txt", data: ""},
    {name: "mesh.spm", prefix: "./karts/tux", data: payload_bin},
    {gnu_long_name: long_gnu, data: "gnu-long-content"},
    {pax_path: long_pax, data: "pax-long-content"},
  ]);

  let entries = [];
  let parser = create_tar_stream_parser({on_entry: (e) => entries.push(e)});
  // Feed 13-byte slices to stress every header/data/padding boundary.
  for (let c of slice_chunks(tar, 13)) {
    parser.push(c);
  }
  let stats = parser.finish();

  assert.equal(stats.files, 5);
  assert.equal(stats.dirs, 2);

  let by_name = new Map(entries.map((e) => [e.name, e]));
  let dec = new TextDecoder();
  assert.equal(by_name.get("./gui/").is_dir, true);
  assert.equal(dec.decode(by_name.get("./gui/main.stkgui").data), "<stkgui/>");
  assert.equal(by_name.get("./empty.txt").data.length, 0);
  assert.deepEqual(by_name.get("./karts/tux/mesh.spm").data, payload_bin);
  assert.equal(dec.decode(by_name.get(long_gnu).data), "gnu-long-content");
  assert.equal(dec.decode(by_name.get(long_pax).data), "pax-long-content");
});

test("decompress_and_untar_stream streams native DecompressionStream('gzip') into FS and cache slabs", async () => {
  let big_file = new Uint8Array(6000);
  for (let i = 0; i < big_file.length; i++) big_file[i] = (i * 17 + 3) & 0xff;
  let tar = build_tar([
    {name: "./tracks/abyss/track.xml", data: "<track name='abyss'/>"},
    {name: "./tracks/abyss/model.spm", data: big_file},
  ]);
  let gz = new Uint8Array(zlib.gzipSync(tar));

  let fs = make_mock_fs();
  let fs_writer = create_fs_tar_writer(fs, "/data");
  let slabs = [];
  let acc = create_chunk_accumulator({
    chunk_size: 2048,
    on_chunk: async (idx, slab) => {
      slabs.push({idx, slab: new Uint8Array(slab)});
    },
  });

  async function* gen_chunks() {
    for (let c of slice_chunks(gz, 97)) {
      yield c;
    }
  }

  let res = await decompress_and_untar_stream({
    compressed_chunks: gen_chunks(),
    on_entry: fs_writer.write_entry,
    on_decompressed_chunk: (chunk) => acc.push(chunk),
  });
  let cache_meta = await acc.finish();

  assert.equal(res.used_native, true);
  assert.equal(res.files, 2);
  assert.equal(res.inflated_bytes, tar.length);
  assert.equal(cache_meta.size, tar.length);
  assert.equal(cache_meta.chunk_count, slabs.length);
  assert.equal(new TextDecoder().decode(fs.files.get("/data/tracks/abyss/track.xml")), "<track name='abyss'/>");
  assert.deepEqual(fs.files.get("/data/tracks/abyss/model.spm"), big_file);
  assert.ok(fs.dirs.has("/data/tracks/abyss"));

  // Re-playing cached slabs through create_tar_stream_parser reproduces identical files (warm-cache path).
  let fs2 = make_mock_fs();
  let fs_writer2 = create_fs_tar_writer(fs2, "/data");
  let parser2 = create_tar_stream_parser({on_entry: fs_writer2.write_entry});
  for (let {slab} of slabs) {
    parser2.push(slab);
  }
  parser2.finish();
  assert.deepEqual(fs2.files.get("/data/tracks/abyss/model.spm"), big_file);
  assert.equal(new TextDecoder().decode(fs2.files.get("/data/tracks/abyss/track.xml")), "<track name='abyss'/>");
});

test("unpack_gzip_tar_to_fs falls back to pako.inflate when DecompressionStream is unavailable", async () => {
  let tar = build_tar([
    {name: "./po/de.po", data: "msgid \"Go\"\nmsgstr \"Los\"\n"},
  ]);
  let gz = new Uint8Array(zlib.gzipSync(tar));
  let fs = make_mock_fs();
  let pako_called = false;

  let stats = await unpack_gzip_tar_to_fs({
    compressed: gz,
    fs,
    fs_path: "/data",
    DecompressionStreamImpl: null,
    pako_impl: {
      inflate(input) {
        pako_called = true;
        return new Uint8Array(zlib.gunzipSync(input));
      },
    },
  });

  assert.equal(pako_called, true);
  assert.equal(stats.used_native, false);
  assert.equal(stats.files, 1);
  assert.equal(new TextDecoder().decode(fs.files.get("/data/po/de.po")), "msgid \"Go\"\nmsgstr \"Los\"\n");
});
