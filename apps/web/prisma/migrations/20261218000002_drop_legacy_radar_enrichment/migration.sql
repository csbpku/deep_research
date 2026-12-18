-- Retire legacy radar enrichment, browser-review, and deep-dive Summary columns/triggers.
-- Archive any automatic high-value rows without external_reading that failed the old 4-column gate
-- before dropping those columns and simplifying search projections.

SET lock_timeout = '5s';

UPDATE "summaries"
SET "status" = 'archived'
WHERE "source" = 'daily'
  AND "syncRunId" IS NOT NULL
  AND "status" IN ('candidate', 'published')
  AND "distilledTier" IS NOT NULL
  AND "distilledTier" NOT IN ('skim', 'noise')
  AND NOT ('external_reading' = ANY(COALESCE("tags", ARRAY[]::text[])))
  AND NOT (
    "enrichmentStatus" = 'ready'
    AND "readerQualityStatus" = 'ready'
    AND (
      "contentReviewStatus" = 'approved'
      OR "contentReviewStatus" IS NULL
      OR ("contentReviewStatus" = 'needs_manual_review' AND "renderReviewStatus" = 'approved')
    )
  );

DROP TRIGGER IF EXISTS radar_queue_summary_enrichment ON "summaries";
DROP FUNCTION IF EXISTS radar_queue_summary_enrichment();
DROP FUNCTION IF EXISTS radar_enrichment_contract_ready(text, jsonb, text, text);

DROP INDEX IF EXISTS summaries_search_tsv_gin;
DROP INDEX IF EXISTS summaries_search_body_gin;
DROP INDEX IF EXISTS summaries_search_body_prefix_gin;

ALTER TABLE "summaries"
  DROP COLUMN IF EXISTS "search_tsv",
  DROP COLUMN IF EXISTS "search_body_prefix",
  DROP COLUMN IF EXISTS "search_snippet";

DROP FUNCTION IF EXISTS radar_search_vector(text, text, text[], text, text, text);
DROP FUNCTION IF EXISTS radar_search_body(text, text, text, text[]);

CREATE FUNCTION radar_search_body(body text, tier text, tags text[])
RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT CASE WHEN 'external_reading' = ANY(COALESCE(tags, ARRAY[]::text[]))
    OR tier IS DISTINCT FROM 'skim'
  THEN '' ELSE COALESCE(body, '') END;
$fn$;

CREATE FUNCTION radar_search_vector(title text, interpretation text, tags text[], body text, tier text)
RETURNS tsvector LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
  SELECT setweight(to_tsvector('simple', COALESCE(title, '')), 'A')
    || setweight(to_tsvector('simple', COALESCE(interpretation, '')), 'B')
    || setweight(to_tsvector('simple', public.radar_search_tags(tags)), 'B')
    || setweight(to_tsvector('simple', public.radar_search_body(body, tier, tags)), 'C');
$fn$;

DROP INDEX IF EXISTS "summaries_enrichmentStatus_nextRetry_idx";
DROP INDEX IF EXISTS "summaries_enrichmentLease_idx";
DROP INDEX IF EXISTS "summaries_enrichmentRunId_idx";
DROP INDEX IF EXISTS "summaries_contentReviewClaimId_idx";
DROP INDEX IF EXISTS "summaries_contentReviewLease_idx";
DROP INDEX IF EXISTS "summaries_contentReviewStatus_idx";
DROP INDEX IF EXISTS "summaries_distilledTargetTier_idx";
DROP INDEX IF EXISTS "summaries_enrichmentClaimId_idx";
DROP INDEX IF EXISTS "summaries_readerQualityStatus_idx";
DROP INDEX IF EXISTS "summaries_renderReviewClaimId_idx";
DROP INDEX IF EXISTS "summaries_renderReviewStatus_idx";

ALTER TABLE "summaries"
  DROP COLUMN IF EXISTS "distilledTargetTier",
  DROP COLUMN IF EXISTS "sortOrder",
  DROP COLUMN IF EXISTS "selectionReason",
  DROP COLUMN IF EXISTS "enrichmentStatus",
  DROP COLUMN IF EXISTS "enrichmentAttempts",
  DROP COLUMN IF EXISTS "enrichmentLockedBy",
  DROP COLUMN IF EXISTS "enrichmentLeaseExpiresAt",
  DROP COLUMN IF EXISTS "enrichmentHeartbeatAt",
  DROP COLUMN IF EXISTS "enrichmentNextRetryAt",
  DROP COLUMN IF EXISTS "enrichmentLastAttemptAt",
  DROP COLUMN IF EXISTS "enrichmentRequestedAt",
  DROP COLUMN IF EXISTS "enrichmentRunId",
  DROP COLUMN IF EXISTS "enrichmentClaimId",
  DROP COLUMN IF EXISTS "enrichmentErrorCode",
  DROP COLUMN IF EXISTS "enrichmentErrorMessage",
  DROP COLUMN IF EXISTS "readerQualityStatus",
  DROP COLUMN IF EXISTS "readerQualityDetails",
  DROP COLUMN IF EXISTS "readerQualityCheckedAt",
  DROP COLUMN IF EXISTS "contentReviewStatus",
  DROP COLUMN IF EXISTS "contentReviewRound",
  DROP COLUMN IF EXISTS "contentReviewSummary",
  DROP COLUMN IF EXISTS "contentReviewDetails",
  DROP COLUMN IF EXISTS "contentReviewStartedAt",
  DROP COLUMN IF EXISTS "contentReviewClaimId",
  DROP COLUMN IF EXISTS "contentReviewedAt",
  DROP COLUMN IF EXISTS "renderReviewStatus",
  DROP COLUMN IF EXISTS "renderReviewRound",
  DROP COLUMN IF EXISTS "renderReviewSummary",
  DROP COLUMN IF EXISTS "renderReviewDetails",
  DROP COLUMN IF EXISTS "renderReviewStartedAt",
  DROP COLUMN IF EXISTS "renderReviewClaimId",
  DROP COLUMN IF EXISTS "renderReviewedAt",
  DROP COLUMN IF EXISTS "repoSummary",
  DROP COLUMN IF EXISTS "tldr",
  DROP COLUMN IF EXISTS "sections",
  DROP COLUMN IF EXISTS "figures",
  DROP COLUMN IF EXISTS "arxivAnalysis",
  DROP COLUMN IF EXISTS "highlights";

ALTER TABLE "summaries"
  ADD COLUMN "search_tsv" tsvector GENERATED ALWAYS AS
    (radar_search_vector(title, interpretation, tags, body, "distilledTier")) STORED NOT NULL,
  ADD COLUMN "search_body_prefix" text GENERATED ALWAYS AS
    (lower(left(radar_search_body(body, "distilledTier", tags), 2000))) STORED NOT NULL,
  ADD COLUMN "search_snippet" varchar(1000) GENERATED ALWAYS AS
    (left(COALESCE(NULLIF(interpretation, ''), radar_search_body(body, "distilledTier", tags)), 1000)) STORED NOT NULL;

CREATE INDEX summaries_search_tsv_gin ON summaries USING gin ((search_tsv)) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
CREATE INDEX summaries_search_body_gin ON summaries USING gin ((lower(radar_search_body(body, "distilledTier", tags))) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
CREATE INDEX summaries_search_body_prefix_gin ON summaries USING gin ((search_body_prefix) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";

RESET lock_timeout;
