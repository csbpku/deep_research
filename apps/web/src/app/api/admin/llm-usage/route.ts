import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { apiHandler } from '@/lib/api-handler';
import { requireAdmin } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { withRequestId } from '@/lib/log';
import { costCoverage } from '@/app/admin/llm-usage/cost-coverage';
import {
  buildDailyBreakdown,
  buildFailureBreakdown,
  buildModelBreakdown,
  buildOperationBreakdown,
  buildUserBreakdown,
  type UsageRow,
} from '@/lib/llm-usage/summary';

const MAX_LIMIT = 200;

function parsedPositiveInt(value: string | null, fallback: number, maximum: number): number {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? Math.min(parsed, maximum) : fallback;
}

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;

  const requestId = withRequestId(req.headers);
  const url = new URL(req.url);
  const days = parsedPositiveInt(url.searchParams.get('days'), 7, 90);
  const limit = parsedPositiveInt(url.searchParams.get('limit'), 100, MAX_LIMIT);
  const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  const where = { createdAt: { gte: since } };

  const [items, aggregates, trendItems] = await Promise.all([
    prisma.llmUsageEvent.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        operation: true,
        provider: true,
        requestedModel: true,
        actualModel: true,
        fallbackModel: true,
        usedFallback: true,
        status: true,
        errorKind: true,
        inputTokens: true,
        outputTokens: true,
        costCents: true,
        latencyMs: true,
        createdAt: true,
        userId: true,
      },
    }),
    prisma.llmUsageEvent.aggregate({
      where,
      _count: { _all: true },
      _sum: { inputTokens: true, outputTokens: true, costCents: true },
    }),
    prisma.llmUsageEvent.findMany({
      where,
      select: {
        operation: true,
        requestedModel: true,
        status: true,
        usedFallback: true,
        errorKind: true,
        inputTokens: true,
        outputTokens: true,
        costCents: true,
        createdAt: true,
        userId: true,
      },
    }),
  ]);

  const [fallbackCount, failureCount] = await Promise.all([
    prisma.llmUsageEvent.count({ where: { ...where, usedFallback: true } }),
    prisma.llmUsageEvent.count({ where: { ...where, status: 'failed' } }),
  ]);

  const rows: UsageRow[] = trendItems;
  const dayFormatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });

  const userBreakdown = buildUserBreakdown(rows);
  const memberIds = userBreakdown
    .map((entry) => entry.userId)
    .filter((id): id is string => id !== null);
  // Attribution is a display concern here: unknown ids simply do not resolve
  // and the row keeps its "未归属" label instead of failing the whole request.
  const members = memberIds.length === 0
    ? []
    : await prisma.user.findMany({
        where: { id: { in: memberIds } },
        select: { id: true, name: true, email: true },
      });

  return NextResponse.json({
    days,
    generatedAt: new Date().toISOString(),
    summary: {
      calls: aggregates._count._all,
      inputTokens: aggregates._sum.inputTokens ?? 0,
      outputTokens: aggregates._sum.outputTokens ?? 0,
      knownCostCents: aggregates._sum.costCents ?? 0,
      ...costCoverage(trendItems),
      fallbackCount,
      failureCount,
    },
    operationBreakdown: buildOperationBreakdown(rows),
    modelBreakdown: buildModelBreakdown(rows),
    daily: buildDailyBreakdown(rows, dayFormatter),
    failureBreakdown: buildFailureBreakdown(rows),
    userBreakdown,
    members,
    items: items.map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })),
    requestId,
  });
});
