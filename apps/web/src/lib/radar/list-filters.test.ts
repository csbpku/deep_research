import { afterEach, describe, expect, it, vi } from 'vitest';
import { canUseRadarPrefetch, radarListParams, readRadarFilters } from './list-filters';

const read = (url: string) => readRadarFilters(new URLSearchParams(url));

describe('radar list controls', () => {
  afterEach(() => vi.useRealTimers());

  it('keeps browser-local calendar boundaries across a year change', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 0, 3, 13, 42));
    const from = (date: string) => radarListParams(read('date=' + date)).get('dateFrom');
    expect(from('today')).toBe(new Date(2026, 0, 3).toISOString());
    expect(from('7d')).toBe(new Date(2025, 11, 27, 13, 42).toISOString());
    expect(from('30d')).toBe(new Date(2025, 11, 4, 13, 42).toISOString());
    expect(from('invalid')).toBeNull();
  });

  it('bounds group queries and preserves the user filters', () => {
    const filters = read('view=source&source=github,shared&page=3&q=ai&quality=collection,deep_read&judged=1');
    const params = radarListParams(filters, 'shared');
    expect(params.getAll('sourceType')).toEqual(['shared']);
    expect(params.getAll('quality')).toEqual(['deep_read']);
    expect(Object.fromEntries(params)).toMatchObject({ page: '1', per_page: '5', judged: '1', q: 'ai' });
  });

  it('falls back to reader defaults for malformed or admin-only controls', () => {
    expect(read('page=1.5&per_page=500&view=audit&date=yesterday&quality=noise&status=archived')).toEqual(read(''));
  });

  it('never seeds a new viewer or changed filters with the old list', () => {
    const initial = { viewerId: 'member', request: radarListParams(read('')).toString() };
    expect(canUseRadarPrefetch(read('open=test'), 'member', initial)).toBe(true);
    expect(canUseRadarPrefetch(read(''), null, initial)).toBe(false);
    expect(canUseRadarPrefetch(read(''), 'another', initial)).toBe(false);
    for (const change of ['page=2', 'quality=skim', 'source=github', 'q=other', 'view=source', 'date=7d', 'judged=1', 'view=highlights']) {
      expect(canUseRadarPrefetch(read(change), 'member', initial)).toBe(false);
    }
  });
});
