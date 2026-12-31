import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadRadarInitialData } from './radar-initial-data';
import { GET } from '../api/radar/route';

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  findMany: vi.fn(),
  count: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getCurrentUser: mocks.user }));
vi.mock('@/lib/db', () => ({
  prisma: { summary: { findMany: mocks.findMany, count: mocks.count } },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.user.mockResolvedValue(null);
  mocks.findMany.mockResolvedValue([]);
  mocks.count.mockResolvedValue(0);
});

describe('radar first paint and refresh', () => {
  it('applies source, legacy tiers, search normalization and bounded paging before rendering', async () => {
    const initial = await loadRadarInitialData({
      source: 'github,shared', quality: 'collection', per_page: 'all', page: '2', q: '  Deep_AI  ',
    });
    const response = await GET(new Request(
      'http://localhost/api/radar?sourceType=github&sourceType=shared&quality=deep_read&per_page=100&page=2&q=Deep_AI',
    ) as NextRequest);
    const [first, refresh] = mocks.findMany.mock.calls;
    expect(first![0]).toEqual(refresh![0]);
    expect(first![0]).toMatchObject({ skip: 100, take: 100 });
    const { where } = first![0];
    expect(where.AND).toEqual(expect.arrayContaining([
      { isReaderItem: true },
      { OR: [{ distilledTier: { in: ['collection', 'deep_read'] } }] },
      { OR: [
        { syncRun: { source: { sourceType: { startsWith: 'github' } } } },
        { source: 'user', shareSource: { is: { status: 'approved' } } },
      ] },
    ]));
    expect(JSON.stringify(where)).toContain('"contains":"deep ai"');
    expect(mocks.count.mock.calls).toEqual([[{ where }], [{ where }]]);
    expect(initial?.data).toEqual(await response.json());
  });

  it('keeps the reader gate for admins even with extra governance parameters', async () => {
    mocks.user.mockResolvedValue({ id: 'admin', role: 'admin' });
    await loadRadarInitialData({ status: 'archived', quality: 'noise', judged: '1' });
    const { where } = mocks.findMany.mock.calls[0]![0];
    expect(where.status).toEqual({ in: ['candidate', 'published'] });
    expect(JSON.stringify(where)).toContain('"isPublicScoreValid":true');
    expect(JSON.stringify(where)).toContain('"userId":"admin"');
  });

  it('never widens anonymous judged results', async () => {
    await loadRadarInitialData({ judged: '1' });
    expect(mocks.findMany.mock.calls[0]![0].where.AND).toContainEqual({ id: { in: [] } });
  });

  it('loads the first highlights pool regardless of list pagination', async () => {
    await loadRadarInitialData({ view: 'highlights', page: '3', per_page: '50' });
    expect(mocks.findMany.mock.calls[0]![0]).toMatchObject({ take: 100, skip: 0 });
  });

  it.each([{ view: 'source' }, { date: 'today' }, { date: '7d' }, { date: '30d' }, { q: 'x'.repeat(201) }])(
    'skips prefetch when a request needs client context or is invalid (%j)', async params => {
      expect(await loadRadarInitialData(params)).toBeUndefined();
      expect(mocks.findMany).not.toHaveBeenCalled();
      expect(mocks.count).not.toHaveBeenCalled();
    },
  );
});
