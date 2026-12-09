import { createHash } from 'node:crypto';
import { prisma } from '../db';

export interface JobProgress {
  jobId: string; topic: string; status: string; finalStatus: string;
  currentStep: string | null; sourcesCount: number; partialSourcesCount: number;
  failedSourcesCount: number; errorStage: string | null; errorCode: string | null;
  errorMessage: string | null; draftResearchId: string | null;
  tokenInputTotal: number; tokenOutputTotal: number; costCents: number;
  review: { status?: string; phase?: string } | null;
  researchProgress: Record<string, unknown> | null;
}

/** Fresh ownership AND disabled-user check, with no report/evidence bodies. */
export async function readJobProgress(jobId: string, userId: string): Promise<JobProgress | null> {
  const rows = await prisma.$queryRaw<JobProgress[]>`
    SELECT j.id AS "jobId", j.topic, 'stored' AS status, j.status::text AS "finalStatus",
      j."currentStep"::text AS "currentStep",
      jsonb_array_length(j."partialSources")::int AS "sourcesCount",
      jsonb_array_length(j."partialSources")::int AS "partialSourcesCount",
      jsonb_array_length(j."failedSources")::int AS "failedSourcesCount",
      CASE WHEN j.status IN ('failed', 'partial') THEN j."currentStep"::text END AS "errorStage",
      j."errorCode", j."errorMessage", j."draftResearchId",
      j."tokenInputTotal", j."tokenOutputTotal", j."costCents",
      jsonb_strip_nulls(jsonb_build_object(
        'status', COALESCE(j."reviewStatus", j."reviewDetails"->>'status'),
        'phase', j."reviewDetails"->>'phase', 'error', j."reviewDetails"->>'error',
        'error_code', j."reviewDetails"->>'error_code')) AS review,
      j."reviewDetails"->'research_progress' AS "researchProgress"
    FROM ai_research_jobs j JOIN users u ON u.id = j."requesterId"
    WHERE j.id = ${jobId}::uuid AND u.id = ${userId}::uuid AND u."disabledAt" IS NULL
  `;
  return rows[0] ?? null;
}

export function progressResponse(request: Request, snapshot: JobProgress): Response {
  const body = JSON.stringify(snapshot);
  const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
  const headers = { etag, 'cache-control': 'private, no-cache', 'content-type': 'application/json' };
  return request.headers.get('if-none-match')?.split(',').map(value => value.trim()).includes(etag)
    ? new Response(null, { status: 304, headers })
    : new Response(body, { headers });
}
