-- Track whether a pending Discord Activity launch from a Time Trial / Daily
-- embed button starts in normal play mode ('play') or directly in Watch Best
-- replay mode ('watch_best').
ALTER TABLE pending_launches ADD COLUMN launch_mode TEXT NOT NULL DEFAULT 'play';
