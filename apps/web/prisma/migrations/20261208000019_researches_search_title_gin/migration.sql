-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY researches_search_title_gin ON researches USING gin ((lower(title)) gin_trgm_ops) WHERE status='draft';
