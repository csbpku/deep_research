import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ERROR_CODES } from '@deep-research/shared/errors';
import { ReadingSessionStateSchema } from '@deep-research/shared/schemas';
import { apiHandler } from '@/lib/api-handler';
import { prisma } from '@/lib/db';
import { toApiErrorResponse } from '@/lib/errors';
import { knowledgePageUrl, previousReadingJudgments, readingRadarOrigin } from '@/lib/knowledge-provenance';
import { withRequestId } from '@/lib/log';
import { hasPublicRadarScore } from '@/lib/radar/score-validity';
import { requireReadingUser } from '@/lib/reading/auth';

export const dynamic = 'force-dynamic';

const RadarSummaryIdSchema = z.string().uuid().optional();

type RadarCandidateRow = {
  id: string;
  url: string;
  title: string;
  status: string;
  source: string;
  syncRunId: string | null;
  distilledScore: unknown;
  distilledTier: string | null;
  tags: string[];
  interpretation?: string | null;
  shareSource: { status: string } | null;
};

function isEligiblePublicRadar(radar: RadarCandidateRow, canonical: string): boolean {
  const radarCanonical = knowledgePageUrl(radar.url);
  if (!radarCanonical || radarCanonical !== canonical) return false;
  if (!['candidate', 'published'].includes(radar.status)) return false;
  if (radar.distilledTier === 'noise') return false;
  const sourceOk =
    (radar.source === 'daily' && Boolean(radar.syncRunId)) ||
    (radar.source === 'user' && radar.shareSource?.status === 'approved');
  if (!sourceOk) return false;
  if (radar.source === 'daily' && !hasPublicRadarScore(radar)) return false;
  return true;
}

function shapeSession(row: {
  clientId: string;
  documentUrl: string;
  title: string;
  documentVersion: string | null;
  state: unknown;
  updatedAt: Date;
}) {
  const parsedState = ReadingSessionStateSchema.safeParse(row.state);
  const state = parsedState.success ? parsedState.data : ReadingSessionStateSchema.parse({});
  return {
    clientId: row.clientId,
    deviceLabel: typeof state.deviceLabel === 'string' && state.deviceLabel ? state.deviceLabel : '其他设备',
    document: { url: row.documentUrl, title: row.title, version: row.documentVersion },
    state,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;

  const params = new URL(req.url).searchParams;
  const rawUrl = params.get('url') ?? '';
  const canonical = rawUrl && rawUrl.length <= 2048 ? knowledgePageUrl(rawUrl) : null;
  if (!canonical) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '请提供有效的网页地址',
      requestId,
    });
  }

  const rawRadarSummaryId = params.get('radarSummaryId') || undefined;
  const radarIdParsed = RadarSummaryIdSchema.safeParse(rawRadarSummaryId);
  if (!radarIdParsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '雷达摘要 ID 格式无效',
      requestId,
    });
  }

  let matchedRadar: RadarCandidateRow | null = null;
  if (radarIdParsed.data) {
    matchedRadar = await readingRadarOrigin(radarIdParsed.data, canonical);
  }
  if (!matchedRadar) {
    const noTrailingSlash = canonical.replace(/\/+$/u, '');
    const urlCandidates = [...new Set([canonical, rawUrl, noTrailingSlash, `${noTrailingSlash}/`])];
    const candidate = await prisma.summary.findFirst({
      where: {
        status: { in: ['candidate', 'published'] },
        AND: [
          { OR: [{ distilledTier: null }, { distilledTier: { not: 'noise' } }] },
          { OR: [{ canonicalUrl: { in: urlCandidates } }, { url: { in: urlCandidates } }] },
        ],
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        url: true,
        title: true,
        status: true,
        source: true,
        syncRunId: true,
        distilledScore: true,
        distilledTier: true,
        tags: true,
        interpretation: true,
        shareSource: { select: { status: true } },
      },
    });
    if (candidate && isEligiblePublicRadar(candidate, canonical)) {
      matchedRadar = candidate;
    }
  }

  let radarBrief: {
    summaryId: string;
    title: string;
    tier: string | null;
    interpretation: string | null;
    topics: Array<{ id: string; slug: string; name: string }>;
    detailUrl: string;
  } | null = null;

  if (matchedRadar) {
    const [interpretationRow, topicLinks] = await Promise.all([
      matchedRadar.interpretation !== undefined
        ? Promise.resolve({ interpretation: matchedRadar.interpretation })
        : prisma.summary.findUnique({
            where: { id: matchedRadar.id },
            select: { interpretation: true },
          }),
      prisma.topicCandidate.findMany({
        where: { summaryId: matchedRadar.id, topic: { enabled: true } },
        select: { topic: { select: { id: true, slug: true, name: true } } },
        take: 20,
      }),
    ]);

    radarBrief = {
      summaryId: matchedRadar.id,
      title: matchedRadar.title,
      tier: matchedRadar.distilledTier ?? null,
      interpretation: interpretationRow?.interpretation ?? null,
      topics: topicLinks.map((row) => row.topic),
      detailUrl: `/radar/${matchedRadar.id}`,
    };
  }

  const page = new URL(canonical);
  const topicIds = radarBrief ? radarBrief.topics.map((t) => t.id) : [];

  const [directNotes, topicNotes, sessionRows] = await Promise.all([
    previousReadingJudgments(user.id, canonical),
    topicIds.length > 0
      ? prisma.research.findMany({
          where: {
            authorId: user.id,
            status: { in: ['draft', 'published'] },
            OR: [
              { type: 'knowledge', knowledgeIndexText: { not: null } },
              { type: 'research', conclusion: { not: null } },
            ],
            researchTopics: {
              some: { topicId: { in: topicIds }, topic: { enabled: true } },
            },
          },
          orderBy: { updatedAt: 'desc' },
          take: 5,
          select: {
            id: true,
            title: true,
            conclusion: true,
            knowledgeIndexText: true,
            status: true,
            updatedAt: true,
            researchSources: {
              orderBy: { createdAt: 'asc' },
              take: 1,
              select: { canonicalKey: true, sourceRef: true },
            },
          },
        })
      : Promise.resolve([]),
    prisma.readingSession.findMany({
      where: {
        userId: user.id,
        documentUrl: { startsWith: `${page.origin}${page.pathname}` },
      },
      orderBy: { updatedAt: 'desc' },
      take: 20,
      select: {
        clientId: true,
        documentUrl: true,
        title: true,
        documentVersion: true,
        state: true,
        updatedAt: true,
      },
    }),
  ]);

  const seenNoteIds = new Set(directNotes.map((n) => n.id));
  const mergedTopicNotes = topicNotes
    .filter((row) => !seenNoteIds.has(row.id))
    .map((row) => {
      const source = row.researchSources[0];
      const ref =
        source?.sourceRef && typeof source.sourceRef === 'object' && !Array.isArray(source.sourceRef)
          ? (source.sourceRef as Record<string, unknown>)
          : {};
      return {
        id: row.id,
        title: row.title,
        conclusion: (row.conclusion || row.knowledgeIndexText || '').slice(0, 600),
        status: row.status,
        updatedAt: row.updatedAt.toISOString(),
        url: source?.canonicalKey ?? null,
        radarSummaryId: typeof ref.radarSummaryId === 'string' ? ref.radarSummaryId : null,
      };
    });

  const relatedNotes = [...directNotes, ...mergedTopicNotes].slice(0, 5);
  const matchedSession = sessionRows.find((row) => knowledgePageUrl(row.documentUrl) === canonical) ?? null;

  return NextResponse.json(
    {
      ok: true,
      canonicalUrl: canonical,
      radar: radarBrief,
      relatedNotes,
      latestSession: matchedSession ? shapeSession(matchedSession) : null,
      requestId,
    },
    { headers: { 'cache-control': 'private, no-store' } },
  );
});
