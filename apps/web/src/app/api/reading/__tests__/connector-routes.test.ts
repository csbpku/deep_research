import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  requireReadingUser: vi.fn(),
  summaryFindUnique: vi.fn(),
  summaryFindFirst: vi.fn(),
  topicCandidateFindMany: vi.fn(),
  researchFindMany: vi.fn(),
  readingSessionFindMany: vi.fn(),
  radarSubmissionFindFirst: vi.fn(),
  radarSubmissionCreate: vi.fn(),
  enqueueRadarSubmission: vi.fn(),
  isAllowedReadingExtensionOrigin: vi.fn(),
}));

vi.mock('@/lib/reading-auth', () => ({
  requireReadingUser: mocks.requireReadingUser,
}));
vi.mock('@/lib/reading-extension-origin', () => ({
  isAllowedReadingExtensionOrigin: mocks.isAllowedReadingExtensionOrigin,
}));
vi.mock('@/lib/radar/submissions/worker-bridge', () => ({
  enqueueRadarSubmission: mocks.enqueueRadarSubmission,
}));
vi.mock('@/lib/db', () => ({
  prisma: {
    summary: {
      findUnique: mocks.summaryFindUnique,
      findFirst: mocks.summaryFindFirst,
    },
    topicCandidate: {
      findMany: mocks.topicCandidateFindMany,
    },
    research: {
      findMany: mocks.researchFindMany,
    },
    readingSession: {
      findMany: mocks.readingSessionFindMany,
    },
    radarSubmission: {
      findFirst: mocks.radarSubmissionFindFirst,
      create: mocks.radarSubmissionCreate,
    },
  },
}));

import { GET as getMe } from '../me/route';
import { GET as getPageBrief } from '../page-brief/route';
import { GET as getKnowledge } from '../knowledge/route';
import { POST as postSubmitRadar } from '../submit-radar/route';

const USER = {
  id: '11111111-1111-4111-8111-111111111111',
  email: 'reader@example.com',
  name: 'Ada Reader',
  image: 'https://example.com/avatar.png',
  role: 'member' as const,
  disabledAt: null,
};

const VALID_PUBLIC_SCORE = {
  isDefault: false,
  total: 88,
  profile: 'engineering',
  version: 'v2',
  tier: 'deep_read',
  dimensions: {
    informationGain: 3,
    analysisDepth: 3,
    actionability: 2,
    factualReliability: 3,
    currentApplicability: 2,
    expressionQuality: 2,
    audienceFit: 2,
  },
};

const RADAR_ID = '22222222-2222-4222-8222-222222222222';
const CLIENT_ID_A = '33333333-3333-4333-8333-333333333333';
const CLIENT_ID_B = '44444444-4444-4444-8444-444444444444';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireReadingUser.mockResolvedValue(USER);
  mocks.summaryFindUnique.mockResolvedValue(null);
  mocks.summaryFindFirst.mockResolvedValue(null);
  mocks.topicCandidateFindMany.mockResolvedValue([]);
  mocks.researchFindMany.mockResolvedValue([]);
  mocks.readingSessionFindMany.mockResolvedValue([]);
  mocks.radarSubmissionFindFirst.mockResolvedValue(null);
  mocks.enqueueRadarSubmission.mockResolvedValue(undefined);
  mocks.isAllowedReadingExtensionOrigin.mockReturnValue(true);
});

describe('GET /api/reading/me', () => {
  it('returns 401 when unauthenticated', async () => {
    mocks.requireReadingUser.mockResolvedValue(
      new Response(JSON.stringify({ code: 'AUTH_NOT_AUTHENTICATED' }), { status: 401 }),
    );
    const req = new Request('http://localhost/api/reading/me');
    const res = await getMe(req as never);
    expect(res.status).toBe(401);
  });

  it('returns user profile and connector capabilities with Bearer token', async () => {
    const req = new Request('http://localhost/api/reading/me', {
      headers: { authorization: 'Bearer dr_reader.fake-token' },
    });
    const res = await getMe(req as never);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(mocks.requireReadingUser).toHaveBeenCalledWith(req);
    const body = await res.json();
    expect(body).toMatchObject({
      ok: true,
      user: {
        id: USER.id,
        name: USER.name,
        email: USER.email,
        avatarUrl: USER.image,
      },
      capabilities: {
        radarSubmit: true,
        knowledgeSync: true,
        aiResearch: true,
      },
    });
  });
});

describe('GET /api/reading/page-brief', () => {
  it('returns 401 when unauthenticated', async () => {
    mocks.requireReadingUser.mockResolvedValue(
      new Response(JSON.stringify({ code: 'AUTH_NOT_AUTHENTICATED' }), { status: 401 }),
    );
    const req = new Request('http://localhost/api/reading/page-brief?url=https%3A%2F%2Fexample.com%2Fpost');
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(401);
  });

  it('returns 400 VALIDATION_FAILED on invalid URL', async () => {
    const req = new Request('http://localhost/api/reading/page-brief?url=javascript:alert(1)');
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_FAILED');
  });

  it('returns 400 VALIDATION_FAILED on invalid radarSummaryId', async () => {
    const req = new Request(
      'http://localhost/api/reading/page-brief?url=https%3A%2F%2Fexample.com%2Fpost&radarSummaryId=bad-uuid',
    );
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.code).toBe('VALIDATION_FAILED');
  });

  it('returns radar brief, deduplicated relatedNotes (max 5), and latestSession across devices', async () => {
    const targetUrl = 'https://example.com/post?id=1';
    mocks.summaryFindUnique.mockResolvedValue({
      id: RADAR_ID,
      url: targetUrl,
      title: 'Deep Dive into Connectors',
      status: 'published',
      source: 'daily',
      syncRunId: '55555555-5555-4555-8555-555555555555',
      distilledScore: VALID_PUBLIC_SCORE,
      distilledTier: 'deep_read',
      tags: ['architecture'],
      interpretation: 'Key architectural takeaway.',
      shareSource: null,
    });
    mocks.topicCandidateFindMany.mockResolvedValue([
      { topic: { id: 'topic-1', slug: 'ai-agents', name: 'AI Agents' } },
    ]);

    const directId = 'note-direct-1';
    const topicIds = ['note-topic-1', 'note-topic-2', 'note-topic-3', 'note-topic-4', 'note-topic-5'];

    // First research.findMany call: previousReadingJudgments
    // Second research.findMany call: same-topic Research
    mocks.researchFindMany
      .mockResolvedValueOnce([
        {
          id: directId,
          title: 'Direct Note',
          conclusion: 'Direct URL conclusion',
          knowledgeIndexText: 'Direct index text',
          status: 'draft',
          updatedAt: new Date('2026-09-20T05:00:00.000Z'),
          researchSources: [
            {
              canonicalKey: targetUrl,
              sourceRef: { type: 'url', value: targetUrl, radarSummaryId: RADAR_ID },
            },
          ],
        },
      ])
      .mockResolvedValueOnce([
        // Duplicate of directId should be deduplicated
        {
          id: directId,
          title: 'Direct Note',
          conclusion: 'Direct URL conclusion',
          knowledgeIndexText: 'Direct index text',
          status: 'draft',
          updatedAt: new Date('2026-09-20T05:00:00.000Z'),
          researchSources: [{ canonicalKey: targetUrl, sourceRef: { radarSummaryId: RADAR_ID } }],
        },
        ...topicIds.map((id, idx) => ({
          id,
          title: `Topic Note ${idx + 1}`,
          conclusion: `Topic conclusion ${idx + 1}`,
          knowledgeIndexText: `Topic index ${idx + 1}`,
          status: 'published',
          updatedAt: new Date(`2026-09-20T0${4 - idx}:00:00.000Z`),
          researchSources: [{ canonicalKey: `https://example.com/other-${idx}`, sourceRef: {} }],
        })),
      ]);

    mocks.readingSessionFindMany.mockResolvedValue([
      {
        clientId: CLIENT_ID_A,
        documentUrl: 'https://example.com/post?id=2',
        title: 'Wrong Query Param',
        documentVersion: null,
        state: { deviceLabel: 'iPad', answer: 'Wrong page' },
        updatedAt: new Date('2026-09-21T00:00:00.000Z'),
      },
      {
        clientId: CLIENT_ID_B,
        documentUrl: 'https://example.com/post?id=1&utm_source=radar#top',
        title: 'Deep Dive into Connectors',
        documentVersion: 'v1',
        state: { deviceLabel: 'MacBook Pro', answer: 'Latest answer', scrollY: 420 },
        updatedAt: new Date('2026-09-20T12:00:00.000Z'),
      },
    ]);

    const req = new Request(
      `http://localhost/api/reading/page-brief?url=${encodeURIComponent('https://example.com/post?id=1&utm_source=share')}&radarSummaryId=${RADAR_ID}`,
    );
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.radar).toEqual({
      summaryId: RADAR_ID,
      title: 'Deep Dive into Connectors',
      tier: 'deep_read',
      interpretation: 'Key architectural takeaway.',
      topics: [{ id: 'topic-1', slug: 'ai-agents', name: 'AI Agents' }],
      detailUrl: `/radar/${RADAR_ID}`,
    });
    expect(body.relatedNotes).toHaveLength(5);
    expect(body.relatedNotes.map((n: { id: string }) => n.id)).toEqual([
      directId,
      'note-topic-1',
      'note-topic-2',
      'note-topic-3',
      'note-topic-4',
    ]);
    expect(body.latestSession).toMatchObject({
      clientId: CLIENT_ID_B,
      deviceLabel: 'MacBook Pro',
      document: { url: 'https://example.com/post?id=1&utm_source=radar#top', title: 'Deep Dive into Connectors' },
      state: { deviceLabel: 'MacBook Pro', answer: 'Latest answer', scrollY: 420 },
    });
  });

  it('finds eligible public Radar summary by URL when radarSummaryId is omitted', async () => {
    mocks.summaryFindFirst.mockResolvedValue({
      id: RADAR_ID,
      url: 'https://example.com/public-article',
      title: 'Public Article',
      status: 'candidate',
      source: 'daily',
      syncRunId: '55555555-5555-4555-8555-555555555555',
      distilledScore: VALID_PUBLIC_SCORE,
      distilledTier: 'deep_read',
      tags: [],
      interpretation: 'Matched by URL.',
      shareSource: null,
    });
    const req = new Request(
      'http://localhost/api/reading/page-brief?url=https%3A%2F%2Fexample.com%2Fpublic-article%3Futm_source%3Dnewsletter',
    );
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.radar).toEqual({
      summaryId: RADAR_ID,
      title: 'Public Article',
      tier: 'deep_read',
      interpretation: 'Matched by URL.',
      topics: [],
      detailUrl: `/radar/${RADAR_ID}`,
    });
  });

  it('returns radar: null cleanly when URL is not in Radar or is noise', async () => {
    mocks.summaryFindFirst.mockResolvedValue({
      id: RADAR_ID,
      url: 'https://example.com/noise',
      title: 'Noise Item',
      status: 'published',
      source: 'daily',
      syncRunId: '55555555-5555-4555-8555-555555555555',
      distilledScore: { ...VALID_PUBLIC_SCORE, tier: 'noise' },
      distilledTier: 'noise',
      tags: [],
      interpretation: 'Should not leak',
      shareSource: null,
    });
    mocks.readingSessionFindMany.mockResolvedValue([
      {
        clientId: CLIENT_ID_A,
        documentUrl: 'https://example.com/noise',
        title: 'Noise Item',
        documentVersion: null,
        state: { answer: 'Saved locally' },
        updatedAt: new Date('2026-09-20T12:00:00.000Z'),
      },
    ]);

    const req = new Request('http://localhost/api/reading/page-brief?url=https%3A%2F%2Fexample.com%2Fnoise');
    const res = await getPageBrief(req as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.radar).toBeNull();
    expect(body.relatedNotes).toEqual([]);
    expect(body.latestSession).toMatchObject({
      clientId: CLIENT_ID_A,
      deviceLabel: '其他设备',
    });
  });
});

describe('GET /api/reading/knowledge', () => {
  it('filters user knowledge items by q and tag and maps source metadata', async () => {
    const anchor = {
      quote: 'Selected sentence',
      prefix: 'Before ',
      suffix: ' after',
      startOffset: 7,
      endOffset: 24,
      contentHash: 'a'.repeat(64),
    };
    mocks.researchFindMany.mockResolvedValue([
      {
        id: 'know-1',
        title: 'Connector Architecture',
        body: '> Selected sentence\n\n## 我的笔记\n\nClean separation.\n\n## AI 解读\n\nExplains why.',
        conclusion: 'AI 解读：Explains why.\n\n我的笔记：Clean separation.',
        tags: ['architecture', 'reader'],
        status: 'draft',
        createdAt: new Date('2026-09-20T01:00:00.000Z'),
        updatedAt: new Date('2026-09-20T02:00:00.000Z'),
        researchSources: [
          {
            canonicalKey: 'https://example.com/article',
            description: 'Selected sentence',
            sourceRef: { type: 'url', value: 'https://example.com/article', anchor },
          },
        ],
      },
    ]);

    const req = new Request(
      'http://localhost/api/reading/knowledge?q=separation&tag=architecture&limit=10',
      { headers: { authorization: 'Bearer dr_reader.fake-token' } },
    );
    const res = await getKnowledge(req as never);
    expect(res.status).toBe(200);
    expect(mocks.researchFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          authorId: USER.id,
          type: 'knowledge',
          status: { in: ['draft', 'published'] },
          tags: { has: 'architecture' },
          OR: [
            { title: { contains: 'separation', mode: 'insensitive' } },
            { conclusion: { contains: 'separation', mode: 'insensitive' } },
            { body: { contains: 'separation', mode: 'insensitive' } },
          ],
        }),
        take: 10,
      }),
    );

    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.items).toEqual([
      {
        id: 'know-1',
        title: 'Connector Architecture',
        url: 'https://example.com/article',
        quote: 'Selected sentence',
        note: 'Clean separation.',
        aiAnswer: 'Explains why.',
        tags: ['architecture', 'reader'],
        status: 'draft',
        anchor,
        createdAt: '2026-09-20T01:00:00.000Z',
        updatedAt: '2026-09-20T02:00:00.000Z',
      },
    ]);
  });

  it('preserves ## subheadings inside note and aiAnswer without truncating sections', async () => {
    mocks.researchFindMany.mockResolvedValue([
      {
        id: 'know-subheadings',
        title: 'Subheading Test',
        body: [
          '> Quoted sentence',
          '',
          '## 我的笔记',
          '',
          'Lead note',
          '',
          '## Note Subheading',
          '',
          'More note details.',
          '',
          '## AI 解读',
          '',
          'Summary lead',
          '',
          '## Limitations',
          '',
          'Caveat details.',
        ].join('\n'),
        conclusion: 'AI 解读：Summary lead',
        tags: [],
        status: 'draft',
        createdAt: new Date('2026-09-20T01:00:00.000Z'),
        updatedAt: new Date('2026-09-20T02:00:00.000Z'),
        researchSources: [
          {
            canonicalKey: 'https://example.com/subheadings',
            description: 'Quoted sentence',
            sourceRef: { type: 'url', value: 'https://example.com/subheadings' },
          },
        ],
      },
    ]);

    const req = new Request('http://localhost/api/reading/knowledge');
    const res = await getKnowledge(req as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0]).toMatchObject({
      id: 'know-subheadings',
      quote: 'Quoted sentence',
      note: 'Lead note\n\n## Note Subheading\n\nMore note details.',
      aiAnswer: 'Summary lead\n\n## Limitations\n\nCaveat details.',
    });
  });

  it('falls back to conclusion/body for non-reading knowledge starting with a blockquote', async () => {
    const rawBody = '> Epigraph quote\n\nRegular paragraph explaining the knowledge card.';
    mocks.researchFindMany.mockResolvedValue([
      {
        id: 'know-non-reading',
        title: 'Manual Knowledge Card',
        body: rawBody,
        conclusion: null,
        tags: [],
        status: 'published',
        createdAt: new Date('2026-09-20T01:00:00.000Z'),
        updatedAt: new Date('2026-09-20T02:00:00.000Z'),
        researchSources: [],
      },
    ]);

    const req = new Request('http://localhost/api/reading/knowledge');
    const res = await getKnowledge(req as never);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items[0]).toMatchObject({
      id: 'know-non-reading',
      quote: '',
      note: rawBody,
      aiAnswer: null,
    });
  });

  it('rejects out-of-range limit with 400 VALIDATION_FAILED', async () => {
    const req = new Request('http://localhost/api/reading/knowledge?limit=100');
    const res = await getKnowledge(req as never);
    expect(res.status).toBe(400);
    expect((await res.json()).code).toBe('VALIDATION_FAILED');
  });
});

describe('POST /api/reading/submit-radar', () => {
  it('returns 401 when unauthenticated', async () => {
    mocks.requireReadingUser.mockResolvedValue(
      new Response(JSON.stringify({ code: 'AUTH_NOT_AUTHENTICATED' }), { status: 401 }),
    );
    const req = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/article' }),
    });
    const res = await postSubmitRadar(req as never);
    expect(res.status).toBe(401);
  });

  it('rejects unsafe and non-http URLs with 400', async () => {
    const unsafeReq = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'http://127.0.0.1/secret' }),
    });
    const unsafeRes = await postSubmitRadar(unsafeReq as never);
    expect(unsafeRes.status).toBe(400);

    const nonHttpReq = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'ftp://example.com/file' }),
    });
    const nonHttpRes = await postSubmitRadar(nonHttpReq as never);
    expect(nonHttpRes.status).toBe(400);
  });

  it('rejects disallowed cross-origin requests with 403', async () => {
    mocks.isAllowedReadingExtensionOrigin.mockReturnValue(false);
    const req = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        host: 'localhost',
        origin: 'https://evil.example',
      },
      body: JSON.stringify({ url: 'https://example.com/article' }),
    });
    const res = await postSubmitRadar(req as never);
    expect(res.status).toBe(403);
    expect((await res.json()).code).toBe('CSRF_ORIGIN_MISMATCH');
  });

  it('returns 409 on active duplicate submission', async () => {
    mocks.radarSubmissionFindFirst.mockResolvedValue({
      id: 'sub-existing',
      status: 'extracting',
    });
    const req = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url: 'https://github.com/openai/codex?utm_source=x' }),
    });
    const res = await postSubmitRadar(req as never);
    expect(res.status).toBe(409);
    const body = await res.json();
    expect(body.submissionId).toBe('sub-existing');
    expect(mocks.radarSubmissionCreate).not.toHaveBeenCalled();
  });

  it('creates radarSubmission and calls enqueueRadarSubmission returning 202', async () => {
    mocks.radarSubmissionCreate.mockResolvedValue({
      id: 'sub-created',
      status: 'type_detected',
      detectedKind: 'github_repo',
      rawInput: 'https://github.com/openai/codex?utm_source=reader',
      canonicalUrl: 'https://github.com/openai/codex',
      summaryId: null,
      errorCode: null,
      errorMessage: null,
      createdAt: new Date('2026-09-20T00:00:00.000Z'),
      completedAt: null,
    });

    const req = new Request('http://localhost/api/reading/submit-radar', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer dr_reader.fake-token',
      },
      body: JSON.stringify({ url: 'https://github.com/openai/codex?utm_source=reader' }),
    });
    const res = await postSubmitRadar(req as never);
    expect(res.status).toBe(202);
    expect(mocks.radarSubmissionCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          submitterId: USER.id,
          kind: 'github_repo',
          canonicalUrl: 'https://github.com/openai/codex',
          detectedKind: 'github_repo',
          status: 'type_detected',
        }),
      }),
    );
    expect(mocks.enqueueRadarSubmission).toHaveBeenCalledWith('sub-created');
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.submission.id).toBe('sub-created');
  });
});
