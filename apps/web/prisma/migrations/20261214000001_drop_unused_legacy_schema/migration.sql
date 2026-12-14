-- Drop unused legacy tables, orphan enum, and zero-reference columns.
-- Verified zero runtime/trigger/index dependencies across apps/ and packages/.
-- Note: radar_tracked_repos (pinned-repo governance protection) and
-- confluence_connections (documented Confluence OAuth placeholder) are retained.

DROP INDEX IF EXISTS "summaries_semantic_scholar_id_idx";
DROP INDEX IF EXISTS "summaries_citation_count_idx";

ALTER TABLE "summaries"
  DROP COLUMN IF EXISTS "modules",
  DROP COLUMN IF EXISTS "mindmap",
  DROP COLUMN IF EXISTS "semanticScholarId",
  DROP COLUMN IF EXISTS "citationCount",
  DROP COLUMN IF EXISTS "referenceCount",
  DROP COLUMN IF EXISTS "influentialCitationCount";

ALTER TABLE "researches"
  DROP COLUMN IF EXISTS "viewCount",
  DROP COLUMN IF EXISTS "starCount";

DROP TABLE IF EXISTS "radar_github_activities";
DROP TABLE IF EXISTS "radar_github_signals";

DROP TYPE IF EXISTS "RadarCandidateStatus";
