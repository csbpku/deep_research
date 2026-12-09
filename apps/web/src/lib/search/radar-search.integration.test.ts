import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSearchSql } from './query';
import { hasPublicRadarReview } from '../radar/visibility';

const testUrl = process.env.TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (url.hostname !== '127.0.0.1' || url.pathname !== '/pr56_publication_test') {
    throw new Error('Radar search integration tests require the isolated localhost pr56_publication_test database');
  }
}
let db: PrismaClient;
let runId: string;

describe.skipIf(!testUrl)('radar search visibility and redaction on PostgreSQL', () => {
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: testUrl! } } });
    const source = await db.radarSource.create({ data: { name: 'PR search regression', sourceType: 'rss', config: {}, enabled: false } });
    const run = await db.radarSyncRun.create({ data: { sourceId: source.id, triggeredBy: 'admin', status: 'completed' } });
    runId = run.id;
  });
  afterAll(async () => { await db?.$disconnect(); });

  it.each([
    { contentReviewStatus: null, renderReviewStatus: null, interpretation: 'A safe public explanation' },
    { contentReviewStatus: null, renderReviewStatus: null, interpretation: '' },
    { contentReviewStatus: 'needs_manual_review', renderReviewStatus: 'approved', interpretation: '' },
    { contentReviewStatus: 'needs_manual_review', renderReviewStatus: 'needs_manual_review', interpretation: '' },
    { contentReviewStatus: 'reviewing', renderReviewStatus: 'approved', interpretation: '' },
    { contentReviewStatus: 'approved', renderReviewStatus: 'approved', interpretation: '' },
  ])('matches the summary gate without leaking cached content: %j', async (review) => {
    const title = `public${randomUUID().replaceAll('-', '')}`;
    const secret = `secret${randomUUID().replaceAll('-', '')}`;
    const url = `https://example.com/${randomUUID()}`;
    const row = await db.summary.create({ data: {
      title, body: secret, url, canonicalUrl: url, source: 'daily', summaryDate: new Date(), syncRunId: runId,
      originalKind: 'rss', originalMeta: { enrichmentVersion: '2.0' },
      distilledTier: 'deep_read', distilledScore: {
        isDefault: false, tier: 'deep_read', total: 80, profile: 'engineering', version: 'v2',
        dimensions: { informationGain: 2, analysisDepth: 2, actionability: 2, factualReliability: 2,
          currentApplicability: 2, expressionQuality: 2, audienceFit: 2 },
      },
      enrichmentStatus: 'ready', readerQualityStatus: 'ready', ...review,
    } });
    expect(row.distilledTier).toBe('deep_read');
    expect(row.enrichmentStatus).toBe('ready');
    const search = async (q: string) => {
      const query = buildSearchSql({ q, type: 'radar', page: 1, perPage: 100 });
      const result = await db.$queryRawUnsafe<Array<{ id: string | null; refId: string; snippet: string; highlighted: string; total: number }>>(query.rowsSql, ...query.params);
      const rows = result.filter(row => row.id !== null);
      expect(result[0].total).toBe(rows.length);
      return rows.find(result => result.refId === row.id);
    };
    const result = await search(title);
    expect(Boolean(result)).toBe(hasPublicRadarReview(row));
    if (review.contentReviewStatus !== 'approved') {
      expect(JSON.stringify(result) ?? '').not.toContain(secret);
      expect(await search(secret)).toBeUndefined();
    } else {
      expect(result?.snippet).toContain(secret);
      expect(await search(secret)).toBeDefined();
    }
  });

  async function queryRows(q: string, userId: string | null = null, page = 1) {
    const query = buildSearchSql({ q, userId, page, perPage: 100 });
    return db.$queryRawUnsafe<Array<{ id: string | null; refId: string; total: number; rank: number }>>(query.rowsSql, ...query.params);
  }
  async function candidate(title: string, interpretation = '') {
    const url = `https://search-fixture.invalid/${randomUUID()}`;
    return db.summary.create({ data: {
      title, interpretation, body: '', url, canonicalUrl: url, source: 'daily',
      summaryDate: new Date(), syncRunId: runId, tags: ['external_reading'], distilledTier: 'skim',
      distilledScore: { isDefault: false, tier: 'skim', total: 60, profile: 'engineering', version: 'v2',
        dimensions: { informationGain: 2, analysisDepth: 2, actionability: 2, factualReliability: 2,
          currentApplicability: 2, expressionQuality: 2, audienceFit: 2 } },
    } });
  }

  it('retains low-threshold word similarity, CJK substring recall and exact empty-page totals', async () => {
    const fuzzy = await candidate(`fuzzy${randomUUID()}`, 'some unrelated agenzz many more words');
    const chinese = await candidate(`cjk${randomUUID()}`, '这里讨论智能体检索框架的工程落地');
    const similarity = await db.$queryRaw<Array<{ value: number }>>`SELECT strict_word_similarity('agent','some unrelated agenzz many more words') AS value`;
    expect(similarity[0].value).toBeGreaterThanOrEqual(0.35);
    expect(similarity[0].value).toBeLessThan(0.5);
    expect((await queryRows('agent')).some(row => row.refId === fuzzy.id)).toBe(true);
    const rows = await queryRows('智能体检索框架');
    expect(rows.some(row => row.refId === chinese.id)).toBe(true);
    const empty = await queryRows('智能体检索框架', null, 1000);
    expect(empty).toHaveLength(1);
    expect(empty[0].id).toBeNull();
    expect(empty[0].total).toBe(rows[0].total);
  });

  it('escapes LIKE wildcard input rather than treating it as a match-all pattern', async () => {
    const literal = await candidate(`literal%${randomUUID()}`);
    const decoy = await candidate(`ordinary${randomUUID()}`);
    const rows = await queryRows('%');
    expect(rows.some(row => row.refId === literal.id)).toBe(true);
    expect(rows.some(row => row.refId === decoy.id)).toBe(false);
  });

  it('keeps full-body private draft recall exclusive to the authenticated owner', async () => {
    const owner = await db.user.create({ data: { name: 'Search fixture', email: `${randomUUID()}@e2e.local` } });
    const other = await db.user.create({ data: { name: 'Other fixture', email: `${randomUUID()}@e2e.local` } });
    const needle = `private${randomUUID().replaceAll('-', '')}`;
    const research = await db.research.create({ data: {
      type: 'knowledge', title: 'Unrelated private title', body: 'x'.repeat(4000) + ' ' + needle,
      authorId: owner.id, status: 'draft',
    } });
    expect((await queryRows(needle)).some(row => row.refId === research.id)).toBe(false);
    expect((await queryRows(needle, other.id)).some(row => row.refId === research.id)).toBe(false);
    expect((await queryRows(needle, owner.id)).some(row => row.refId === research.id)).toBe(true);
  });

  it('keeps published knowledge judgement ranking metadata atomic on inserts and edits', async () => {
    const owner = await db.user.create({ data: { name: 'Ranking fixture', email: `${randomUUID()}@e2e.local` } });
    const needle = `judgement${randomUUID().replaceAll('-', '')}`;
    const data = { type: 'knowledge' as const, title: needle, body: 'identical body', judgement: needle,
      authorId: owner.id, status: 'published' as const, publishedAt: new Date('2026-01-01') };
    const fresh = await db.research.create({ data: { ...data, judgementReviewAt: new Date(Date.now() + 86400000) } });
    const stale = await db.research.create({ data: { ...data, judgementReviewAt: new Date('2000-01-01') } });
    const rows = await queryRows(needle);
    expect(rows.findIndex(row => row.refId === fresh.id)).toBeLessThan(rows.findIndex(row => row.refId === stale.id));
    const doc = await db.searchDoc.findFirstOrThrow({ where: { refId: stale.id, type: 'knowledge' } });
    expect(doc.searchJudgement).toBe(needle);
    expect(doc.searchJudgementReviewAt?.toISOString()).toBe('2000-01-01T00:00:00.000Z');
    await db.research.update({ where: { id: stale.id }, data: { judgement: 'updated judgement', judgementReviewAt: null } });
    const updated = await db.searchDoc.findFirstOrThrow({ where: { refId: stale.id, type: 'knowledge' } });
    expect(updated.searchJudgement).toBe('updated judgement');
    expect(updated.searchJudgementReviewAt).toBeNull();
  });

});
