-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_search_tsv_gin ON summaries USING gin ((search_tsv)) WHERE source='daily' AND "syncRunId" IS NOT NULL AND "isPublicScoreValid";
