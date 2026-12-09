-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_search_title_gin ON summaries USING gin ((lower(title)) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
