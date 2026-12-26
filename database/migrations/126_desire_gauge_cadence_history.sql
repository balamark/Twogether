-- 想要指數 (desire gauge) cadence history: preserves what cadence_days was
-- active on each historical day so changing frequency later never rewrites
-- past calendar water levels, and enables monthly average cadence tracking.

CREATE TABLE IF NOT EXISTS desire_gauge_cadence_history (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    effective_from DATE NOT NULL,
    cadence_days SMALLINT NOT NULL CHECK (cadence_days BETWEEN 1 AND 30),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (user_id, effective_from)
);

CREATE INDEX IF NOT EXISTS idx_desire_gauge_cadence_history_user_date
  ON desire_gauge_cadence_history(user_id, effective_from ASC);

ALTER TABLE public.desire_gauge_cadence_history ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE desire_gauge_cadence_history IS
  'Per-user daily history of 想要指數 cadence_days, one row per effective_from date. Preserves historical calendar water levels and powers monthly average frequency trends.';

-- Backfill existing users so their historical days keep the cadence they already set.
INSERT INTO desire_gauge_cadence_history (user_id, effective_from, cadence_days)
SELECT user_id, started_on, cadence_days
  FROM desire_gauges
ON CONFLICT (user_id, effective_from) DO NOTHING;
