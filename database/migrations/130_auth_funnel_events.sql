-- Auth conversion funnel events: track auth modal opens plus every register and
-- login attempt (both successes and failures with categorized reasons) so /admin
-- can monitor whether interested users can successfully sign up, log in, and
-- start using the product.

CREATE TABLE IF NOT EXISTS auth_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type VARCHAR(32) NOT NULL
    CHECK (event_type IN ('modal_open', 'register', 'login')),
  outcome VARCHAR(16) NOT NULL
    CHECK (outcome IN ('attempt', 'success', 'failure')),
  http_status SMALLINT,
  error_reason VARCHAR(64),
  user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  ip TEXT,
  session_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_auth_events_created_at
  ON auth_events(created_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_events_type_outcome_created
  ON auth_events(event_type, outcome, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_auth_events_user_id
  ON auth_events(user_id)
  WHERE user_id IS NOT NULL;

ALTER TABLE public.auth_events ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE auth_events IS
  'Signup/login funnel attempts, outcomes, and failure reasons for /admin conversion analytics.';
