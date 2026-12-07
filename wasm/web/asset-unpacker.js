// Streaming gzip decompression + incremental POSIX/USTAR/GNU-tar unpacker.
//
// Replaces buffering the entire compressed tarball, inflating it monolithically
// in JS via pako, and duplicating every file through js-untar. Instead:
//   - Uses the browser's native C++/zlib DecompressionStream("gzip") off the
//     main thread (with transparent fallback to pako.inflate if unavailable).
//   - Parses tar headers/bodies incrementally straight into Emscripten MEMFS.
//   - Optionally tees decompressed bytes into 20 MB IndexedDB cache slabs so
//     cold launches overlap download + inflate + untar + cache write in one
//     streaming pass with ~40-60 MB peak JS RAM instead of ~600+ MB.
//   - Warm launches stream cached 20 MB slabs one at a time directly into the
//     tar parser without allocating a giant contiguous archive buffer.

export const DEFAULT_CACHE_CHUNK_SIZE = 20_000_000;

const BLOCK_SIZE = 512;
const utf8_decoder = new TextDecoder("utf-8");

function is_zero_block(block, offset = 0) {
  for (let i = 0; i < BLOCK_SIZE; i++) {
    if (block[offset + i] !== 0) return false;
  }
  return true;
}

function read_cstr(bytes, start, length) {
  let end = start;
  let limit = start + length;
  while (end < limit && bytes[end] !== 0) end++;
  if (end === start) return "";
  return utf8_decoder.decode(bytes.subarray(start, end));
}

function parse_tar_size(bytes, start, length) {
  // GNU base-256 extension (high bit set on first byte).
  if ((bytes[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < length; i++) {
      val = val * 256 + bytes[start + i];
    }
    return val;
  }
  let raw = read_cstr(bytes, start, length).trim();
  if (!raw) return 0;
  let parsed = parseInt(raw, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parse_pax_path(data) {
  let text = utf8_decoder.decode(data);
  let pos = 0;
  while (pos < text.length) {
    let sp = text.indexOf(" ", pos);
    if (sp === -1) break;
    let rec_len = parseInt(text.slice(pos, sp), 10);
    if (!Number.isFinite(rec_len) || rec_len <= 0) break;
    let rec_end = pos + rec_len;
    let body = text.slice(sp + 1, rec_end).replace(/\n$/, "");
    let eq = body.indexOf("=");
    if (eq !== -1 && body.slice(0, eq) === "path") {
      return body.slice(eq + 1);
    }
    pos = rec_end;
  }
  return null;
}

export function create_tar_stream_parser({on_entry} = {}) {
  let state = "HEADER"; // "HEADER" | "DATA" | "PAD" | "DONE"
  let header_buf = new Uint8Array(BLOCK_SIZE);
  let header_pos = 0;

  let current_name = "";
  let current_type = 0;
  let current_size = 0;
  let current_data = null;
  let data_pos = 0;
  let pad_remaining = 0;

  let next_long_name = null;
  let next_pax_path = null;
  let zero_blocks = 0;

  let files = 0;
  let dirs = 0;
  let bytes_processed = 0;

  function emit_current() {
    // GNU LongName ('L') or PAX extended header ('x') applies to the next entry.
    if (current_type === 0x4c) {
      let decoded = utf8_decoder.decode(current_data);
      let nul = decoded.indexOf("\0");
      next_long_name = nul === -1 ? decoded : decoded.slice(0, nul);
      current_data = null;
      return;
    }
    if (current_type === 0x78) {
      let pax_path = parse_pax_path(current_data);
      if (pax_path) next_pax_path = pax_path;
      current_data = null;
      return;
    }

    let is_dir = current_type === 0x35 || current_name.endsWith("/");
    let is_regular = current_type === 0 || current_type === 0x30;

    if (is_dir) {
      dirs++;
      if (typeof on_entry === "function") {
        on_entry({name: current_name, is_dir: true, data: null});
      }
    }
    else if (is_regular) {
      files++;
      if (typeof on_entry === "function") {
        on_entry({name: current_name, is_dir: false, data: current_data || new Uint8Array(0)});
      }
    }
    current_data = null;
  }

  function process_header(hdr, offset) {
    if (is_zero_block(hdr, offset)) {
      zero_blocks++;
      if (zero_blocks >= 2) {
        state = "DONE";
      }
      return;
    }
    zero_blocks = 0;

    let raw_name = read_cstr(hdr, offset + 0, 100);
    let prefix = read_cstr(hdr, offset + 345, 155);
    let name = prefix ? `${prefix}/${raw_name}` : raw_name;
    let typeflag = hdr[offset + 156];
    let size = parse_tar_size(hdr, offset + 124, 12);

    if (typeflag !== 0x4c && typeflag !== 0x78 && typeflag !== 0x67) {
      if (next_pax_path !== null) {
        name = next_pax_path;
        next_pax_path = null;
      }
      else if (next_long_name !== null) {
        name = next_long_name;
        next_long_name = null;
      }
    }

    current_name = name;
    current_type = typeflag;
    current_size = size;
    data_pos = 0;
    pad_remaining = (BLOCK_SIZE - (size % BLOCK_SIZE)) % BLOCK_SIZE;

    let should_collect =
      typeflag === 0 ||
      typeflag === 0x30 ||
      typeflag === 0x4c ||
      typeflag === 0x78;

    if (size === 0) {
      current_data = should_collect ? new Uint8Array(0) : null;
      emit_current();
      state = "HEADER";
      return;
    }

    current_data = should_collect ? new Uint8Array(size) : null;
    state = "DATA";
  }

  function push(chunk) {
    if (!chunk || chunk.length === 0 || state === "DONE") return;
    let bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let offset = 0;
    let len = bytes.length;
    bytes_processed += len;

    while (offset < len && state !== "DONE") {
      if (state === "HEADER") {
        if (header_pos === 0 && len - offset >= BLOCK_SIZE) {
          process_header(bytes, offset);
          offset += BLOCK_SIZE;
        }
        else {
          let take = Math.min(BLOCK_SIZE - header_pos, len - offset);
          header_buf.set(bytes.subarray(offset, offset + take), header_pos);
          header_pos += take;
          offset += take;
          if (header_pos === BLOCK_SIZE) {
            header_pos = 0;
            process_header(header_buf, 0);
          }
        }
      }
      else if (state === "DATA") {
        let remaining = current_size - data_pos;
        let take = Math.min(remaining, len - offset);
        if (current_data) {
          current_data.set(bytes.subarray(offset, offset + take), data_pos);
        }
        data_pos += take;
        offset += take;
        if (data_pos === current_size) {
          emit_current();
          state = pad_remaining > 0 ? "PAD" : "HEADER";
        }
      }
      else if (state === "PAD") {
        let skip = Math.min(pad_remaining, len - offset);
        pad_remaining -= skip;
        offset += skip;
        if (pad_remaining === 0) {
          state = "HEADER";
        }
      }
    }
  }

  function finish() {
    state = "DONE";
    return getStats();
  }

  function getStats() {
    return {files, dirs, bytes: bytes_processed};
  }

  return {push, finish, getStats};
}

export function create_fs_tar_writer(fs, fs_path) {
  let root = typeof fs_path === "string" ? fs_path.replace(/\/+$/, "") : "";
  let created_dirs = new Set();
  let file_count = 0;
  let dir_count = 0;

  function ensure_dir(dir_path) {
    if (!dir_path || dir_path === "/" || created_dirs.has(dir_path)) return;
    let slash = dir_path.lastIndexOf("/");
    if (slash > 0) {
      ensure_dir(dir_path.slice(0, slash));
    }
    try {
      fs.mkdir(dir_path);
    }
    catch {}
    created_dirs.add(dir_path);
  }

  function write_entry(entry) {
    if (!entry || !entry.name) return;
    let raw = entry.name;
    if (raw === "." || raw === "./") return;
    let rel = raw.startsWith("./")
      ? raw.slice(1)
      : (raw.startsWith("/") ? raw : `/${raw}`);
    let out_path = root + rel;
    if (entry.is_dir || out_path.endsWith("/")) {
      let clean = out_path.replace(/\/+$/, "");
      if (clean) {
        ensure_dir(clean);
        dir_count++;
      }
      return;
    }
    let slash = out_path.lastIndexOf("/");
    if (slash > 0) {
      ensure_dir(out_path.slice(0, slash));
    }
    fs.writeFile(out_path, entry.data);
    file_count++;
  }

  if (root && root !== "/") {
    ensure_dir(root);
  }

  return {
    write_entry,
    getStats: () => ({files: file_count, dirs: dir_count}),
  };
}

export function create_chunk_accumulator({
  chunk_size = DEFAULT_CACHE_CHUNK_SIZE,
  on_chunk,
} = {}) {
  let slab = new Uint8Array(chunk_size);
  let slab_offset = 0;
  let chunk_index = 0;
  let total_size = 0;

  async function push(chunk) {
    if (!chunk || chunk.length === 0) return;
    let bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    let offset = 0;
    total_size += bytes.length;

    while (offset < bytes.length) {
      let space = chunk_size - slab_offset;
      let take = Math.min(space, bytes.length - offset);
      slab.set(bytes.subarray(offset, offset + take), slab_offset);
      slab_offset += take;
      offset += take;

      if (slab_offset === chunk_size) {
        let filled = slab;
        slab = new Uint8Array(chunk_size);
        slab_offset = 0;
        if (typeof on_chunk === "function") {
          await on_chunk(chunk_index, filled);
        }
        chunk_index++;
      }
    }
  }

  async function finish() {
    if (slab_offset > 0) {
      let final_slab = slab.slice(0, slab_offset);
      slab = null;
      slab_offset = 0;
      if (typeof on_chunk === "function") {
        await on_chunk(chunk_index, final_slab);
      }
      chunk_index++;
    }
    else {
      slab = null;
    }
    return {size: total_size, chunk_count: chunk_index};
  }

  return {push, finish};
}

function concat_chunks(chunks) {
  let total = 0;
  for (let c of chunks) total += c.length;
  let out = new Uint8Array(total);
  let off = 0;
  for (let c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

// Stream compressed gzip chunks through native DecompressionStream("gzip")
// (falling back to pako.inflate when unavailable) directly into a streaming
// tar parser and optional decompressed-chunk consumer (e.g. IndexedDB writer).
export async function decompress_and_untar_stream({
  compressed_chunks,
  on_entry,
  on_decompressed_chunk,
  DecompressionStreamImpl = typeof DecompressionStream === "function" ? DecompressionStream : null,
  pako_impl = null,
} = {}) {
  let parser = create_tar_stream_parser({on_entry});
  let inflated_bytes = 0;
  let used_native = false;

  if (typeof DecompressionStreamImpl === "function") {
    used_native = true;
    let ds = new DecompressionStreamImpl("gzip");
    let writer = ds.writable.getWriter();
    let reader = ds.readable.getReader();

    let pump_in = (async () => {
      try {
        for await (let raw of compressed_chunks) {
          if (!raw || raw.length === 0) continue;
          let bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
          await writer.write(bytes);
        }
        await writer.close();
      }
      catch (err) {
        try {
          await writer.abort(err);
        }
        catch {}
        throw err;
      }
    })();

    let pump_out = (async () => {
      try {
        while (true) {
          let {done, value} = await reader.read();
          if (done) break;
          if (!value || value.length === 0) continue;
          let bytes = value instanceof Uint8Array ? value : new Uint8Array(value);
          inflated_bytes += bytes.length;
          parser.push(bytes);
          if (typeof on_decompressed_chunk === "function") {
            await on_decompressed_chunk(bytes);
          }
        }
      }
      catch (err) {
        try {
          await reader.cancel(err);
        }
        catch {}
        throw err;
      }
    })();

    await Promise.all([pump_in, pump_out]);
  }
  else {
    if (!pako_impl || typeof pako_impl.inflate !== "function") {
      throw new Error("Neither DecompressionStream nor pako.inflate is available.");
    }
    let collected = [];
    for await (let raw of compressed_chunks) {
      if (!raw || raw.length === 0) continue;
      collected.push(raw instanceof Uint8Array ? raw : new Uint8Array(raw));
    }
    let compressed = concat_chunks(collected);
    collected = null;
    let inflated = pako_impl.inflate(compressed);
    compressed = null;
    inflated_bytes = inflated.length;
    parser.push(inflated);
    if (typeof on_decompressed_chunk === "function") {
      await on_decompressed_chunk(inflated);
    }
  }

  let stats = parser.finish();
  return {
    ...stats,
    inflated_bytes,
    used_native,
  };
}

// Convenience helper for single-buffer gzipped tar overlays (GUI, PO, etc.).
export async function unpack_gzip_tar_to_fs({
  compressed,
  fs,
  fs_path,
  DecompressionStreamImpl = typeof DecompressionStream === "function" ? DecompressionStream : null,
  pako_impl = null,
} = {}) {
  let writer = create_fs_tar_writer(fs, fs_path);
  let bytes = compressed instanceof Uint8Array ? compressed : new Uint8Array(compressed);
  let result = await decompress_and_untar_stream({
    compressed_chunks: [bytes],
    on_entry: writer.write_entry,
    DecompressionStreamImpl,
    pako_impl,
  });
  return {
    ...result,
    ...writer.getStats(),
  };
}
