import { describe, expect, it, vi } from 'vitest';

import { fetchResearchExportDetails } from './research-export-client';

const target = (id: string, title: string) => ({ id, title });

function ok(payload: unknown) {
  return new Response(JSON.stringify(payload), { status: 200 });
}

describe('fetchResearchExportDetails', () => {
  it.each(['network', 'json'])('continues after a single %s failure, including later queued requests', async (failure) => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith('/bad')) {
        if (failure === 'network') throw new TypeError('Failed to fetch');
        return new Response('truncated JSON', { status: 200 });
      }
      return ok({ title: String(url) });
    });
    const targets = [target('bad', '失败文章'), ...Array.from({ length: 7 }, (_, i) => target(`good-${i}`, `文章 ${i}`))];
    const { details, notes } = await fetchResearchExportDetails(targets, fetchMock as unknown as typeof fetch);
    expect(details.map((detail) => detail.title)).toEqual(targets.slice(1).map((item) => `/api/researches/${item.id}`));
    expect(notes).toEqual(['「失败文章」读取失败（网络异常或响应无效），未包含在本次导出中。']);
    expect(fetchMock).toHaveBeenCalledTimes(targets.length);
  });

  it('keeps the original order even though requests overlap', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => ok({ title: String(url) }));
    const { details } = await fetchResearchExportDetails(
      [target('a', '甲'), target('b', '乙'), target('c', '丙')],
      fetchMock as unknown as typeof fetch,
    );
    expect(details.map((detail) => detail.title)).toEqual([
      '/api/researches/a', '/api/researches/b', '/api/researches/c',
    ]);
  });

  it('records a failing article as a note without dropping the rest', async () => {
    const fetchMock = vi.fn(async (url: RequestInfo | URL) => (
      String(url).endsWith('/b') ? new Response('', { status: 403 }) : ok({ title: String(url) })
    ));
    const { details, notes } = await fetchResearchExportDetails(
      [target('a', '甲'), target('b', '乙')],
      fetchMock as unknown as typeof fetch,
    );
    expect(details).toHaveLength(1);
    expect(notes).toEqual(['「乙」读取失败（HTTP 403），未包含在本次导出中。']);
  });

  it('caps concurrent requests instead of firing them all at once', async () => {
    let inFlight = 0;
    let peak = 0;
    const fetchMock = vi.fn(async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      return ok({});
    });
    await fetchResearchExportDetails(
      Array.from({ length: 12 }, (_, i) => target(`id-${i}`, `第 ${i} 篇`)),
      fetchMock as unknown as typeof fetch,
    );
    expect(peak).toBeLessThanOrEqual(5);
    expect(fetchMock).toHaveBeenCalledTimes(12);
  });

  it('returns nothing for an empty selection', async () => {
    const fetchMock = vi.fn();
    const result = await fetchResearchExportDetails([], fetchMock as unknown as typeof fetch);
    expect(result).toEqual({ details: [], notes: [] });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
