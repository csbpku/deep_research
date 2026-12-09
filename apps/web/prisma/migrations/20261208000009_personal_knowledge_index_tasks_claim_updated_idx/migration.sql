-- One concurrent index command per migration; no transaction wrapper.
CREATE INDEX CONCURRENTLY personal_knowledge_index_tasks_claim_updated_idx
 ON personal_knowledge_index_tasks (status, "nextRetryAt", "leaseExpiresAt", "updatedAt");
