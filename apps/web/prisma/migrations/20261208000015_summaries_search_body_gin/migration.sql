-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_search_body_gin ON summaries USING gin ((lower(radar_search_body(body, "distilledTier", "contentReviewStatus", tags))) gin_trgm_ops) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
