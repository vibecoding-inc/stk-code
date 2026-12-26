// Slash command handler for `/achievements`.

import { json_response } from "../../lib/http.mjs";
import { get_user_achievements_snapshot } from "../../domains/achievements/store.mjs";
import {
  build_achievements_components,
  build_achievements_embed,
  normalize_achievements_view,
} from "../../domains/achievements/ui.mjs";
import { RESPONSE_TYPE, get_option } from "../helpers.mjs";

export async function handleAchievementsCommand({env, data, user, now}) {
  let view = normalize_achievements_view(get_option(data.options, "category"));
  let snapshot = await get_user_achievements_snapshot(
    env.TIME_TRIALS_DB,
    user.user_id,
    {now_ms: now}
  );
  let display_name = user.guild_nick || user.display_name || user.username || "Player";
  return json_response({
    type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
    data: {
      embeds: [build_achievements_embed(snapshot, {view, display_name, is_shared: false})],
      components: build_achievements_components({view, user_id: user.user_id}),
      flags: 64, // Ephemeral (private to caller by default)
    },
  });
}
