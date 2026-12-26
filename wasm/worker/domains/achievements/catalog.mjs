// Achievement catalog definitions and scoring thresholds.

import { STANDARD_TRACKS, KART_NAMES } from "../../lib/tracks.mjs";

export const OFFICIAL_TRACK_COUNT = STANDARD_TRACKS.length; // 21
export const OFFICIAL_KART_COUNT = Object.keys(KART_NAMES).length; // 18
export const DAILY_CHAMPION_MIN_PLAYERS = 3;
export const PHOTO_FINISH_MAX_MARGIN_MS = 150;
export const METRONOME_MAX_LAP_DIFF_MS = 250;
export const ONE_MORE_TRY_DAILY_PB_TARGET = 5;

export const ACHIEVEMENT_VIEWS = [
  "overview",
  "driving",
  "explorer",
  "timetrials",
  "multiplayer",
  "secret",
];

export const ACHIEVEMENTS = [
  // --- Driving: Distance, Endurance & Skill (8) ---
  {
    id: "odometer",
    category: "driving",
    name: "Odometer",
    description: "Drive cumulative distance across finished races.",
    stat: "distance_m",
    unit: "km",
    unit_divisor: 1000,
    tiers: [25_000, 100_000, 500_000, 2_500_000],
    tier_labels: ["25 km", "100 km", "500 km", "2,500 km"],
  },
  {
    id: "checkered_flag",
    category: "driving",
    name: "Checkered Flag",
    description: "Finish races across any mode.",
    stat: "races_finished",
    unit: "races",
    tiers: [10, 50, 250, 1000],
  },
  {
    id: "endurance_run",
    category: "driving",
    name: "Endurance Run",
    description: "Finish a single race with at least 10 laps (or 3x the track's default laps).",
    one_shot: true,
  },
  {
    id: "red_spark_specialist",
    category: "driving",
    name: "Red-Spark Specialist",
    description: "Trigger max-charge red drift boosts.",
    stat: "red_skids_total",
    unit: "boosts",
    tiers: [50, 250, 1000],
  },
  {
    id: "nitro_burner",
    category: "driving",
    name: "Nitro Burner",
    description: "Burn cumulative nitro energy while racing.",
    stat: "nitro_used",
    unit: "nitro",
    tiers: [500, 2500, 10000],
  },
  {
    id: "metronome",
    category: "driving",
    name: "Metronome",
    description: "In a 3+ lap race, clock two consecutive laps within 0.25s of each other.",
    one_shot: true,
  },
  {
    id: "photo_finish",
    category: "driving",
    name: "Photo Finish",
    description: "Beat a rival ghost or win a human multiplayer race by less than 0.15s.",
    one_shot: true,
  },
  {
    id: "one_more_try",
    category: "driving",
    name: "One More Try",
    description: "Improve your Personal Best on the same track or Daily 5 times in one day.",
    one_shot: true,
  },

  // --- Explorer: Tracks & Karts (4) ---
  {
    id: "world_tour",
    category: "explorer",
    name: "World Tour",
    description: "Finish races on distinct official tracks.",
    stat: "tracks_finished_count",
    unit: "tracks",
    tiers: [7, 14, OFFICIAL_TRACK_COUNT],
  },
  {
    id: "mirror_master",
    category: "explorer",
    name: "Mirror Master",
    description: "Finish races on distinct official tracks in Reverse.",
    stat: "tracks_reverse_count",
    unit: "tracks",
    tiers: [5, 12, OFFICIAL_TRACK_COUNT],
  },
  {
    id: "garage_collector",
    category: "explorer",
    name: "Garage Collector",
    description: "Finish races using distinct official karts.",
    stat: "karts_used_count",
    unit: "karts",
    tiers: [6, 12, OFFICIAL_KART_COUNT],
  },
  {
    id: "signature_ride",
    category: "explorer",
    name: "Signature Ride",
    description: "Finish races using the same kart.",
    stat: "best_kart_count",
    unit: "races",
    tiers: [25, 100],
  },

  // --- Time Trials & Daily Challenges (5) ---
  {
    id: "daily_habit",
    category: "timetrials",
    name: "Daily Habit",
    description: "Play the Daily Challenge on consecutive days.",
    stat: "daily_best_streak",
    unit: "days",
    tiers: [3, 7, 14, 30],
  },
  {
    id: "daily_regular",
    category: "timetrials",
    name: "Daily Regular",
    description: "Complete distinct Daily Challenges.",
    stat: "daily_days_played",
    unit: "days",
    tiers: [7, 30, 100],
  },
  {
    id: "daily_champion",
    category: "timetrials",
    name: "Daily Champion",
    description: "Finish #1 on a completed Daily Challenge with at least 3 players.",
    stat: "daily_contested_wins",
    unit: "wins",
    tiers: [1, 5, 20],
  },
  {
    id: "dethroner",
    category: "timetrials",
    name: "Dethroner",
    description: "Beat an existing #1 Time Trial or Daily record held by another player.",
    stat: "dethrones_total",
    unit: "records",
    tiers: [1, 10, 30],
  },
  {
    id: "pb_chaser",
    category: "timetrials",
    name: "PB Chaser",
    description: "Improve an already-set Personal Best.",
    stat: "pb_improvements",
    unit: "PBs",
    tiers: [10, 50, 200],
  },

  // --- Multiplayer & Combat (5) ---
  {
    id: "lobby_regular",
    category: "multiplayer",
    name: "Lobby Regular",
    description: "Finish multiplayer races with at least 1 other human player.",
    stat: "mp_human_races",
    unit: "races",
    tiers: [5, 25, 100],
  },
  {
    id: "human_victor",
    category: "multiplayer",
    name: "Human Victor",
    description: "Win multiplayer races against at least 1 other human player.",
    stat: "mp_human_wins",
    unit: "wins",
    tiers: [1, 10, 50],
  },
  {
    id: "hot_streak",
    category: "multiplayer",
    name: "Hot Streak",
    description: "Win 3 human multiplayer races in a row.",
    stat: "mp_best_win_streak",
    unit: "wins",
    tiers: [3],
    one_shot: true,
  },
  {
    id: "last_lap_hero",
    category: "multiplayer",
    name: "Last-Lap Hero",
    description: "Win a human multiplayer race after entering the final lap outside 1st place.",
    one_shot: true,
  },
  {
    id: "sharpshooter",
    category: "multiplayer",
    name: "Sharpshooter",
    description: "Hit opponents with bowling balls, cakes, or the swatter.",
    stat: "item_hits_total",
    unit: "hits",
    tiers: [25, 150, 500],
  },

  // --- Secret Badges (5) ---
  {
    id: "pacifist",
    category: "secret",
    secret: true,
    name: "Pacifist",
    description: "Win a race with powerups enabled (vs humans or 3+ AIs) without using a single powerup.",
    one_shot: true,
  },
  {
    id: "never_give_up",
    category: "secret",
    secret: true,
    name: "Never Give Up",
    description: "Get rescued 5+ times in a single race and still cross the finish line.",
    one_shot: true,
  },
  {
    id: "banana_magnet",
    category: "secret",
    secret: true,
    name: "Banana Magnet",
    description: "Hit 5+ bananas in a single race.",
    one_shot: true,
  },
  {
    id: "night_owl",
    category: "secret",
    secret: true,
    name: "Night Owl",
    description: "Finish a race between 02:00 and 05:00 (Europe/Vienna).",
    one_shot: true,
  },
  {
    id: "arch_enemy",
    category: "secret",
    secret: true,
    name: "Arch Enemy",
    description: "Hit the same opponent 5+ times in a single multiplayer race.",
    one_shot: true,
  },
];

export const ACHIEVEMENT_BY_ID = new Map(ACHIEVEMENTS.map((a) => [a.id, a]));
