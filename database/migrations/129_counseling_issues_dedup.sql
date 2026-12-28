-- Prevent duplicate counseling issues across concurrent extractions and across
-- multiple UI entry points (EventDetail SuggestedIssuesPanel + Counseling Summary).
--
-- 1. Allow 'extracting' on events.issue_extraction_status so automatic
--    post-completion extraction and GET /events/:id/issues cannot race and
--    insert two identical sets of suggested issues for the same conversation.
-- 2. Add normalized_title on counseling_issues, clean up any existing
--    duplicates already created in staging, and enforce uniqueness with two
--    partial unique indexes:
--      a) One active (suggested/confirmed) issue per (couple, source_event, normalized_title)
--      b) One confirmed Counseling Summary issue per (couple, normalized_title)

-- 1. Extend issue_extraction_status CHECK to include 'extracting'
ALTER TABLE events DROP CONSTRAINT IF EXISTS events_issue_extraction_status_valid;
ALTER TABLE events ADD CONSTRAINT events_issue_extraction_status_valid
  CHECK (issue_extraction_status IS NULL OR issue_extraction_status IN ('extracting', 'completed', 'skipped', 'failed'));

-- 2. Add normalized_title column and backfill existing rows
ALTER TABLE counseling_issues
  ADD COLUMN IF NOT EXISTS normalized_title VARCHAR(160) NOT NULL DEFAULT '';

UPDATE counseling_issues
   SET normalized_title = left(lower(regexp_replace(title, '[\s[:punct:]]+', '', 'g')), 160)
 WHERE normalized_title = '';

-- 3a. Clean up any existing duplicate confirmed issues per (couple_id, normalized_title):
--     keep the earliest confirmed row (by added_to_summary_at / created_at), attach any
--     extra source_event_id onto its supporting_event_ids, and dismiss the duplicates.
WITH ranked_confirmed AS (
  SELECT id,
         couple_id,
         normalized_title,
         source_event_id,
         FIRST_VALUE(id) OVER (
           PARTITION BY couple_id, normalized_title
           ORDER BY added_to_summary_at ASC NULLS LAST, created_at ASC, id ASC
         ) AS keep_id,
         ROW_NUMBER() OVER (
           PARTITION BY couple_id, normalized_title
           ORDER BY added_to_summary_at ASC NULLS LAST, created_at ASC, id ASC
         ) AS rn
    FROM counseling_issues
   WHERE status = 'confirmed' AND normalized_title <> ''
),
extra_events AS (
  SELECT keep_id,
         array_agg(DISTINCT source_event_id) FILTER (WHERE source_event_id IS NOT NULL) AS extra_ev_ids
    FROM ranked_confirmed
   WHERE rn > 1
   GROUP BY keep_id
)
UPDATE counseling_issues ci
   SET supporting_event_ids = (
         SELECT ARRAY(
           SELECT DISTINCT e_id
             FROM unnest(COALESCE(ci.supporting_event_ids, '{}') || COALESCE(ee.extra_ev_ids, '{}')) AS e_id
            WHERE e_id IS NOT NULL AND e_id IS DISTINCT FROM ci.source_event_id
         )
       )
  FROM extra_events ee
 WHERE ci.id = ee.keep_id;

WITH ranked_confirmed AS (
  SELECT id,
         FIRST_VALUE(id) OVER (
           PARTITION BY couple_id, normalized_title
           ORDER BY added_to_summary_at ASC NULLS LAST, created_at ASC, id ASC
         ) AS keep_id,
         ROW_NUMBER() OVER (
           PARTITION BY couple_id, normalized_title
           ORDER BY added_to_summary_at ASC NULLS LAST, created_at ASC, id ASC
         ) AS rn
    FROM counseling_issues
   WHERE status = 'confirmed' AND normalized_title <> ''
)
UPDATE counseling_issues ci
   SET status = 'dismissed',
       duplicate_of_issue_id = rc.keep_id,
       dismissed_at = COALESCE(ci.dismissed_at, NOW())
  FROM ranked_confirmed rc
 WHERE ci.id = rc.id AND rc.rn > 1;

-- 3b. Clean up any existing duplicate active (suggested/confirmed) rows for the
--     same (couple_id, source_event_id, normalized_title), preferring confirmed rows.
WITH ranked_event AS (
  SELECT id,
         FIRST_VALUE(id) OVER (
           PARTITION BY couple_id, source_event_id, normalized_title
           ORDER BY (status = 'confirmed') DESC, created_at ASC, id ASC
         ) AS keep_id,
         ROW_NUMBER() OVER (
           PARTITION BY couple_id, source_event_id, normalized_title
           ORDER BY (status = 'confirmed') DESC, created_at ASC, id ASC
         ) AS rn
    FROM counseling_issues
   WHERE source_event_id IS NOT NULL
     AND status IN ('suggested', 'confirmed')
     AND normalized_title <> ''
)
UPDATE counseling_issues ci
   SET status = 'dismissed',
       duplicate_of_issue_id = re.keep_id,
       dismissed_at = COALESCE(ci.dismissed_at, NOW())
  FROM ranked_event re
 WHERE ci.id = re.id AND re.rn > 1;

-- 4. Unique partial indexes enforcing deduplication at the database level
CREATE UNIQUE INDEX IF NOT EXISTS uq_counseling_issues_event_norm_title
  ON counseling_issues (couple_id, source_event_id, normalized_title)
  WHERE source_event_id IS NOT NULL
    AND status IN ('suggested', 'confirmed')
    AND normalized_title <> '';

CREATE UNIQUE INDEX IF NOT EXISTS uq_counseling_issues_couple_confirmed_norm_title
  ON counseling_issues (couple_id, normalized_title)
  WHERE status = 'confirmed'
    AND normalized_title <> '';
