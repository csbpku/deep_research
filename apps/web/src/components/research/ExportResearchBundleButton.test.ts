import { describe, expect, it, vi } from 'vitest';

import { collectExportTargets, type ExportQuery } from './ExportResearchBundleButton';

const query: ExportQuery = {
  scope: 'published', type: 'all', q: '', sort: 'newest', needsReview: false, judgementDue: false,
};

function page(items: Array<{ id: string; title: string }>, total: number, totalPages: number) {
  return new Response(JSON.stringify({ items, total, totalPages, page: 1, limit: 50 }), { status: 200 });
}

describe('collectExportTargets', () => {
  it('returns everything when the first page is also the last', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(page([{ id: 'a', title: '甲' }], 1, 1));
    const result = await collectExportTargets(query, fetchMock as unknown as typeof fetch);
    expect(result).toEqual({ targets: [{ id: 'a', title: '甲' }], truncatedFrom: null });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('walks every page until the list is exhausted', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(page([{ id: 'a', title: '甲' }], 2, 2))
      .mockResolvedValueOnce(page([{ id: 'b', title: '乙' }], 2, 2));
    const result = await collectExportTargets(query, fetchMock as unknown as typeof fetch);
    expect(result.targets.map((item) => item.id)).toEqual(['a', 'b']);
    expect(fetchMock.mock.calls[1][0]).toContain('page=2');
  });

  it('stops at the cap and reports the real total instead of silently truncating', async () => {
    const fullPage = (pageNo: number) =>
      page(Array.from({ length: 50 }, (_, i) => ({ id: `p${pageNo}-${i}`, title: `第 ${pageNo} 页` })), 500, 10);
    const fetchMock = vi.fn();
    for (let pageNo = 1; pageNo <= 10; pageNo += 1) fetchMock.mockResolvedValueOnce(fullPage(pageNo));
    const result = await collectExportTargets(query, fetchMock as unknown as typeof fetch);
    expect(result.truncatedFrom).toBe(500);
    expect(result.targets).toHaveLength(200);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('passes the active filters through so the export matches what is on screen', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(page([], 0, 0));
    await collectExportTargets(
      { ...query, scope: 'draft', type: 'knowledge', q: ' 雷达 ', needsReview: true },
      fetchMock as unknown as typeof fetch,
    );
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('scope=draft');
    expect(url).toContain('type=knowledge');
    expect(url).toContain('needsReview=true');
    expect(url).toContain(`q=${encodeURIComponent('雷达')}`);
  });

  it('surfaces a list failure instead of downloading an empty file', async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response('nope', { status: 503 }));
    await expect(collectExportTargets(query, fetchMock as unknown as typeof fetch))
      .rejects.toThrow('读取研究列表失败（HTTP 503）。');
  });
});
