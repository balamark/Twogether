-- 想要指數 (desire gauge): a per-person "how much I want it" meter that fills
-- from 0% to 100% over the cadence the person sets ("每 N 天想要一次"), drawn on
-- the shared calendar. Admin-gated per couple while it's in trial.
--
-- How the level is derived (never stored):
--   release date = the latest of (any love_moments row of the couple, this
--                  person's manual resets, the day they turned it on)
--   level(day)   = min((day - release date) / cadence_days, 1)
-- So logging an intimate record resets both partners' gauges; a manual reset
-- only resets the person's own.
--
-- The note on a manual reset is private to the person who wrote it: the API
-- never returns it to the partner, who only sees that the gauge went back to 0.

-- Admin switch: only couples an admin turned this on for see any of it.
ALTER TABLE couples
  ADD COLUMN IF NOT EXISTS desire_gauge_enabled BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN couples.desire_gauge_enabled IS
  'Admin-controlled: when true, both partners can turn on 想要指數 in Settings. Default false.';

-- One row per person who has ever opened the feature's settings.
CREATE TABLE IF NOT EXISTS desire_gauges (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT FALSE,
    cadence_days SMALLINT NOT NULL DEFAULT 3 CHECK (cadence_days BETWEEN 1 AND 30),
    -- What the meter is called on both partners' screens (想要指數, 蓄力值,
    -- Sperm level…). NULL → the default name.
    display_name VARCHAR(12),
    -- One of the palette keys in src/utils/desireGauge.ts.
    color VARCHAR(16) NOT NULL DEFAULT 'sky'
      CHECK (color IN ('sky', 'rosewood', 'berry', 'coral', 'wine', 'fuchsia')),
    -- The line the partner receives at 100%. NULL → the default discreet line.
    notify_message VARCHAR(80),
    -- The day the person last turned it on: the release date when there is no
    -- record or reset after it, so a new gauge starts at 0% instead of full.
    started_on DATE NOT NULL DEFAULT CURRENT_DATE,
    -- The release date whose 100% the partner was already told about, so the
    -- hourly job notifies once per fill.
    last_notified_release DATE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE public.desire_gauges ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE desire_gauges IS
  '想要指數 settings, one row per person. The level itself is derived from love_moments and desire_gauge_resets.';

-- Manual resets (「手動歸零」). note is visible only to user_id.
CREATE TABLE IF NOT EXISTS desire_gauge_resets (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    reset_date DATE NOT NULL,
    note VARCHAR(200),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_desire_gauge_resets_user_date
  ON desire_gauge_resets(user_id, reset_date DESC);

ALTER TABLE public.desire_gauge_resets ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE desire_gauge_resets IS
  '想要指數 manual resets. The note is private to the person who reset; the partner only sees the date.';
