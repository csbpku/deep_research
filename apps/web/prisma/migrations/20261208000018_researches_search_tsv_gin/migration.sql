-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY researches_search_tsv_gin ON researches USING gin ((search_tsv)) WHERE status='draft';
