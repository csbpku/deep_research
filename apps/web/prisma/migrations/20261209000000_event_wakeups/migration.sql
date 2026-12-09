-- Notifications contain queue names / UUIDs only. Delivery is an accelerator;
-- boot/reconnect/60-second sweeps and durable SKIP LOCKED leases recover loss.
CREATE FUNCTION notify_worker_queue() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ai_worker_wakeup', TG_ARGV[0]);
  RETURN NEW;
END $$;

CREATE TRIGGER ai_queue_wakeup AFTER INSERT OR UPDATE OF status, "nextRetryAt" ON ai_research_jobs
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('ai');
CREATE TRIGGER ai_review_wakeup AFTER INSERT OR UPDATE OF "reviewStatus" ON ai_research_jobs
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('review');
CREATE TRIGGER research_review_wakeup AFTER INSERT OR UPDATE OF "reviewStatus" ON researches
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('review');
CREATE TRIGGER share_queue_wakeup AFTER INSERT OR UPDATE OF status ON share_submissions
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('share');
CREATE TRIGGER import_queue_wakeup AFTER INSERT OR UPDATE OF status, "nextRetryAt" ON content_import_jobs
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('import');
CREATE TRIGGER submission_queue_wakeup AFTER INSERT OR UPDATE OF status, "nextRetryAt" ON radar_submissions
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('submission');
CREATE TRIGGER evidence_queue_wakeup AFTER INSERT OR UPDATE OF status ON research_evidence_tasks
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('evidence');
CREATE TRIGGER evidence_job_wakeup AFTER UPDATE OF status ON ai_research_jobs
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('evidence');

CREATE FUNCTION notify_ai_job_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('ai_job_progress', NEW.id::text);
  RETURN NEW;
END $$;
CREATE TRIGGER ai_job_progress_wakeup AFTER INSERT OR UPDATE OF status, "currentStep",
  "partialSources", "failedSources", "reviewDetails", "reviewStatus", "errorCode",
  "outputText", "draftResearchId", "tokenInputTotal", "tokenOutputTotal", "costCents"
ON ai_research_jobs FOR EACH ROW EXECUTE FUNCTION notify_ai_job_progress();

-- The versioned run is the authoritative review queue, including forked
-- researches with no original job. Mirrors alone cannot cover every writer.
CREATE TRIGGER review_run_queue_wakeup AFTER INSERT OR UPDATE OF "executionStatus" ON research_review_runs
FOR EACH ROW EXECUTE FUNCTION notify_worker_queue('review');

CREATE FUNCTION notify_review_job_progress() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW."aiResearchJobId" IS NOT NULL THEN
    PERFORM pg_notify('ai_job_progress', NEW."aiResearchJobId"::text);
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER review_job_progress_wakeup AFTER INSERT OR UPDATE OF "executionStatus", outcome, summary, details, claims
ON research_review_runs FOR EACH ROW EXECUTE FUNCTION notify_review_job_progress();
