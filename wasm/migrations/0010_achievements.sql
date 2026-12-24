-- Custom cross-device achievements and lifetime player stats (Cloudflare D1 / SQLite)
--
-- Replaces SuperTuxKart's legacy local players.xml achievements with persistent,
-- Discord-user-keyed stats and achievements stored in D1.
--
-- Apply locally:  npx wrangler d1 migrations apply stk-time-trials --local
-- Apply remote:   npx wrangler d1 migrations apply stk-time-trials --remote

CREATE TABLE IF NOT EXISTS user_stats (
  user_id                    TEXT PRIMARY KEY REFERENCES users(user_id),
  races_finished             INTEGER NOT NULL DEFAULT 0,
  distance_m                 INTEGER NOT NULL DEFAULT 0,
  total_race_time_ms         INTEGER NOT NULL DEFAULT 0,
  red_skids_total            INTEGER NOT NULL DEFAULT 0,
  nitro_used                 REAL NOT NULL DEFAULT 0,
  item_hits_total            INTEGER NOT NULL DEFAULT 0,
  pb_improvements            INTEGER NOT NULL DEFAULT 0,
  dethrones_total            INTEGER NOT NULL DEFAULT 0,
  mp_human_races             INTEGER NOT NULL DEFAULT 0,
  mp_human_wins              INTEGER NOT NULL DEFAULT 0,
  mp_win_streak              INTEGER NOT NULL DEFAULT 0,
  mp_best_win_streak         INTEGER NOT NULL DEFAULT 0,
  daily_days_played          INTEGER NOT NULL DEFAULT 0,
  daily_best_streak          INTEGER NOT NULL DEFAULT 0,
  daily_contested_wins       INTEGER NOT NULL DEFAULT 0,
  tracks_finished_json       TEXT NOT NULL DEFAULT '[]',
  tracks_reverse_json        TEXT NOT NULL DEFAULT '[]',
  karts_used_json            TEXT NOT NULL DEFAULT '[]',
  kart_counts_json           TEXT NOT NULL DEFAULT '{}',
  best_kart_count            INTEGER NOT NULL DEFAULT 0,
  pb_day_key                 TEXT,
  pb_day_counts_json         TEXT NOT NULL DEFAULT '{}',
  last_report_id             TEXT,
  daily_wins_settled_through TEXT,
  backfilled_at              INTEGER,
  updated_at                 INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS user_achievements (
  user_id               TEXT NOT NULL REFERENCES users(user_id),
  achievement_id        TEXT NOT NULL,
  tier                  INTEGER NOT NULL DEFAULT 1,
  unlocked_at           INTEGER NOT NULL,
  tier_unlocked_at_json TEXT NOT NULL DEFAULT '{}',
  PRIMARY KEY (user_id, achievement_id)
);

CREATE INDEX IF NOT EXISTS idx_user_achievements_user
  ON user_achievements (user_id, unlocked_at DESC);

-- Idempotent record of completed, contested (>= 3 players in a scope) Daily #1 wins.
-- Keyed by (user_id, day_key) so winning the same day across multiple servers counts once.
CREATE TABLE IF NOT EXISTS user_daily_wins (
  user_id      TEXT NOT NULL REFERENCES users(user_id),
  day_key      TEXT NOT NULL,
  scope_type   TEXT NOT NULL,
  scope_id     TEXT NOT NULL,
  participants INTEGER NOT NULL,
  awarded_at   INTEGER NOT NULL,
  PRIMARY KEY (user_id, day_key)
);

CREATE INDEX IF NOT EXISTS idx_user_daily_wins_user
  ON user_daily_wins (user_id);
