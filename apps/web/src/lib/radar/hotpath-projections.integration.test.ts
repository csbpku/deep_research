import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import cases from '../../../../../packages/shared/fixtures/radar-public-scores.json';
import { hasPublicRadarScore, RADAR_PUBLIC_SCORE_SQL } from './score-validity';
import { excerptOf } from './shape';

const testUrl = process.env.HOTPATH_TEST_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (testUrl) {
  const url = new URL(testUrl);
  if (url.hostname !== '127.0.0.1' || !['/pr56_publication_test', '/perf_p02_after', '/perf_p02_test'].includes(url.pathname)) {
    throw new Error('Hotpath projection regressions require an isolated localhost fixture database');
  }
}
const migration = readFileSync(new URL('../../../prisma/migrations/20261208000001_hotpath_projections/migration.sql', import.meta.url), 'utf8');
it('keeps the immutable stored-score function identical to the canonical SQL', () => {
  const expected = RADAR_PUBLIC_SCORE_SQL.replaceAll('s."distilledScore"', 'score')
    .replaceAll('s."distilledTier"', 'tier').replaceAll('s.tags', 'tags');
  expect(migration.split('$score$')[1]?.trim()).toBe(`SELECT ${expected};`);
});

describe.skipIf(!testUrl)('stored hotpath projections on PostgreSQL', () => {
  let db: PrismaClient;
  const prefix = `https://projection-fixture.invalid/${randomUUID()}/`;
  const inputs = [...cases.map(test => test.row)];
  const base = structuredClone(cases.find(test => test.expected)!.row);
  // Exercise both dimension vocabularies and malformed JSON shapes beyond the
  // shared golden cases, without upgrading/replacing any persisted score.
  for (const field of ['isDefault', 'dimensions', 'total', 'profile', 'version', 'tier']) {
    for (const value of [null, true, false, -1, 0, 1.5, 101, '', 'v1\n', [], {}, 'skim']) {
      const row = structuredClone(base);
      (row.distilledScore as Record<string, unknown>)[field] = value;
      inputs.push(row);
    }
  }
  const ids = inputs.map(() => randomUUID());
  beforeAll(async () => {
    db = new PrismaClient({ datasources: { db: { url: testUrl! } } });
    await db.summary.createMany({ data: inputs.map((row, index) => ({
      id: ids[index]!, title: 'Projection fixture', body: 'preview', source: 'daily' as const,
      url: prefix + index, canonicalUrl: prefix + index, summaryDate: new Date(),
      distilledScore: (row.distilledScore ?? Prisma.JsonNull) as Prisma.InputJsonValue,
      distilledTier: row.distilledTier, tags: row.tags ?? [],
    })) });
  });
  afterAll(async () => {
    await db?.summary.deleteMany({ where: { canonicalUrl: { startsWith: prefix } } });
    await db?.$disconnect();
  });

  it('matches canonical SQL and TypeScript for all golden and malformed scores', async () => {
    const rows = await db.$queryRaw<Array<{ id: string; stored: boolean; canonical: boolean }>>(Prisma.sql`
      SELECT s.id, s."isPublicScoreValid" AS stored, ${Prisma.raw(RADAR_PUBLIC_SCORE_SQL)} AS canonical
      FROM summaries s WHERE s.id::text IN (${Prisma.join(ids)})
    `);
    expect(rows).toHaveLength(inputs.length);
    const byId = new Map(rows.map(row => [row.id, row]));
    for (const [index, input] of inputs.entries()) {
      expect(byId.get(ids[index]!)?.stored, `fixture ${index}`).toBe(hasPublicRadarScore(input));
      expect(byId.get(ids[index]!)?.stored).toBe(byId.get(ids[index]!)?.canonical);
    }
    const generated = await db.$queryRaw<Array<{ attgenerated: string }>>`
      SELECT attgenerated::text FROM pg_attribute
      WHERE attrelid = 'summaries'::regclass AND attname = 'isPublicScoreValid'
    `;
    expect(generated[0]?.attgenerated).toBe('s');
  });

  it('recomputes on raw SQL writes and keeps reader issue exclusions faithful', async () => {
    const id = ids[0]!;
    for (const [kind, path, expected] of [[null, '/article', true], ['github_issue', '/article', false],
      [null, '/issues/2', false], ['github_other', '/pull/3', false], [null, '/releases/tag/v1', false]] as const) {
      await db.$executeRaw`UPDATE summaries SET "originalKind"=${kind}, "canonicalUrl"=${prefix + path},
        "distilledScore"='{}'::jsonb WHERE id=${id}::uuid`;
      const row = await db.summary.findUniqueOrThrow({ where: { id } });
      expect(row.isPublicScoreValid).toBe(false);
      expect(row.isReaderItem).toBe(expected);
    }
  });

  it('preserves excerpt boundaries and UTF-16 behavior with a one-character lookahead', async () => {
    for (const body of ['short', 'x'.repeat(1200), 'x'.repeat(1201), '🙂'.repeat(2000),
      'x'.repeat(550) + '.\n' + 'y'.repeat(4000), '🙂'.repeat(599) + 'end'.repeat(1000)]) {
      const row = await db.summary.update({ where: { id: ids[0]! }, data: { body } });
      expect(excerptOf(row.excerpt, 1200)).toBe(excerptOf(body, 1200));
      expect(row.excerpt.length).toBeLessThanOrEqual(2402);
    }
  });
});
