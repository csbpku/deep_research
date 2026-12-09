-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY researches_search_body_gin ON researches USING gin ((lower(body)) gin_trgm_ops) WHERE status='draft';
