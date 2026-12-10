# Optional pgvector personal search

The default stack remains `postgres:16-alpine`. Enable native personal semantic
search only on a planned maintenance window:

1. Replace the PostgreSQL image in the deployment override with
   `pgvector/pgvector:pg16-alpine`.
2. Apply `infra/pgvector/local-semantic-schema.sql` as the database owner.
3. Set `PGVECTOR_PERSONAL_SEARCH_ENABLED=1` and configure the approved
   external embedding provider through the AI Engine's existing provider
   configuration. Do not point this path at an arbitrary URL.
4. The search SQL always filters on the authenticated owner, `knowledge` type,
   `draft` status, and a non-null confirmed index text. Prisma rehydrates every
   returned id under the same predicates before it is shown.

The API is external. No local PyTorch model or second embedding container is
introduced.
