// Message component handler for `/achievements` tabs and Share button (`ach:*`).

import { json_response } from "../../lib/http.mjs";
import { upsert_user } from "../../db/users.mjs";
import { get_user_achievements_snapshot } from "../../domains/achievements/store.mjs";
import {
  build_achievements_components,
  build_achievements_embed,
} from "../../domains/achievements/ui.mjs";
import {
  RESPONSE_TYPE,
  ephemeral_reply,
  get_interaction_scope,
  get_interaction_user,
} from "../helpers.mjs";

export async function handleAchievementComponent({env, interaction, ach_action, now}) {
  if (!env.TIME_TRIALS_DB) {
    return ephemeral_reply("Time Trials database is not configured yet.");
  }
  let user = get_interaction_user(interaction);
  let scope = get_interaction_scope(interaction);
  if (!user || !scope) {
    return ephemeral_reply("Could not determine Discord user or channel context.");
  }
  if (user.user_id !== ach_action.user_id) {
    return ephemeral_reply("Run `/achievements` to view your own achievements.");
  }

  await upsert_user(env.TIME_TRIALS_DB, user, now);
  let snapshot = await get_user_achievements_snapshot(
    env.TIME_TRIALS_DB,
    user.user_id,
    {now_ms: now}
  );
  let display_name = user.guild_nick || user.display_name || user.username || "Player";

  if (ach_action.action === "share") {
    return json_response({
      type: RESPONSE_TYPE.CHANNEL_MESSAGE_WITH_SOURCE,
      data: {
        embeds: [
          build_achievements_embed(snapshot, {
            view: ach_action.view,
            display_name,
            is_shared: true,
          }),
        ],
      },
    });
  }

  return json_response({
    type: RESPONSE_TYPE.UPDATE_MESSAGE,
    data: {
      embeds: [
        build_achievements_embed(snapshot, {
          view: ach_action.view,
          display_name,
          is_shared: false,
        }),
      ],
      components: build_achievements_components({
        view: ach_action.view,
        user_id: user.user_id,
      }),
    },
  });
}
