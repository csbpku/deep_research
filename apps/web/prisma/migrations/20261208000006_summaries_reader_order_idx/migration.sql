-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY summaries_reader_order_idx ON summaries
 ("distilledTotal" DESC NULLS LAST, "judgmentScore" DESC, "createdAt" DESC, id ASC)
 WHERE "isReaderItem";
