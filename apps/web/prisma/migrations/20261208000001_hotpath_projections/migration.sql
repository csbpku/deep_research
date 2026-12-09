-- Stored projections are authoritative on every writer (including raw SQL).
-- The SQL function body mirrors RADAR_PUBLIC_SCORE_SQL verbatim, with only
-- parameter names substituted. Subqueries cannot appear directly in a PG
-- generated expression, hence this genuinely IMMUTABLE wrapper.
-- Adding STORED columns rewrites the table: schedule a maintenance window;
-- lock acquisition is bounded. No rows or legacy evidence are deleted.
SET lock_timeout = '5s';
CREATE FUNCTION radar_public_score_valid(score jsonb, tier text, tags text[])
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public
AS $score$
SELECT COALESCE(CASE
  WHEN jsonb_typeof(score) = 'object'
    AND jsonb_typeof(score->'dimensions') = 'object'
  THEN
    COALESCE(NULLIF(score->'isDefault', 'null'::jsonb),
             score->'is_default') = 'false'::jsonb
    AND (SELECT count(*) FROM jsonb_each(score->'dimensions')) = 7
    AND EXISTS (
      SELECT 1 FROM (
        SELECT jsonb_build_array(
          COALESCE(NULLIF(score->'dimensions'->'informationGain', 'null'::jsonb), score->'dimensions'->'info_increment'),
          COALESCE(NULLIF(score->'dimensions'->'analysisDepth', 'null'::jsonb), score->'dimensions'->'analysis_depth'),
          COALESCE(NULLIF(score->'dimensions'->'actionability', 'null'::jsonb), score->'dimensions'->'actionability'),
          COALESCE(NULLIF(score->'dimensions'->'factualReliability', 'null'::jsonb), score->'dimensions'->'fact_credibility'),
          COALESCE(NULLIF(score->'dimensions'->'currentApplicability', 'null'::jsonb), score->'dimensions'->'timeliness'),
          COALESCE(NULLIF(score->'dimensions'->'expressionQuality', 'null'::jsonb), score->'dimensions'->'expression_quality'),
          COALESCE(NULLIF(score->'dimensions'->'audienceFit', 'null'::jsonb), score->'dimensions'->'audience_fit')
        ) AS dimensions
      ) normalized
      WHERE normalized.dimensions <@ '[0,1,2,3]'::jsonb
        AND NOT (normalized.dimensions <@ '[0]'::jsonb)
    )
    AND CASE WHEN jsonb_typeof(score->'total') = 'number'
      THEN (score->>'total')::numeric BETWEEN 0 AND 100 ELSE false END
    AND score->>'profile' IN ('paper','engineering','tech_blog','news')
    AND jsonb_typeof(score->'version') = 'string'
    AND score->>'version' ~ '^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$'
    AND score->>'tier' IN ('collection','deep_read','skim')
    AND (
      tier = score->>'tier'
      OR (tier = 'skim'
          AND score->>'tier' IN ('collection','deep_read')
          AND NOT ('external_reading' = ANY(COALESCE(tags, ARRAY[]::text[]))))
    )
  ELSE false
END, false);
$score$;
CREATE FUNCTION radar_reader_item(kind text, canonical_url text)
RETURNS boolean LANGUAGE sql IMMUTABLE PARALLEL SAFE
SET search_path = pg_catalog, public
AS $reader$
SELECT (kind IS NULL OR kind NOT IN ('github_issue', 'github_pr', 'github_release'))
  AND canonical_url NOT LIKE '%/issues/%'
  AND canonical_url NOT LIKE '%/pull/%'
  AND canonical_url NOT LIKE '%/releases/tag/%';
$reader$;
ALTER TABLE summaries
 ADD COLUMN "isPublicScoreValid" boolean GENERATED ALWAYS AS
   (radar_public_score_valid("distilledScore", "distilledTier", tags)) STORED NOT NULL,
 ADD COLUMN "isReaderItem" boolean GENERATED ALWAYS AS
   (radar_reader_item("originalKind", "canonicalUrl")) STORED NOT NULL,
 -- One lookahead character preserves excerptOf's existing ellipsis/boundary
 -- contract, including JavaScript UTF-16 slicing of supplementary characters.
 ADD COLUMN excerpt varchar(1201) GENERATED ALWAYS AS (left(body, 1201)) STORED NOT NULL;
ALTER TABLE researches
 ADD COLUMN excerpt varchar(1201) GENERATED ALWAYS AS (left(body, 1201)) STORED NOT NULL;
RESET lock_timeout;
