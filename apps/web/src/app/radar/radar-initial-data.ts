import { Prisma, type PrismaClient } from '@prisma/client';
import { prisma } from '@/lib/db';
import { getCurrentUser } from '@/lib/auth/session';
import { aggregateFeedbacks, shapeCandidate } from '@/lib/radar/shape';
import { RADAR_LIST_ORDER_BY } from '@/lib/radar/judgment-score';
import { RADAR_PUBLIC_REVIEW_WHERE } from '@/lib/radar/visibility';
import { RADAR_JUDGMENT_FEEDBACK_TYPES, SUMMARY_STATUS } from '@deep-research/shared/states';

export type RadarInitialSearchParams = Record<string, string | string[] | undefined>;

type RadarDb = PrismaClient;

/** Keep the server-rendered first page aligned with the API's public gate. */
export async function loadRadarInitialData(
  searchParams: RadarInitialSearchParams,
  db: RadarDb = prisma,
) {
  const user = await getCurrentUser();
  const qualityParam = searchParams.quality;
  const quality = (Array.isArray(qualityParam) ? qualityParam : qualityParam ? qualityParam.split(',') : [])
    .filter((value) => value === 'collection' || value === 'deep_read' || value === 'skim');
  const effectiveQuality = quality.length > 0 ? quality : ['deep_read', 'skim'];
  const q = typeof searchParams.q === 'string' ? searchParams.q : '';
  const page = Math.max(1, Number(searchParams.page) || 1);
  const perPage = Math.min(100, Math.max(1, Number(searchParams.per_page) || 20));
  const judged = searchParams.judged === '1';

  const where: Prisma.SummaryWhereInput = {
    status: { in: [SUMMARY_STATUS.CANDIDATE, SUMMARY_STATUS.PUBLISHED] },
    AND: [
      {
        OR: [
          { source: 'daily', syncRunId: { not: null } },
          { source: 'user', shareSource: { is: { status: 'approved' } } },
        ],
      },
      {
        OR: [
          { source: 'user', shareSource: { is: { status: 'approved' } } },
          {
            AND: [
              { source: 'daily', syncRunId: { not: null }, isPublicScoreValid: true },
              {
                OR: [
                  { distilledTier: 'skim' },
                  {
                    AND: [
                      { distilledTier: { in: ['collection', 'deep_read'] } },
                      {
                        OR: [
                          { tags: { has: 'external_reading' } },
                          RADAR_PUBLIC_REVIEW_WHERE,
                        ],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      },
      { OR: effectiveQuality.map((tier) => ({ distilledTier: tier })) },
      { NOT: { tags: { has: 'repo_digest' } } },
      ...(judged
        ? [user?.id
          ? { feedbacks: { some: { userId: user.id, feedbackType: { in: [...RADAR_JUDGMENT_FEEDBACK_TYPES] } } } }
          : { id: { in: [] } }]
        : []),
      ...(q
        ? [{
          OR: [
            { title: { contains: q, mode: 'insensitive' as const } },
            { url: { contains: q, mode: 'insensitive' as const } },
            { interpretation: { contains: q, mode: 'insensitive' as const } },
            { tags: { hasSome: [q] } },
          ],
        }]
        : []),
    ],
  };

  const [rawItems, total] = await Promise.all([
    db.summary.findMany({
      where,
      orderBy: [...RADAR_LIST_ORDER_BY],
      skip: (page - 1) * perPage,
      take: perPage,
      select: {
        id: true,
        title: true,
        excerpt: true,
        url: true,
        tags: true,
        status: true,
        summaryDate: true,
        publishedAt: true,
        createdAt: true,
        updatedAt: true,
        interpretation: true,
        scoreReason: true,
        scoreVersion: true,
        originalKind: true,
        relevanceScore: true,
        timelinessScore: true,
        sourceQualityScore: true,
        distilledScore: true,
        distilledTier: true,
        selectionReason: true,
        sortOrder: true,
        syncRunId: true,
        source: true,
        enrichmentStatus: true,
        readerQualityStatus: true,
        readerQualityDetails: true,
        contentReviewStatus: true,
        contentReviewRound: true,
        contentReviewDetails: true,
        renderReviewStatus: true,
        renderReviewRound: true,
        sharedBy: { select: { id: true, name: true } },
        syncRun: {
          select: {
            id: true,
            completedAt: true,
            source: { select: { sourceType: true, name: true } },
          },
        },
        _count: { select: { comments: true } },
        topicLinks: {
          select: { topic: { select: { id: true, slug: true, name: true, tier: true } } },
          take: 6,
        },
        issueCandidates: {
          where: { issue: { status: 'active' } },
          select: {
            issue: {
              select: {
                id: true,
                title: true,
                kind: true,
                importanceScore: true,
                topicId: true,
                topic: { select: { id: true, slug: true, name: true } },
              },
            },
          },
          take: 6,
        },
      },
    }),
    db.summary.count({ where }),
  ]);

  const summaryIds = rawItems.map((item) => item.id);
  const feedbacks = user?.id
    ? await aggregateFeedbacks(db as PrismaClient, summaryIds, user.id)
    : new Map();
  const emptyCounts = {
    useful: 0, inaccurate: 0, used: 0, favorite: 0, suggest_research: 0,
    read: 0, later: 0, pilot: 0,
  };
  return {
    page,
    perPage,
    total,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
    items: rawItems.map((item) => {
      const feedback = feedbacks.get(item.id) ?? { counts: emptyCounts, mine: [] };
      return shapeCandidate({
        summary: { ...item, body: item.excerpt },
        feedbackCounts: feedback.counts,
        myFeedbacks: feedback.mine,
        includeBody: false,
      });
    }),
  };
}

export function radarInitialQueryKey(searchParams: RadarInitialSearchParams) {
  const view = searchParams.view === 'source' || searchParams.view === 'highlights'
    ? searchParams.view
    : 'ranked';
  const quality = String(searchParams.quality ?? '')
    .split(',')
    .map((value) => value === 'collection' ? 'deep_read' : value)
    .filter((value) => value === 'deep_read' || value === 'skim');
  return [
    'radar',
    view,
    String(searchParams.q ?? ''),
    String(searchParams.source ?? ''),
    (quality.length > 0 ? quality : ['deep_read', 'skim']).join(','),
    String(searchParams.date ?? 'all'),
    Math.max(1, Number(searchParams.page) || 1),
    searchParams.per_page === 'all'
      ? 100
      : [20, 50, 100].includes(Number(searchParams.per_page))
        ? Number(searchParams.per_page)
        : 20,
    searchParams.judged === '1',
  ] as const;
}
