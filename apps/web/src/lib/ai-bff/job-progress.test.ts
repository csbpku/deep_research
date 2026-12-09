import { beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ raw: vi.fn() }));
vi.mock('../db', () => ({ prisma: { $queryRaw: mock.raw } }));
import { progressResponse, readJobProgress, type JobProgress } from './job-progress';
beforeEach(() => vi.resetAllMocks());
const snapshot = { jobId: 'job', topic: 'topic', status: 'stored', finalStatus: 'running', sourcesCount: 20 } as JobProgress;
it('uses one parameterized read with fresh owner and disable predicates', async () => {
  mock.raw.mockResolvedValue([snapshot]);
  expect(await readJobProgress('job', 'owner')).toBe(snapshot);
  const [sql, job, owner] = mock.raw.mock.calls[0];
  expect(sql.join('')).toContain('u."disabledAt" IS NULL');
  expect(sql.join('')).not.toContain('j."outputText"');
  expect([job, owner]).toEqual(['job', 'owner']);
  expect(mock.raw).toHaveBeenCalledTimes(1);
  mock.raw.mockResolvedValue([]);
  expect(await readJobProgress('job', 'other')).toBeNull();
});
it('returns an empty 304 only for the same progress projection', async () => {
  const first = progressResponse(new Request('http://localhost'), snapshot);
  const etag = first.headers.get('etag')!;
  const same = progressResponse(new Request('http://localhost', { headers: { 'if-none-match': etag } }), snapshot);
  expect(same.status).toBe(304);
  expect(await same.text()).toBe('');
  expect(progressResponse(new Request('http://localhost', { headers: { 'if-none-match': etag } }),
    { ...snapshot, finalStatus: 'failed' }).status).toBe(200);
});
