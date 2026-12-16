// Same-origin telemetry ingest for the SuperTuxKart WebAssembly web build.
//
// The browser collector (wasm/web/telemetry.js) batches engine stdout/stderr,
// JS console output and uncaught errors, then ships them here via
// navigator.sendBeacon (or fetch with keepalive) as POST /api/telemetry. This
// handler validates/clamps the batch and fans it out to two Cloudflare-native
// sinks:
//   - Analytics Engine (env.TELEMETRY) for queryable ~90-day history.
//   - Workers Logs (console.*) for live `wrangler tail`.
//
// Everything is defensive: a noisy or malformed client must never take the
// Worker down, and writes are fire-and-forget so ingest stays fast.

// Analytics Engine allows up to 20 blobs, 16 KB per blob and 1 index per data
// point. We stay well under those limits: a handful of low-cardinality blobs
// plus a single truncated message, indexed by the session id.
const MAX_ENTRIES_PER_BATCH = 100;
// Cloudflare Workers Analytics Engine caps writeDataPoint() at 25 calls per
// invocation. Normal clients send <= 25 entries per POST; if an older or noisy
// client sends more, prioritize perf/error/warn entries so high-value telemetry
// is never dropped by the runtime cap.
const MAX_ANALYTICS_POINTS_PER_INVOCATION = 25;
const MAX_MESSAGE_BYTES = 2048;
const MAX_META_FIELD_LENGTH = 256;

const KNOWN_LEVELS = ["log", "info", "warn", "error"];
const KNOWN_SOURCES = ["engine", "console", "error", "perf"];

function coerce_level(level) {
  return KNOWN_LEVELS.includes(level) ? level : "log";
}

function coerce_source(source) {
  return KNOWN_SOURCES.includes(source) ? source : "console";
}

// Truncate a string to at most max_bytes of UTF-8, appending an ellipsis marker
// when clamped. Analytics Engine rejects blobs over 16 KB, so this keeps every
// message comfortably small regardless of what the client sends.
function truncate(value, max_bytes) {
  let text = typeof value === "string" ? value : String(value ?? "");
  // Fast path: ASCII-ish strings shorter than the cap can't exceed it.
  if (text.length <= max_bytes) return text;
  const encoder = new TextEncoder();
  let bytes = encoder.encode(text);
  if (bytes.length <= max_bytes) return text;
  const marker = "...[truncated]";
  let slice = bytes.slice(0, Math.max(0, max_bytes - marker.length));
  let decoded = new TextDecoder().decode(slice);
  // Drop a possibly broken trailing character from the decode.
  return decoded + marker;
}

function clamp_meta_field(value) {
  if (value === null || value === undefined) return "";
  let text = typeof value === "string" ? value : String(value);
  return text.length > MAX_META_FIELD_LENGTH
    ? text.slice(0, MAX_META_FIELD_LENGTH)
    : text;
}

function to_iso(ts) {
  let n = typeof ts === "number" ? ts : Number(ts);
  if (!Number.isFinite(n)) return "";
  try {
    return new Date(n).toISOString();
  }
  catch {
    return "";
  }
}

function finite_or(value, fallback) {
  if (value === null || value === undefined || value === "") return fallback;
  let n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// Parse the request body as JSON, tolerating sendBeacon deliveries that arrive
// as text/plain as well as regular application/json posts.
async function parse_body(request) {
  let text;
  try {
    text = await request.text();
  }
  catch {
    return {ok: false};
  }
  if (!text) return {ok: false};
  try {
    return {ok: true, value: JSON.parse(text)};
  }
  catch {
    return {ok: false};
  }
}

export async function handleTelemetry({request, env, ctx}) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {status: 405});
  }

  let parsed = await parse_body(request);
  if (!parsed.ok || !parsed.value || typeof parsed.value !== "object") {
    return new Response("Invalid JSON body.", {status: 400});
  }

  let payload = parsed.value;
  let session = clamp_meta_field(payload.session) || "unknown";
  let meta = payload.meta && typeof payload.meta === "object" ? payload.meta : {};

  let build_version = clamp_meta_field(meta.build_version);
  let quality = clamp_meta_field(meta.quality);
  let discord_user_id = clamp_meta_field(meta.discord_user_id);
  let user_agent = clamp_meta_field(meta.user_agent);
  let webgl_renderer = clamp_meta_field(meta.webgl_renderer);
  let platform_kind = clamp_meta_field(meta.platform_kind);
  let memory_mb = finite_or(meta.memory_mb, 0);
  let load_ms = finite_or(meta.load_ms, 0);

  let raw_entries = Array.isArray(payload.entries) ? payload.entries : [];
  let entries = raw_entries.slice(0, MAX_ENTRIES_PER_BATCH);

  let telemetry = env && env.TELEMETRY;
  let can_write = telemetry && typeof telemetry.writeDataPoint === "function";

  let normalized = [];
  for (let entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    let level = coerce_level(entry.level);
    let source = coerce_source(entry.source);
    let message = truncate(entry.message, MAX_MESSAGE_BYTES);
    let original_ts = to_iso(entry.ts);
    let metrics =
      source === "perf" && entry.metrics && typeof entry.metrics === "object" && !Array.isArray(entry.metrics)
        ? entry.metrics
        : null;
    normalized.push({level, source, message, original_ts, metrics});
  }

  let ae_indices = new Set();
  if (can_write) {
    if (normalized.length <= MAX_ANALYTICS_POINTS_PER_INVOCATION) {
      for (let i = 0; i < normalized.length; i++) ae_indices.add(i);
    }
    else {
      // Reserve Analytics Engine slots for perf/error/warn first, then fill
      // remaining slots in original order.
      let priority = (item) => {
        if (item.source === "perf" || item.source === "error" || item.level === "error") return 0;
        if (item.level === "warn") return 1;
        return 2;
      };
      let ranked = normalized.map((item, idx) => ({idx, p: priority(item)}));
      ranked.sort((a, b) => (a.p - b.p) || (a.idx - b.idx));
      for (let i = 0; i < Math.min(MAX_ANALYTICS_POINTS_PER_INVOCATION, ranked.length); i++) {
        ae_indices.add(ranked[i].idx);
      }
    }
  }

  for (let i = 0; i < normalized.length; i++) {
    let {level, source, message, original_ts, metrics} = normalized[i];

    if (can_write && ae_indices.has(i)) {
      try {
        let blobs = [
          level,
          source,
          message,
          discord_user_id,
          build_version,
          quality,
          user_agent,
          original_ts,
        ];
        let doubles = [1, memory_mb, load_ms];

        // Structured Analytics Engine columns for `source: "perf"` entries so
        // FPS / frame-time percentiles / jank / memory can be aggregated in SQL
        // without parsing JSON blobs. Stays within Analytics Engine's 20-blob,
        // 20-double, 16 KB per-point limits.
        if (metrics) {
          blobs.push(
            clamp_meta_field(metrics.phase),       // blob9
            clamp_meta_field(metrics.track_ident), // blob10
            clamp_meta_field(metrics.reason),      // blob11
            webgl_renderer,                        // blob12
            platform_kind,                         // blob13
          );
          doubles.push(
            finite_or(metrics.fps_avg, 0),               // double4
            finite_or(metrics.ft_p50_ms, 0),             // double5
            finite_or(metrics.ft_p95_ms, 0),             // double6
            finite_or(metrics.ft_p99_ms, 0),             // double7
            finite_or(metrics.ft_max_ms, 0),             // double8
            finite_or(metrics.jank_33_pct, 0),           // double9
            finite_or(metrics.jank_50_pct, 0),           // double10
            finite_or(metrics.stalls_100, 0),            // double11
            finite_or(metrics.wasm_heap_mb, 0),          // double12
            finite_or(metrics.canvas_pixels, 0),         // double13
            finite_or(metrics.frames, 0),                // double14
            finite_or(metrics.cpu_ms_avg, 0),            // double15
            finite_or(metrics.render_ms_avg, 0),         // double16
            finite_or(metrics.physics_ms_avg, 0),        // double17
            finite_or(metrics.track_load_ms, 0),         // double18
            finite_or(metrics.enet_rtt_ms, 0),           // double19
            finite_or(metrics.enet_packet_loss_pct, 0),  // double20
          );
        }

        // Fire-and-forget: no await, so a slow/failed write never blocks ingest.
        telemetry.writeDataPoint({
          indexes: [session],
          blobs,
          doubles,
        });
      }
      catch {
        // Swallow: telemetry must never surface an error to the client.
      }
    }

    // Echo a compact structured line to Workers Logs, keyed by level so
    // `wrangler tail` can filter. Kept small to avoid log bloat.
    let line = {
      msg: "telemetry",
      session,
      source,
      level,
      build_version,
      quality,
      discord_user_id,
      message,
    };
    if (metrics) {
      line.phase = clamp_meta_field(metrics.phase);
      line.track_ident = clamp_meta_field(metrics.track_ident);
      if (metrics.reason) line.reason = clamp_meta_field(metrics.reason);
      if (metrics.fps_avg !== undefined) line.fps_avg = finite_or(metrics.fps_avg, 0);
      if (metrics.ft_p95_ms !== undefined) line.ft_p95_ms = finite_or(metrics.ft_p95_ms, 0);
      if (metrics.dt_ms !== undefined) line.dt_ms = finite_or(metrics.dt_ms, 0);
      if (metrics.cpu_ms_avg !== undefined) line.cpu_ms_avg = finite_or(metrics.cpu_ms_avg, 0);
      if (metrics.cpu_ms_max !== undefined) line.cpu_ms_max = finite_or(metrics.cpu_ms_max, 0);
      if (metrics.render_ms_max !== undefined) line.render_ms_max = finite_or(metrics.render_ms_max, 0);
      if (metrics.end_scene_ms !== undefined) line.end_scene_ms = finite_or(metrics.end_scene_ms, 0);
      if (metrics.draw_all_ms !== undefined) line.draw_all_ms = finite_or(metrics.draw_all_ms, 0);
      if (metrics.resize_ms !== undefined) line.resize_ms = finite_or(metrics.resize_ms, 0);
      if (metrics.did_resize !== undefined) line.did_resize = Boolean(metrics.did_resize);
      if (metrics.track_load_ms !== undefined) line.track_load_ms = finite_or(metrics.track_load_ms, 0);
      if (metrics.enet_rtt_ms !== undefined) line.enet_rtt_ms = finite_or(metrics.enet_rtt_ms, 0);
    }
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  }

  return new Response(null, {status: 204});
}
