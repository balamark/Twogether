-- Align love_moments column widths with what the app lets people type.
--
-- duration and roleplay_script were narrower than their sources: a script's
-- duration can be up to 150 characters (migration 120) and its title up to
-- 300, so recording a long-titled script from 劇本 failed with a database
-- error. The API validators now use these same limits
-- (routes/love-moments.js FIELD_LIMITS).
--
-- No view selects these columns and no new table is created, so no view
-- rebuild and no new RLS statement (love_moments already has RLS, mig. 110).

ALTER TABLE love_moments
  ALTER COLUMN duration TYPE VARCHAR(150),
  ALTER COLUMN roleplay_script TYPE VARCHAR(300);
