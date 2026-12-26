// Discord embed and button component builders for Time Trial & Daily challenge messages.

import {
  format_kart_name,
  format_time_ms,
  get_difficulty_name,
  get_track,
} from "../../lib/tracks.mjs";
import {
  format_kart_rule_label,
  get_daily_number,
  get_daily_window_ms,
  is_daily_challenge,
  shift_day_key,
} from "../daily/schedule.mjs";

export const MAX_GHOSTS_RETURNED = 20;
const EMBED_TOP_N = 10;
const MEDALS = ["🥇", "🥈", "🥉"];

/**
 * Builds the Discord embed for a Time Trial or Daily Time Trial challenge message.
 */
export function build_challenge_embed(challenge, {entries, total_players}, options = {}) {
  let track_info = get_track(challenge.track);
  let track_name = track_info ? track_info.name : challenge.track;
  let diff_name = get_difficulty_name(challenge.difficulty);
  let dir_label = challenge.reverse ? "Reverse" : "Normal";
  let is_daily = is_daily_challenge(challenge);
  let is_final = Boolean(options && options.is_final);

  let top = entries.slice(0, EMBED_TOP_N);
  let description;
  if (top.length === 0) {
    if (is_daily && is_final) {
      description = "No times were recorded for this Daily Time Trial.";
    }
    else if (is_daily) {
      description = "No times recorded yet! Click **Play Daily** below to set today's first record.";
    }
    else {
      description = "No times recorded yet! Click **Play Time Trial** below to set the first record.";
    }
  }
  else {
    let lines = top.map((e) => {
      let prefix = e.rank <= 3 ? MEDALS[e.rank - 1] : `\`#${e.rank}\``;
      return `${prefix} **${e.display_name}** — \`${format_time_ms(e.time_ms)}\` (${format_kart_name(e.kart)})`;
    });
    description = lines.join("\n");
  }

  let embed;
  if (is_daily) {
    let daily_number = get_daily_number(challenge.day_key);
    let kart_label = format_kart_rule_label(
      challenge.kart_rule_type || "any",
      challenge.kart_rule_value || null
    );
    let {expires_at_ms} = get_daily_window_ms(challenge.day_key);
    let fields = [
      {name: "Laps", value: String(challenge.laps), inline: true},
      {name: "Difficulty", value: diff_name, inline: true},
      {name: "Direction", value: dir_label, inline: true},
      {name: "Kart", value: kart_label, inline: true},
      is_final
        ? {name: "Date", value: challenge.day_key, inline: true}
        : {name: "Ends", value: `<t:${Math.floor(expires_at_ms / 1000)}:R>`, inline: true},
    ];
    embed = {
      title: is_final
        ? `🏆 Daily #${daily_number} — ${track_name} (Final Results)`
        : `🏁 Daily #${daily_number} — ${track_name}`,
      color: 0xf59e0b,
      description,
      fields,
      footer: {
        text: `${total_players} ${total_players === 1 ? "racer" : "racers"} • Daily #${daily_number} (${challenge.day_key})`,
      },
      timestamp: new Date().toISOString(),
    };
  }
  else {
    embed = {
      title: `🏁 Time Trial — ${track_name}`,
      color: 0x3b82f6,
      description,
      fields: [
        {name: "Laps", value: String(challenge.laps), inline: true},
        {name: "Difficulty", value: diff_name, inline: true},
        {name: "Direction", value: dir_label, inline: true},
      ],
      footer: {
        text: `${total_players} ${total_players === 1 ? "racer" : "racers"} • Race against up to ${MAX_GHOSTS_RETURNED} ghosts`,
      },
      timestamp: new Date().toISOString(),
    };
  }

  if (options && options.podium_image_url) {
    embed.image = {url: options.podium_image_url};
  }

  return embed;
}

export function build_challenge_components(challenge_id, options = {}) {
  let has_runs = Boolean(options && options.has_runs);

  if (options && options.is_daily) {
    if (options.read_only) {
      if (!has_runs || !options.day_key) return [];
      return [
        {
          type: 1, // Action Row
          components: [
            {
              type: 2, // Button
              style: 2, // Secondary (Grey)
              label: "Watch Winning Run",
              emoji: {name: "▶️"},
              custom_id: `tt:watch_daily:${options.day_key}`,
            },
          ],
        },
      ];
    }
    let buttons = [
      {
        type: 2, // Button
        style: 1, // Primary (Blurple)
        label: options.disabled ? "Daily Ended" : "Play Daily",
        emoji: {name: "🏁"},
        custom_id: `tt:play:${challenge_id}`,
        disabled: Boolean(options.disabled),
      },
    ];
    if (has_runs) {
      buttons.push({
        type: 2, // Button
        style: 2, // Secondary (Grey)
        label: options.disabled ? "Watch Winning Run" : "Watch Best Run",
        emoji: {name: "▶️"},
        custom_id: options.disabled && options.day_key
          ? `tt:watch_daily:${options.day_key}`
          : `tt:watch:${challenge_id}`,
      });
    }
    if (options.day_key) {
      let prev_day = shift_day_key(options.day_key, -1);
      buttons.push({
        type: 2, // Button
        style: 2, // Secondary (Grey)
        label: "Yesterday's Results",
        emoji: {name: "📊"},
        custom_id: `tt:daily_results:${prev_day}`,
      });
    }
    return [
      {
        type: 1, // Action Row
        components: buttons,
      },
    ];
  }

  let buttons = [
    {
      type: 2, // Button
      style: 1, // Primary (Blurple)
      label: "Play Time Trial",
      emoji: {name: "🏁"},
      custom_id: `tt:play:${challenge_id}`,
    },
  ];
  if (has_runs) {
    buttons.push({
      type: 2, // Button
      style: 2, // Secondary (Grey)
      label: "Watch Best Run",
      emoji: {name: "▶️"},
      custom_id: `tt:watch:${challenge_id}`,
    });
  }
  return [
    {
      type: 1, // Action Row
      components: buttons,
    },
  ];
}
