// Discord OAuth2 authorization-code -> access-token exchange, performed
// server-side inside the Worker so the client secret never reaches the browser.
//
// When `instance_id` is supplied (Discord Activity launch) and `DISCORD_BOT_TOKEN`
// + `JWT_SECRET` are configured, this handler also verifies the user's live
// Activity instance via `GET /applications/{app_id}/activity-instances/{instance_id}`
// (no extra `guilds` OAuth scope required), mints a standard HS256 JWT session
// token, and checks for a pending Time Trial challenge launch from a chat embed.
//
// Also exports `handleLaunchPreview` (`GET /api/launch-preview`) so the loading
// screen can display the Daily / Time Trial track badge and blurred track
// backdrop in ~50-250ms before OAuth `authorize` + `token` + `authenticate`
// complete, without consuming the pending launch row.
//
// Worker secrets (configured via `wrangler secret put ...`):
//   DISCORD_CLIENT_ID      the Discord application (client) id.
//   DISCORD_CLIENT_SECRET  the Discord application client secret.
//   DISCORD_BOT_TOKEN      Discord bot token (for /activity-instances/ verification).
//   JWT_SECRET             random >=32-char secret for signing HS256 session JWTs.

import { json_response as base_json_response } from "../lib/http.mjs";
import { sign_jwt } from "../lib/jwt.mjs";
import { get_track } from "../lib/tracks.mjs";
import { DISCORD_API_BASE } from "../lib/discord-api.mjs";
import {
  format_kart_rule_label,
  get_daily_number,
  get_daily_window_ms,
} from "../domains/daily/schedule.mjs";
import { upsert_user, ensure_scope_member } from "../db/users.mjs";

function json_response(body, status = 200) {
  return base_json_response(body, status, {"Cache-Control": "no-store"});
}

function is_valid_instance_id(instance_id) {
  return (
    typeof instance_id === "string" &&
    instance_id.length > 0 &&
    instance_id.length <= 128 &&
    /^[A-Za-z0-9_-]+$/.test(instance_id)
  );
}

function is_valid_snowflake(id) {
  return typeof id === "string" && /^\d{15,22}$/.test(id);
}

function is_valid_challenge_id(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 64 &&
    /^[A-Za-z0-9_-]+$/.test(id)
  );
}

function format_pending_time_trial(pending, now) {
  if (!pending) return null;
  let watch_best = pending.launch_mode === "watch_best";
  let is_daily = pending.challenge_type === "daily" && Boolean(pending.day_key);
  let is_expired = false;
  let daily_meta = {};
  if (is_daily) {
    let {expires_at_ms} = get_daily_window_ms(pending.day_key);
    is_expired = now >= expires_at_ms;
    if (is_expired && !watch_best) {
      return null;
    }
    let kart_rule_type = pending.kart_rule_type || "any";
    let kart_rule_value = pending.kart_rule_value || null;
    daily_meta = {
      is_daily: true,
      daily_number: get_daily_number(pending.day_key),
      day_key: pending.day_key,
      expires_at_ms,
      kart_rule_type,
      kart_rule_value,
      kart_rule_label: format_kart_rule_label(kart_rule_type, kart_rule_value),
    };
  }
  let track_info = get_track(pending.track);
  return {
    challenge_id: pending.challenge_id,
    track: pending.track,
    track_name: track_info ? track_info.name : pending.track,
    difficulty: Number(pending.difficulty),
    laps: Number(pending.laps),
    reverse: Boolean(pending.reverse),
    watch_best,
    is_expired,
    ...daily_meta,
  };
}

/**
 * Fast, read-only preview of a pending Time Trial / Daily launch for the
 * loading screen (`GET /api/launch-preview?channel_id=...&instance_id=...`).
 *
 * Checks D1 first (~10ms): on normal Lobby launches with no pending challenge
 * in the channel, returns `{pending_time_trial: null}` immediately with zero
 * Discord API calls. Only when an unconsumed pending launch exists in the
 * channel does it verify the live `activity-instances/{instance_id}` user list
 * to match the exact launching player. Never consumes the row.
 */
export async function handleLaunchPreview({request, env, fetch_impl = fetch, now_ms = Date.now()}) {
  if (request.method !== "GET") {
    return new Response("Method Not Allowed", {status: 405});
  }
  let url = new URL(request.url);
  let channel_id = url.searchParams.get("channel_id") || "";
  let instance_id = url.searchParams.get("instance_id") || "";

  if (!is_valid_snowflake(channel_id) || !env.TIME_TRIALS_DB) {
    return json_response({pending_time_trial: null});
  }

  try {
    let valid_instance_id = is_valid_instance_id(instance_id) ? instance_id : "";
    let result = await env.TIME_TRIALS_DB
      .prepare(
        `SELECT p.user_id, p.challenge_id, p.launch_mode, p.consumed, p.instance_id,
                c.track, c.difficulty, c.laps, c.reverse,
                c.scope_type, c.scope_id,
                c.challenge_type, c.day_key, c.kart_rule_type, c.kart_rule_value
         FROM pending_launches p
         INNER JOIN challenges c ON c.challenge_id = p.challenge_id
         WHERE p.channel_id = ?
           AND ((p.consumed = 0 AND p.expires_at > ?) OR (p.consumed = 1 AND p.instance_id = ?))
         ORDER BY p.consumed ASC, p.expires_at DESC
         LIMIT 5`
      )
      .bind(channel_id, now_ms, valid_instance_id)
      .all();

    let rows = result && Array.isArray(result.results) ? result.results : [];
    if (rows.length === 0) {
      return json_response({pending_time_trial: null});
    }

    if (!is_valid_instance_id(instance_id) || !env.DISCORD_BOT_TOKEN || !env.DISCORD_CLIENT_ID) {
      return json_response({pending_time_trial: null});
    }

    let inst_resp = await fetch_impl(
      `${DISCORD_API_BASE}/applications/${encodeURIComponent(env.DISCORD_CLIENT_ID)}/activity-instances/${encodeURIComponent(instance_id)}`,
      {headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`}}
    );
    if (!inst_resp.ok) {
      return json_response({pending_time_trial: null});
    }

    let inst = await inst_resp.json();
    let users = Array.isArray(inst.users) ? inst.users.map(String) : [];
    let location = inst.location || {};
    if (location.channel_id && String(location.channel_id) !== channel_id) {
      return json_response({pending_time_trial: null});
    }
    let scope_type = location.guild_id ? "guild" : "dm";
    let scope_id = String(location.guild_id || channel_id);

    let matched = rows.find(
      (r) =>
        users.includes(String(r.user_id)) &&
        r.scope_type === scope_type &&
        r.scope_id === scope_id
    );
    if (!matched) {
      return json_response({pending_time_trial: null});
    }

    let formatted = format_pending_time_trial(matched, now_ms);
    if (!formatted) {
      return json_response({pending_time_trial: null});
    }

    // Omit challenge_id from the unauthenticated preview; authoritative /api/token supplies it.
    let {challenge_id: _omit, ...preview} = formatted;
    return json_response({pending_time_trial: preview});
  }
  catch (err) {
    console.warn("Launch preview failed (fail-open):", err && err.message ? err.message : err);
    return json_response({pending_time_trial: null});
  }
}

export async function handleTokenExchange({request, env, ctx = null, fetch_impl = fetch, now_ms = Date.now()}) {
  let payload;
  try {
    payload = await request.json();
  }
  catch {
    return json_response({error: "Invalid JSON body."}, 400);
  }

  if (!payload.code) {
    return json_response({error: "Missing authorization code."}, 400);
  }
  if (!env.DISCORD_CLIENT_ID || !env.DISCORD_CLIENT_SECRET) {
    return json_response({error: "Discord OAuth environment variables are not configured."}, 500);
  }

  let body = new URLSearchParams({
    client_id: env.DISCORD_CLIENT_ID,
    client_secret: env.DISCORD_CLIENT_SECRET,
    grant_type: "authorization_code",
    code: payload.code,
  });

  let response = await fetch_impl("https://discord.com/api/oauth2/token", {
    method: "POST",
    headers: {"Content-Type": "application/x-www-form-urlencoded"},
    body,
  });

  let result;
  try {
    result = await response.json();
  }
  catch {
    return json_response({error: "Discord returned an invalid response."}, 502);
  }

  if (!response.ok || !result.access_token) {
    return json_response({
      error: result.error_description || result.error || "Discord token exchange failed.",
    }, response.status || 502);
  }

  let out = {access_token: result.access_token};
  try {
    let parsed_url = new URL(request.url);
    if (parsed_url.protocol === "https:" || parsed_url.protocol === "http:") {
      out.public_origin = parsed_url.origin;
    }
  }
  catch {}

  // Optional Time Trial session verification & pending-launch handoff.
  // Fail-open on regular launches if bot/JWT secrets are not configured yet.
  let instance_id = payload.instance_id;
  let resume_challenge_id = is_valid_challenge_id(payload.resume_challenge_id)
    ? payload.resume_challenge_id
    : null;
  if (is_valid_instance_id(instance_id) && env.DISCORD_BOT_TOKEN && env.JWT_SECRET) {
    try {
      let [user_resp, inst_resp] = await Promise.all([
        fetch_impl(`${DISCORD_API_BASE}/users/@me`, {
          headers: {Authorization: `Bearer ${result.access_token}`},
        }),
        fetch_impl(
          `${DISCORD_API_BASE}/applications/${encodeURIComponent(env.DISCORD_CLIENT_ID)}/activity-instances/${encodeURIComponent(instance_id)}`,
          {headers: {Authorization: `Bot ${env.DISCORD_BOT_TOKEN}`}}
        ),
      ]);

      if (user_resp.ok && inst_resp.ok) {
        let [user, inst] = await Promise.all([user_resp.json(), inst_resp.json()]);
        let users = Array.isArray(inst.users) ? inst.users : [];
        let location = inst.location || {};

        if (user && user.id && users.includes(user.id) && location.channel_id) {
          let scope_type = location.guild_id ? "guild" : "dm";
          let scope_id = String(location.guild_id || location.channel_id);
          let channel_id = String(location.channel_id);
          let display_name = String(user.global_name || user.username || "Player");
          let now = now_ms;

          // Run guild member lookup, JWT signing, and pending_launches query in parallel.
          let member_promise = location.guild_id
            ? fetch_impl(
                `${DISCORD_API_BASE}/users/@me/guilds/${encodeURIComponent(location.guild_id)}/member`,
                {headers: {Authorization: `Bearer ${result.access_token}`}}
              )
                .then(async (member_resp) => {
                  if (!member_resp.ok) return null;
                  let member = await member_resp.json();
                  return {
                    guild_id: String(location.guild_id),
                    guild_nick: member && member.nick ? String(member.nick) : null,
                    guild_avatar: member && member.avatar ? String(member.avatar) : null,
                  };
                })
                .catch((err) => {
                  console.warn(
                    "Guild member lookup failed (fail-open):",
                    err && err.message ? err.message : err
                  );
                  return null;
                })
            : Promise.resolve(null);

          let jwt_promise = sign_jwt(
            {
              iss: "supertuxkart-wasm",
              sub: String(user.id),
              username: String(user.username || "Player"),
              display_name,
              scope_type,
              scope_id,
              channel_id,
              instance_id,
            },
            env.JWT_SECRET,
            {ttl_seconds: 3600}
          );

          let pending_promise = env.TIME_TRIALS_DB
            ? env.TIME_TRIALS_DB
                .prepare(
                  `SELECT p.challenge_id, p.launch_mode, p.consumed, p.expires_at, p.instance_id,
                          c.track, c.difficulty, c.laps, c.reverse,
                          c.scope_type, c.scope_id,
                          c.challenge_type, c.day_key, c.kart_rule_type, c.kart_rule_value
                   FROM pending_launches p
                   INNER JOIN challenges c ON c.challenge_id = p.challenge_id
                   WHERE p.user_id = ? AND p.channel_id = ?`
                )
                .bind(String(user.id), channel_id)
                .first()
            : Promise.resolve(null);

          let [guild_member, session_token, pending] = await Promise.all([
            member_promise,
            jwt_promise,
            pending_promise,
          ]);

          if (guild_member) {
            out.guild_member = guild_member;
          }
          out.session_token = session_token;

          if (env.TIME_TRIALS_DB) {
            let consume_promise = null;
            if (pending && pending.scope_type === scope_type && pending.scope_id === scope_id) {
              let is_fresh_pending =
                Number(pending.consumed) === 0 && Number(pending.expires_at) > now;
              let is_same_instance_resume =
                Number(pending.consumed) === 1 &&
                Boolean(pending.instance_id) &&
                String(pending.instance_id) === instance_id;
              let is_client_fallback_resume =
                !is_fresh_pending &&
                !is_same_instance_resume &&
                Number(pending.consumed) === 1 &&
                Boolean(resume_challenge_id) &&
                pending.challenge_id === resume_challenge_id &&
                users.length <= 1;

              if (is_fresh_pending || is_same_instance_resume || is_client_fallback_resume) {
                let formatted = format_pending_time_trial(pending, now);
                if (is_fresh_pending) {
                  consume_promise = env.TIME_TRIALS_DB
                    .prepare(
                      `UPDATE pending_launches SET consumed = 1, instance_id = ?
                       WHERE user_id = ? AND channel_id = ?`
                    )
                    .bind(formatted ? instance_id : null, String(user.id), channel_id)
                    .run();
                }
                else if (is_client_fallback_resume && formatted) {
                  consume_promise = env.TIME_TRIALS_DB
                    .prepare(
                      `UPDATE pending_launches SET instance_id = ?
                       WHERE user_id = ? AND channel_id = ?`
                    )
                    .bind(instance_id, String(user.id), channel_id)
                    .run();
                }

                if (formatted) {
                  out.pending_time_trial = formatted;
                  if (is_same_instance_resume) {
                    out.time_trial_resume_source = "instance_id";
                  }
                  else if (is_client_fallback_resume) {
                    out.time_trial_resume_source = "client_fallback";
                  }
                }
              }
            }

            let profile_writes = (async () => {
              await upsert_user(env.TIME_TRIALS_DB, {
                user_id: String(user.id),
                username: String(user.username || "Player"),
                display_name,
                avatar: user.avatar ? String(user.avatar) : null,
              }, now);
              await ensure_scope_member(env.TIME_TRIALS_DB, {
                scope_type,
                scope_id,
                user_id: String(user.id),
                guild_nick: guild_member ? guild_member.guild_nick : null,
                guild_avatar: guild_member ? guild_member.guild_avatar : null,
                update_guild_profile: Boolean(guild_member),
              }, now);
            })().catch((err) => {
              console.warn(
                "Profile DB upsert failed (fail-open):",
                err && err.message ? err.message : err
              );
            });

            if (consume_promise) {
              await consume_promise;
            }
            if (ctx && typeof ctx.waitUntil === "function") {
              ctx.waitUntil(profile_writes);
            }
            else {
              await profile_writes;
            }
          }
        }
      }
      else {
        console.warn("Time Trial session verification skipped: Discord API status", {
          user_status: user_resp.status,
          instance_status: inst_resp.status,
        });
      }
    }
    catch (err) {
      console.warn("Time Trial session verification skipped:", err && err.message ? err.message : err);
    }
  }

  return json_response(out);
}
