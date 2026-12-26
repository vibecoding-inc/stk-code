// Cloudflare Worker entry point for the SuperTuxKart WebAssembly web build.
//
// With the default asset routing (run_worker_first = false), requests that map
// to a static file are served directly and never reach this Worker; only
// dynamic /api/* routes are handled below.

import { handleLaunchPreview, handleTokenExchange } from "./routes/token.mjs";
import { handleTelemetry } from "./routes/telemetry.mjs";
import { handleShareAttachment } from "./routes/share-attachment.mjs";
import { handleInteractions } from "./interactions/router.mjs";
import { handleTimeTrials } from "./routes/time-trials.mjs";
import { handleMatches } from "./routes/matches.mjs";
import { handleAchievements } from "./routes/achievements.mjs";
import { handleDailyCron } from "./jobs/daily-cron.mjs";

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (url.pathname === "/api/launch-preview") {
      return handleLaunchPreview({request, env});
    }

    if (url.pathname === "/api/token") {
      if (request.method !== "POST") {
        return new Response("Method Not Allowed", {status: 405});
      }
      return handleTokenExchange({request, env, ctx});
    }

    if (url.pathname === "/api/interactions") {
      return handleInteractions({request, env, ctx});
    }

    if (url.pathname.startsWith("/api/timetrials/")) {
      return handleTimeTrials({request, env, ctx});
    }

    if (url.pathname === "/api/matches" || url.pathname.startsWith("/api/matches/")) {
      return handleMatches({request, env, ctx});
    }

    if (url.pathname.startsWith("/api/achievements/")) {
      return handleAchievements({request, env, ctx});
    }

    if (url.pathname === "/api/share-attachment") {
      return handleShareAttachment({request, env});
    }

    if (url.pathname === "/api/telemetry") {
      return handleTelemetry({request, env, ctx});
    }

    // Fall back to the static assets for anything else.
    return env.ASSETS.fetch(request);
  },

  async scheduled(event, env, ctx) {
    let work = handleDailyCron({
      env,
      now_ms: event && typeof event.scheduledTime === "number" ? event.scheduledTime : Date.now(),
    }).then((summary) => {
      console.log(JSON.stringify({event: "daily_cron", ...summary}));
    });
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(work);
    }
    else {
      await work;
    }
  },
};
