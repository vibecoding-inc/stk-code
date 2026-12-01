-- Daily Time Trial mode schema (Cloudflare D1 / SQLite)
--
-- Extends challenges with daily metadata & kart restrictions, stores canonical
-- per-day best runs in daily_runs (joined with scope_members for guild/DM
-- privacy isolation), and stores opt-in guild channel subscriptions for
-- automated midnight recaps and new Daily posts.
--
-- Apply locally:  npx wrangler d1 migrations apply stk-time-trials --local
-- Apply remote:   npx wrangler d1 migrations apply stk-time-trials --remote

ALTER TABLE challenges ADD COLUMN challenge_type TEXT NOT NULL DEFAULT 'standard';
ALTER TABLE challenges ADD COLUMN day_key TEXT;
ALTER TABLE challenges ADD COLUMN kart_rule_type TEXT NOT NULL DEFAULT 'any';
ALTER TABLE challenges ADD COLUMN kart_rule_value TEXT;

CREATE INDEX IF NOT EXISTS idx_challenges_scope_day
  ON challenges (scope_type, scope_id, day_key, created_at DESC);

-- Canonical best Daily run per (day_key, user_id).
-- Joined with scope_members so a player's best Daily time carries across
-- Guilds/DMs they participate in without leaking usernames across servers.
CREATE TABLE IF NOT EXISTS daily_runs (
  day_key        TEXT NOT NULL,
  user_id        TEXT NOT NULL REFERENCES users(user_id),
  run_id         TEXT NOT NULL UNIQUE,
  kart           TEXT NOT NULL,
  kart_color     REAL NOT NULL DEFAULT 0.0,
  time_ms        INTEGER NOT NULL,
  r2_key         TEXT NOT NULL,
  replay_version INTEGER NOT NULL DEFAULT 4,
  updated_at     INTEGER NOT NULL,
  PRIMARY KEY (day_key, user_id)
);

CREATE INDEX IF NOT EXISTS idx_daily_runs_day_time
  ON daily_runs (day_key, time_ms ASC);

-- Opt-in Guild channel subscriptions for automated Europe/Vienna midnight
-- recaps and new Daily Challenge posts (requires Guild Bot Install).
CREATE TABLE IF NOT EXISTS daily_subscriptions (
  guild_id          TEXT PRIMARY KEY,
  channel_id        TEXT NOT NULL,
  enabled           INTEGER NOT NULL DEFAULT 1,
  announce_first    INTEGER NOT NULL DEFAULT 1,
  last_posted_date  TEXT,
  last_challenge_id TEXT,
  last_message_id   TEXT,
  updated_by        TEXT NOT NULL,
  updated_at        INTEGER NOT NULL
);
