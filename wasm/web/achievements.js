// Browser-side JS <-> WASM bridge for silent server-side achievement reporting.
//
// Receives compact JSON race summaries from C++ (`WasmAchievementsBridge`) at
// the end of finished races and POSTs them to `/api/achievements/report` with
// the Discord Activity session JWT. Fail-open: never throws or blocks gameplay,
// and does not display in-game notifications yet.

function generate_report_id() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `r-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function create_achievements_bridge({
  fetch_impl = (...args) => fetch(...args),
  get_session_token = () => globalThis.discordSessionToken || null,
  logger = console,
  on_lifecycle = () => {},
} = {}) {
  return {
    reportRace(payload_or_json) {
      let token = get_session_token();
      if (!token) {
        return Promise.resolve({ok: false, skipped: "no_token"});
      }

      let payload;
      try {
        payload = typeof payload_or_json === "string"
          ? JSON.parse(payload_or_json)
          : (payload_or_json && typeof payload_or_json === "object" ? {...payload_or_json} : null);
      }
      catch (err) {
        logger.warn("Achievements report JSON parse failed:", err);
        return Promise.resolve({ok: false, skipped: "invalid_json"});
      }

      if (!payload || typeof payload !== "object") {
        return Promise.resolve({ok: false, skipped: "empty_payload"});
      }

      if (!payload.report_id) {
        payload.report_id = generate_report_id();
      }

      return Promise.resolve()
        .then(() =>
          fetch_impl("/api/achievements/report", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(payload),
            keepalive: true,
          })
        )
        .then(async (resp) => {
          if (!resp || !resp.ok) {
            let status = resp ? resp.status : 0;
            on_lifecycle("achievements_report_failed", {status});
            return {ok: false, status};
          }
          let data = await resp.json().catch(() => ({ok: true}));
          on_lifecycle("achievements_reported", {
            track: payload.track,
            newly_unlocked_count: Number(data.newly_unlocked_count || 0),
          });
          return {ok: true, ...data};
        })
        .catch((err) => {
          logger.warn("Achievements report failed (fail-open):", err);
          on_lifecycle("achievements_report_failed", {
            reason: err && err.message ? err.message : String(err),
          });
          return {ok: false, error: err};
        });
    },
  };
}
