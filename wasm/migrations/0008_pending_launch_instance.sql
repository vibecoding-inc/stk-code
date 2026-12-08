-- Bind a consumed Time Trial / Daily launch to its Discord Activity instance_id
-- so popping out, popping back in, or refreshing the same Activity instance
-- resumes the Time Trial instead of falling back to the default multiplayer lobby.
--
-- Apply locally:  npx wrangler d1 migrations apply stk-time-trials --local
-- Apply remote:   npx wrangler d1 migrations apply stk-time-trials --remote

ALTER TABLE pending_launches ADD COLUMN instance_id TEXT;
