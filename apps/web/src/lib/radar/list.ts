import type { Prisma } from '@prisma/client';
import { RADAR_JUDGMENT_FEEDBACK_TYPES, SUMMARY_STATUS } from '@deep-research/shared/states';
import type { SessionUser } from '../auth/session';
import { prisma } from '../db';
import { PublicRadarListQuery } from '../schemas';
import { RADAR_LIST_ORDER_BY } from './judgment-score';
import { aggregateFeedbacks, matchesQuery, normalizeRadarQuery, shapeCandidate } from './shape';
import {
  RADAR_ARTICLE_SOURCE_TYPES,
  RADAR_COMMUNITY_SOURCE_TYPES,
  RADAR_RESEARCH_SOURCE_TYPES,
} from './source-labels';

type RadarQuery = ReturnType<typeof PublicRadarListQuery.parse>;
type Viewer = Pick<SessionUser, 'id' | 'role'> | null;

export function parseRadarListQuery(params: URLSearchParams) {
  const sources = params.getAll('sourceType');
  const quality = params.getAll('quality').flatMap(value => value.split(','));
  return PublicRadarListQuery.safeParse({
    q: params.get('q') ?? undefined,
    sourceType: sources.length ? sources : undefined,
    status: params.get('status') ?? undefined,
    quality: quality.length ? quality : undefined,
    dateFrom: params.get('dateFrom') ?? undefined,
    page: params.get('page') ?? undefined,
    per_page: params.get('per_page') ?? undefined,
    includeTotal: params.get('includeTotal') ?? undefined,
    includeFeedback: params.get('includeFeedback') ?? undefined,
    judged: params.get('judged') ?? undefined,
  });
}

const approvedShare = {
  source: 'user', shareSource: { is: { status: 'approved' } },
} satisfies Prisma.SummaryWhereInput;

function sourceFilter(selectedSource: string): Prisma.SummaryWhereInput[] {
  const hackerNewsSource = {
    name: { contains: 'Hacker News', mode: 'insensitive' as Prisma.QueryMode },
  } satisfies Prisma.RadarSourceWhereInput;
  const articleSource = {
    AND: [
      { sourceType: { in: [...RADAR_ARTICLE_SOURCE_TYPES] } },
      { NOT: hackerNewsSource },
    ],
  } satisfies Prisma.RadarSourceWhereInput;
  const communitySource = {
    OR: [
      { sourceType: { in: [...RADAR_COMMUNITY_SOURCE_TYPES] } },
      {
        AND: [
          { sourceType: { in: [...RADAR_ARTICLE_SOURCE_TYPES] } },
          hackerNewsSource,
        ],
      },
    ],
  } satisfies Prisma.RadarSourceWhereInput;

  if (selectedSource === 'shared') return [approvedShare];
  const source = selectedSource === 'github'
    ? { sourceType: { startsWith: 'github' } }
    : selectedSource === 'research'
      ? { sourceType: { in: [...RADAR_RESEARCH_SOURCE_TYPES] } }
      : selectedSource === 'articles'
        ? articleSource
        : selectedSource === 'community'
          ? communitySource
          : { sourceType: selectedSource };
  const automatic = { syncRun: { source } };
  return selectedSource === 'articles' || selectedSource === 'web_share'
    ? [automatic, approvedShare]
    : [automatic];
}

function qualityFilter(quality: RadarQuery['quality'], admin: boolean): Prisma.SummaryWhereInput | null {
  const values = Array.isArray(quality) ? quality : [quality];
  if (values.includes('all')) return null;
  const tiers = new Set<'collection' | 'deep_read' | 'skim' | 'noise'>();
  for (const value of values) {
    if (value === 'valuable' || value === 'collection' || value === 'deep_read') {
      tiers.add('collection');
      tiers.add('deep_read');
    } else if (value === 'skim' || (admin && value === 'noise')) {
      tiers.add(value);
    }
  }
  const OR: Prisma.SummaryWhereInput[] = [];
  if (tiers.size) OR.push({ distilledTier: { in: [...tiers] } });
  if (values.includes('pending')) OR.push({ distilledTier: null });
  // A member requesting only noise must get an empty list, never an unfiltered one.
  return OR.length ? { OR } : { id: { in: [] } };
}

function listWhere(query: RadarQuery, viewer: Viewer): Prisma.SummaryWhereInput {
  const { q, sourceType, status, quality, dateFrom, judged } = query;
  const admin = viewer?.role === 'admin';
  const sources = Array.isArray(sourceType) ? sourceType : sourceType ? [sourceType] : [];
  // Only explicit governance requests may see incomplete automatic entries.
  const governance = admin && status && !judged;
  const automatic: Prisma.SummaryWhereInput = { source: 'daily', syncRunId: { not: null } };
  if (!governance) {
    automatic.isPublicScoreValid = true;
    automatic.distilledTier = { in: ['skim', 'collection', 'deep_read'] };
  }

  const filters: Prisma.SummaryWhereInput[] = [
    { OR: [automatic, approvedShare] },
    // Stored projection also excludes historical issue/PR/release URLs with a null kind.
    { isReaderItem: true },
    { NOT: { tags: { has: 'repo_digest' } } },
  ];
  if (sources.length) filters.push({ OR: sources.flatMap(sourceFilter) });
  const tiers = qualityFilter(quality, admin);
  if (tiers) filters.push(tiers);
  if (judged) {
    filters.push(viewer?.id
      ? { feedbacks: { some: { userId: viewer.id, feedbackType: { in: [...RADAR_JUDGMENT_FEEDBACK_TYPES] } } } }
      : { id: { in: [] } });
  }
  if (dateFrom) filters.push({ createdAt: { gte: dateFrom } });
  if (q) {
    const terms = [...new Set([q, normalizeRadarQuery(q)])];
    filters.push({
      OR: [
        ...terms.flatMap(contains => [
          { title: { contains, mode: 'insensitive' as const } },
          { interpretation: { contains, mode: 'insensitive' as const } },
        ]),
        { url: { contains: q, mode: 'insensitive' } },
        { tags: { hasSome: terms } },
      ],
    });
  }
  return {
    status: status ?? { in: [SUMMARY_STATUS.CANDIDATE, SUMMARY_STATUS.PUBLISHED] },
    AND: filters,
  };
}

/** The page and API share all filtering, pagination, redaction and feedback projection. */
export async function loadRadarList(query: RadarQuery, viewer: Viewer) {
  const { page, per_page: perPage, includeTotal, includeFeedback, q } = query;
  const where = listWhere(query, viewer);
  const [rows, count] = await Promise.all([
    prisma.summary.findMany({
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
        syncRunId: true,
        source: true,
        sharedBy: { select: { id: true, name: true } },
        syncRun: {
          select: {
            id: true,
            completedAt: true,
            source: { select: { sourceType: true, name: true } },
          },
        },
        _count: { select: { comments: true } },
        // ADR 0010: 雷达候选附带的专题与热点议题标签
        topicLinks: {
          select: {
            topic: {
              select: { id: true, slug: true, name: true, tier: true },
            },
          },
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
    includeTotal ? prisma.summary.count({ where }) : null,
  ]);
  const items = q ? rows.filter(({ title, url, interpretation, tags }) =>
    matchesQuery({ query: q, title, url, interpretation, tags }),
  ) : rows;
  const feedback = includeFeedback && viewer?.id
    ? await aggregateFeedbacks(prisma, items.map(item => item.id), viewer.id)
    : undefined;
  const total = count ?? 0;
  return {
    page,
    perPage,
    total,
    totalPages: Math.max(1, Math.ceil(total / perPage)),
    items: items.map(item => {
      const entry = feedback?.get(item.id);
      return shapeCandidate({
        summary: { ...item, body: item.excerpt },
        feedbackCounts: entry?.counts,
        myFeedbacks: entry?.mine,
        includeBody: false,
      });
    }),
  };
}
