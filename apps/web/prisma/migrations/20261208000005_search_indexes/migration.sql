-- Prisma sends a migration as one query. Keep exactly ONE concurrent
-- index command in each migration to avoid an implicit transaction block.
CREATE INDEX CONCURRENTLY search_docs_title_trgm_gin ON search_docs USING gin ((lower(title)) gin_trgm_ops);
