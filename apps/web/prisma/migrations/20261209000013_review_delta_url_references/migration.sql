-- Review verdicts move out of the two legacy mirrors into delta rows. Their
-- free-text URLs must keep the same noise-purge protection after that move.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE url_references DROP CONSTRAINT url_references_source_check;
ALTER TABLE url_references ADD CONSTRAINT url_references_source_check CHECK (
 source_table IN ('comments', 'user_bookmarks', 'radar_feedback', 'radar_annotations',
 'share_submissions', 'researches', 'research_sources', 'research_citations',
 'ai_research_jobs', 'ai_research_sources', 'ai_chat_sessions', 'ai_chat_messages',
 'ai_research_conversations', 'ai_research_conversation_messages', 'radar_submissions',
 'topic_candidates', 'topic_issue_candidates', 'topic_proposal_candidates', 'topics',
 'radar_tracked_repos', 'research_review_checkpoints')
) NOT VALID;
CREATE TRIGGER sync_url_references AFTER INSERT OR UPDATE OR DELETE ON research_review_checkpoints
 FOR EACH ROW EXECUTE FUNCTION sync_url_references('runId','claimToken','checkpointKey');
CREATE TRIGGER truncate_url_references AFTER TRUNCATE ON research_review_checkpoints
 FOR EACH STATEMENT EXECUTE FUNCTION truncate_url_references();
DO $backfill$
DECLARE source_record record;
BEGIN
 FOR source_record IN SELECT to_jsonb(t) AS payload FROM research_review_checkpoints t LOOP
  PERFORM refresh_url_references('research_review_checkpoints',
   url_reference_source_key(source_record.payload,ARRAY['runId','claimToken','checkpointKey']),source_record.payload);
 END LOOP;
END;
$backfill$;
ALTER TABLE url_references VALIDATE CONSTRAINT url_references_source_check;
COMMIT;
