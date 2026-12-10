-- Additive, no rewrite/backfill of historical review or usage data.
CREATE TABLE "research_review_checkpoints" (
  "runId" UUID NOT NULL,
  "claimToken" VARCHAR(64) NOT NULL,
  "checkpointKey" VARCHAR(80) NOT NULL,
  "phase" VARCHAR(24) NOT NULL,
  "payload" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "research_review_checkpoints_pkey" PRIMARY KEY ("runId", "claimToken", "checkpointKey"),
  CONSTRAINT "research_review_checkpoints_runId_fkey" FOREIGN KEY ("runId")
    REFERENCES "research_review_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
