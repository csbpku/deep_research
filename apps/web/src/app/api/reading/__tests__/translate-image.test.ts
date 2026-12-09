import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireReadingUser: vi.fn(),
  fetchAiEngine: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('../../../../lib/reading-auth', () => ({ requireReadingUser: mocks.requireReadingUser }));
vi.mock('../../../../lib/ai-bff/fetch-ai-engine', () => ({ fetchAiEngine: mocks.fetchAiEngine, aiEngineServiceAuthHeaders: () => ({ 'x-internal-token': 'test-only' }) }));
vi.mock('../../../../lib/env', () => ({ getWebEnv: () => ({ AI_ENGINE_URL: 'http://ai.test' }) }));

import { POST } from '../translate-image/route';

const userId = '11111111-1111-4111-8111-111111111111';
const imageDataUrl = 'data:image/png;base64,iVBORw0KGgo=';

function request(body: unknown): Request {
  return new Request('http://localhost/api/reading/translate-image', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.fetch.mockImplementation(async () => Response.json({ choices: [{ message: { content: '{"regions":[]}' }, finish_reason: 'stop' }] }));
  mocks.requireReadingUser.mockResolvedValue({ id: userId });
  mocks.fetchAiEngine.mockResolvedValue({
    ok: true,
    body: { suggestion: '{"regions":[]}', finishReason: 'stop', metrics: { model: 'vision-test' } },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('POST /api/reading/translate-image', () => {
  it('passes only authenticated browser-supplied image bytes to the engine', async () => {
    const response = await POST(request({
      imageDataUrl,
      alt: 'A system diagram',
      title: 'Architecture',
      language: 'zh-CN',
      retry: true,
    }) as never);

    expect(response.status).toBe(200);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(url).toBe('http://ai.test/api/ai/reading/translate-image/proxy');
    expect(options.duplex).toBe('half');
    expect(options.body).toBeInstanceOf(ReadableStream);
    expect(options.headers).toMatchObject({ 'x-reading-user-id': userId, 'x-internal-token': 'test-only' });
    const wire = await new Response(options.body).json();
    expect(wire).toMatchObject({ imageDataUrl, title: 'Architecture', alt: 'A system diagram', retry: true });
    expect(wire).not.toHaveProperty('requester_id');
    expect(mocks.fetchAiEngine).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      choices: [{ message: { content: '{"regions":[]}' }, finish_reason: 'stop' }],
    });
  });
});
