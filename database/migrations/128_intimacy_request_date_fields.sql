-- Date-type intimacy invitations (`request_type = 'date'`) carry an optional
-- location and theme/activity tag so couples can plan a date (time, place,
-- theme, and details) and have accepted/completed dates reflected in their
-- monthly completed dates warmth summary.

ALTER TABLE intimacy_requests ADD COLUMN IF NOT EXISTS date_location VARCHAR(200);
ALTER TABLE intimacy_requests ADD COLUMN IF NOT EXISTS date_theme VARCHAR(100);

COMMENT ON COLUMN intimacy_requests.date_location IS
  'Optional place/venue for a date-category intimacy invitation (e.g. 大稻埕碼頭, 家裡客廳).';
COMMENT ON COLUMN intimacy_requests.date_theme IS
  'Optional theme/activity label for a date-category intimacy invitation (e.g. 吃頓好料, 散步兜風).';
