-- A lossless token candidate index, not a second URL canonicalizer.
-- The reader applies the existing Python reference_tokens() to indexed tokens;
-- this preserves urllib tracking/fragment/Unicode behavior without SQL drift.
SET lock_timeout = '5s';
CREATE TABLE url_references (
 id bigserial PRIMARY KEY,
 lookup_key varchar(40) NOT NULL,
 source_table text NOT NULL,
 source_id text NOT NULL,
 reference_token text NOT NULL,
 token_kind varchar(16) NOT NULL,
 CONSTRAINT url_references_source_check CHECK (source_table IN ('comments', 'user_bookmarks', 'radar_feedback', 'radar_annotations', 'share_submissions', 'researches', 'research_sources', 'research_citations', 'ai_research_jobs', 'ai_research_sources', 'ai_chat_sessions', 'ai_chat_messages', 'ai_research_conversations', 'ai_research_conversation_messages', 'radar_submissions', 'topic_candidates', 'topic_issue_candidates', 'topic_proposal_candidates', 'topics', 'radar_tracked_repos')),
 CONSTRAINT url_references_kind_check CHECK (token_kind IN ('url','uuid','github_repo'))
);
CREATE INDEX url_references_lookup_key_idx ON url_references (lookup_key);
CREATE INDEX url_references_source_idx ON url_references (source_table, source_id);

-- An absent/false state fences readers while backfill or deployment is incomplete.
CREATE TABLE url_reference_state (
 id integer PRIMARY KEY DEFAULT 1 CHECK (id=1),
 ready boolean NOT NULL DEFAULT false
);

CREATE FUNCTION url_reference_url_key(token text) RETURNS varchar
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $key$
 WITH prefix AS (SELECT rtrim(split_part(split_part(token, '?', 1), '#', 1), '/.,;') AS value),
 parts AS (SELECT value, split_part(split_part(value,'://',2),'/',1) AS authority FROM prefix)
 SELECT CASE WHEN octet_length(value)=char_length(value)
 THEN 'u:' || md5(translate(value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'))
 WHEN authority<>'' AND octet_length(authority)=char_length(authority)
 THEN 'h:' || md5(translate(authority, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'))
 ELSE 'u:unicode' END FROM parts;
$key$;
CREATE FUNCTION url_reference_source_key(payload jsonb, keys text[]) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $key$
 SELECT jsonb_object_agg(key, payload->key)::text FROM unnest(keys) AS key;
$key$;
CREATE FUNCTION url_reference_tokens(payload jsonb, source_table text)
RETURNS TABLE(lookup_key varchar, reference_token text, token_kind varchar)
LANGUAGE plpgsql IMMUTABLE PARALLEL SAFE AS $tokens$
DECLARE
 text_value text;
 raw text;
 found text[];
 start_at integer := 1;
 position_at integer;
 whitespace text;
 url_pattern text;
 uuid_pattern constant text := '[0-9a-fA-F]{8}(-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}';
BEGIN
 IF source_table='user_bookmarks' AND COALESCE(payload->>'targetType','') NOT IN ('summary','radar_candidate') THEN RETURN; END IF;
 IF source_table='radar_tracked_repos' THEN
   IF payload->>'status' IS DISTINCT FROM 'pinned' THEN RETURN; END IF;
   -- Python applies casefold before tokenization for this synthetic URL,
   -- faithfully preserving even unusual ownerRepo query/Unicode contents.
   reference_token := 'https://github.com/' || COALESCE(payload->>'ownerRepo','None');
   lookup_key := url_reference_url_key(reference_token);
   token_kind := 'github_repo'; RETURN NEXT;
   payload := payload - 'url';
 END IF;
 text_value := (payload - 'id')::text;
 -- This is exactly CPython str.isspace(), independent of the DB locale's
 -- POSIX space classification. JSON escapes ASCII controls before extraction.
 SELECT string_agg(chr(cp),'') INTO whitespace FROM unnest(ARRAY[9,10,11,12,13,28,29,30,31,32,133,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288]) AS cp;
 url_pattern := 'https?://[^' || whitespace || $pattern$"<>\\)]+$pattern$;
 FOR found IN SELECT regexp_matches(text_value, url_pattern, 'g') LOOP
   raw := rtrim(rtrim(found[1], '.,;'), '/');
   lookup_key := url_reference_url_key(raw);
   reference_token := raw;
   token_kind := 'url'; RETURN NEXT;
 END LOOP;
 -- Keep one adjacent character on either side. Python performs the original
 -- Unicode-aware word-boundary check; SQL's locale cannot weaken that gate.
 LOOP
   position_at := regexp_instr(text_value, uuid_pattern, start_at);
   EXIT WHEN position_at=0;
   raw := substr(text_value, position_at, 36);
   lookup_key := 'i:' || lower(raw);
   reference_token := substr(text_value, greatest(1,position_at-1), 36 + CASE WHEN position_at>1 THEN 1 ELSE 0 END + 1);
   token_kind := 'uuid'; RETURN NEXT;
   start_at := position_at+36;
 END LOOP;
END;
$tokens$;
CREATE FUNCTION refresh_url_references(table_name text, row_key text, payload jsonb)
RETURNS void LANGUAGE plpgsql AS $refresh$
BEGIN
 IF row_key IS NULL THEN RAISE EXCEPTION 'missing URL-reference source key for %', table_name; END IF;
 DELETE FROM url_references WHERE source_table=table_name AND source_id=row_key;
 INSERT INTO url_references(lookup_key, source_table, source_id, reference_token, token_kind)
 SELECT DISTINCT token.lookup_key, table_name, row_key, token.reference_token, token.token_kind
 FROM url_reference_tokens(payload,table_name) AS token;
END;
$refresh$;
CREATE FUNCTION sync_url_references() RETURNS trigger LANGUAGE plpgsql AS $sync$
DECLARE
 keys text[] := TG_ARGV;
 payload jsonb;
 old_key text;
 new_key text;
BEGIN
 IF TG_OP='DELETE' OR TG_OP='UPDATE' THEN
   old_key := url_reference_source_key(to_jsonb(OLD),keys);
 END IF;
 IF TG_OP='DELETE' THEN
   DELETE FROM url_references WHERE source_table=TG_TABLE_NAME AND source_id=old_key;
   RETURN OLD;
 END IF;
 payload := to_jsonb(NEW);
 new_key := url_reference_source_key(payload,keys);
 IF TG_OP='UPDATE' AND old_key IS DISTINCT FROM new_key THEN
   DELETE FROM url_references WHERE source_table=TG_TABLE_NAME AND source_id=old_key;
 END IF;
 PERFORM refresh_url_references(TG_TABLE_NAME,new_key,payload);
 RETURN NEW;
END;
$sync$;
CREATE FUNCTION truncate_url_references() RETURNS trigger LANGUAGE plpgsql AS $sync$
BEGIN
 DELETE FROM url_references WHERE source_table=TG_TABLE_NAME;
 RETURN NULL;
END;
$sync$;
DO $install$
DECLARE table_name text; keys text[]; args text;
BEGIN
 FOREACH table_name IN ARRAY ARRAY['comments', 'user_bookmarks', 'radar_feedback', 'radar_annotations', 'share_submissions', 'researches', 'research_sources', 'research_citations', 'ai_research_jobs', 'ai_research_sources', 'ai_chat_sessions', 'ai_chat_messages', 'ai_research_conversations', 'ai_research_conversation_messages', 'radar_submissions', 'topic_candidates', 'topic_issue_candidates', 'topic_proposal_candidates', 'topics', 'radar_tracked_repos'] LOOP
   SELECT array_agg(a.attname ORDER BY k.ord) INTO keys FROM pg_index i
   CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ord)
   JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.attnum
   WHERE i.indrelid=table_name::regclass AND i.indisprimary;
   IF keys IS NULL THEN RAISE EXCEPTION 'missing reference source primary key: %',table_name; END IF;
   SELECT string_agg(quote_literal(key),',') INTO args FROM unnest(keys) AS key;
   EXECUTE format('CREATE TRIGGER sync_url_references AFTER INSERT OR UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION sync_url_references(%s)',table_name,args);
   EXECUTE format('CREATE TRIGGER truncate_url_references AFTER TRUNCATE ON %I FOR EACH STATEMENT EXECUTE FUNCTION truncate_url_references()',table_name);
 END LOOP;
END;
$install$;
RESET lock_timeout;
