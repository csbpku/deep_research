import { describe, expect, it } from 'vitest';

import {
  buildDailyBreakdown,
  buildFailureBreakdown,
  buildModelBreakdown,
  buildOperationBreakdown,
  buildUserBreakdown,
  type UsageRow,
} from './summary';

function row(overrides: Partial<UsageRow> = {}): UsageRow {
  return {
    operation: 'reading.translate',
    requestedModel: 'anthropic:deepseek-v4-flash',
    status: 'succeeded',
    usedFallback: false,
    errorKind: null,
    inputTokens: 100,
    outputTokens: 50,
    costCents: 2,
    createdAt: new Date('2026-12-01T02:00:00.000Z'),
    userId: null,
    ...overrides,
  };
}

describe('buildOperationBreakdown', () => {
  it('sums calls, tokens, fallback and failure per operation', () => {
    const result = buildOperationBreakdown([
      row({ operation: 'chat.anythingllm' }),
      row({ operation: 'chat.anythingllm', usedFallback: true }),
      row({ operation: 'radar.distilled_score', status: 'failed', errorKind: 'quota' }),
    ]);

    const chat = result.find((entry) => entry.operation === 'chat.anythingllm');
    expect(chat).toEqual({
      operation: 'chat.anythingllm',
      calls: 2,
      inputTokens: 200,
      outputTokens: 100,
      totalTokens: 300,
      fallbackCount: 1,
      failureCount: 0,
    });
    const score = result.find((entry) => entry.operation === 'radar.distilled_score');
    expect(score?.failureCount).toBe(1);
    expect(score?.calls).toBe(1);
  });

  it('treats missing token counts as zero instead of NaN', () => {
    const [entry] = buildOperationBreakdown([row({ inputTokens: null, outputTokens: null })]);
    expect(entry.totalTokens).toBe(0);
    expect(entry.calls).toBe(1);
  });
});

describe('buildModelBreakdown', () => {
  it('groups by requested model, not the actual fallback model', () => {
    const result = buildModelBreakdown([
      row({ requestedModel: 'anthropic:deepseek-v4-flash', usedFallback: true }),
      row({ requestedModel: 'openai:gpt-5' }),
    ]);
    expect(result.map((entry) => entry.model).sort()).toEqual([
      'anthropic:deepseek-v4-flash',
      'openai:gpt-5',
    ]);
  });
});

describe('buildDailyBreakdown', () => {
  it('buckets by the supplied local day formatter and sorts ascending', () => {
    const formatter = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const result = buildDailyBreakdown(
      [
        row({ createdAt: new Date('2026-12-01T02:00:00.000Z'), costCents: 3 }),
        row({ createdAt: new Date('2026-11-30T02:00:00.000Z'), costCents: 4 }),
        row({ createdAt: new Date('2026-12-01T10:00:00.000Z'), costCents: 5, status: 'failed' }),
      ],
      formatter,
    );

    expect(result.map((entry) => entry.date)).toEqual(['2026-11-30', '2026-12-01']);
    expect(result[1]).toEqual({
      date: '2026-12-01',
      calls: 2,
      totalTokens: 300,
      fallbackCount: 0,
      failureCount: 1,
      knownCostCents: 8,
    });
  });
});

describe('buildFailureBreakdown', () => {
  it('ignores successful rows and collects distinct operations per error kind', () => {
    const result = buildFailureBreakdown([
      row(),
      row({ status: 'failed', errorKind: 'quota', operation: 'a' }),
      row({ status: 'failed', errorKind: 'quota', operation: 'b' }),
      row({ status: 'failed', errorKind: 'quota', operation: 'b' }),
      row({ status: 'failed', errorKind: null, operation: 'c' }),
    ]);

    expect(result).toEqual([
      { kind: 'quota', count: 3, operations: ['a', 'b'] },
      { kind: 'unknown', count: 1, operations: ['c'] },
    ]);
  });
});

describe('buildUserBreakdown', () => {
  it('keeps unattributed rows in their own bucket instead of spreading them', () => {
    const result = buildUserBreakdown([
      row({ userId: '11111111-1111-4111-8111-111111111111', costCents: 7 }),
      row({ userId: '11111111-1111-4111-8111-111111111111', costCents: 3 }),
      row({ userId: null, costCents: 5 }),
    ]);

    const attributed = result.find((entry) => entry.userId !== null);
    const unattributed = result.find((entry) => entry.userId === null);

    expect(attributed).toMatchObject({ calls: 2, totalTokens: 300, knownCostCents: 10 });
    expect(unattributed).toMatchObject({ calls: 1, totalTokens: 150, knownCostCents: 5 });
  });

  it('sorts the heaviest member first and keeps a single unattributed row', () => {
    const result = buildUserBreakdown([
      row({ userId: null, inputTokens: 10, outputTokens: 0 }),
      row({ userId: '22222222-2222-4222-8222-222222222222', inputTokens: 900, outputTokens: 0 }),
      row({ userId: '33333333-3333-4333-8333-333333333333', inputTokens: 400, outputTokens: 0 }),
    ]);

    expect(result.map((entry) => entry.userId)).toEqual([
      '22222222-2222-4222-8222-222222222222',
      '33333333-3333-4333-8333-333333333333',
      null,
    ]);
  });

  it('counts fallback and failure per member', () => {
    const result = buildUserBreakdown([
      row({ userId: '11111111-1111-4111-8111-111111111111', usedFallback: true }),
      row({ userId: '11111111-1111-4111-8111-111111111111', status: 'failed' }),
    ]);
    expect(result[0]).toMatchObject({ calls: 2, fallbackCount: 1, failureCount: 1 });
  });

  it('returns an empty list when there is no usage', () => {
    expect(buildUserBreakdown([])).toEqual([]);
  });
});
