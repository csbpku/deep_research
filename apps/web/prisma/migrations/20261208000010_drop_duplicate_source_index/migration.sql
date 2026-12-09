-- One concurrent index command per migration; no transaction wrapper.
DROP INDEX CONCURRENTLY "summaries_source_createdAt_idx";
