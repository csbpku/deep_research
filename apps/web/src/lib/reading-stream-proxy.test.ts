import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ fetch: vi.fn(), user: vi.fn() }));
vi.mock('./env', () => ({ getWebEnv: () => ({ AI_ENGINE_URL: 'http://ai.test' }) }));
vi.mock('./reading-auth', () => ({ requireReadingUser: mocks.user }));
import { proxyReadingStream } from './reading-stream-proxy';
import { POST } from '../app/api/reading/translate-image/route';

const request = (headers: Record<string, string> = {}) => new Request('http://localhost/api/reading/translate-image', {
  method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: '{"imageDataUrl":"test"}',
});
beforeEach(() => { vi.clearAllMocks(); vi.stubGlobal('fetch', mocks.fetch); mocks.user.mockResolvedValue({ id: 'trusted-reader' }); });
afterEach(() => vi.unstubAllGlobals());

it('retains BFF CSRF and authentication before creating an upstream stream', async () => {
  const cross = await POST(request({ origin: 'https://other.test', host: 'localhost' }) as never);
  expect(cross.status).toBe(403); expect(mocks.fetch).not.toHaveBeenCalled();
  mocks.user.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
  expect((await POST(request() as never)).status).toBe(401); expect(mocks.fetch).not.toHaveBeenCalled();
});

it('does not forward browser credentials or a spoofed requester header', async () => {
  mocks.fetch.mockResolvedValue(Response.json({ ok: true }));
  const response = await proxyReadingStream(request({ authorization: 'Bearer browser-secret', cookie: 'private=1', 'x-reading-user-id': 'spoof' }), '/api/ai/reading/translate-image/proxy', 'trusted-reader', 'test');
  await response.text();
  const init = mocks.fetch.mock.calls[0][1];
  expect(init.duplex).toBe('half'); expect(init.body).toBeInstanceOf(ReadableStream);
  expect(init.headers['x-reading-user-id']).toBe('trusted-reader');
  expect(init.headers).not.toHaveProperty('authorization'); expect(init.headers).not.toHaveProperty('cookie');
});

it('streams the first response frame before the upstream closes', async () => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const encoder = new TextEncoder();
  mocks.fetch.mockResolvedValue(new Response(new ReadableStream({ async start(output) {
    output.enqueue(encoder.encode('{"i":0,"t":"first"}\n')); await gate;
    output.enqueue(encoder.encode('{"type":"done"}\n')); output.close();
  } }), { headers: { 'content-type': 'application/x-ndjson' } }));
  const response = await proxyReadingStream(request(), '/stream', 'reader', 'test');
  const reader = response.body!.getReader();
  const first = await reader.read(); expect(new TextDecoder().decode(first.value)).toContain('first');
  release(); expect((await reader.read()).done).toBe(false); expect((await reader.read()).done).toBe(true);
});

it('aborts and cancels upstream on consumer cancellation', async () => {
  const cancel = vi.fn(); mocks.fetch.mockResolvedValue(new Response(new ReadableStream({ cancel })));
  const response = await proxyReadingStream(request(), '/stream', 'reader', 'test');
  await response.body!.cancel('reader closed');
  expect(cancel).toHaveBeenCalled(); expect(mocks.fetch.mock.calls[0][1].signal.aborted).toBe(true);
});

it('bounds declared and chunked uploads without parsing or base64 allocation', async () => {
  expect((await proxyReadingStream(request({ 'content-length': '11000000' }), '/image', 'reader', 'test')).status).toBe(413);
  expect(mocks.fetch).not.toHaveBeenCalled();
  mocks.fetch.mockImplementation(async (_url, init) => { await new Response(init.body).arrayBuffer(); return Response.json({}); });
  const body = new ReadableStream<Uint8Array>({ start(output) { for (let i = 0; i < 11; i++) output.enqueue(new Uint8Array(1024 * 1024)); output.close(); } });
  const input = new Request('http://localhost/image', { method: 'POST', headers: { 'content-type': 'application/json' }, body, duplex: 'half' } as RequestInit & { duplex: 'half' });
  expect((await proxyReadingStream(input, '/image', 'reader', 'test')).status).toBe(503);
});

it('bounds upstream connection waits by its deadline', async () => {
  mocks.fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => init.signal.addEventListener('abort', () => reject(new Error('aborted')))));
  const started = performance.now();
  expect((await proxyReadingStream(request(), '/image', 'reader', 'test', { timeoutMs: 5 })).status).toBe(503);
  expect(performance.now() - started).toBeLessThan(500);
});
