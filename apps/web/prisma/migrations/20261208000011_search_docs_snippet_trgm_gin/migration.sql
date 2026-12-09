-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY search_docs_snippet_trgm_gin ON search_docs USING gin ((lower(snippet)) gin_trgm_ops);
