-- Automatic Issue Extraction & Cross-Conversation Recurring Needs Analysis.
--
-- Builds a seamless two-level pipeline from completed daily conversations
-- (events) into the couple's Counseling Summary (諮商摘要):
--   Level 1: counseling_issues   — individual unresolved issues extracted after
--            conversation completion, preserving the source conversation link
--            and requiring explicit user confirmation before entering the
--            Counseling Summary.
--   Level 2: recurring_patterns  — cross-conversation recurring needs, conflict
--            patterns, and themes discovered incrementally from confirmed
--            issues, linking back to supporting issues and original events.
--
-- Raw conversation facts and AI-inferred hypotheses are kept distinct:
-- underlying_needs and pattern descriptions are presented as suggestions for
-- user validation, never as diagnoses or established facts.

-- ---------------------------------------------------------------------------
-- Extraction tracking on events
-- ---------------------------------------------------------------------------
-- Distinguishes "completed with 0 unresolved issues" from "not yet extracted"
-- or "transient failure needing retry", so opening a resolved conversation
-- never re-triggers LLM calls redundantly.
ALTER TABLE events
  ADD COLUMN IF NOT EXISTS issue_extraction_status VARCHAR(16),
  ADD COLUMN IF NOT EXISTS issue_extraction_hash   VARCHAR(64),
  ADD COLUMN IF NOT EXISTS issue_extracted_at      TIMESTAMPTZ;

ALTER TABLE events DROP CONSTRAINT IF EXISTS events_issue_extraction_status_valid;
ALTER TABLE events ADD CONSTRAINT events_issue_extraction_status_valid
  CHECK (issue_extraction_status IS NULL OR issue_extraction_status IN ('completed', 'skipped', 'failed'));

-- ---------------------------------------------------------------------------
-- Level 1: counseling_issues
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS counseling_issues (
  id                       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  couple_id                UUID NOT NULL REFERENCES couples(id) ON DELETE CASCADE,
  source_event_id          UUID REFERENCES events(id) ON DELETE SET NULL,
  source_event_title       VARCHAR(160) NOT NULL DEFAULT '',

  title                    VARCHAR(160) NOT NULL CHECK (char_length(trim(title)) >= 1),
  description              TEXT NOT NULL DEFAULT '',
  context                  TEXT NOT NULL DEFAULT '',
  -- Hypotheses (e.g. ["Feeling heard", "Being included in decisions"]), not facts.
  underlying_needs         JSONB NOT NULL DEFAULT '[]'::jsonb,
  -- Optional participant attribution [{ who, userId?, note }] when distinguishable.
  participant_attributions JSONB NOT NULL DEFAULT '[]'::jsonb,

  status                   VARCHAR(16) NOT NULL DEFAULT 'suggested'
                             CHECK (status IN ('suggested', 'confirmed', 'dismissed')),

  -- Duplicate handling: if extraction detects overlap with an existing confirmed
  -- Counseling Summary issue, store the reference so the UI lets the user either
  -- attach this conversation as supporting context or add a separate topic.
  duplicate_of_issue_id    UUID REFERENCES counseling_issues(id) ON DELETE SET NULL,
  -- Additional conversations merged into this confirmed issue as supporting context.
  supporting_event_ids     UUID[] NOT NULL DEFAULT '{}',
  -- [{ eventId, eventTitle, context, addedAt }]
  supporting_contexts      JSONB NOT NULL DEFAULT '[]'::jsonb,

  -- Audit & lifecycle timestamps
  confirmed_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  added_to_summary_at      TIMESTAMPTZ,
  dismissed_by             UUID REFERENCES users(id) ON DELETE SET NULL,
  dismissed_at             TIMESTAMPTZ,
  -- Stable normalized hash of (source_event_id, normalized title) so dismissed
  -- suggestions are never re-prompted on reopen or retry.
  dismissed_fingerprint    VARCHAR(64),
  extraction_fingerprint   VARCHAR(64),
  edited_by                UUID REFERENCES users(id) ON DELETE SET NULL,

  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_counseling_issues_couple_status
  ON counseling_issues (couple_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_counseling_issues_source_event
  ON counseling_issues (source_event_id, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_counseling_issues_couple_dismissed_fp
  ON counseling_issues (couple_id, dismissed_fingerprint)
  WHERE status = 'dismissed' AND dismissed_fingerprint IS NOT NULL;

-- ---------------------------------------------------------------------------
-- Level 2: recurring_patterns
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS recurring_patterns (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  couple_id           UUID NOT NULL REFERENCES couples(id) ON DELETE CASCADE,

  title               VARCHAR(160) NOT NULL CHECK (char_length(trim(title)) >= 1),
  description         TEXT NOT NULL DEFAULT '',
  pattern_type        VARCHAR(24) NOT NULL DEFAULT 'recurring_need'
                        CHECK (pattern_type IN ('recurring_need', 'conflict_pattern', 'relationship_theme', 'emerging_pattern')),
  category            VARCHAR(48) NOT NULL DEFAULT 'communication',

  -- References to Level 1 issues and their distinct source conversations.
  -- Dismissing a pattern NEVER deletes referenced issues or conversations.
  linked_issue_ids    UUID[] NOT NULL DEFAULT '{}',
  linked_event_ids    UUID[] NOT NULL DEFAULT '{}',
  frequency           INTEGER NOT NULL DEFAULT 1 CHECK (frequency >= 1),
  confidence          VARCHAR(16) NOT NULL DEFAULT 'emerging'
                        CHECK (confidence IN ('emerging', 'recurring', 'strong')),
  status              VARCHAR(16) NOT NULL DEFAULT 'suggested'
                        CHECK (status IN ('suggested', 'confirmed', 'dismissed')),

  -- Preserves which participant(s) expressed or confirmed this need where available.
  expressed_by        JSONB NOT NULL DEFAULT '[]'::jsonb,

  first_observed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_observed_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  confirmed_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  added_to_summary_at TIMESTAMPTZ,
  dismissed_by        UUID REFERENCES users(id) ON DELETE SET NULL,
  dismissed_at        TIMESTAMPTZ,
  dismissed_fingerprint VARCHAR(64),
  edited_by           UUID REFERENCES users(id) ON DELETE SET NULL,

  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_recurring_patterns_couple_status
  ON recurring_patterns (couple_id, status, frequency DESC, last_observed_at DESC);

-- ---------------------------------------------------------------------------
-- updated_at triggers (029 / 083 convention)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION update_counseling_issues_updated_at()
RETURNS TRIGGER AS $$
BEGIN
    NEW.updated_at = NOW();
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trigger_update_counseling_issues_updated_at ON counseling_issues;
CREATE TRIGGER trigger_update_counseling_issues_updated_at
    BEFORE UPDATE ON counseling_issues
    FOR EACH ROW
    EXECUTE FUNCTION update_counseling_issues_updated_at();

DROP TRIGGER IF EXISTS trigger_update_recurring_patterns_updated_at ON recurring_patterns;
CREATE TRIGGER trigger_update_recurring_patterns_updated_at
    BEFORE UPDATE ON recurring_patterns
    FOR EACH ROW
    EXECUTE FUNCTION update_counseling_issues_updated_at();

-- ---------------------------------------------------------------------------
-- RLS (063 / 083 / 110 / 125 convention: enabled, zero policies)
-- ---------------------------------------------------------------------------
ALTER TABLE public.counseling_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.recurring_patterns ENABLE ROW LEVEL SECURITY;

COMMENT ON TABLE counseling_issues IS
  'Level 1 unresolved issues extracted from completed conversations (events) for user review and optional inclusion in the Counseling Summary.';

COMMENT ON TABLE recurring_patterns IS
  'Level 2 cross-conversation recurring needs and conflict patterns incrementally identified from confirmed counseling_issues.';
