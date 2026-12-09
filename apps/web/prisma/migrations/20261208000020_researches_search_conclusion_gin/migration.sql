-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY researches_search_conclusion_gin ON researches USING gin ((lower(COALESCE(conclusion, ''))) gin_trgm_ops) WHERE status='draft';
