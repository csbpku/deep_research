// Owner-scoped history read: one Prisma SQL snapshot, no FastAPI hop or report bodies.

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { ERROR_CODES } from '@deep-research/shared/errors';
import { apiHandler } from '../../../../lib/api-handler';
import { requireUser } from '../../../../lib/auth/session';
import { toApiErrorResponse } from '../../../../lib/errors';
import { withRequestId } from '../../../../lib/log';
import { prisma } from '../../../../lib/db';
import { Prisma } from '@prisma/client';

const QuerySchema = z.object({
  status: z.string().min(1).max(64).optional(),
  limit: z
    .string()
    .regex(/^[0-9]+$/u)
    .transform((v) => Math.min(100, Math.max(1, parseInt(v, 10))))
    .optional(),
  offset: z
    .string()
    .regex(/^[0-9]+$/u)
    .transform((v) => Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, parseInt(v, 10))))
    .optional(),
});

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const u = await requireUser(req);
  if (u instanceof NextResponse) return u;

  const url = new URL(req.url);
  const parsed = QuerySchema.safeParse({
    status: url.searchParams.get('status') ?? undefined,
    limit: url.searchParams.get('limit') ?? undefined,
    offset: url.searchParams.get('offset') ?? undefined,
  });
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '查询参数错误',
      requestId,
      details: parsed.error.flatten(),
    });
  }
  const { status, limit, offset } = parsed.data;

  const statuses = status?.split(',').map(value => value.trim()).filter(Boolean) ?? [];
  if (statuses.some(value => !['queued', 'running', 'succeeded', 'partial', 'failed', 'cancelled'].includes(value)))
    return toApiErrorResponse({ code: ERROR_CODES.VALIDATION_FAILED, message: '任务状态无效', requestId });
  const pageSize = limit ?? 20;
  const pageOffset = offset ?? 0;
  const filter = Prisma.sql`j."requesterId" = ${u.id}::uuid ${statuses.length ? Prisma.sql`AND j.status::text IN (${Prisma.join(statuses)})` : Prisma.empty}`;
  type Item = { jobId: string; [key: string]: unknown };
  const [result] = await prisma.$queryRaw<Array<{ items: Item[]; total: number }>>(Prisma.sql`
    WITH page AS (
      SELECT j.id AS "jobId", j.topic, j.status, j."currentStep", j."reportType", j."reportLength",
        (COALESCE(j."outputText", '') <> '' OR j."draftResearchId" IS NOT NULL) AS "hasReport",
        jsonb_array_length(j."partialSources") AS "capturedSourcesCount",
        CASE WHEN strpos(COALESCE(NULLIF(j."outputText", ''), LEFT(d.body,4000), ''), '报告模型没有返回可发布的研究正文') > 0
          AND strpos(COALESCE(NULLIF(j."outputText", ''), LEFT(d.body,4000), ''), '研究结论：待补写') > 0 THEN 'evidence_only'
          WHEN btrim(COALESCE(j."outputText", '')) <> '' OR j."draftResearchId" IS NOT NULL THEN 'report' ELSE 'none' END AS "deliverableStatus",
        CASE WHEN jsonb_typeof(j."reviewDetails"->'status')='string' THEN j."reviewDetails"->>'status' END AS "reviewStatus",
        j."sourcePolicy", j."sourceRefs", j."tokenInputTotal",
        j."tokenOutputTotal", j."costCents", j."draftResearchId",
        CASE WHEN d.status = 'published' THEN d.id END AS "publishedResearchId",
        j."errorCode", j."errorMessage", j."errorDetails", j."createdAt", j."updatedAt", j."completedAt"
      FROM ai_research_jobs j LEFT JOIN researches d ON d.id = j."draftResearchId"
      WHERE ${filter} ORDER BY j."createdAt" DESC, j.id DESC LIMIT ${pageSize} OFFSET ${pageOffset}
    ) SELECT (SELECT count(*)::int FROM ai_research_jobs j WHERE ${filter}) AS total,
      COALESCE((SELECT jsonb_agg(to_jsonb(page)) FROM page), '[]'::jsonb) AS items
  `);
  return NextResponse.json({
    items: result.items, total: result.total, limit: pageSize, offset: pageOffset,
  });
});
