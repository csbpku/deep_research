import type { RadarSyncRun, RadarSource, Summary, RadarSyncDiagnostic } from '@prisma/client';
import { prisma } from './db';

type Run = Pick<RadarSyncRun, 'id' | 'status' | 'totalFetched' | 'totalNew' | 'totalSkipped' | 'totalFailed' |
  'skippedExisting' | 'skippedRuleNoise' | 'skippedDistilledNoise' | 'skippedConflict' | 'errorCode' | 'createdAt' | 'completedAt'> &
  { source: Pick<RadarSource, 'name' | 'sourceType'> };
type Candidate = Pick<Summary, 'distilledTotal' | 'distilledTier' | 'distilledTargetTier' | 'originalKind' |
  'originalMeta' | 'enrichmentStatus' | 'readerQualityStatus' | 'tags'>;
type Stuck = Pick<RadarSource, 'id' | 'name' | 'sourceType' | 'consecutiveFailures' | 'lastErrorCode' |
  'lastErrorMessage' | 'lastErrorAt' | 'lastSyncAt' | 'autoPausedAt' | 'autoPauseReason'>;
interface Inputs {
  counts: { shares: number; nominations: number; researches: number; jobs: number; failedJobs: number; imports: number; cost: number };
  events: Record<string, number>;
  last: Run | null; runs: Run[]; candidates: Candidate[];
  filtered: Pick<RadarSyncDiagnostic, 'canonicalUrl' | 'reasonCode'>[];
  failed: Pick<RadarSyncDiagnostic, 'canonicalUrl' | 'createdAt'>[];
  accepted: { canonicalUrl: string; updatedAt: Date }[]; stuck: Stuck[];
}

/** One round trip; product-event and job counters each scan their window once.
 * JSON collections contain only the columns used by the existing governance
 * projection; no research/report bodies or historical audit snapshots.
 */
export async function readDashboardInputs(week: Date, day: Date, month: Date, today: Date, tomorrow: Date) {
  const [data] = await prisma.$queryRaw<Inputs[]>`
    WITH events AS (
      SELECT "eventName", count(*)::int n FROM product_events WHERE "occurredAt" >= ${week} GROUP BY "eventName"
    ), jobs AS (
      SELECT count(*) FILTER (WHERE "createdAt" >= ${day})::int AS jobs,
        count(*) FILTER (WHERE "createdAt" >= ${day} AND status = 'failed')::int AS failed,
        COALESCE(sum("costCents") FILTER (WHERE status IN ('succeeded','partial')),0)::int AS cost
      FROM ai_research_jobs WHERE "createdAt" >= ${month}
    ), runs AS (
      SELECT r.id, r.status, r."totalFetched", r."totalNew", r."totalSkipped", r."totalFailed",
        r."skippedExisting", r."skippedRuleNoise", r."skippedDistilledNoise", r."skippedConflict",
        r."errorCode", r."createdAt", r."completedAt", jsonb_build_object('name',s.name,'sourceType',s."sourceType") AS source
      FROM radar_sync_runs r JOIN radar_sources s ON s.id=r."sourceId"
      WHERE r."createdAt" >= ${today} AND r."createdAt" < ${tomorrow}
      ORDER BY r."createdAt" DESC
    ), filtered AS (
      SELECT DISTINCT ON ("canonicalUrl") "canonicalUrl", "reasonCode" FROM radar_sync_diagnostics
      WHERE kind='filtered' AND "createdAt" >= ${today} AND "createdAt" < ${tomorrow} ORDER BY "canonicalUrl", id
    ), failed AS (
      SELECT "canonicalUrl", max("createdAt") AS "createdAt" FROM radar_sync_diagnostics
      WHERE kind='failed' AND "createdAt" >= ${today} AND "createdAt" < ${tomorrow} GROUP BY "canonicalUrl"
    ), accepted AS (
      SELECT "canonicalUrl", max("updatedAt") AS "updatedAt" FROM summaries
      WHERE source='daily' AND "syncRunId" IS NOT NULL AND "updatedAt" >= ${today} AND "updatedAt" < ${tomorrow}
      GROUP BY "canonicalUrl"
    ) SELECT
      jsonb_build_object('shares',(SELECT count(*)::int FROM share_submissions WHERE status='pending'),
        'nominations',(SELECT count(*)::int FROM comments WHERE "promoteStatus"='nominated'),
        'researches',(SELECT count(*)::int FROM researches WHERE status='published' AND "publishedAt">=${week}),
        'jobs',jobs.jobs,'failedJobs',jobs.failed,'cost',jobs.cost,
        'imports',(SELECT count(*)::int FROM content_import_jobs WHERE status='failed')) AS counts,
      COALESCE((SELECT jsonb_object_agg("eventName", n) FROM events),'{}'::jsonb) AS events,
      (SELECT jsonb_build_object('id',r.id,'status',r.status,'completedAt',r."completedAt",'createdAt',r."createdAt",
        'errorCode',r."errorCode",'source',jsonb_build_object('name',s.name,'sourceType',s."sourceType"))
        FROM radar_sync_runs r JOIN radar_sources s ON s.id=r."sourceId" ORDER BY r."createdAt" DESC LIMIT 1) AS last,
      COALESCE((SELECT jsonb_agg(to_jsonb(runs)) FROM runs),'[]'::jsonb) AS runs,
      COALESCE((SELECT jsonb_agg(jsonb_build_object('distilledTotal',"distilledTotal",'distilledTier',"distilledTier",
        'distilledTargetTier',"distilledTargetTier",'originalKind',"originalKind",'originalMeta',"originalMeta",
        'enrichmentStatus',"enrichmentStatus",'readerQualityStatus',"readerQualityStatus",'tags',tags)) FROM summaries
        WHERE source='daily' AND "syncRunId" IS NOT NULL AND "createdAt">=${today} AND "createdAt"<${tomorrow}),'[]'::jsonb) AS candidates,
      COALESCE((SELECT jsonb_agg(to_jsonb(filtered)) FROM filtered),'[]'::jsonb) AS filtered,
      COALESCE((SELECT jsonb_agg(to_jsonb(failure_row)) FROM failed AS failure_row),'[]'::jsonb) AS failed,
      COALESCE((SELECT jsonb_agg(to_jsonb(accepted)) FROM accepted),'[]'::jsonb) AS accepted,
      COALESCE((SELECT jsonb_agg(to_jsonb(stuck)) FROM (SELECT id,name,"sourceType","consecutiveFailures",
        "lastErrorCode","lastErrorMessage","lastErrorAt","lastSyncAt","autoPausedAt","autoPauseReason"
        FROM radar_sources WHERE "consecutiveFailures">=3 ORDER BY "consecutiveFailures" DESC,"lastErrorAt" DESC) stuck),'[]'::jsonb) AS stuck
    FROM jobs
  `;
  for (const row of [...data.runs, ...(data.last ? [data.last] : [])]) {
    row.createdAt = new Date(row.createdAt);
    row.completedAt = row.completedAt ? new Date(row.completedAt) : null;
  }
  for (const row of data.failed) row.createdAt = new Date(row.createdAt);
  for (const row of data.accepted) row.updatedAt = new Date(row.updatedAt);
  for (const row of data.stuck) for (const key of ['lastErrorAt','lastSyncAt','autoPausedAt'] as const)
    row[key] = row[key] ? new Date(row[key]) : null;
  const e = data.events;
  return [data.counts.shares, data.counts.nominations, data.counts.researches, data.counts.jobs,
    data.counts.failedJobs, data.counts.imports, { _sum: { costCents: data.counts.cost } },
    data.last, data.runs, data.candidates, data.filtered, data.failed, data.accepted, data.stuck,
    ...['topic_research_started','research_plan_confirmed','research_context_reused','research_draft_opened',
      'research_reopened_from_topic','topic_issue_viewed','topic_viewed_with_unread','topic_followed','topic_unfollowed'].map(key => e[key] ?? 0),
  ] as const;
}
