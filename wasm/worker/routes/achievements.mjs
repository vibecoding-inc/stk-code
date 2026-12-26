// HTTP route handler for `/api/achievements/*`:
//   POST /api/achievements/report -> silent client race telemetry ingestion (JWT-authenticated)
//   GET  /api/achievements/me     -> caller's current stats & achievements snapshot

import { json_response } from "../lib/http.mjs";
import { authenticate_session } from "../lib/auth.mjs";
import { upsert_user } from "../db/users.mjs";
import { validate_race_report } from "../domains/achievements/stats.mjs";
import { get_user_achievements_snapshot } from "../domains/achievements/store.mjs";
import { record_race_report } from "../domains/achievements/recorders.mjs";

export async function handleAchievements({request, env, now_ms = Date.now()}) {
  if (!env || !env.TIME_TRIALS_DB) {
    return json_response({error: "TIME_TRIALS_DB is not configured."}, 503);
  }

  let auth = await authenticate_session(request, env);
  if (auth.error) return auth.error;
  let {claims} = auth;

  let url = new URL(request.url);

  if (url.pathname === "/api/achievements/report") {
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", {status: 405});
    }
    let body;
    try {
      body = await request.json();
    }
    catch {
      return json_response({error: "Invalid JSON body."}, 400);
    }

    let validated = validate_race_report(body);
    if (validated.error) {
      return json_response({error: validated.error}, 400);
    }

    await upsert_user(
      env.TIME_TRIALS_DB,
      {
        user_id: claims.sub,
        username: claims.username,
        display_name: claims.display_name,
        avatar: claims.avatar || null,
      },
      now_ms
    );

    let result = await record_race_report(env.TIME_TRIALS_DB, {
      user_id: claims.sub,
      report: validated.report,
      now_ms,
    });

    // Silent server-side collection for now: return ok status without prompting
    // client-side notifications yet.
    return json_response({
      ok: true,
      deduplicated: result.deduplicated,
      newly_unlocked_count: result.newly_unlocked.length,
    });
  }

  if (url.pathname === "/api/achievements/me") {
    if (request.method !== "GET") {
      return new Response("Method Not Allowed", {status: 405});
    }
    await upsert_user(
      env.TIME_TRIALS_DB,
      {
        user_id: claims.sub,
        username: claims.username,
        display_name: claims.display_name,
        avatar: claims.avatar || null,
      },
      now_ms
    );

    let snapshot = await get_user_achievements_snapshot(env.TIME_TRIALS_DB, claims.sub, {now_ms});
    return json_response(snapshot);
  }

  return json_response({error: "Not Found"}, 404);
}
