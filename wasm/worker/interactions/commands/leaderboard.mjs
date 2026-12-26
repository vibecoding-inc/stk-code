// Slash command handler for `/leaderboard`.

import { json_response } from "../../lib/http.mjs";
import { query_verified_leaderboard } from "../../db/member-verification.mjs";
import {
  normalize_leaderboard_view,
  resolve_period_input,
} from "../../domains/daily/leaderboard-stats.mjs";
import { query_daily_leaderboard_scope } from "../../domains/daily/leaderboard-db.mjs";
import {
  build_daily_leaderboard_components,
  build_daily_leaderboard_embed,
} from "../../domains/daily/leaderboard-ui.mjs";
import {
  RESPONSE_TYPE,
  ephemeral_reply,
  get_option,
  is_user_install_only,
} from "../helpers.mjs";

export async function handleLeaderboardCommand({
  env,
  ctx,
  interaction,
  data,
  scope,
  now,
  verify_wait_ms,
  fetch_impl,
}) {
  let raw_period = get_option(data.options, "period");
  let resolved = resolve_period_input(raw_period, now);
  if (!resolved.ok) {
    return ephemeral_reply(resolved.error);
  }
  let view = normalize_leaderboard_view(get_option(data.options, "view"));

  let stats = await query_verified_leaderboard({
    env,
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    wait_ms: verify_wait_ms,
    skip_verify: is_user_install_only(interaction),
    ctx,
    now_ms: now,
    fetch_impl,
    query_fn: () =>
      query_daily_leaderboard_scope(env.TIME_TRIALS_DB, {
        scope_type: scope.scope_type,
        scope_id: scope.scope_id,
        period: resolved.period,
        now_ms: now,
      }),
  });

  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [build_daily_leaderboard_embed(stats, {view})],
      components: build_daily_leaderboard_components({
        period: resolved.period,
        view,
        current_month: stats.current_month,
      }),
    },
  });
}
