// Discord embed and interactive button builders for `/achievements`.
//
// Default `/achievements` responses are ephemeral (private to the caller) with
// category tabs and a "Share in Chat" button that posts a read-only public embed.

import {
  ACHIEVEMENT_VIEWS,
  OFFICIAL_KART_COUNT,
  OFFICIAL_TRACK_COUNT,
} from "./achievements.mjs";
import {
  KART_NAMES,
  STANDARD_TRACKS,
  format_kart_name,
} from "./tracks.mjs";

const SORTED_OFFICIAL_TRACKS = [...STANDARD_TRACKS].sort((a, b) =>
  a.name.localeCompare(b.name)
);

const SORTED_OFFICIAL_KARTS = Object.keys(KART_NAMES).sort((a, b) =>
  format_kart_name(a).localeCompare(format_kart_name(b))
);

const EMBED_COLOR_DEFAULT = 0x3b82f6; // Royal blue
const EMBED_COLOR_GOLD = 0xf59e0b; // Gold accent when >= 50% complete or shared
const EMBED_COLOR_SECRET = 0x8b5cf6; // Purple for Secret tab

const CATEGORY_META = {
  overview: {label: "Overview", title: "Achievements Overview"},
  driving: {label: "Driving", title: "Distance & Skill"},
  explorer: {label: "Explorer", title: "Tracks & Karts"},
  timetrials: {label: "TT & Daily", title: "Time Trials & Daily"},
  multiplayer: {label: "Multiplayer", title: "Multiplayer & Combat"},
  secret: {label: "Secret", title: "Secret Badges"},
};

const VALID_VIEW_SET = new Set(ACHIEVEMENT_VIEWS);

export function normalize_achievements_view(raw) {
  let v = String(raw || "").trim().toLowerCase();
  if (VALID_VIEW_SET.has(v)) return v;
  return "overview";
}

function render_progress_bar(current, target, width = 10) {
  let safe_target = Math.max(1, Number(target) || 1);
  let ratio = Math.max(0, Math.min(1, (Number(current) || 0) / safe_target));
  let filled = Math.round(ratio * width);
  return `${"▓".repeat(filled)}${"░".repeat(width - filled)}`;
}

function format_number(n) {
  let num = Number(n) || 0;
  return num.toLocaleString("en-US");
}

export function format_distance_km(meters) {
  let km = (Number(meters) || 0) / 1000;
  if (km < 100) return `${km.toFixed(1)} km`;
  return `${Math.round(km).toLocaleString("en-US")} km`;
}

function format_stat_amount(value, item) {
  let num = Number(value) || 0;
  let div = Number(item.unit_divisor) || 1;
  if (div === 1000 && item.unit === "km") {
    return format_distance_km(num);
  }
  let scaled = div > 1 ? num / div : num;
  let text = Number.isInteger(scaled) ? format_number(scaled) : scaled.toFixed(1);
  return item.unit ? `${text} ${item.unit}` : text;
}

function get_tier_medal(item) {
  if (!item.unlocked) {
    return item.secret ? "🔒" : "⬜";
  }
  if (item.secret) return "🔮";
  if (!Array.isArray(item.tiers) || item.tiers.length <= 1) return "🏆";
  let count = item.tiers.length;
  if (count === 4) {
    return ["🥉", "🥈", "🥇", "💎"][Math.min(item.tier, 4) - 1];
  }
  if (count === 3) {
    return ["🥉", "🥈", "🥇"][Math.min(item.tier, 3) - 1];
  }
  if (count === 2) {
    return ["🥈", "🥇"][Math.min(item.tier, 2) - 1];
  }
  return "🏆";
}

function get_tier_name(item) {
  if (!item.unlocked || !Array.isArray(item.tiers) || item.tiers.length <= 1) return null;
  let count = item.tiers.length;
  if (count === 4) return ["Bronze", "Silver", "Gold", "Platinum"][Math.min(item.tier, 4) - 1];
  if (count === 3) return ["Bronze", "Silver", "Gold"][Math.min(item.tier, 3) - 1];
  if (count === 2) return ["Silver", "Gold"][Math.min(item.tier, 2) - 1];
  return `Tier ${item.tier}`;
}

function format_explorer_hint(item, snapshot) {
  let stats = snapshot && snapshot.stats ? snapshot.stats : null;
  if (!stats) return "";

  if (item.id === "world_tour") {
    let completed = new Set(Array.isArray(stats.tracks_finished) ? stats.tracks_finished : []);
    let missing = SORTED_OFFICIAL_TRACKS.filter((t) => !completed.has(t.id));
    if (missing.length === 0) return "";
    if (missing.length === 1) {
      return `\n*Hint: Only **${missing[0].name}** left!*`;
    }
    return `\n*Hint: Try **${missing[0].name}** next (${missing.length} left)*`;
  }

  if (item.id === "mirror_master") {
    let completed = new Set(Array.isArray(stats.tracks_reverse) ? stats.tracks_reverse : []);
    let missing = SORTED_OFFICIAL_TRACKS.filter((t) => !completed.has(t.id));
    if (missing.length === 0) return "";
    if (missing.length === 1) {
      return `\n*Hint: Only **${missing[0].name}** in Reverse left!*`;
    }
    return `\n*Hint: Try **${missing[0].name}** in Reverse (${missing.length} left)*`;
  }

  if (item.id === "garage_collector") {
    let used = new Set(Array.isArray(stats.karts_used) ? stats.karts_used : []);
    let missing = SORTED_OFFICIAL_KARTS.filter((k) => !used.has(k));
    if (missing.length === 0) return "";
    let name = format_kart_name(missing[0]);
    if (missing.length === 1) {
      return `\n*Hint: Only **${name}** left!*`;
    }
    return `\n*Hint: Try **${name}** next (${missing.length} left)*`;
  }

  if (item.id === "signature_ride") {
    if (!snapshot.favorite_kart) {
      return "\n*Most used kart: None yet*";
    }
    let count = Number(snapshot.favorite_kart_count || 0);
    let unit = count === 1 ? "race" : "races";
    return `\n*Most used kart: **${format_kart_name(snapshot.favorite_kart)}** (${format_number(count)} ${unit})*`;
  }

  return "";
}

function format_achievement_line(item, snapshot) {
  let icon = get_tier_medal(item);

  if (item.secret && !item.unlocked) {
    return `${icon} **???**\n*Hidden achievement*`;
  }

  let header = `${icon} **${item.name}**`;
  let tier_name = get_tier_name(item);
  if (tier_name) {
    header += ` (${tier_name} ${item.tier}/${item.max_tier})`;
  }
  else if (item.unlocked) {
    header += " (Unlocked)";
  }

  let progress_line = "";
  if (Array.isArray(item.tiers) && item.tiers.length > 0 && item.next_target !== null) {
    let maxed = item.tier >= item.max_tier;
    if (maxed) {
      progress_line = `\n\`${"▓".repeat(10)}\` Maxed (${format_stat_amount(item.current_value, item)})`;
    }
    else {
      let bar = render_progress_bar(item.current_value, item.next_target, 10);
      progress_line = `\n\`${bar}\` ${format_stat_amount(item.current_value, item)} / ${format_stat_amount(item.next_target, item)}`;
    }
  }

  let hint_line = format_explorer_hint(item, snapshot);

  return `${header}\n${item.description}${progress_line}${hint_line}`;
}

export function build_achievements_embed(
  snapshot,
  {view = "overview", display_name = "Player", is_shared = false} = {}
) {
  let active_view = normalize_achievements_view(view);
  let safe_name = String(display_name || "Player").slice(0, 64);
  let pct = snapshot.total_achievements > 0
    ? Math.round((snapshot.unlocked_count / snapshot.total_achievements) * 100)
    : 0;

  let color = active_view === "secret"
    ? EMBED_COLOR_SECRET
    : (is_shared || pct >= 50 ? EMBED_COLOR_GOLD : EMBED_COLOR_DEFAULT);

  let footer_text = is_shared
    ? `Shared by ${safe_name} • Run /achievements to view yours privately`
    : "Private view • Only you can see this until you click Share in Chat";

  if (active_view === "overview") {
    let stats = snapshot.stats;
    let bar = render_progress_bar(snapshot.unlocked_count, snapshot.total_achievements, 14);
    let fav_kart_str = snapshot.favorite_kart
      ? `${format_kart_name(snapshot.favorite_kart)} (${format_number(snapshot.favorite_kart_count)})`
      : "None yet";

    let career_lines = [
      `Races Finished: **${format_number(stats.races_finished)}**`,
      `Distance Driven: **${format_distance_km(stats.distance_m)}**`,
      `Daily Days / Best Streak: **${format_number(stats.daily_days_played)}** / **${format_number(stats.daily_best_streak)}d**`,
      `Daily Wins (3+ players): **${format_number(stats.daily_contested_wins)}**`,
      `Human MP Wins / Races: **${format_number(stats.mp_human_wins)}** / **${format_number(stats.mp_human_races)}**`,
      `Tracks / Karts: **${stats.tracks_finished.length}/${OFFICIAL_TRACK_COUNT}** / **${stats.karts_used.length}/${OFFICIAL_KART_COUNT}**`,
      `Favorite Kart: **${fav_kart_str}**`,
    ];

    let cat_keys = ["driving", "explorer", "timetrials", "multiplayer", "secret"];
    let breakdown_lines = cat_keys.map((cat) => {
      let group = snapshot.items.filter((i) => i.category === cat);
      let done = group.filter((i) => i.unlocked).length;
      return `${CATEGORY_META[cat].title}: **${done}/${group.length}**`;
    });

    let recent_value;
    if (snapshot.recent_unlocks && snapshot.recent_unlocks.length > 0) {
      recent_value = snapshot.recent_unlocks
        .map((item) => {
          let icon = get_tier_medal(item);
          let tier_name = get_tier_name(item);
          let suffix = tier_name ? ` (${tier_name})` : "";
          let ts_sec = Math.floor(item.unlocked_at / 1000);
          return `${icon} **${item.name}**${suffix} • <t:${ts_sec}:R>`;
        })
        .join("\n");
    }
    else {
      recent_value = "No achievements unlocked yet. Finish races, Time Trials, Daily Challenges, or multiplayer matches to start unlocking them!";
    }

    return {
      title: `🏆 ${safe_name}'s Achievements`,
      color,
      description: `\`${bar}\` **${snapshot.unlocked_count} / ${snapshot.total_achievements}** unlocked (${pct}%) • **${snapshot.unlocked_tiers} / ${snapshot.total_tiers}** tiers`,
      fields: [
        {
          name: "Career Stats",
          value: career_lines.join("\n"),
          inline: true,
        },
        {
          name: "Categories",
          value: breakdown_lines.join("\n"),
          inline: true,
        },
        {
          name: "Recent Unlocks",
          value: recent_value,
          inline: false,
        },
      ],
      footer: {text: footer_text},
    };
  }

  let cat_items = snapshot.items.filter((i) => i.category === active_view);
  let cat_unlocked = cat_items.filter((i) => i.unlocked).length;
  let meta = CATEGORY_META[active_view] || CATEGORY_META.overview;
  let description = cat_items.map((item) => format_achievement_line(item, snapshot)).join("\n\n");

  return {
    title: `🏆 ${safe_name}'s Achievements — ${meta.title} (${cat_unlocked}/${cat_items.length})`,
    color,
    description,
    footer: {text: footer_text},
  };
}

export function build_achievements_components({view = "overview", user_id}) {
  let active_view = normalize_achievements_view(view);
  let uid = String(user_id || "");

  let tab_button = (id) => ({
    type: 2, // BUTTON
    style: active_view === id ? 1 : 2, // PRIMARY when active, SECONDARY otherwise
    label: CATEGORY_META[id].label,
    custom_id: `ach:tab:${id}:${uid}`,
  });

  return [
    {
      type: 1, // ACTION_ROW
      components: [
        tab_button("overview"),
        tab_button("driving"),
        tab_button("explorer"),
        tab_button("timetrials"),
        tab_button("multiplayer"),
      ],
    },
    {
      type: 1, // ACTION_ROW
      components: [
        tab_button("secret"),
        {
          type: 2, // BUTTON
          style: 3, // SUCCESS
          label: "Share in Chat",
          custom_id: `ach:share:${active_view}:${uid}`,
        },
      ],
    },
  ];
}

export function parse_achievements_custom_id(custom_id) {
  if (typeof custom_id !== "string" || !custom_id.startsWith("ach:")) return null;
  let parts = custom_id.split(":");
  if (parts.length !== 4) return null;
  let [, action, raw_view, user_id] = parts;
  if (action !== "tab" && action !== "share") return null;
  if (!VALID_VIEW_SET.has(raw_view)) return null;
  if (!/^\d+$/.test(user_id)) return null;
  return {action, view: raw_view, user_id};
}
