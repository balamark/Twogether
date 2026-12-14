-- 番號 (product code) and 預告片連結 (trailer URL) for role-play scripts.
-- Both optional, set by the in-app uploader (routes/custom-scripts.js) and the
-- marketplace bot (routes/marketplace-bot.js). Limits live in
-- lib/scriptVideoRef.js.
--
-- marketplace_scripts_view lists its columns, so it is recreated with the two
-- new ones appended (CREATE OR REPLACE VIEW only allows appending columns).
--
-- No new table, so no new RLS statement: custom_scripts already has row level
-- security (migrations 063 / 110). This only adds columns.

ALTER TABLE custom_scripts
  ADD COLUMN IF NOT EXISTS product_code VARCHAR(60),
  ADD COLUMN IF NOT EXISTS trailer_url TEXT;

COMMENT ON COLUMN custom_scripts.product_code IS
  'Optional 番號 of the video the script is based on (e.g. JUR-925). Searchable in the marketplace.';
COMMENT ON COLUMN custom_scripts.trailer_url IS
  'Optional http(s) link to the trailer. Never fetched by the server; the app opens it in a new tab.';

CREATE OR REPLACE VIEW marketplace_scripts_view AS
SELECT
  s.id,
  s.couple_id,
  s.created_by,
  s.title,
  s.category,
  s.scenario,
  s.content,
  s.tags,
  s.duration,
  s.thumbnail_url,
  s.is_public,
  s.created_at,
  s.updated_at,
  COALESCE(u.nickname, '匿名作者') AS author_name,
  COALESCE(r.avg_stars, 0)::numeric(3,2) AS avg_stars,
  COALESCE(r.rating_count, 0)::int AS rating_count,
  s.location,
  s.product_code,
  s.trailer_url
FROM custom_scripts s
LEFT JOIN users u ON u.id = s.created_by
LEFT JOIN (
  SELECT script_id,
         AVG(stars)::numeric(3,2) AS avg_stars,
         COUNT(*) AS rating_count
  FROM script_ratings
  GROUP BY script_id
) r ON r.script_id = s.id
WHERE s.is_public = true;
