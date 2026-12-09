-- Install synchronous triggers first (previous migration), then backfill.
-- Row locks serialize backfill with INSERT/UPDATE/DELETE and block TRUNCATE;
-- EvalPlanQual reads the newest row after a concurrent update. A deleted row
-- cannot be resurrected by an old backfill snapshot. No historical data is purged.
-- Use the documented maintenance window; busy writers fail this migration
-- rather than publishing a partially trustworthy index.
SET lock_timeout = '5s';
DO $backfill$
DECLARE table_name text; keys text[]; source_record record;
BEGIN
 FOREACH table_name IN ARRAY ARRAY['comments', 'user_bookmarks', 'radar_feedback', 'radar_annotations', 'share_submissions', 'researches', 'research_sources', 'research_citations', 'ai_research_jobs', 'ai_research_sources', 'ai_chat_sessions', 'ai_chat_messages', 'ai_research_conversations', 'ai_research_conversation_messages', 'radar_submissions', 'topic_candidates', 'topic_issue_candidates', 'topic_proposal_candidates', 'topics', 'radar_tracked_repos'] LOOP
   SELECT array_agg(a.attname ORDER BY k.ord) INTO keys FROM pg_index i
   CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
   JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
   WHERE i.indrelid=table_name::regclass AND i.indisprimary;
   FOR source_record IN EXECUTE format('SELECT to_jsonb(t) AS payload FROM %I t FOR UPDATE OF t',table_name) LOOP
     PERFORM refresh_url_references(table_name,url_reference_source_key(source_record.payload,keys),source_record.payload);
   END LOOP;
 END LOOP;
END;
$backfill$;
-- This becomes visible atomically with the complete backfill, never before it.
INSERT INTO url_reference_state(id,ready) VALUES (1,true)
 ON CONFLICT (id) DO UPDATE SET ready=EXCLUDED.ready;
RESET lock_timeout;
