// Discord HTTP Interactions Endpoint router (`POST /api/interactions`).
//
// Verifies Ed25519 signatures and dispatches:
//   - Type 1: PING
//   - Type 4: APPLICATION_COMMAND_AUTOCOMPLETE (/timetrial track autocomplete)
//   - Type 2: APPLICATION_COMMAND (/timetrial, /daily, /daily-channel, /leaderboard, /achievements)
//   - Type 3: MESSAGE_COMPONENT (ach:*, tt:dlb*, tt:daily_results:*, tt:play:*, tt:watch:*, tt:watch_daily:*)

import { verify_discord_signature } from "../lib/discord-verify.mjs";
import { json_response } from "../lib/http.mjs";
import { ensure_scope_member, upsert_user } from "../db/users.mjs";
import { parse_achievements_custom_id } from "../domains/achievements/ui.mjs";
import { parse_daily_leaderboard_custom_id } from "../domains/daily/leaderboard-ui.mjs";
import {
  INTERACTION_TYPE,
  RESPONSE_TYPE,
  ephemeral_reply,
  get_interaction_scope,
  get_interaction_user,
} from "./helpers.mjs";
import { handleAchievementsCommand } from "./commands/achievements.mjs";
import { handleLeaderboardCommand } from "./commands/leaderboard.mjs";
import { handleDailyChannelCommand } from "./commands/daily-channel.mjs";
import { handleDailyCommand } from "./commands/daily.mjs";
import {
  handleTimeTrialAutocomplete,
  handleTimeTrialCommand,
} from "./commands/timetrial.mjs";
import { handleAchievementComponent } from "./components/achievement-buttons.mjs";
import { handleLeaderboardComponent } from "./components/leaderboard-buttons.mjs";
import {
  handleChallengeLaunchComponent,
  handleDailyResultsComponent,
} from "./components/challenge-buttons.mjs";

const COMMAND_HANDLERS = {
  achievements: handleAchievementsCommand,
  leaderboard: handleLeaderboardCommand,
  "daily-channel": handleDailyChannelCommand,
  daily: handleDailyCommand,
  timetrial: handleTimeTrialCommand,
};

export async function handleInteractions({
  request,
  env,
  ctx,
  fetch_impl = fetch,
  podium_wait_ms = 1500,
  verify_wait_ms = 600,
  now_ms = Date.now(),
}) {
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", {status: 405});
  }

  if (!env.DISCORD_PUBLIC_KEY) {
    return json_response({error: "DISCORD_PUBLIC_KEY is not configured."}, 500);
  }

  let raw_body = await request.text();
  let signature_hex = request.headers.get("X-Signature-Ed25519") || "";
  let timestamp = request.headers.get("X-Signature-Timestamp") || "";

  let verified = await verify_discord_signature({
    public_key_hex: env.DISCORD_PUBLIC_KEY,
    signature_hex,
    timestamp,
    raw_body,
  });
  if (!verified) {
    return new Response("Invalid request signature", {status: 401});
  }

  let interaction;
  try {
    interaction = JSON.parse(raw_body);
  }
  catch {
    return json_response({error: "Invalid JSON payload."}, 400);
  }

  // 1. PING
  if (interaction.type === INTERACTION_TYPE.PING) {
    return json_response({type: RESPONSE_TYPE.PONG});
  }

  // 2. Autocomplete
  if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE) {
    let data = interaction.data || {};
    if (data.name === "timetrial") {
      return handleTimeTrialAutocomplete(data);
    }
    return json_response({
      type: RESPONSE_TYPE.APPLICATION_COMMAND_AUTOCOMPLETE_RESULT,
      data: {choices: []},
    });
  }

  // 3. Slash commands
  if (interaction.type === INTERACTION_TYPE.APPLICATION_COMMAND) {
    let data = interaction.data || {};
    let handler = Object.hasOwn(COMMAND_HANDLERS, data.name) ? COMMAND_HANDLERS[data.name] : null;
    if (!handler) {
      return ephemeral_reply("Unknown command.");
    }
    if (!env.TIME_TRIALS_DB) {
      return ephemeral_reply("Time Trials database is not configured yet.");
    }

    let user = get_interaction_user(interaction);
    let scope = get_interaction_scope(interaction);
    if (!user || !scope) {
      return ephemeral_reply("Could not determine Discord user or channel context.");
    }

    let now = now_ms;
    await upsert_user(env.TIME_TRIALS_DB, user, now);
    await ensure_scope_member(env.TIME_TRIALS_DB, {
      scope_type: scope.scope_type,
      scope_id: scope.scope_id,
      user_id: user.user_id,
      guild_nick: user.guild_nick,
      guild_avatar: user.guild_avatar,
      update_guild_profile: scope.scope_type === "guild",
    }, now);

    return handler({
      request,
      env,
      ctx,
      interaction,
      data,
      user,
      scope,
      now,
      podium_wait_ms,
      verify_wait_ms,
      fetch_impl,
    });
  }

  // 4. Button / message component clicks
  if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
    let custom_id = String((interaction.data && interaction.data.custom_id) || "");
    let now = now_ms;

    let ach_action = parse_achievements_custom_id(custom_id);
    if (ach_action) {
      return handleAchievementComponent({env, interaction, ach_action, now});
    }

    let dlb_action = parse_daily_leaderboard_custom_id(custom_id);
    if (dlb_action) {
      return handleLeaderboardComponent({
        env,
        ctx,
        interaction,
        dlb_action,
        now,
        verify_wait_ms,
        fetch_impl,
      });
    }

    if (custom_id.startsWith("tt:daily_results:")) {
      let day_key = custom_id.slice("tt:daily_results:".length).trim();
      return handleDailyResultsComponent({
        request,
        env,
        ctx,
        interaction,
        day_key,
        now,
        podium_wait_ms,
        verify_wait_ms,
        fetch_impl,
      });
    }

    return handleChallengeLaunchComponent({
      env,
      ctx,
      interaction,
      custom_id,
      now,
      verify_wait_ms,
      fetch_impl,
    });
  }

  return json_response({error: "Unsupported interaction type."}, 400);
}
