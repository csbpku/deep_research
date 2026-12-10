-- Explicit opt-in migration for a pgvector/pgvector:pg16-alpine host.
-- Keep this outside Prisma migrations so the default PostgreSQL image stays
-- deployable with the feature off.
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS "personal_knowledge_embeddings" (
  "researchId" uuid PRIMARY KEY,
  "ownerId" uuid NOT NULL,
  "model" varchar(160) NOT NULL,
  "contentHash" char(64) NOT NULL,
  "embedding" halfvec(1536) NOT NULL,
  "indexedAt" timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "personal_knowledge_embeddings_researchId_fkey"
    FOREIGN KEY ("researchId") REFERENCES "researches"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX IF NOT EXISTS "personal_knowledge_embeddings_owner_idx"
  ON "personal_knowledge_embeddings" ("ownerId", "indexedAt" DESC);

CREATE INDEX IF NOT EXISTS "personal_knowledge_embeddings_hnsw_idx"
  ON "personal_knowledge_embeddings"
  USING hnsw ("embedding" halfvec_cosine_ops);

CREATE OR REPLACE FUNCTION personal_knowledge_search(
  p_owner uuid,
  p_query text,
  p_embedding halfvec,
  p_model varchar,
  p_limit integer
) RETURNS TABLE ("researchId" uuid, score double precision)
LANGUAGE sql STABLE PARALLEL SAFE AS $$
  SELECT ranked.id, ranked.score
  FROM (
    SELECT r.id,
      (0.72 * (1 - (e.embedding <=> p_embedding))
        + 0.28 * ts_rank_cd(
          r.search_tsv,
          websearch_to_tsquery('simple', left(p_query, 2000))
        ))::double precision AS score,
      r."updatedAt"
    FROM researches r
    JOIN personal_knowledge_embeddings e
      ON e."researchId" = r.id
     AND e."ownerId" = r."authorId"
     AND e.model = p_model
    WHERE r."authorId" = p_owner
      AND r.type = 'knowledge'
      AND r.status = 'draft'
      AND r."knowledgeIndexText" IS NOT NULL
  ) AS ranked
  ORDER BY ranked.score DESC, ranked."updatedAt" DESC, ranked.id
  LIMIT greatest(1, least(p_limit, 8));
$$;
