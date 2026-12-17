import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireReadingUser: vi.fn(),
  upsert: vi.fn(),
  findMany: vi.fn(),
  execute: vi.fn(),
}));

vi.mock('../../../../lib/api-handler', () => ({
  apiHandler: (handler: unknown) => handler,
  parseBody: async (req: Request, schema: { parse: (value: unknown) => unknown }) => schema.parse(await req.json()),
}));
vi.mock('../../../../lib/reading-auth', () => ({ requireReadingUser: mocks.requireReadingUser }));
vi.mock('../../../../lib/db', () => ({
  prisma: { $executeRaw: mocks.execute, readingSession: { upsert: mocks.upsert, findMany: mocks.findMany } },
}));

import { GET, POST, PATCH } from '../session/route';

const USER = { id: '11111111-1111-4111-8111-111111111111', email: 'reader@example.com', role: 'member' as const };
const INPUT = {
  clientId: '22222222-2222-4222-8222-222222222222',
  idempotencyKey: '33333333-3333-4333-8333-333333333333',
  document: { url: 'https://example.com/docs', title: 'Docs', version: 'sha256:page-1' },
  state: {
    selection: { quote: 'A paragraph', prefix: '', suffix: '' },
    answer: 'Reusable conclusion',
    discussion: [{ role: 'user', content: 'Why?' }],
    discussionScope: 'selection',
    scrollY: 120,
    scrollHeight: 1600,
  },
};

function request(input: unknown): Request {
  return new Request('http://localhost/api/reading/session', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireReadingUser.mockResolvedValue(USER);
  mocks.upsert.mockResolvedValue({
    clientId: INPUT.clientId,
    documentUrl: INPUT.document.url,
    title: INPUT.document.title,
    documentVersion: INPUT.document.version,
    state: INPUT.state,
    updatedAt: new Date('2026-09-20T00:00:00.000Z'),
  });
  mocks.findMany.mockResolvedValue([]);
});

describe('browser reading session sync', () => {
  it('upserts only bounded session metadata for the authenticated user', async () => {
    const response = await POST(request(INPUT) as never);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.ok).toBe(true);
    expect(payload.session.document.url).toBe(INPUT.document.url);
    expect(payload.session.state.answer).toBe('Reusable conclusion');
    expect(mocks.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId_clientId_documentKey: expect.objectContaining({ userId: USER.id, clientId: INPUT.clientId }) },
      create: expect.objectContaining({ userId: USER.id, state: INPUT.state, lastSyncKey: INPUT.idempotencyKey }),
    }));
  });

  it('lists only the current user sessions', async () => {
    mocks.findMany.mockResolvedValue([{
      clientId: INPUT.clientId,
      documentUrl: INPUT.document.url,
      title: INPUT.document.title,
      documentVersion: INPUT.document.version,
      state: INPUT.state,
      updatedAt: new Date('2026-09-20T00:00:00.000Z'),
    }]);
    const response = await GET(new Request(`http://localhost/api/reading/session?clientId=${INPUT.clientId}`) as never);
    expect(response.status).toBe(200);
    expect((await response.json()).sessions).toHaveLength(1);
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: USER.id, clientId: INPUT.clientId } }));
  });

  it('returns sessions across all devices when allDevices=1 and filters by canonical url', async () => {
    const otherClientId = '44444444-4444-4444-8444-444444444444';
    mocks.findMany.mockResolvedValue([
      {
        clientId: INPUT.clientId,
        documentUrl: 'https://example.com/docs?utm_source=radar#section-1',
        title: 'Docs',
        documentVersion: 'sha256:page-1',
        state: { ...INPUT.state, deviceLabel: 'MacBook Pro' },
        updatedAt: new Date('2026-09-20T02:00:00.000Z'),
      },
      {
        clientId: otherClientId,
        documentUrl: 'https://example.com/docs',
        title: 'Docs',
        documentVersion: null,
        state: INPUT.state,
        updatedAt: new Date('2026-09-20T01:00:00.000Z'),
      },
      {
        clientId: otherClientId,
        documentUrl: 'https://example.com/other',
        title: 'Other',
        documentVersion: null,
        state: { ...INPUT.state, deviceLabel: 'iPad' },
        updatedAt: new Date('2026-09-20T03:00:00.000Z'),
      },
    ]);

    const response = await GET(new Request(
      `http://localhost/api/reading/session?allDevices=1&clientId=${INPUT.clientId}&url=${encodeURIComponent('https://example.com/docs?deep-research-summary=abc#top')}`,
    ) as never);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(mocks.findMany).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: USER.id },
      orderBy: { updatedAt: 'desc' },
      take: 50,
    }));
    expect(payload.sessions).toHaveLength(2);
    expect(payload.sessions[0].deviceLabel).toBe('MacBook Pro');
    expect(payload.sessions[1].deviceLabel).toBe('其他设备');

    const invalidUrlResponse = await GET(new Request(
      `http://localhost/api/reading/session?allDevices=1&url=${encodeURIComponent('javascript:alert(1)')}`,
    ) as never);
    expect(invalidUrlResponse.status).toBe(400);
    expect((await invalidUrlResponse.json()).code).toBe('VALIDATION_FAILED');
  });

  it('keeps legacy ?clientId= filtering unchanged', async () => {
    mocks.findMany.mockResolvedValue([{
      clientId: INPUT.clientId,
      documentUrl: INPUT.document.url,
      title: INPUT.document.title,
      documentVersion: INPUT.document.version,
      state: INPUT.state,
      updatedAt: new Date('2026-09-20T00:00:00.000Z'),
    }]);
    const response = await GET(new Request(`http://localhost/api/reading/session?clientId=${INPUT.clientId}`) as never);
    expect(response.status).toBe(200);
    const payload = await response.json();
    expect(payload.sessions).toHaveLength(1);
    expect(payload.sessions[0].deviceLabel).toBe('其他设备');
    expect(mocks.findMany).toHaveBeenCalledWith({
      where: { userId: USER.id, clientId: INPUT.clientId },
      orderBy: { updatedAt: 'desc' },
      take: 50,
      select: {
        clientId: true,
        documentUrl: true,
        title: true,
        documentVersion: true,
        state: true,
        updatedAt: true,
      },
    });
  });
});


it('updates only bounded scroll fields scoped to the authenticated user, client and document', async () => {
  mocks.execute.mockResolvedValue(1);
  const progress = { scrollY: 240, scrollHeight: 1600 };
  const response = await PATCH(request({ clientId: INPUT.clientId, document: INPUT.document, progress }) as never);
  expect(await response.json()).toEqual(expect.objectContaining({ ok: true, updated: 1 }));
  const [sql, values, user, client, document] = mocks.execute.mock.calls[0];
  expect(sql.join('?')).toContain('state = state ||');
  expect(JSON.parse(values)).toEqual(progress);
  expect(user).toBe(USER.id); expect(client).toBe(INPUT.clientId); expect(document).toEqual(expect.any(String));
  expect(mocks.upsert).not.toHaveBeenCalled();
});

it('rejects discussion replacement through lightweight progress and checks revocation first', async () => {
  await expect(PATCH(request({ clientId: INPUT.clientId, document: INPUT.document,
    progress: { scrollY: 0, discussion: [{ role: 'user', content: 'overwrite' }] } }) as never)).rejects.toThrow();
  expect(mocks.execute).not.toHaveBeenCalled();
  mocks.requireReadingUser.mockResolvedValue(new Response('revoked', { status: 401 }));
  expect((await PATCH(request({}) as never)).status).toBe(401);
  expect(mocks.execute).not.toHaveBeenCalled();
});
