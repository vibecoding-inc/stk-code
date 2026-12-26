// Shared HTTP response, header, and input validation primitives for Cloudflare Worker routes.

export function json_response(body, status = 200, extra_headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      ...extra_headers,
    },
  });
}

export function extract_bearer(request) {
  let header = request.headers.get("Authorization") || "";
  if (!header.startsWith("Bearer ")) return null;
  let token = header.slice("Bearer ".length).trim();
  return token || null;
}

export function constant_time_equal(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  let a_bytes = new TextEncoder().encode(a);
  let b_bytes = new TextEncoder().encode(b);
  if (a_bytes.length !== b_bytes.length) return false;
  let diff = 0;
  for (let i = 0; i < a_bytes.length; i++) {
    diff |= a_bytes[i] ^ b_bytes[i];
  }
  return diff === 0;
}

export function clean_optional_str(value, max_len = 128) {
  if (typeof value !== "string") return null;
  let trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, max_len);
}

export function parse_int_in_range(value, min, max, fallback = null) {
  let num = Number(value);
  if (!Number.isInteger(num) || num < min || num > max) return fallback;
  return num;
}
