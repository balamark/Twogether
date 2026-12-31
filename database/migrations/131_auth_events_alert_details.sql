-- Enrich auth_events with masked email, user agent, and alert status so /admin
-- can display recent failed signup/login audit details and confirm alert delivery
-- without storing raw credentials or full PII.

ALTER TABLE auth_events
  ADD COLUMN IF NOT EXISTS email_masked VARCHAR(120),
  ADD COLUMN IF NOT EXISTS user_agent VARCHAR(256),
  ADD COLUMN IF NOT EXISTS alert_sent BOOLEAN NOT NULL DEFAULT FALSE;

CREATE INDEX IF NOT EXISTS idx_auth_events_failures_recent
  ON auth_events(created_at DESC)
  WHERE outcome = 'failure';

COMMENT ON COLUMN auth_events.email_masked IS
  'Masked email (e.g. al***@example.com) for diagnosing signup/login failures without exposing full PII.';
COMMENT ON COLUMN auth_events.alert_sent IS
  'Whether an immediate alert notification was triggered for this auth failure event.';
