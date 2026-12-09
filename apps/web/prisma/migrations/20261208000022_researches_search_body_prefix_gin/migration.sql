-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY researches_search_body_prefix_gin ON researches USING gin ((lower(left(body, 2000))) gin_trgm_ops) WHERE status='draft';
