import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireReadingUser: vi.fn(),
  fetchAiEngine: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('../../../../lib/reading-auth', () => ({ requireReadingUser: mocks.requireReadingUser }));
vi.mock('../../../../lib/ai-bff/fetch-ai-engine', () => ({ fetchAiEngine: mocks.fetchAiEngine, aiEngineServiceAuthHeaders: () => ({ 'x-internal-token': 'test-only' }) }));
vi.mock('../../../../lib/env', () => ({ getWebEnv: () => ({ AI_ENGINE_URL: 'http://ai.test' }) }));

import { POST } from '../answer-image/route';

const userId = '11111111-1111-4111-8111-111111111111';
const imageDataUrl = 'data:image/png;base64,iVBORw0KGgo=';

function request(body: unknown): Request {
  return new Request('http://localhost/api/reading/answer-image', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.fetch.mockImplementation(async () => Response.json({ suggestion: '{"answer":"A system diagram."}', truncated: false }));
  mocks.requireReadingUser.mockResolvedValue({ id: userId });
  mocks.fetchAiEngine.mockResolvedValue({
    ok: true,
    body: { suggestion: '{"answer":"A system diagram."}', finishReason: 'stop', metrics: { model: 'vision-test' } },
  });
});

afterEach(() => vi.unstubAllGlobals());

describe('POST /api/reading/answer-image', () => {
  it('passes only authenticated browser-supplied image bytes to the engine', async () => {
    const response = await POST(request({
      imageDataUrl,
      alt: 'A system diagram',
      title: 'Architecture',
      language: 'zh-CN',
      prompt: 'What does the diagram show?',
      body: 'A system diagram.',
      history: [{ role: 'user', content: 'Explain its components.' }],
    }) as never);

    expect(response.status).toBe(200);
    const [url, options] = mocks.fetch.mock.calls[0];
    expect(url).toBe('http://ai.test/api/ai/reading/answer-image/proxy');
    expect(options.duplex).toBe('half');
    expect(options.body).toBeInstanceOf(ReadableStream);
    expect(options.headers).toMatchObject({ 'x-reading-user-id': userId, 'x-internal-token': 'test-only' });
    const wire = await new Response(options.body).json();
    expect(wire).toMatchObject({ imageDataUrl, title: 'Architecture', alt: 'A system diagram', prompt: 'What does the diagram show?', history: [{ role: 'user', content: 'Explain its components.' }] });
    expect(wire).not.toHaveProperty('requester_id');
    expect(mocks.fetchAiEngine).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      suggestion: '{"answer":"A system diagram."}', truncated: false,
    });
  });
  it('does not call the model for anonymous requests', async () => {
    mocks.requireReadingUser.mockResolvedValue(new Response('Unauthorized', { status: 401 }));
    const response = await POST(request({ imageDataUrl, prompt: 'Explain' }) as never);
    expect(response.status).toBe(401);
    expect(mocks.fetchAiEngine).not.toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('rejects image URLs and unbounded article context', async () => {
    // The engine validates the unchanged bytes; the BFF preserves its rejection.
    // Real URL/body/signature validation is in test_reader_image_transport.py.
    mocks.fetch.mockImplementation(async () => Response.json({ detail: 'invalid image input' }, { status: 400 }));
    const invalid = await POST(request({ imageDataUrl: 'https://private.test/image.png', prompt: 'Explain' }) as never);
    expect(invalid.status).toBe(400); await invalid.text();
    const tooLong = await POST(request({ imageDataUrl, prompt: 'Explain', body: 'x'.repeat(24001) }) as never);
    expect(tooLong.status).toBe(400); await tooLong.text();
    expect(mocks.fetchAiEngine).not.toHaveBeenCalled();
  });

});
