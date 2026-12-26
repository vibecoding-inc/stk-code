// Discord embed and interactive button builders for `/leaderboard` and monthly recaps.

import { format_kart_name } from "../../lib/tracks.mjs";
import { DAILY_TIMEZONE } from "./schedule.mjs";
import {
  DAILY_EPOCH_MONTH,
  VALID_LEADERBOARD_VIEWS,
  format_gap_seconds,
  format_period_label,
  format_short_day_label,
  format_short_month_label,
  is_valid_month_key,
  normalize_leaderboard_view,
  shift_month_key,
  sort_leaderboard_entries,
} from "./leaderboard-stats.mjs";

const MEDALS = ["🥇", "🥈", "🥉"];
const DAILY_EMBED_COLOR = 0xf59e0b;
const MAX_DISPLAY_ENTRIES = 10;

function plural(n, singular, plural_form = `${singular}s`) {
  return n === 1 ? singular : plural_form;
}

function truncate_text(str, max_len) {
  let s = String(str || "");
  if (s.length <= max_len) return s;
  return `${s.slice(0, Math.max(1, max_len - 1))}…`;
}

function format_podium_value(entry, view, {is_completed_period, total_streak_days}) {
  if (view === "wins") {
    let headline = `**${entry.wins} ${plural(entry.wins, "win")}**`;
    let detail =
      entry.contested_days > 0
        ? `${entry.podiums} ${plural(entry.podiums, "podium")}, avg #${entry.avg_rank.toFixed(1)} (+${format_gap_seconds(entry.avg_gap_ms)})`
        : `${entry.podiums} ${plural(entry.podiums, "podium")}, solo only`;
    return `${headline}\n${detail}`;
  }
  if (view === "streak") {
    if (is_completed_period) {
      return `**${entry.best_streak} day best**\n${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")} played`;
    }
    let headline =
      entry.current_streak > 0
        ? `**${entry.current_streak} day streak**`
        : "**0 active**";
    return `${headline}\nBest ${entry.best_streak}, ${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")}`;
  }
  return `**${entry.points} ${plural(entry.points, "pt")}**\n${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")}`;
}

function format_standing_line(entry, rank, view, {is_completed_period, total_streak_days}) {
  let name = truncate_text(entry.display_name, 32);
  if (view === "wins") {
    let detail =
      entry.contested_days > 0
        ? `${entry.podiums} ${plural(entry.podiums, "podium")}, avg #${entry.avg_rank.toFixed(1)}, +${format_gap_seconds(entry.avg_gap_ms)}`
        : `${entry.podiums} ${plural(entry.podiums, "podium")}, solo only`;
    return `\`#${rank}\` **${name}** \`${entry.wins} ${plural(entry.wins, "win")}\` (${detail})`;
  }
  if (view === "streak") {
    if (is_completed_period) {
      return `\`#${rank}\` **${name}** \`${entry.best_streak} day best\` (${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")})`;
    }
    let primary =
      entry.current_streak > 0 ? `${entry.current_streak} day streak` : "0 active";
    return `\`#${rank}\` **${name}** \`${primary}\` (best ${entry.best_streak}, ${entry.days_played}/${total_streak_days} ${plural(total_streak_days, "day")})`;
  }
  return `\`#${rank}\` **${name}** \`${entry.points} ${plural(entry.points, "pt")}\` (${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")})`;
}

/**
 * Builds the Option A Discord embed for the Daily Leaderboard.
 * Uses native embed `author`, `title`, Top 3 inline podium fields, a `#4-#10`
 * Standings field, and inline highlight fields with zero em dashes.
 */
export function build_daily_leaderboard_embed(
  stats,
  {view = "pts", is_final_recap = false} = {}
) {
  let active_view = normalize_leaderboard_view(view);
  let period_label = format_period_label(stats.period);

  let author_parts = [is_final_recap ? `${period_label} (Final Results)` : period_label];
  if (active_view === "wins") author_parts.push("Wins & Pace");
  else if (active_view === "streak") author_parts.push("Streaks");

  let source_entries = active_view === "streak" ? stats.entries : stats.completed_entries;
  let ranked = sort_leaderboard_entries(source_entries, active_view, {
    is_completed_period: stats.is_completed_period,
  });

  let embed = {
    author: {name: author_parts.join(" • ")},
    title: "Daily Leaderboard",
    color: DAILY_EMBED_COLOR,
    timestamp: new Date().toISOString(),
  };

  if (ranked.length === 0) {
    if (stats.today_run_count > 0 && active_view !== "streak") {
      embed.description =
        `No completed Daily challenges in ${period_label} yet. Today's Daily counts after 00:00 ${DAILY_TIMEZONE}.`;
    }
    else if (stats.period === "all") {
      embed.description =
        "No completed Daily challenges recorded here yet. Run `/daily` to race today's track.";
    }
    else {
      embed.description =
        `No completed Daily challenges recorded in ${period_label} yet. Run \`/daily\` to race today's track.`;
    }
    embed.footer = {
      text: `Scoring: 10/6/4/3/2/1 (solo: 1 pt) • Resets at 00:00 ${DAILY_TIMEZONE}`,
    };
    return embed;
  }

  let fields = [];
  let top = ranked.slice(0, MAX_DISPLAY_ENTRIES);
  let podium = top.slice(0, 3);
  let rest = top.slice(3);

  for (let i = 0; i < podium.length; i++) {
    let entry = podium[i];
    fields.push({
      name: `${MEDALS[i]} ${truncate_text(entry.display_name, 40)}`,
      value: format_podium_value(entry, active_view, {
        is_completed_period: stats.is_completed_period,
        total_streak_days: stats.total_streak_days,
      }),
      inline: true,
    });
  }

  if (rest.length > 0) {
    let lines = rest.map((entry, idx) =>
      format_standing_line(entry, idx + 4, active_view, {
        is_completed_period: stats.is_completed_period,
        total_streak_days: stats.total_streak_days,
      })
    );
    fields.push({
      name: "Standings",
      value: lines.join("\n"),
      inline: false,
    });
  }

  if (stats.longest_streak) {
    fields.push({
      name: "Longest Streak",
      value: `${truncate_text(stats.longest_streak.display_name, 40)} (${stats.longest_streak.best_streak} days)`,
      inline: true,
    });
  }

  if (stats.closest_finish) {
    let cf = stats.closest_finish;
    let day_str = format_short_day_label(cf.day_key, stats.period === "all");
    fields.push({
      name: "Closest Finish",
      value: `${truncate_text(cf.winner_name, 28)} over ${truncate_text(cf.runner_up_name, 28)} (${format_gap_seconds(cf.gap_ms, {precise: true})}, ${day_str})`,
      inline: true,
    });
  }

  embed.fields = fields;

  if (active_view === "wins") {
    embed.footer = {
      text: `${stats.completed_days} completed ${plural(stats.completed_days, "day")} • ${stats.total_players} ${plural(stats.total_players, "racer")} • Avg rank & gap count contested days only`,
    };
  }
  else if (active_view === "streak") {
    embed.footer = {
      text: `${stats.total_streak_players} ${plural(stats.total_streak_players, "racer")} • ${stats.total_runs_including_today} ${plural(stats.total_runs_including_today, "run")} • Resets at 00:00 ${DAILY_TIMEZONE}`,
    };
  }
  else {
    embed.footer = {
      text: `${stats.completed_days} completed ${plural(stats.completed_days, "day")} • ${stats.total_players} ${plural(stats.total_players, "racer")} • ${stats.total_runs} ${plural(stats.total_runs, "run")} • Scoring: 10/6/4/3/2/1 (solo: 1 pt)`,
    };
  }

  return embed;
}

/**
 * Builds the ephemeral "My Stats" embed for a single user in `period`.
 */
export function build_daily_personal_stats_embed(stats, user_id, fallback_name = "Player") {
  let period_label = format_period_label(stats.period);
  let entry = stats.entries.find((e) => e.user_id === String(user_id)) || null;
  let display_name = entry ? entry.display_name : fallback_name;

  let embed = {
    author: {name: period_label},
    title: `Daily Stats: ${truncate_text(display_name, 64)}`,
    color: DAILY_EMBED_COLOR,
    timestamp: new Date().toISOString(),
  };

  if (!entry) {
    embed.description =
      stats.period === "all"
        ? "You haven't recorded any Daily challenge runs here yet. Run `/daily` to get on the board."
        : `You haven't recorded any Daily challenge runs in ${period_label} yet. Run \`/daily\` to get on the board.`;
    return embed;
  }

  let completed_rank =
    entry.completed_days > 0
      ? `#${stats.completed_entries.findIndex((e) => e.user_id === entry.user_id) + 1} of ${stats.total_players}`
      : "Pending midnight";

  let pct =
    stats.total_streak_days > 0
      ? Math.round((entry.days_played / stats.total_streak_days) * 100)
      : 0;
  let avg_finish_val = entry.avg_rank !== null ? `#${entry.avg_rank.toFixed(1)}` : "N/A";
  let avg_gap_val =
    entry.avg_gap_ms !== null ? `+${format_gap_seconds(entry.avg_gap_ms)}` : "N/A";
  let kart_val = entry.favorite_kart
    ? `${format_kart_name(entry.favorite_kart.kart)} (${entry.favorite_kart.count} ${plural(entry.favorite_kart.count, "run")})`
    : "N/A";

  let fields = [
    {name: "Rank", value: completed_rank, inline: true},
    {name: "Points", value: `${entry.points} ${plural(entry.points, "pt")}`, inline: true},
    {
      name: "Record",
      value: `${entry.wins} ${plural(entry.wins, "win")}, ${entry.podiums} ${plural(entry.podiums, "podium")}`,
      inline: true,
    },
    {
      name: "Days Played",
      value: `${entry.days_played} / ${stats.total_streak_days} (${pct}%)`,
      inline: true,
    },
  ];

  if (!stats.is_completed_period) {
    fields.push(
      {
        name: "Current Streak",
        value: `${entry.current_streak} ${plural(entry.current_streak, "day")}`,
        inline: true,
      },
      {
        name: "Best Streak",
        value: `${entry.best_streak} ${plural(entry.best_streak, "day")}`,
        inline: true,
      },
      {name: "Avg Finish", value: avg_finish_val, inline: true},
      {name: "Avg Gap to #1", value: avg_gap_val, inline: true},
      {name: "Most-Used Kart", value: kart_val, inline: true}
    );
  }
  else {
    fields.push(
      {
        name: "Best Streak",
        value: `${entry.best_streak} ${plural(entry.best_streak, "day")}`,
        inline: true,
      },
      {name: "Most-Used Kart", value: kart_val, inline: true},
      {name: "Avg Finish", value: avg_finish_val, inline: true},
      {name: "Avg Gap to #1", value: avg_gap_val, inline: true}
    );
  }

  if (entry.closest_rival) {
    let r = entry.closest_rival;
    fields.push({
      name: "Closest Rival",
      value: `${truncate_text(r.display_name, 48)} (${r.wins}-${r.losses} across ${r.shared_days} shared ${plural(r.shared_days, "daily", "dailies")})`,
      inline: false,
    });
  }

  embed.fields = fields;
  embed.footer = {
    text: `Scoring: 10/6/4/3/2/1 (solo: 1 pt) • Resets at 00:00 ${DAILY_TIMEZONE}`,
  };
  return embed;
}

/**
 * Builds text-only Discord Action Row components for `/leaderboard` and monthly recaps.
 * Every button has a distinct, stateless `custom_id` so interactive switching works indefinitely.
 */
export function build_daily_leaderboard_components({
  period,
  view = "pts",
  current_month,
  recap_only = false,
}) {
  let active_view = normalize_leaderboard_view(view);
  let is_all = period === "all";

  let view_prefix = recap_only ? "tt:dlb:recap" : "tt:dlb:view";
  let view_row = {
    type: 1, // Action Row
    components: [
      {
        type: 2,
        style: active_view === "pts" ? 1 : 2,
        label: "Points",
        custom_id: `${view_prefix}:pts:${period}`,
      },
      {
        type: 2,
        style: active_view === "wins" ? 1 : 2,
        label: "Wins",
        custom_id: `${view_prefix}:wins:${period}`,
      },
      {
        type: 2,
        style: active_view === "streak" ? 1 : 2,
        label: "Streaks",
        custom_id: `${view_prefix}:streak:${period}`,
      },
      {
        type: 2,
        style: 2,
        label: "My Stats",
        custom_id: `tt:dlb_me:${period}`,
      },
    ],
  };

  if (recap_only) {
    return [view_row];
  }

  let display_month = is_all ? current_month : period;
  let prev_month = shift_month_key(display_month, -1);
  let next_month = shift_month_key(display_month, 1);

  let period_row = {
    type: 1, // Action Row
    components: [
      {
        type: 2,
        style: 2,
        label: "Prev",
        custom_id: `tt:dlb:prev:${active_view}:${prev_month}`,
        disabled: is_all || display_month <= DAILY_EPOCH_MONTH,
      },
      {
        type: 2,
        style: is_all ? 2 : 1,
        label: format_short_month_label(display_month),
        custom_id: `tt:dlb:month:${active_view}:${display_month}`,
      },
      {
        type: 2,
        style: 2,
        label: "Next",
        custom_id: `tt:dlb:next:${active_view}:${next_month}`,
        disabled: is_all || display_month >= current_month,
      },
      {
        type: 2,
        style: is_all ? 1 : 2,
        label: "All-Time",
        custom_id: `tt:dlb:all:${active_view}:all`,
      },
    ],
  };

  return [period_row, view_row];
}

/**
 * Parses a Daily Leaderboard button `custom_id` into a structured action descriptor.
 * Returns null if the `custom_id` is not a Daily Leaderboard action.
 */
export function parse_daily_leaderboard_custom_id(custom_id) {
  let raw = String(custom_id || "");
  if (raw.startsWith("tt:dlb_me:")) {
    let period = raw.slice("tt:dlb_me:".length).trim();
    if (period !== "all" && !is_valid_month_key(period)) return null;
    return {action: "my_stats", period};
  }
  if (raw.startsWith("tt:dlb:")) {
    let parts = raw.split(":");
    // tt:dlb:<slot>:<view>:<period>
    if (parts.length !== 5) return null;
    let slot = parts[2];
    let view = parts[3];
    let period = parts[4];
    if (!VALID_LEADERBOARD_VIEWS.has(view)) return null;
    if (period !== "all" && !is_valid_month_key(period)) return null;
    let valid_slots = new Set(["prev", "month", "next", "all", "view", "recap"]);
    if (!valid_slots.has(slot)) return null;
    return {
      action: "update",
      view,
      period,
      recap_only: slot === "recap",
    };
  }
  return null;
}
