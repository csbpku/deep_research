import { NextResponse } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireAdmin: vi.fn(),
  findManyUsage: vi.fn(),
  aggregate: vi.fn(),
  count: vi.fn(),
  findManyUser: vi.fn(),
}));

vi.mock('@/lib/auth/session', () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock('@/lib/db', () => ({
  prisma: {
    llmUsageEvent: {
      findMany: mocks.findManyUsage,
      aggregate: mocks.aggregate,
      count: mocks.count,
    },
    user: { findMany: mocks.findManyUser },
  },
}));

import { GET } from './route';

const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

function usageRow(overrides: Record<string, unknown> = {}) {
  return {
    operation: 'reading.translate',
    requestedModel: 'anthropic:deepseek-v4-flash',
    status: 'succeeded',
    usedFallback: false,
    errorKind: null,
    inputTokens: 100,
    outputTokens: 40,
    costCents: 2,
    createdAt: new Date('2026-12-01T02:00:00.000Z'),
    userId: ALICE,
    ...overrides,
  };
}

function request(query = ''): Request {
  return new Request(`http://localhost/api/admin/llm-usage${query}`, { method: 'GET' });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue({ id: 'admin-1', role: 'admin' });
  mocks.findManyUsage.mockResolvedValue([{ ...usageRow(), id: 'row-1' }]);
  mocks.aggregate.mockResolvedValue({
    _count: { _all: 3 },
    _sum: { inputTokens: 300, outputTokens: 120, costCents: 6 },
  });
  mocks.count.mockResolvedValue(0);
  mocks.findManyUser.mockResolvedValue([{ id: ALICE, name: 'Alice', email: 'alice@example.com' }]);
});

describe('GET /api/admin/llm-usage', () => {
  it('groups spend per member and resolves display names', async () => {
    mocks.findManyUsage.mockResolvedValue([
      { ...usageRow({ id: 'row-1' }), userId: ALICE },
      { ...usageRow({ id: 'row-2', inputTokens: 10, outputTokens: 5, costCents: 1 }), userId: BOB },
      { ...usageRow({ id: 'row-3', operation: 'radar.distilled_score' }), userId: null },
    ]);

    const response = await GET(request() as never);
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.userBreakdown).toEqual([
      expect.objectContaining({ userId: ALICE, calls: 1, totalTokens: 140 }),
      expect.objectContaining({ userId: null, calls: 1, totalTokens: 140 }),
      expect.objectContaining({ userId: BOB, calls: 1, totalTokens: 15 }),
    ]);
    // Unknown ids are simply absent from the member list; the UI keeps them
    // labelled as deleted members instead of dropping their spend.
    expect(body.members).toEqual([{ id: ALICE, name: 'Alice', email: 'alice@example.com' }]);
    expect(mocks.findManyUser).toHaveBeenCalledWith({
      where: { id: { in: expect.arrayContaining([ALICE, BOB]) } },
      select: { id: true, name: true, email: true },
    });
  });

  it('skips the member lookup when nothing is attributed', async () => {
    mocks.findManyUsage.mockResolvedValue([{ ...usageRow({ id: 'row-1' }), userId: null }]);

    const response = await GET(request() as never);
    const body = await response.json();

    expect(body.members).toEqual([]);
    expect(body.userBreakdown).toEqual([expect.objectContaining({ userId: null, calls: 1 })]);
    expect(mocks.findManyUser).not.toHaveBeenCalled();
  });

  it('rejects non-admin callers without querying usage', async () => {
    // The route short-circuits with `instanceof NextResponse`, so the mock must
    // return the same class the real requireAdmin uses.
    const denied = NextResponse.json({ code: 'FORBIDDEN' }, { status: 403 });
    mocks.requireAdmin.mockResolvedValue(denied);

    const response = await GET(request() as never);

    expect(response).toBe(denied);
    expect(mocks.findManyUsage).not.toHaveBeenCalled();
  });

  it('clamps days and limit to the documented bounds', async () => {
    await GET(request('?days=1000&limit=9999') as never);

    const options = mocks.findManyUsage.mock.calls[0][0] as { take: number; where: { createdAt: { gte: Date } } };
    expect(options.take).toBe(200);
    const windowMs = Date.now() - options.where.createdAt.gte.getTime();
    expect(windowMs).toBeGreaterThan(89 * 24 * 60 * 60 * 1000);
    expect(windowMs).toBeLessThanOrEqual(91 * 24 * 60 * 60 * 1000);
  });

  it('keeps the platform summary and breakdowns alongside the member view', async () => {
    const response = await GET(request() as never);
    const body = await response.json();

    expect(body.summary).toMatchObject({
      calls: 3,
      inputTokens: 300,
      outputTokens: 120,
      knownCostCents: 6,
      fallbackCount: 0,
      failureCount: 0,
    });
    expect(body.operationBreakdown).toEqual([
      expect.objectContaining({ operation: 'reading.translate', calls: 1 }),
    ]);
    expect(body.daily).toHaveLength(1);
  });
});
