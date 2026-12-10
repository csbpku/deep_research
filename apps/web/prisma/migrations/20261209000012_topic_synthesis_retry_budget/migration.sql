-- Bounded retries survive process restarts and unrelated topic refreshes.
ALTER TABLE "topics" ADD COLUMN "synthesisAttempts" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "synthesisNextRetryAt" TIMESTAMPTZ(3);
