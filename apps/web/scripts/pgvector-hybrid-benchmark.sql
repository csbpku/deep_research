-- Run only on an explicitly provisioned pgvector/pgvector:pg16-alpine host.
-- This benchmark is self-contained and rolls back its synthetic rows.
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TEMP TABLE p22_hybrid_docs (
  id uuid PRIMARY KEY,
  owner_id uuid NOT NULL,
  doc_type text NOT NULL,
  status text NOT NULL,
  title text NOT NULL,
  body text NOT NULL,
  embedding halfvec(1536) NOT NULL,
  search_tsv tsvector GENERATED ALWAYS AS (
    to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(body, ''))
  ) STORED
) ON COMMIT DROP;

CREATE INDEX ON p22_hybrid_docs (owner_id, doc_type, status);
CREATE INDEX ON p22_hybrid_docs USING gin (search_tsv);
CREATE INDEX ON p22_hybrid_docs USING hnsw (embedding halfvec_cosine_ops)
  WHERE owner_id = '11111111-1111-4111-8111-111111111111'::uuid;

INSERT INTO p22_hybrid_docs
SELECT
  gen_random_uuid(),
  CASE WHEN row_number() OVER () % 100 = 0
    THEN '11111111-1111-4111-8111-111111111111'::uuid
    ELSE '22222222-2222-4222-8222-222222222222'::uuid
  END,
  'knowledge',
  'draft',
  'vector retrieval benchmark ' || g,
  'private knowledge benchmark document ' || g,
  ('[' || array_to_string(array_fill(0.125::real, ARRAY[1536]), ',') || ']')::halfvec
FROM generate_series(1, 50000) AS g;
ANALYZE p22_hybrid_docs;

EXPLAIN (ANALYZE, BUFFERS)
WITH owner_rows AS MATERIALIZED (
  SELECT id, search_tsv, embedding
  FROM p22_hybrid_docs
  WHERE owner_id = '11111111-1111-4111-8111-111111111111'
    AND doc_type = 'knowledge'
    AND status = 'draft'
)
SELECT id
FROM owner_rows
WHERE search_tsv @@ websearch_to_tsquery('simple', 'vector retrieval')
   OR embedding <=> ('[' || array_to_string(array_fill(0.125::real, ARRAY[1536]), ',') || ']')::halfvec < 0.9
ORDER BY embedding <=> ('[' || array_to_string(array_fill(0.125::real, ARRAY[1536]), ',') || ']')::halfvec
LIMIT 4;

ROLLBACK;
