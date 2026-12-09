-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_search_tags_gin ON summaries USING gin ((lower(radar_search_tags(tags))) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
