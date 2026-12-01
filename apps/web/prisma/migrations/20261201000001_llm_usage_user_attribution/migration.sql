-- Attribute LLM spend to a team member so the Admin usage view can show cost
-- per person instead of a single platform total.
--
-- `userId` stays nullable on purpose:
--   * rows written before this migration have no known owner;
--   * the AI engine may receive a placeholder requester that is not a real
--     User row (E2E fixtures), and usage auditing is best-effort.
-- Existing rows are not backfilled. The Admin UI reports NULL as "未归属"
-- rather than guessing an owner.
ALTER TABLE "llm_usage_events"
  ADD COLUMN "userId" UUID;

ALTER TABLE "llm_usage_events"
  ADD CONSTRAINT "llm_usage_events_userId_fkey"
  FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE INDEX "llm_usage_events_userId_createdAt_idx"
  ON "llm_usage_events"("userId", "createdAt" DESC);
