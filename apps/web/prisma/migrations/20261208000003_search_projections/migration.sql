-- Persistent vectors remove per-request JSON/TOAST and to_tsvector work.
-- Redaction exactly mirrors RADAR_CACHED_CONTENT_REDACT_SQL.
SET lock_timeout = '5s';
CREATE FUNCTION radar_search_body(body text, tier text, review text, tags text[])
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
 SELECT CASE WHEN 'external_reading' = ANY(COALESCE(tags, ARRAY[]::text[]))
   OR (tier IS DISTINCT FROM 'skim' AND review IS DISTINCT FROM 'approved')
 THEN '' ELSE COALESCE(body, '') END;
$fn$;
CREATE FUNCTION radar_search_tags(tags text[])
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
 SELECT COALESCE(array_to_string(tags, ' '), '');
$fn$;
CREATE FUNCTION radar_search_vector(title text, interpretation text, tags text[], body text, tier text, review text)
RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
 SELECT setweight(to_tsvector('simple', COALESCE(title, '')), 'A')
   || setweight(to_tsvector('simple', COALESCE(interpretation, '')), 'B')
   || setweight(to_tsvector('simple', public.radar_search_tags(tags)), 'B')
   || setweight(to_tsvector('simple', public.radar_search_body(body, tier, review, tags)), 'C');
$fn$;
CREATE FUNCTION research_search_vector(title text, conclusion text, body text)
RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
 SELECT setweight(to_tsvector('simple', COALESCE(title, '')), 'A')
   || setweight(to_tsvector('simple', COALESCE(conclusion, '')), 'B')
   || setweight(to_tsvector('simple', COALESCE(body, '')), 'C');
$fn$;
ALTER TABLE summaries ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS
 (radar_search_vector(title, interpretation, tags, body, "distilledTier", "contentReviewStatus")) STORED NOT NULL;
ALTER TABLE researches ADD COLUMN search_tsv tsvector GENERATED ALWAYS AS
 (research_search_vector(title, conclusion, body)) STORED NOT NULL;
-- Bounded display/ranking projections avoid detoasting full legacy bodies
-- for every matched candidate. Their redaction remains write-atomic.
ALTER TABLE summaries
 ADD COLUMN search_body_prefix text GENERATED ALWAYS AS (lower(left(radar_search_body(body, "distilledTier", "contentReviewStatus", tags), 2000))) STORED NOT NULL,
 ADD COLUMN search_snippet varchar(1000) GENERATED ALWAYS AS (left(COALESCE(NULLIF(interpretation, ''), radar_search_body(body, "distilledTier", "contentReviewStatus", tags)), 1000)) STORED NOT NULL;
-- Tiny ranking metadata must be available BEFORE LIMIT to preserve the
-- existing stale-judgement boost. Full research hydration still joins once,
-- AFTER LIMIT. A post-limit-only boost would change result recall/order.
ALTER TABLE search_docs ADD COLUMN "searchJudgement" text,
 ADD COLUMN "searchJudgementReviewAt" timestamptz(3);
CREATE FUNCTION sync_search_ranking_metadata() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 UPDATE search_docs SET
   "searchJudgement" = CASE WHEN NEW.type::text='knowledge' THEN NEW.judgement END,
   "searchJudgementReviewAt" = CASE WHEN NEW.type::text='knowledge' THEN NEW."judgementReviewAt" END
 WHERE "refId"=NEW.id AND type::text IN ('knowledge','long_research')
   AND ("searchJudgement", "searchJudgementReviewAt") IS DISTINCT FROM
     (CASE WHEN NEW.type::text='knowledge' THEN NEW.judgement END,
      CASE WHEN NEW.type::text='knowledge' THEN NEW."judgementReviewAt" END);
 RETURN NEW;
END;
$fn$;
-- AFTER triggers fire alphabetically; run after the existing search-doc upsert.
CREATE TRIGGER zz_search_ranking_metadata AFTER INSERT OR UPDATE ON researches
 FOR EACH ROW EXECUTE FUNCTION sync_search_ranking_metadata();
RESET lock_timeout;
