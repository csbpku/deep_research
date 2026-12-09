-- Prisma sends a migration as one query. Keep exactly ONE concurrent
-- index command in each migration to avoid an implicit transaction block.
CREATE INDEX CONCURRENTLY summaries_public_reader_order_idx ON summaries
 ("distilledTotal" DESC NULLS LAST, "judgmentScore" DESC, "createdAt" DESC, id ASC)
 WHERE "isPublicScoreValid" AND "isReaderItem";
