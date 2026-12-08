-- Optional role to ping when the automated midnight Daily Time Trial drops.
-- Cleared automatically when `/daily-channel enabled:false` is run.
--
-- Apply locally:  npx wrangler d1 migrations apply stk-time-trials --local
-- Apply remote:   npx wrangler d1 migrations apply stk-time-trials --remote

ALTER TABLE daily_subscriptions ADD COLUMN ping_role_id TEXT;
