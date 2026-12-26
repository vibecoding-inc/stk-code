// Message component handler for Daily Leaderboard tabs, period switching, and My Stats (`tt:dlb*`).

import { json_response } from "../../lib/http.mjs";
import { ensure_scope_member, upsert_user } from "../../db/users.mjs";
import { query_verified_leaderboard } from "../../db/member-verification.mjs";
import { query_daily_leaderboard_scope } from "../../domains/daily/leaderboard-db.mjs";
import {
  build_daily_leaderboard_components,
  build_daily_leaderboard_embed,
  build_daily_personal_stats_embed,
} from "../../domains/daily/leaderboard-ui.mjs";
import {
  RESPONSE_TYPE,
  ephemeral_reply,
  get_interaction_scope,
  get_interaction_user,
  is_user_install_only,
} from "../helpers.mjs";

export async function handleLeaderboardComponent({
  env,
  ctx,
  interaction,
  dlb_action,
  now,
  verify_wait_ms,
  fetch_impl,
}) {
  if (!env.TIME_TRIALS_DB) {
    return ephemeral_reply("Time Trials database is not configured yet.");
  }
  let user = get_interaction_user(interaction);
  let scope = get_interaction_scope(interaction);
  if (!user || !scope) {
    return ephemeral_reply("Could not determine Discord user or channel context.");
  }

  await upsert_user(env.TIME_TRIALS_DB, user, now);
  await ensure_scope_member(env.TIME_TRIALS_DB, {
    scope_type: scope.scope_type,
    scope_id: scope.scope_id,
    user_id: user.user_id,
    guild_nick: user.guild_nick,
    guild_avatar: user.guild_avatar,
    update_guild_profile: scope.scope_type === "guild",
  }, now);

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
        period: dlb_action.period,
        now_ms: now,
      }),
  });

  if (dlb_action.action === "my_stats") {
    let fallback_name = user.guild_nick || user.display_name || user.username || "Player";
    return json_response({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        embeds: [build_daily_personal_stats_embed(stats, user.user_id, fallback_name)],
        flags: 64, // Ephemeral
      },
    });
  }

  return json_response({
    type: RESPONSE_TYPE.UPDATE_MESSAGE,
    data: {
      embeds: [
        build_daily_leaderboard_embed(stats, {
          view: dlb_action.view,
          is_final_recap: dlb_action.recap_only,
        }),
      ],
      components: build_daily_leaderboard_components({
        period: dlb_action.period,
        view: dlb_action.view,
        current_month: stats.current_month,
        recap_only: dlb_action.recap_only,
      }),
    },
  });
}
