-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY "llm_usage_events_request_id_idx" ON "llm_usage_events"("requestId");
