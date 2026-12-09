-- Exact sliding windows with incremental expiry, not calendar user buckets.
-- Counters/entries are updated in the ledger transaction, including raw writes.
CREATE TABLE llm_budget_counters (
 id varchar(128) PRIMARY KEY,
 user_id uuid,
 period_days integer NOT NULL DEFAULT 0 CHECK(period_days>=0),
 used bigint NOT NULL DEFAULT 0 CHECK(used>=0),
 initialized boolean NOT NULL DEFAULT false
);
CREATE INDEX llm_budget_counters_user_idx ON llm_budget_counters(user_id);
CREATE TABLE llm_budget_counter_entries (
 counter_id varchar(128) NOT NULL,
 event_id uuid NOT NULL,
 tokens bigint NOT NULL CHECK(tokens>=0),
 expires_at timestamptz(3) NOT NULL,
 is_reservation boolean NOT NULL,
 PRIMARY KEY(counter_id,event_id),
 FOREIGN KEY(counter_id) REFERENCES llm_budget_counters(id) ON DELETE CASCADE ON UPDATE CASCADE
 -- Deliberately no event FK: its delete trigger removes contributions. This
 -- avoids an FK row-lock/advisory-lock inversion during lazy user bootstrap.
);
CREATE INDEX llm_budget_counter_entries_expiry_idx ON llm_budget_counter_entries(counter_id,expires_at);
CREATE INDEX llm_budget_counter_entries_event_idx ON llm_budget_counter_entries(event_id);

CREATE FUNCTION llm_budget_deadline(created timestamptz, expires timestamptz, status text, days integer)
RETURNS timestamptz LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $fn$
 SELECT CASE WHEN status='reserved' THEN expires
   WHEN status='settled' AND days>0 THEN ((created AT TIME ZONE 'UTC') + days*interval '1 day') AT TIME ZONE 'UTC'
   WHEN status='settled' THEN (date_trunc('day',created AT TIME ZONE 'UTC')+interval '1 day') AT TIME ZONE 'UTC'
 END;
$fn$;

CREATE FUNCTION llm_budget_refresh(counter_key varchar, at_time timestamptz)
RETURNS bigint LANGUAGE plpgsql AS $fn$
DECLARE amount bigint; expired record; result bigint;
BEGIN
 SELECT used INTO STRICT result FROM llm_budget_counters WHERE id=counter_key FOR UPDATE;
 -- Only expired contributions are visited via the expiry index; never SUM
 -- the ledger or all historical entries on the reservation hot path.
 FOR expired IN DELETE FROM llm_budget_counter_entries
   WHERE counter_id=counter_key AND (expires_at<at_time OR (is_reservation AND expires_at=at_time))
   RETURNING tokens LOOP
   result := result-expired.tokens;
 END LOOP;
 UPDATE llm_budget_counters SET used=result WHERE id=counter_key;
 RETURN result;
END;
$fn$;

CREATE FUNCTION llm_budget_initialize(counter_key varchar)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE counter llm_budget_counters; event record; deadline timestamptz; amount bigint; total bigint:=0;
 at_time timestamptz:=transaction_timestamp(); cutoff timestamptz;
BEGIN
 SELECT * INTO STRICT counter FROM llm_budget_counters WHERE id=counter_key FOR UPDATE;
 IF counter.initialized THEN RETURN; END IF;
 cutoff := CASE WHEN counter.period_days>0 THEN at_time-counter.period_days*interval '24 hours'
   ELSE date_trunc('day',at_time AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' END;
 FOR event IN SELECT * FROM llm_token_budget_events
   WHERE (counter.period_days=0 OR "userId"=counter.user_id)
     AND ((status='reserved' AND "expiresAt">at_time) OR (status='settled' AND "createdAt">=cutoff)) LOOP
   amount := CASE WHEN event.status='reserved' THEN event."reservedTokens" ELSE COALESCE(event."actualTokens",0) END;
   deadline := llm_budget_deadline(event."createdAt",event."expiresAt",event.status,counter.period_days);
   INSERT INTO llm_budget_counter_entries(counter_id,event_id,tokens,expires_at,is_reservation)
     VALUES(counter_key,event.id,amount,deadline,event.status='reserved');
   total := total+amount;
 END LOOP;
 UPDATE llm_budget_counters SET used=total,initialized=true WHERE id=counter_key;
END;
$fn$;

CREATE FUNCTION sync_llm_budget_counters() RETURNS trigger LANGUAGE plpgsql AS $fn$
DECLARE old_user uuid; new_user uuid; owner uuid; counter record; prior bigint; amount bigint;
 deadline timestamptz; event_key uuid; at_time timestamptz:=transaction_timestamp();
BEGIN
 -- During expand/backfill old writers remain durable in the ledger. New
 -- reserve calls are fenced until bootstrap takes the ledger write lock.
 IF NOT EXISTS(SELECT 1 FROM llm_budget_counters WHERE id='platform_daily' AND initialized) THEN
   IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
 END IF;
 IF TG_OP<>'INSERT' THEN old_user:=OLD."userId"; END IF;
 IF TG_OP<>'DELETE' THEN new_user:=NEW."userId"; END IF;
 -- Only per-user coordination is needed for lazy sliding-window bootstrap;
 -- the old global advisory mutex is gone. Counter row updates are atomic.
 FOR owner IN SELECT DISTINCT value FROM unnest(ARRAY[old_user,new_user]) value WHERE value IS NOT NULL ORDER BY value LOOP
   PERFORM pg_advisory_xact_lock(hashtext('llm-token-budget:user:'||owner::text));
 END LOOP;
 FOR counter IN SELECT * FROM llm_budget_counters
   WHERE initialized AND (id='platform_daily' OR user_id=ANY(ARRAY[old_user,new_user])) ORDER BY id FOR UPDATE LOOP
   PERFORM llm_budget_refresh(counter.id,at_time);
   IF TG_OP<>'INSERT' THEN
     prior:=NULL;
     DELETE FROM llm_budget_counter_entries WHERE counter_id=counter.id AND event_id=OLD.id RETURNING tokens INTO prior;
     IF prior IS NOT NULL THEN UPDATE llm_budget_counters SET used=used-prior WHERE id=counter.id; END IF;
   END IF;
   IF TG_OP='DELETE' THEN CONTINUE; END IF;
   IF counter.period_days>0 AND counter.user_id IS DISTINCT FROM new_user THEN CONTINUE; END IF;
   deadline:=llm_budget_deadline(NEW."createdAt",NEW."expiresAt",NEW.status,counter.period_days);
   IF deadline IS NULL OR deadline<at_time OR (NEW.status='reserved' AND deadline=at_time) THEN CONTINUE; END IF;
   amount:=CASE WHEN NEW.status='reserved' THEN NEW."reservedTokens" ELSE COALESCE(NEW."actualTokens",0) END;
   INSERT INTO llm_budget_counter_entries(counter_id,event_id,tokens,expires_at,is_reservation)
     VALUES(counter.id,NEW.id,amount,deadline,NEW.status='reserved');
   UPDATE llm_budget_counters SET used=used+amount WHERE id=counter.id;
 END LOOP;
 IF TG_OP='DELETE' THEN RETURN OLD; ELSE RETURN NEW; END IF;
END;
$fn$;
CREATE TRIGGER sync_llm_budget_counters AFTER INSERT OR UPDATE OR DELETE ON llm_token_budget_events
 FOR EACH ROW EXECUTE FUNCTION sync_llm_budget_counters();

CREATE FUNCTION reserve_llm_budget(event_key uuid, owner uuid, operation_name text, requested bigint,
 user_limit bigint, days integer, platform_limit bigint, ttl_seconds integer)
RETURNS void LANGUAGE plpgsql AS $fn$
DECLARE user_key varchar; used_tokens bigint; counter_key varchar; at_time timestamptz:=transaction_timestamp();
BEGIN
 IF NOT EXISTS(SELECT 1 FROM llm_budget_counters WHERE id='platform_daily' AND initialized) THEN
   RAISE EXCEPTION 'LLM budget counter backfill is not ready' USING ERRCODE='55000';
 END IF;
 IF user_limit>0 AND owner IS NOT NULL THEN
   PERFORM pg_advisory_xact_lock(hashtext('llm-token-budget:user:'||owner::text));
   user_key:='user:'||owner::text||':'||days::text;
   INSERT INTO llm_budget_counters(id,user_id,period_days) VALUES(user_key,owner,days) ON CONFLICT(id) DO NOTHING;
   PERFORM llm_budget_initialize(user_key);
 END IF;
 -- Lock/check all required scopes in stable order. Holds and both checks
 -- commit together; a later failure rolls the whole reservation back.
 FOR counter_key IN SELECT id FROM llm_budget_counters
   WHERE id=user_key OR (id='platform_daily' AND platform_limit>0) ORDER BY id FOR UPDATE LOOP
   used_tokens:=llm_budget_refresh(counter_key,at_time);
 END LOOP;
 IF user_key IS NOT NULL THEN
   SELECT used INTO used_tokens FROM llm_budget_counters WHERE id=user_key;
   IF used_tokens+requested>user_limit THEN
     RAISE EXCEPTION USING ERRCODE='P0429', MESSAGE=json_build_object('scope','user','used',used_tokens,'limit',user_limit,'requested',requested)::text;
   END IF;
 END IF;
 IF platform_limit>0 THEN
   SELECT used INTO used_tokens FROM llm_budget_counters WHERE id='platform_daily';
   IF used_tokens+requested>platform_limit THEN
     RAISE EXCEPTION USING ERRCODE='P0429', MESSAGE=json_build_object('scope','platform_daily','used',used_tokens,'limit',platform_limit,'requested',requested)::text;
   END IF;
 END IF;
 INSERT INTO llm_token_budget_events(id,"userId",operation,"reservedTokens",status,"expiresAt","createdAt")
 VALUES(event_key,owner,left(operation_name,120),requested,'reserved',at_time+ttl_seconds*interval '1 second',at_time);
END;
$fn$;

-- TRUNCATE has the same empty-ledger quota meaning as the legacy SUM gate.
-- Normal operation never truncates the audit ledger; this also keeps isolated
-- fixture resets and explicitly authorized restores internally consistent.
CREATE FUNCTION truncate_llm_budget_counters() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 DELETE FROM llm_budget_counter_entries;
 UPDATE llm_budget_counters SET used=0;
 RETURN NULL;
END;
$fn$;
CREATE TRIGGER truncate_llm_budget_counters AFTER TRUNCATE ON llm_token_budget_events
 FOR EACH STATEMENT EXECUTE FUNCTION truncate_llm_budget_counters();
CREATE FUNCTION delete_llm_user_counters() RETURNS trigger LANGUAGE plpgsql AS $fn$
BEGIN
 DELETE FROM llm_budget_counters WHERE user_id=OLD.id;
 RETURN OLD;
END;
$fn$;
CREATE TRIGGER delete_llm_user_counters AFTER DELETE ON users
 FOR EACH ROW EXECUTE FUNCTION delete_llm_user_counters();
