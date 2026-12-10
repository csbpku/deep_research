\timing on
\pset pager off
DO $$
DECLARE
  i integer;
  started timestamptz;
  elapsed double precision;
  query_vector halfvec;
BEGIN
  query_vector := ('[' || array_to_string(
    array_fill(0.125::real, ARRAY[1536]), ','
  ) || ']')::halfvec;
  started := clock_timestamp();
  FOR i IN 1..1000 LOOP
    PERFORM *
    FROM personal_knowledge_search(
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid,
      'alpha incident playbook'::text,
      query_vector,
      'benchmark-model'::varchar,
      4
    );
  END LOOP;
  elapsed := extract(epoch FROM clock_timestamp() - started) * 1000;
  -- This loop does not retain per-sample latency; report the mean as a
  -- conservative upper bound and leave percentile collection to psql \timing
  -- when a full distribution is required.
  RAISE NOTICE 'personal hybrid search: samples=1000 mean_ms_upper_bound=%',
    round((elapsed / 1000)::numeric, 3);
END
$$;
