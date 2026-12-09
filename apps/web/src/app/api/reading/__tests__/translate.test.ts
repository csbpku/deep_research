// Model batching/cache/repair contracts moved with their implementation to
// packages/ai-engine/tests/test_reader_translation_legacy.py (all nine cases).
// This suite covers the BFF's remaining auth, validation and wire duties.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ user: vi.fn(), fetch: vi.fn(), engine: vi.fn() }));
vi.mock('../../../../lib/reading-auth', () => ({ requireReadingUser: mocks.user }));
vi.mock('../../../../lib/env', () => ({ getWebEnv: () => ({ AI_ENGINE_URL: 'http://ai.test' }) }));
vi.mock('../../../../lib/ai-bff/fetch-ai-engine', () => ({ fetchAiEngine: mocks.engine, aiEngineServiceAuthHeaders: () => ({ 'x-internal-token': 'fixture-internal' }) }));
import { POST, GET } from '../translate/route';

const input = { url: 'https://article.test', title: 'Docs', language: 'zh-CN', blocks: [{ id: 'source-a', text: 'Source paragraph.' }] };
const request = (body: unknown = input, accept = 'application/json') => new Request('http://localhost/api/reading/translate', {
  method: 'POST', headers: { 'content-type': 'application/json', accept }, body: JSON.stringify(body),
});
beforeEach(() => {
  vi.clearAllMocks(); vi.stubGlobal('fetch', mocks.fetch);
  mocks.user.mockResolvedValue({ id: 'reader' });
  mocks.fetch.mockImplementation(async () => Response.json({ ok: true, translations: [{ id: 'source-a', text: '译文', sourceText: 'Source paragraph.' }] }));
});
afterEach(() => vi.unstubAllGlobals());

it('preserves the legacy JSON envelope while delegating model/cache ownership once', async () => {
  const response = await POST(request() as never);
  expect((await response.json()).translations[0]).toEqual({ id: 'source-a', text: '译文', sourceText: 'Source paragraph.' });
  const [url, init] = mocks.fetch.mock.calls[0];
  expect(url).toBe('http://ai.test/api/ai/reading/translate');
  expect(JSON.parse(init.body)).toEqual(input);
  expect(init.headers['x-reading-user-id']).toBe('reader');
  expect(init.headers.accept).toBe('application/json');
  expect(mocks.engine).not.toHaveBeenCalled();
});

it('passes NDJSON without buffering it into a JSON batch', async () => {
  mocks.fetch.mockImplementationOnce(async () => new Response('{"i":0,"t":"译文"}\n{"type":"done"}\n', { headers: { 'content-type': 'application/x-ndjson' } }));
  const response = await POST(request(input, 'application/x-ndjson') as never);
  expect(response.headers.get('content-type')).toContain('application/x-ndjson');
  expect(await response.text()).toContain('"i":0');
  expect(mocks.fetch.mock.calls[0][1].headers.accept).toBe('application/x-ndjson');
});

it('reauthenticates repeated text before the engine can reuse a cached result', async () => {
  await (await POST(request() as never)).text();
  mocks.user.mockResolvedValue(new Response('revoked', { status: 401 }));
  expect((await POST(request() as never)).status).toBe(401);
  expect(mocks.user).toHaveBeenCalledTimes(2); expect(mocks.fetch).toHaveBeenCalledTimes(1);
});

it('keeps all input bounds at the Web boundary', async () => {
  for (const invalid of [
    { ...input, blocks: [] }, { ...input, blocks: Array.from({ length: 25 }, () => input.blocks[0]) },
    { ...input, blocks: [{ id: 'long', text: 'x'.repeat(12001) }] }, { ...input, requester_id: 'spoof' },
  ]) expect((await POST(request(invalid) as never)).status).toBe(400);
  expect(mocks.fetch).not.toHaveBeenCalled();
});

it('retains upstream failures without reading a success-only body', async () => {
  mocks.fetch.mockImplementationOnce(async () => Response.json({ code: 'AI_ENGINE_UNAVAILABLE', message: 'fixture' }, { status: 503 }));
  const response = await POST(request() as never);
  expect(response.status).toBe(503); expect((await response.json()).code).toBe('AI_ENGINE_UNAVAILABLE');
});

it('returns an authenticated uncached profile for text and vision model identities', async () => {
  mocks.engine.mockResolvedValue({ ok: true, body: { cacheIdentity: 'text-v1', visionCacheIdentity: 'vision-v1' } });
  const response = await GET(new Request('http://localhost/api/reading/translate') as never);
  expect(await response.json()).toEqual({ cacheIdentity: 'text-v1', visionCacheIdentity: 'vision-v1' });
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(mocks.engine.mock.calls[0][0].retry).toBe(false);
});

it('fails a revoked profile request before engine access', async () => {
  mocks.user.mockResolvedValue(new Response('revoked', { status: 401 }));
  expect((await GET(new Request('http://localhost/api/reading/translate') as never)).status).toBe(401);
  expect(mocks.engine).not.toHaveBeenCalled();
});
