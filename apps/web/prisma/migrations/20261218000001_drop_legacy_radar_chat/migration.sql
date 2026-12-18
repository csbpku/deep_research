-- Retire legacy radar AI chat tables and enums (`ai_chat_sessions`, `ai_chat_messages`).
-- Update `url_references` constraint and clean orphaned rows cleanly before dropping tables.

SET lock_timeout = '5s';

DELETE FROM "url_references"
WHERE "source_table" IN ('ai_chat_sessions', 'ai_chat_messages');

ALTER TABLE "url_references" DROP CONSTRAINT IF EXISTS "url_references_source_check";
ALTER TABLE "url_references" ADD CONSTRAINT "url_references_source_check" CHECK (
  "source_table" IN (
    'comments', 'user_bookmarks', 'radar_feedback', 'radar_annotations',
    'share_submissions', 'researches', 'research_sources', 'research_citations',
    'ai_research_jobs', 'ai_research_sources',
    'ai_research_conversations', 'ai_research_conversation_messages',
    'radar_submissions', 'topic_candidates', 'topic_issue_candidates',
    'topic_proposal_candidates', 'topics', 'radar_tracked_repos',
    'research_review_checkpoints'
  )
);

DROP TABLE IF EXISTS "ai_chat_messages";
DROP TABLE IF EXISTS "ai_chat_sessions";
DROP TYPE IF EXISTS "AiChatRole";
DROP TYPE IF EXISTS "AiChatSessionStatus";

RESET lock_timeout;
