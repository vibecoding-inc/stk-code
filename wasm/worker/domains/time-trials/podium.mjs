// Deterministic podium content hashing, Workers VPC rendering, and R2 caching.

import {
  format_kart_name,
  format_track_name,
  get_difficulty_name,
} from "../../lib/tracks.mjs";
import {
  format_kart_rule_label,
  get_daily_number,
  is_daily_challenge,
} from "../daily/schedule.mjs";

/**
 * Computes a short deterministic content hash for a challenge's Top-3 podium state
 * (including the empty podium when no entries exist yet).
 */
export async function compute_podium_hash(challenge, entries) {
  let top3 = Array.isArray(entries) ? entries.slice(0, 3) : [];
  let is_daily = is_daily_challenge(challenge);

  let payload = {
    v: is_daily ? 2 : 1,
    track: challenge.track,
    track_name: format_track_name(challenge.track),
    difficulty: challenge.difficulty,
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    entries: top3.map((e, idx) => ({
      rank: e.rank || idx + 1,
      user_id: String(e.user_id || ""),
      display_name: String(e.display_name || ""),
      avatar: e.avatar || null,
      guild_avatar: e.guild_avatar || null,
      guild_id: e.guild_id || null,
      kart: String(e.kart || ""),
      kart_name: format_kart_name(e.kart),
      time_ms: Number(e.time_ms) || 0,
    })),
  };

  if (is_daily) {
    payload.daily = {
      number: get_daily_number(challenge.day_key),
      date: challenge.day_key,
    };
    payload.kart_rule_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
  }

  let canonical = JSON.stringify(payload);

  let digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  let bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < 12; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

/**
 * Ensures the Top-3 podium PNG (or empty podium when no scores exist yet) exists
 * in R2 (rendering via the Workers VPC `PODIUM_RENDERER` service on cache miss)
 * and returns its public Worker URL.
 * Always fail-open: returns null if rendering is unconfigured or fails.
 */
export async function ensure_podium_image({env, challenge, leaderboard, public_origin}) {
  if (!env || !env.REPLAYS || !public_origin) return null;
  let entries = (leaderboard && leaderboard.entries) || [];

  let hash = await compute_podium_hash(challenge, entries);
  if (!hash) return null;

  let r2_key = `podiums/${hash}.png`;
  let public_url = `${public_origin}/api/timetrials/podium/${hash}.png`;

  try {
    let existing = await env.REPLAYS.head(r2_key);
    if (existing) return public_url;
  }
  catch {
    // Proceed to render attempt
  }

  if (!env.PODIUM_RENDERER || typeof env.PODIUM_RENDERER.fetch !== "function") {
    return null;
  }

  let is_daily = is_daily_challenge(challenge);
  let payload = {
    track: challenge.track,
    track_name: format_track_name(challenge.track),
    difficulty: get_difficulty_name(challenge.difficulty),
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    entries: entries.slice(0, 3).map((e, idx) => ({
      rank: e.rank || idx + 1,
      user_id: e.user_id,
      guild_id: e.guild_id || null,
      display_name: e.display_name,
      avatar: e.avatar || null,
      guild_avatar: e.guild_avatar || null,
      kart: e.kart,
      kart_name: format_kart_name(e.kart),
      time_ms: e.time_ms,
    })),
  };
  if (is_daily) {
    payload.daily = {
      number: get_daily_number(challenge.day_key),
      date: challenge.day_key,
    };
    payload.kart_rule_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
  }

  let headers = {"Content-Type": "application/json"};
  if (env.PODIUM_RENDER_SECRET) {
    headers.Authorization = `Bearer ${env.PODIUM_RENDER_SECRET}`;
  }

  try {
    let resp = await env.PODIUM_RENDERER.fetch("http://podium-renderer:3000/render", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!resp.ok) {
      console.warn(`Podium render returned HTTP ${resp.status} for ${hash}`);
      return null;
    }
    let png_bytes = await resp.arrayBuffer();
    if (!png_bytes || png_bytes.byteLength === 0) return null;

    await env.REPLAYS.put(r2_key, png_bytes, {
      httpMetadata: {
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
    return public_url;
  }
  catch (err) {
    console.warn("Podium render failed (fail-open):", err && err.message ? err.message : err);
    return null;
  }
}
