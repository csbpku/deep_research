import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextResponse } from 'next/server';
const mocks = vi.hoisted(() => ({ auth: vi.fn(), fetch: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireAdmin: mocks.auth }));
vi.mock('@/lib/env', () => ({ getWebEnv: () => ({ AI_ENGINE_URL: 'http://engine:4000', INTERNAL_SERVICE_TOKEN: 'internal-test-token' }) }));
import { GET, PUT } from './route';

const payload = { revision: 1, routes: { fallback: null }, editable: true,
  effective: { utility: 'minimax:old', research: 'minimax:old', translation: 'minimax:old', fallback: null },
  updatedAt: null, updatedBy: null, providers: [] };
function request(body: unknown, headers: Record<string, string> = {}) {
  return new Request('http://localhost/api/admin/models', { method: 'PUT', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) }) as never;
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', mocks.fetch);
  mocks.auth.mockResolvedValue({ id: '00000000-0000-4000-8000-000000000001' });
  mocks.fetch.mockResolvedValue(Response.json(payload));
});
describe('Admin model routing boundary', () => {
  it('blocks non-admin reads and writes before contacting engine', async () => {
    mocks.auth.mockResolvedValue(NextResponse.json({ message: 'forbidden' }, { status: 403 }));
    expect((await GET(new Request('http://localhost/api/admin/models') as never)).status).toBe(403);
    expect((await PUT(request({ revision: 0, routes: {} }))).status).toBe(403);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('rejects cross-origin saves and browser-supplied identity or secrets', async () => {
    expect((await PUT(request({ revision: 0, routes: {} }, { origin: 'https://evil.example', host: 'localhost' }))).status).toBe(403);
    expect((await PUT(request({ revision: 0, routes: {}, actorId: 'spoofed' }))).status).toBe(400);
    expect((await PUT(request({ revision: 0, routes: {}, apiKey: 'secret' }))).status).toBe(400);
    expect((await PUT(request({ revision: 0, routes: { baseUrl: 'http://localhost' } }))).status).toBe(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });
  it('passes only validated choices with trusted actor and service token', async () => {
    const response = await PUT(request({ revision: 0, routes: { fallback: null } }));
    expect(response.status).toBe(200);
    const [url, options] = mocks.fetch.mock.calls[0]!;
    expect(url).toBe('http://engine:4000/internal/llm-routing');
    expect(options.headers['x-internal-token']).toBe('internal-test-token');
    expect(JSON.parse(options.body)).toEqual({ revision: 0, routes: { fallback: null }, actorId: '00000000-0000-4000-8000-000000000001' });
  });
  it('strips unexpected secret fields from engine responses', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ ...payload, apiKey: 'must-not-leak' }));
    const response = await GET(new Request('http://localhost/api/admin/models') as never);
    expect(await response.json()).toEqual(payload);
  });
  it('surfaces revision conflicts and handles unreachable engine', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ detail: '配置已修改' }, { status: 409 }));
    expect((await PUT(request({ revision: 0, routes: {} }))).status).toBe(409);
    mocks.fetch.mockRejectedValueOnce(new Error('connection refused with secret'));
    const response = await GET(new Request('http://localhost/api/admin/models') as never);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain('secret');
  });
});
