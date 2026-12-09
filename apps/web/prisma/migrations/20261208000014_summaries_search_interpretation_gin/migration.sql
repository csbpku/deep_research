-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_search_interpretation_gin ON summaries USING gin ((lower(COALESCE(interpretation, ''))) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
