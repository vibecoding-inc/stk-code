-- Track when each guild scope_members row was last confirmed against Discord
-- (via user interaction/OAuth or lazy Bot REST GET /guilds/{id}/members/{uid})
-- so departed members can be pruned without privileged GUILD_MEMBERS intent.
--
-- Apply locally:  npx wrangler d1 migrations apply stk-time-trials --local
-- Apply remote:   npx wrangler d1 migrations apply stk-time-trials --remote

ALTER TABLE scope_members ADD COLUMN verified_at INTEGER NOT NULL DEFAULT 0;

UPDATE scope_members SET verified_at = joined_at WHERE verified_at = 0;
