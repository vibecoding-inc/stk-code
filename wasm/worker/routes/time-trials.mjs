// HTTP route handler for `/api/timetrials/*`:
//   GET/HEAD /api/timetrials/podium/:hash.png           -> immutable cached podium PNG from R2
//   GET      /api/timetrials/scope-profiles             -> guild/DM member profiles for caller's scope
//   GET      /api/timetrials/challenges/:challenge_id   -> challenge config + leaderboard + ghost list
//   GET      /api/timetrials/runs/:run_id/replay        -> streams gzipped .replay from R2
//   POST     /api/timetrials/runs                       -> uploads gzipped .replay, updates PB, refreshes embeds

import { json_response } from "../lib/http.mjs";
import { authenticate_session } from "../lib/auth.mjs";
import { get_track } from "../lib/tracks.mjs";
import { ensure_scope_member } from "../db/users.mjs";
import { query_verified_leaderboard } from "../db/member-verification.mjs";
import {
  format_kart_rule_label,
  get_daily_number,
  get_daily_window_ms,
  is_daily_challenge,
} from "../domains/daily/schedule.mjs";
import { record_time_trial_submission } from "../domains/achievements/recorders.mjs";
import {
  query_daily_scope_leaderboard,
  query_scope_leaderboard,
} from "../domains/time-trials/queries.mjs";
import { MAX_GHOSTS_RETURNED } from "../domains/time-trials/ui.mjs";
import {
  announce_new_first_place,
  refresh_challenge_embeds,
} from "../domains/time-trials/notifications.mjs";

const MAX_REPLAY_BYTES = 512 * 1024; // 512 KiB gzipped

async function handleGetChallenge({request, env, ctx, challenge_id, fetch_impl = fetch, now_ms = Date.now()}) {
  if (!env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let challenge = await env.TIME_TRIALS_DB
    .prepare("SELECT * FROM challenges WHERE challenge_id = ?")
    .bind(challenge_id)
    .first();

  if (!challenge) {
    return json_response({error: "Challenge not found."}, 404);
  }
  if (challenge.scope_type !== claims.scope_type || challenge.scope_id !== claims.scope_id) {
    return json_response({error: "Forbidden: challenge belongs to another Discord context."}, 403);
  }

  let now = now_ms;
  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: claims.scope_type,
    scope_id: claims.scope_id,
    user_id: claims.sub,
  }, now);

  let is_daily = is_daily_challenge(challenge);
  let lb = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: MAX_GHOSTS_RETURNED,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: MAX_GHOSTS_RETURNED,
          }),
  });

  // Always include the requesting player's own PB in the ghost list even if outside top 20.
  let ghosts = [...lb.entries];
  let caller_in_top = ghosts.some((e) => e.user_id === claims.sub);
  if (!caller_in_top) {
    let my_pb = is_daily
      ? await env.TIME_TRIALS_DB
          .prepare(
            `SELECT u.user_id, u.display_name, u.username, u.avatar,
                    sm.guild_nick, sm.guild_avatar,
                    p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
             FROM daily_runs p
             INNER JOIN users u ON u.user_id = p.user_id
             LEFT JOIN scope_members sm
               ON sm.user_id = p.user_id
              AND sm.scope_type = ?
              AND sm.scope_id = ?
             WHERE p.user_id = ? AND p.day_key = ?`
          )
          .bind(challenge.scope_type, challenge.scope_id, claims.sub, challenge.day_key)
          .first()
      : await env.TIME_TRIALS_DB
          .prepare(
            `SELECT u.user_id, u.display_name, u.username, u.avatar,
                    sm.guild_nick, sm.guild_avatar,
                    p.run_id, p.kart, p.kart_color, p.time_ms, p.updated_at
             FROM user_pbs p
             INNER JOIN users u ON u.user_id = p.user_id
             LEFT JOIN scope_members sm
               ON sm.user_id = p.user_id
              AND sm.scope_type = ?
              AND sm.scope_id = ?
             WHERE p.user_id = ? AND p.track = ? AND p.difficulty = ? AND p.laps = ? AND p.reverse = ?`
          )
          .bind(
            challenge.scope_type,
            challenge.scope_id,
            claims.sub,
            challenge.track,
            challenge.difficulty,
            challenge.laps,
            challenge.reverse ? 1 : 0
          )
          .first();

    if (my_pb) {
      ghosts.push({
        rank: 0,
        run_id: my_pb.run_id,
        user_id: my_pb.user_id,
        display_name: my_pb.guild_nick || my_pb.display_name || my_pb.username || "Player",
        avatar: my_pb.avatar || null,
        guild_avatar: my_pb.guild_avatar || null,
        guild_id: challenge.scope_type === "guild" ? challenge.scope_id : null,
        kart: my_pb.kart,
        kart_color: typeof my_pb.kart_color === "number" ? my_pb.kart_color : 0,
        time_ms: Number(my_pb.time_ms),
        updated_at: Number(my_pb.updated_at),
      });
    }
  }

  let track_info = get_track(challenge.track);
  let me_row = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar
       FROM users u
       LEFT JOIN scope_members sm
         ON sm.user_id = u.user_id
        AND sm.scope_type = ?
        AND sm.scope_id = ?
       WHERE u.user_id = ?`
    )
    .bind(challenge.scope_type, challenge.scope_id, claims.sub)
    .first();

  let scope_guild_id = challenge.scope_type === "guild" ? challenge.scope_id : null;
  let me = {
    user_id: claims.sub,
    display_name: (me_row && (me_row.guild_nick || me_row.display_name || me_row.username)) ||
      claims.display_name || claims.username || "Player",
    avatar: (me_row && me_row.avatar) || null,
    guild_avatar: (me_row && me_row.guild_avatar) || null,
    guild_id: scope_guild_id,
  };

  let challenge_payload = {
    challenge_id: challenge.challenge_id,
    track: challenge.track,
    track_name: track_info ? track_info.name : challenge.track,
    difficulty: challenge.difficulty,
    laps: challenge.laps,
    reverse: Boolean(challenge.reverse),
    is_expired: false,
  };
  if (is_daily) {
    let kart_rule_type = challenge.kart_rule_type || "any";
    let kart_rule_value = challenge.kart_rule_value || null;
    let kart_rule_label = format_kart_rule_label(kart_rule_type, kart_rule_value);
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    challenge_payload.is_daily = true;
    challenge_payload.challenge_type = "daily";
    challenge_payload.daily_number = get_daily_number(challenge.day_key);
    challenge_payload.day_key = challenge.day_key;
    challenge_payload.expires_at_ms = expires_at_ms;
    challenge_payload.is_expired = now >= expires_at_ms;
    challenge_payload.kart_rule_type = kart_rule_type;
    challenge_payload.kart_rule_value = kart_rule_value;
    challenge_payload.kart_rule_label = kart_rule_label;
    challenge_payload.kart_rule = {
      type: kart_rule_type,
      value: kart_rule_value,
      label: kart_rule_label,
    };
  }

  return json_response({
    challenge: challenge_payload,
    me,
    total_players: lb.total_players,
    leaderboard: lb.entries,
    ghosts: ghosts.map((g) => ({
      run_id: g.run_id,
      user_id: g.user_id,
      is_self: g.user_id === claims.sub,
      display_name: g.display_name,
      avatar: g.avatar || null,
      guild_avatar: g.guild_avatar || null,
      guild_id: g.guild_id || null,
      kart: g.kart,
      time_ms: g.time_ms,
      url: `/api/timetrials/runs/${encodeURIComponent(g.run_id)}/replay`,
    })),
  });
}

async function handleGetReplay({request, env, run_id}) {
  if (!env.TIME_TRIALS_DB || !env.REPLAYS) {
    return json_response({error: "Time Trials storage is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  // Verify the replay belongs to a member of the caller's verified scope (privacy boundary).
  let row = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT p.r2_key, p.user_id
       FROM user_pbs p
       INNER JOIN scope_members sm
         ON sm.user_id = p.user_id
        AND sm.scope_type = ?
        AND sm.scope_id = ?
       WHERE p.run_id = ?`
    )
    .bind(claims.scope_type, claims.scope_id, run_id)
    .first();

  if (!row) {
    row = await env.TIME_TRIALS_DB
      .prepare(
        `SELECT p.r2_key, p.user_id
         FROM daily_runs p
         INNER JOIN scope_members sm
           ON sm.user_id = p.user_id
          AND sm.scope_type = ?
          AND sm.scope_id = ?
         WHERE p.run_id = ?`
      )
      .bind(claims.scope_type, claims.scope_id, run_id)
      .first();
  }

  if (!row) {
    return json_response({error: "Replay not found."}, 404);
  }

  let obj = await env.REPLAYS.get(row.r2_key);
  if (!obj) {
    return json_response({error: "Replay blob missing."}, 404);
  }

  return new Response(obj.body, {
    status: 200,
    headers: {
      // Serve raw gzipped bytes without Content-Encoding so neither Cloudflare's
      // edge nor Discord's proxy re-compresses or strips the encoding; the
      // browser client decompresses explicitly via vendored pako.ungzip.
      "Content-Type": "application/octet-stream",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

async function handleSubmitRun({request, env, ctx, fetch_impl = fetch, now_ms = Date.now()}) {
  if (!env.TIME_TRIALS_DB || !env.REPLAYS) {
    return json_response({error: "Time Trials storage is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let form;
  try {
    form = await request.formData();
  }
  catch {
    return json_response({error: "Expected multipart/form-data."}, 400);
  }

  let metadata_raw = form.get("metadata");
  let replay_file = form.get("replay");
  if (typeof metadata_raw !== "string") {
    return json_response({error: "Missing metadata JSON field."}, 400);
  }
  if (!replay_file || typeof replay_file === "string" || typeof replay_file.arrayBuffer !== "function") {
    return json_response({error: "Missing replay file field."}, 400);
  }
  if (replay_file.size <= 0 || replay_file.size > MAX_REPLAY_BYTES) {
    return json_response({error: "Replay file size out of allowed bounds."}, 413);
  }

  let meta;
  try {
    meta = JSON.parse(metadata_raw);
  }
  catch {
    return json_response({error: "Invalid metadata JSON."}, 400);
  }

  let challenge_id = String(meta.challenge_id || "").trim();
  let kart = String(meta.kart || "").trim().slice(0, 64);
  let kart_color = Number.isFinite(Number(meta.kart_color)) ? Number(meta.kart_color) : 0;
  let time_ms = Math.round(Number(meta.time_ms));
  let replay_version = Number.isInteger(Number(meta.replay_version)) ? Number(meta.replay_version) : 4;

  if (!challenge_id || !kart || !Number.isFinite(time_ms) || time_ms <= 0 || time_ms > 3600000) {
    return json_response({error: "Invalid run metadata."}, 400);
  }

  let challenge = await env.TIME_TRIALS_DB
    .prepare("SELECT * FROM challenges WHERE challenge_id = ?")
    .bind(challenge_id)
    .first();

  if (!challenge) {
    return json_response({error: "Challenge not found."}, 404);
  }
  if (challenge.scope_type !== claims.scope_type || challenge.scope_id !== claims.scope_id) {
    return json_response({error: "Forbidden: challenge belongs to another Discord context."}, 403);
  }

  let now = now_ms;
  let is_daily = is_daily_challenge(challenge);

  // Hard midnight cutoff in Europe/Vienna for Daily Time Trials.
  if (is_daily) {
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    if (now >= expires_at_ms) {
      return json_response(
        {
          error: "daily_expired",
          message: "Today's Daily Time Trial has ended.",
          day_key: challenge.day_key,
        },
        410
      );
    }
  }

  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    user_id: claims.sub,
  }, now);

  // Check current #1 in this scope BEFORE updating so we know if #1 changed.
  let prev_top = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: 1,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: 1,
          }),
  });
  let prev_first = prev_top.entries[0] || null;

  // Check user's existing canonical all-time PB for this track configuration.
  let existing_alltime_pb = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT run_id, time_ms, r2_key
       FROM user_pbs
       WHERE user_id = ? AND track = ? AND difficulty = ? AND laps = ? AND reverse = ?`
    )
    .bind(claims.sub, challenge.track, challenge.difficulty, challenge.laps, challenge.reverse ? 1 : 0)
    .first();

  let previous_alltime_ms = existing_alltime_pb ? Number(existing_alltime_pb.time_ms) : null;
  let is_new_alltime_pb = previous_alltime_ms === null || time_ms < previous_alltime_ms;

  let existing_daily_pb = is_daily
    ? await env.TIME_TRIALS_DB
        .prepare(
          `SELECT run_id, time_ms, r2_key
           FROM daily_runs
           WHERE day_key = ? AND user_id = ?`
        )
        .bind(challenge.day_key, claims.sub)
        .first()
    : null;

  let previous_pb_ms = is_daily
    ? (existing_daily_pb ? Number(existing_daily_pb.time_ms) : null)
    : previous_alltime_ms;
  let is_new_pb = is_daily
    ? (previous_pb_ms === null || time_ms < previous_pb_ms)
    : is_new_alltime_pb;
  let run_id = is_daily
    ? (existing_daily_pb ? existing_daily_pb.run_id : null)
    : (existing_alltime_pb ? existing_alltime_pb.run_id : null);

  let needs_replay_bytes = is_new_pb || (is_daily && is_new_alltime_pb);
  let replay_bytes = needs_replay_bytes ? await replay_file.arrayBuffer() : null;

  const schedule_delete = async (r2_key) => {
    if (!r2_key) return;
    let cleanup = env.REPLAYS.delete(r2_key).catch((err) => {
      console.warn(`Failed to delete orphaned replay ${r2_key}:`, err && err.message ? err.message : err);
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(cleanup);
    }
    else {
      await cleanup;
    }
  };

  if (is_daily && is_new_pb) {
    run_id = crypto.randomUUID();
    let daily_r2_key = `replays/daily/${challenge.day_key}/${run_id}.replay.gz`;

    await env.REPLAYS.put(daily_r2_key, replay_bytes, {
      httpMetadata: {
        contentType: "text/plain; charset=utf-8",
        contentEncoding: "gzip",
      },
      customMetadata: {
        user_id: claims.sub,
        track: challenge.track,
        day_key: challenge.day_key,
        time_ms: String(time_ms),
      },
    });

    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO daily_runs (
           day_key, user_id, run_id, kart, kart_color,
           time_ms, r2_key, replay_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day_key, user_id) DO UPDATE SET
           run_id = excluded.run_id,
           kart = excluded.kart,
           kart_color = excluded.kart_color,
           time_ms = excluded.time_ms,
           r2_key = excluded.r2_key,
           replay_version = excluded.replay_version,
           updated_at = excluded.updated_at`
      )
      .bind(
        challenge.day_key,
        claims.sub,
        run_id,
        kart,
        kart_color,
        time_ms,
        daily_r2_key,
        replay_version,
        now
      )
      .run();

    if (existing_daily_pb && existing_daily_pb.r2_key) {
      await schedule_delete(existing_daily_pb.r2_key);
    }
  }

  // Update canonical all-time PB for standard Time Trials AND silently propagate
  // faster Daily runs into user_pbs (using an isolated R2 key so neither deletes the other).
  if (is_new_alltime_pb) {
    let pb_run_id = crypto.randomUUID();
    if (!is_daily) {
      run_id = pb_run_id;
    }
    let pb_r2_key = `replays/${challenge.track}/${pb_run_id}.replay.gz`;

    await env.REPLAYS.put(pb_r2_key, replay_bytes, {
      httpMetadata: {
        contentType: "text/plain; charset=utf-8",
        contentEncoding: "gzip",
      },
      customMetadata: {
        user_id: claims.sub,
        track: challenge.track,
        time_ms: String(time_ms),
      },
    });

    await env.TIME_TRIALS_DB
      .prepare(
        `INSERT INTO user_pbs (
           user_id, track, difficulty, laps, reverse,
           run_id, kart, kart_color, time_ms, r2_key, replay_version, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(user_id, track, difficulty, laps, reverse) DO UPDATE SET
           run_id = excluded.run_id,
           kart = excluded.kart,
           kart_color = excluded.kart_color,
           time_ms = excluded.time_ms,
           r2_key = excluded.r2_key,
           replay_version = excluded.replay_version,
           updated_at = excluded.updated_at`
      )
      .bind(
        claims.sub,
        challenge.track,
        challenge.difficulty,
        challenge.laps,
        challenge.reverse ? 1 : 0,
        pb_run_id,
        kart,
        kart_color,
        time_ms,
        pb_r2_key,
        replay_version,
        now
      )
      .run();

    if (existing_alltime_pb && existing_alltime_pb.r2_key) {
      await schedule_delete(existing_alltime_pb.r2_key);
    }
  }

  let updated_lb = await query_verified_leaderboard({
    env,
    scope_type: challenge.scope_type,
    scope_id: challenge.scope_id,
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      is_daily
        ? query_daily_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            day_key: challenge.day_key,
            limit: MAX_GHOSTS_RETURNED,
          })
        : query_scope_leaderboard(env.TIME_TRIALS_DB, {
            scope_type: challenge.scope_type,
            scope_id: challenge.scope_id,
            track: challenge.track,
            difficulty: challenge.difficulty,
            laps: challenge.laps,
            reverse: Boolean(challenge.reverse),
            limit: MAX_GHOSTS_RETURNED,
          }),
  });

  let my_entry = updated_lb.entries.find((e) => e.user_id === claims.sub) || null;
  let new_first = updated_lb.entries[0] || null;
  let is_new_first = Boolean(
    is_new_pb &&
    new_first &&
    new_first.user_id === claims.sub &&
    (!prev_first || time_ms < prev_first.time_ms)
  );

  // Silently record server-authoritative Time Trial / Daily achievements (fail-open).
  try {
    let rival_times_ms = (updated_lb.entries || [])
      .filter((e) => e && e.user_id !== claims.sub && Number.isFinite(Number(e.time_ms)))
      .map((e) => Number(e.time_ms));
    await record_time_trial_submission(env.TIME_TRIALS_DB, {
      user_id: claims.sub,
      track: challenge.track,
      reverse: Boolean(challenge.reverse),
      kart,
      difficulty: challenge.difficulty,
      laps: challenge.laps,
      is_daily,
      day_key: is_daily ? challenge.day_key : null,
      is_new_pb,
      previous_pb_ms,
      is_new_first,
      prev_first_user_id: prev_first ? prev_first.user_id : null,
      time_ms,
      rival_times_ms,
      now_ms: now,
    });
  }
  catch {
    // Fail-open: achievement recording must never fail a Time Trial run upload.
  }

  // Refresh Discord embed(s) and announce new #1 if applicable.
  if (is_new_pb) {
    let launch_row = await env.TIME_TRIALS_DB
      .prepare(
        `SELECT message_id, interaction_token, token_expires_at, followups_used
         FROM pending_launches
         WHERE user_id = ? AND channel_id = ?`
      )
      .bind(claims.sub, challenge.channel_id)
      .first();

    let public_origin = new URL(request.url).origin;
    let discord_updates = (async () => {
      await refresh_challenge_embeds({
        env,
        db: env.TIME_TRIALS_DB,
        challenge,
        launch_row,
        leaderboard: updated_lb,
        public_origin,
        now,
        fetch_impl,
      });
      if (is_new_first) {
        await announce_new_first_place({
          env,
          db: env.TIME_TRIALS_DB,
          challenge,
          launch_row,
          user_id: claims.sub,
          display_name: (my_entry && my_entry.display_name) || claims.display_name || claims.username || "Player",
          kart,
          time_ms,
          previous_first_ms: prev_first ? prev_first.time_ms : null,
          now,
          fetch_impl,
        });
      }
    })();

    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(discord_updates);
    }
    else {
      await discord_updates;
    }
  }

  return json_response({
    run_id,
    is_new_pb,
    is_new_alltime_pb,
    previous_pb_ms,
    is_new_first,
    rank: my_entry ? my_entry.rank : null,
    total_players: updated_lb.total_players,
    leaderboard: updated_lb.entries,
  });
}

async function handleGetScopeProfiles({request, env}) {
  if (!env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }
  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let url = new URL(request.url);
  let raw_ids = (url.searchParams.get("ids") || "").trim();
  let ids = raw_ids
    .split(",")
    .map((s) => s.trim())
    .filter((s) => /^\d+$/.test(s))
    .slice(0, 50);

  if (ids.length === 0) {
    return json_response({
      scope_type: claims.scope_type,
      scope_id: claims.scope_id,
      profiles: [],
    });
  }

  let placeholders = ids.map(() => "?").join(", ");
  let rows_result = await env.TIME_TRIALS_DB
    .prepare(
      `SELECT u.user_id, u.display_name, u.username, u.avatar,
              sm.guild_nick, sm.guild_avatar
       FROM scope_members sm
       INNER JOIN users u ON u.user_id = sm.user_id
       WHERE sm.scope_type = ? AND sm.scope_id = ?
         AND sm.user_id IN (${placeholders})`
    )
    .bind(claims.scope_type, claims.scope_id, ...ids)
    .all();

  let guild_id = claims.scope_type === "guild" ? claims.scope_id : null;
  let profiles = (rows_result && rows_result.results ? rows_result.results : []).map((row) => ({
    user_id: row.user_id,
    display_name: row.guild_nick || row.display_name || row.username || "Player",
    guild_nick: row.guild_nick || null,
    avatar: row.avatar || null,
    guild_avatar: row.guild_avatar || null,
    guild_id,
  }));

  return json_response({
    scope_type: claims.scope_type,
    scope_id: claims.scope_id,
    profiles,
  });
}

async function handleGetPodium({env, hash}) {
  if (!env.REPLAYS) {
    return new Response("Not Found", {status: 404});
  }
  let obj = await env.REPLAYS.get(`podiums/${hash}.png`);
  if (!obj) {
    return new Response("Not Found", {status: 404});
  }
  return new Response(obj.body, {
    status: 200,
    headers: {
      "Content-Type": "image/png",
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}

export async function handleTimeTrials({request, env, ctx, fetch_impl = fetch, now_ms = Date.now()}) {
  let url = new URL(request.url);
  let path = url.pathname;

  let podium_match = path.match(/^\/api\/timetrials\/podium\/([a-f0-9]{16,64})\.png$/);
  if (podium_match) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetPodium({env, hash: podium_match[1]});
  }

  if (path === "/api/timetrials/scope-profiles") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetScopeProfiles({request, env});
  }

  let challenge_match = path.match(/^\/api\/timetrials\/challenges\/([A-Za-z0-9_-]+)$/);
  if (challenge_match) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetChallenge({request, env, ctx, challenge_id: challenge_match[1], fetch_impl, now_ms});
  }

  let replay_match = path.match(/^\/api\/timetrials\/runs\/([A-Za-z0-9_-]+)\/replay$/);
  if (replay_match) {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleGetReplay({request, env, run_id: replay_match[1]});
  }

  if (path === "/api/timetrials/runs") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {status: 405});
    }
    return handleSubmitRun({request, env, ctx, fetch_impl, now_ms});
  }

  return json_response({error: "Not Found"}, 404);
}
