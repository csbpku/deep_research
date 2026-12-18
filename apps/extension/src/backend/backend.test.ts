import assert from 'node:assert/strict';
import test from 'node:test';

import { createLocalBackend } from './local-backend.ts';
import { createDeepResearchConnector } from './deep-research-connector.ts';
import { resolveReaderBackend } from './registry.ts';
import { resolveExtensionManifest } from '../../scripts/manifest-config.mjs';
import { readerStore } from '../lib/reader-store.js';
import type { SessionSummary } from './types.ts';

function createMemoryStore() {
  const insights: any[] = [];
  const annotations: any[] = [];
  const sessions: any[] = [];
  const linkedCalls: Array<{ id: string; researchId: string; origin: string }> = [];

  return {
    insights,
    annotations,
    sessions,
    linkedCalls,
    pageKey(url: string) {
      return readerStore.pageKey(url);
    },
    knowledgePageKey(value: string) {
      return readerStore.knowledgePageKey(value);
    },
    normalizeRadarSummaryId(value: string) {
      return readerStore.normalizeRadarSummaryId(value);
    },
    async getInsight(id: string) {
      return insights.find((item) => item.id === id) || null;
    },
    async getClientId() {
      return '11111111-1111-4111-8111-111111111111';
    },
    async getSessionSyncKey() {
      return '22222222-2222-4222-8222-222222222222';
    },
    async listInsights() {
      return [...insights].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    async saveInsight(input: any) {
      const now = new Date().toISOString();
      const record = {
        ...input,
        id: input.id || `insight-${insights.length + 1}`,
        tags: Array.isArray(input.tags) ? input.tags : [],
        createdAt: input.createdAt || now,
        updatedAt: now,
      };
      const idx = insights.findIndex((item) => item.id === record.id);
      if (idx >= 0) insights[idx] = record;
      else insights.push(record);
      return record;
    },
    async listAnnotations() {
      return [...annotations];
    },
    async listPageKnowledge(url: string) {
      const key = this.knowledgePageKey(url);
      return insights
        .filter((item) => this.knowledgePageKey(item.url || item.document?.url) === key)
        .map((item) => ({ ...item, kind: 'insight' }));
    },
    async linkInsightToPlatform(id: string, researchId: string, origin: string) {
      linkedCalls.push({ id, researchId, origin });
      const target = insights.find((item) => item.id === id);
      if (!target) return null;
      target.platformResearchId = researchId;
      target.platformOrigin = origin;
      return target;
    },
    async listSessions() {
      return [...sessions].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    },
    async saveSession(session: any) {
      const id = session.id || `${this.pageKey(session.url)}::${session.version || 'latest'}`;
      const saved = { ...session, id, updatedAt: session.updatedAt || new Date().toISOString() };
      const idx = sessions.findIndex((item) => item.id === id);
      if (idx >= 0) sessions[idx] = saved;
      else sessions.push(saved);
      return saved;
    },
    async getReadingSession(url: string) {
      const key = this.pageKey(url);
      return sessions.find((item) => this.pageKey(item.url) === key) || null;
    },
  };
}

test('standalone flavor disables platform connector capabilities even if token exists in storage', async () => {
  const store = createMemoryStore();
  let fetchCalled = false;
  const backend = resolveReaderBackend('standalone', 'platform', {
    origin: 'https://techradar.top',
    token: 'dr_reader.secret-token',
    tokenOrigin: 'https://techradar.top',
    store,
    fetchImpl: async () => {
      fetchCalled = true;
      throw new Error('fetch must not be called in standalone flavor');
    },
  });

  assert.equal(backend.flavor, 'standalone');
  assert.deepEqual(backend.getCapabilities(), {
    canConnectPlatform: false,
    radarBrief: false,
    crossDeviceSession: false,
    remoteKnowledgeSync: false,
    knowledgeAugmentedAsk: false,
    submitRadar: false,
    launchDeepResearch: false,
  });
  assert.equal(backend.submitToRadar, undefined);
  assert.deepEqual(await backend.getAccount(), { connected: false, origin: '' });
  assert.equal(fetchCalled, false);
});

test('LocalBackend reads/writes knowledge and sessions strictly from readerStore without network calls', async () => {
  const store = createMemoryStore();
  const originalFetch = globalThis.fetch;
  let globalFetchCount = 0;
  globalThis.fetch = (async () => {
    globalFetchCount += 1;
    throw new Error('LocalBackend must never call fetch');
  }) as typeof fetch;

  try {
    const backend = createLocalBackend({ flavor: 'full', store });
    assert.equal(backend.getCapabilities().canConnectPlatform, true);
    assert.equal(backend.getCapabilities().radarBrief, false);
    assert.equal(backend.submitToRadar, undefined);

    const saved = await backend.saveKnowledge({
      url: 'https://example.com/article?utm_source=test',
      title: 'Example Article',
      quote: 'Core insight quote',
      note: 'My reading note',
      tags: ['architecture'],
      documentVersion: 'a'.repeat(64),
    });
    assert.equal(saved.source, 'local');
    assert.equal(saved.quote, 'Core insight quote');
    assert.deepEqual(saved.tags, ['architecture']);

    const list = await backend.listKnowledge({ q: 'insight', tag: 'architecture' });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, saved.id);

    const brief = await backend.getPageBrief('https://example.com/article');
    assert.ok(brief);
    assert.equal(brief.radar, null);
    assert.equal(brief.latestRemoteSession, null);
    assert.equal(brief.relatedNotes.length, 1);
    assert.equal(brief.relatedNotes[0]?.matchReason, '同一来源');

    const session: SessionSummary = {
      id: 'sess-1',
      url: 'https://example.com/article',
      title: 'Example Article',
      version: 'a'.repeat(64),
      stale: false,
      discussionScope: 'page',
      turns: [
        { id: 't1', role: 'user', content: 'Summarize this', scopeLabel: '整篇' },
        {
          id: 't2',
          role: 'assistant',
          content: 'Summary body',
          structured: {
            answer: 'Summary body',
            evidence: [{ quote: 'Core insight quote', claim: 'Main point' }],
            limitations: ['Needs benchmark'],
          },
        },
      ],
      updatedAt: '2026-12-17T08:00:00.000Z',
    };
    await backend.syncSession(session);
    const sessions = await backend.listSessions({ url: 'https://example.com/article' });
    assert.equal(sessions.length, 1);
    assert.equal(sessions[0]?.turns.length, 2);
    assert.equal(sessions[0]?.turns[1]?.structured?.evidence[0]?.quote, 'Core insight quote');
    assert.equal(globalFetchCount, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('DeepResearchConnector fetches /api/reading/me, /api/reading/page-brief, /api/reading/knowledge, /api/reading/submit-radar and falls back gracefully to local records when /api/reading/* returns 401 while emitting onAuthExpired', async () => {
  const store = createMemoryStore();
  await store.saveInsight({
    id: 'local-1',
    url: 'https://example.com/post',
    title: 'Local Post',
    quote: 'Local quote',
    note: 'Local note',
    tags: ['local'],
  });

  const requests: Array<{ url: string; method: string; auth: string | null }> = [];
  let mode: 'ok' | '401' = 'ok';
  let authExpiredCount = 0;

  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    getToken: async () => ({ token: 'dr_reader.valid', tokenOrigin: 'https://techradar.top' }),
    store,
    deviceLabel: 'MacBook Pro',
    onAuthExpired: () => {
      authExpiredCount += 1;
    },
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || 'GET';
      const headers = new Headers(init?.headers);
      requests.push({ url, method, auth: headers.get('authorization') });

      if (mode === '401') {
        return new Response(JSON.stringify({ code: 'READER_TOKEN_EXPIRED', message: 'Expired' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        });
      }

      if (url.endsWith('/api/reading/me')) {
        return new Response(JSON.stringify({
          ok: true,
          user: { id: 'u-1', name: 'Alice', email: 'alice@example.com', avatarUrl: null },
          capabilities: { radarSubmit: true, knowledgeSync: true, aiResearch: true },
        }), { status: 200 });
      }
      if (url.includes('/api/reading/page-brief')) {
        return new Response(JSON.stringify({
          ok: true,
          canonicalUrl: 'https://example.com/post',
          radar: {
            summaryId: '33333333-3333-4333-8333-333333333333',
            title: 'Radar Title',
            tier: 'deep_read',
            interpretation: 'Worth reading carefully.',
            topics: [{ id: 'top-1', slug: 'ai', name: 'AI' }],
            detailUrl: '/radar/33333333-3333-4333-8333-333333333333',
          },
          relatedNotes: [
            {
              id: 'note-1',
              title: 'Related Note',
              conclusion: 'Key takeaway',
              status: 'published',
              updatedAt: '2026-12-17T07:00:00.000Z',
              url: 'https://example.com/post',
            },
          ],
          latestSession: {
            clientId: '44444444-4444-4444-8444-444444444444',
            deviceLabel: 'Workstation',
            document: { url: 'https://example.com/post', title: 'Local Post', version: null },
            state: {
              discussion: [{ id: 'r1', role: 'assistant', content: 'Remote insight' }],
              discussionScope: 'page',
            },
            updatedAt: '2026-12-17T07:30:00.000Z',
          },
        }), { status: 200 });
      }
      if (url.includes('/api/reading/knowledge')) {
        return new Response(JSON.stringify({
          ok: true,
          items: [
            {
              id: '55555555-5555-4555-8555-555555555555',
              title: 'Remote Knowledge',
              url: 'https://example.com/post',
              quote: 'Remote quote',
              note: 'Remote note',
              tags: ['remote'],
              status: 'published',
              createdAt: '2026-12-17T06:00:00.000Z',
              updatedAt: '2026-12-17T08:00:00.000Z',
            },
          ],
        }), { status: 200 });
      }
      if (url.endsWith('/api/reading/submit-radar') && method === 'POST') {
        return new Response(JSON.stringify({
          ok: true,
          submission: { id: 'sub-1', status: 'type_detected' },
        }), { status: 202 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const account = await connector.getAccount();
  assert.equal(account.connected, true);
  assert.equal(account.user?.name, 'Alice');
  assert.equal(connector.getCapabilities().knowledgeAugmentedAsk, false);

  const brief = await connector.getPageBrief('https://example.com/post');
  assert.equal(brief?.radar?.tier, 'deep_read');
  assert.equal(brief?.latestRemoteSession?.deviceLabel, 'Workstation');
  assert.equal(brief?.relatedNotes[0]?.matchReason, '同一来源');

  const knowledge = await connector.listKnowledge();
  assert.equal(knowledge.length, 2);
  assert.ok(knowledge.some((item) => item.source === 'platform' && item.id === '55555555-5555-4555-8555-555555555555'));
  assert.ok(knowledge.some((item) => item.source === 'local' && item.id === 'local-1'));

  const submitted = await connector.submitToRadar?.('https://example.com/post');
  assert.deepEqual(submitted, { id: 'sub-1', status: 'type_detected' });
  assert.ok(requests.every((req) => req.auth === 'Bearer dr_reader.valid'));

  // Simulate 401 expiry: must invoke onAuthExpired and fall back cleanly to local records
  mode = '401';
  const expiredAccount = await connector.getAccount();
  assert.equal(expiredAccount.connected, false);
  const fallbackKnowledge = await connector.listKnowledge();
  assert.equal(fallbackKnowledge.length, 1);
  assert.equal(fallbackKnowledge[0]?.id, 'local-1');
  const fallbackBrief = await connector.getPageBrief('https://example.com/post');
  assert.equal(fallbackBrief?.radar, null);
  assert.equal(fallbackBrief?.relatedNotes.length, 1);
  assert.ok(authExpiredCount >= 3);

  // Origin mismatch check: token bound to another origin must never be transmitted
  let wrongOriginFetchCalled = false;
  const mismatchedConnector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    getToken: async () => ({ token: 'dr_reader.other', tokenOrigin: 'https://evil.example.com' }),
    store,
    onAuthExpired: () => {
      authExpiredCount += 1;
    },
    fetchImpl: async () => {
      wrongOriginFetchCalled = true;
      throw new Error('must not transmit token to mismatched origin');
    },
  });
  const mismatchedAccount = await mismatchedConnector.getAccount();
  assert.equal(mismatchedAccount.connected, false);
  assert.equal(wrongOriginFetchCalled, false);
});

test('resolveExtensionManifest omits host_permissions, content_scripts, and web_accessible_resources when READER_FLAVOR=standalone and keeps platform bridge in full flavor', () => {
  const standalone = resolveExtensionManifest({ READER_FLAVOR: 'standalone' });
  assert.deepEqual(standalone.host_permissions, []);
  assert.deepEqual(standalone.content_scripts, []);
  assert.deepEqual(standalone.web_accessible_resources, []);
  assert.deepEqual(standalone.optional_host_permissions, ['http://*/*', 'https://*/*']);
  assert.deepEqual(
    [...standalone.permissions].sort(),
    ['activeTab', 'alarms', 'contextMenus', 'scripting', 'sidePanel', 'storage', 'tabs', 'unlimitedStorage'],
  );

  const full = resolveExtensionManifest({ READER_FLAVOR: 'full' });
  assert.deepEqual(
    [...full.host_permissions].sort(),
    ['https://techradar.top/*', 'https://www.techradar.top/*'],
  );
  assert.equal(full.content_scripts.length, 1);
  assert.deepEqual(full.content_scripts[0]?.js, ['reader-platform-bridge.js']);
  assert.equal(full.web_accessible_resources.length, 1);
  assert.deepEqual(full.web_accessible_resources[0]?.resources, ['callback.html']);
});

test('DeepResearchConnector saveKnowledge retries deduplicated POST with PUT and syncSession sends schema-valid payload', async () => {
  const store = createMemoryStore();
  const calls: Array<{ url: string; method: string; body: any }> = [];
  const draftId = '66666666-6666-4666-8666-666666666666';

  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    token: 'dr_reader.sync',
    tokenOrigin: 'https://techradar.top',
    deviceLabel: 'Test Laptop',
    store,
    fetchImpl: async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      calls.push({ url, method, body });
      if (url.endsWith('/api/reading/save') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true, deduplicated: true, draft: { id: draftId, status: 'draft' } }), { status: 200 });
      }
      if (url.endsWith('/api/reading/save') && method === 'PUT') {
        return new Response(JSON.stringify({ ok: true, updated: true, draft: { id: draftId, status: 'draft' } }), { status: 200 });
      }
      if (url.endsWith('/api/reading/session') && method === 'POST') {
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    },
  });

  const saved = await connector.saveKnowledge({
    id: '77777777-7777-4777-8777-777777777777',
    url: 'https://example.com/deep',
    title: 'Deep Dive',
    quote: 'Important quote',
    note: 'Detailed note',
    tags: ['systems'],
  });
  assert.equal(saved.source, 'synced');
  assert.equal(saved.platformResearchId, draftId);
  assert.equal(store.linkedCalls.length, 1);
  assert.deepEqual(calls.slice(0, 2).map((c) => c.method), ['POST', 'PUT']);

  await connector.syncSession({
    id: 'sess-sync-1',
    url: 'https://example.com/deep',
    title: 'Deep Dive',
    version: 'b'.repeat(64),
    stale: false,
    discussionScope: 'selection',
    turns: [
      { id: 't1', role: 'user', content: 'Explain', scopeLabel: '选段', savedInsightId: null },
      {
        id: 't2',
        role: 'assistant',
        content: 'Explanation',
        structured: { answer: 'Explanation', evidence: [{ quote: 'Important quote', claim: 'Claim' }] },
        savedInsightId: '77777777-7777-4777-8777-777777777777',
      },
    ],
    updatedAt: '2026-12-17T09:00:00.000Z',
  });
  const sessionCall = calls.find((c) => c.url.endsWith('/api/reading/session'));
  assert.ok(sessionCall);
  assert.equal(sessionCall.body.state.deviceLabel, 'Test Laptop');
  assert.equal('savedInsightId' in sessionCall.body.state.discussion[0], false);
  assert.equal(store.sessions.length, 1);
});

test('LocalBackend integrates with real readerStore without network calls', async () => {
  await readerStore.clearAll();
  try {
    const backend = createLocalBackend({ flavor: 'standalone' });
    const record = await backend.saveKnowledge({
      url: 'https://example.com/real-store',
      title: 'Real Store',
      quote: 'Real quote',
      note: 'Real note',
      tags: ['local-only'],
    });
    const list = await backend.listKnowledge({ tag: 'local-only' });
    assert.equal(list.length, 1);
    assert.equal(list[0]?.id, record.id);
  } finally {
    await readerStore.clearAll();
  }
});

test('updating an already-synced insight preserves platformResearchId, platformOrigin, and createdAt and routes through PUT', async () => {
  const store = createMemoryStore();
  const draftId = '88888888-8888-4888-8888-888888888888';
  const originalCreatedAt = '2026-12-10T05:00:00.000Z';
  await store.saveInsight({
    id: 'insight-synced-1',
    url: 'https://example.com/synced',
    title: 'Synced Title',
    quote: 'Initial quote',
    note: 'Initial note',
    tags: ['v1'],
    platformResearchId: draftId,
    platformOrigin: 'https://techradar.top',
    createdAt: originalCreatedAt,
  });

  const methods: string[] = [];
  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    token: 'dr_reader.sync',
    tokenOrigin: 'https://techradar.top',
    store,
    fetchImpl: async (_input, init) => {
      methods.push(init?.method || 'GET');
      return new Response(JSON.stringify({ ok: true, updated: true, draft: { id: draftId, status: 'draft' } }), { status: 200 });
    },
  });

  const updated = await connector.saveKnowledge({
    id: 'insight-synced-1',
    url: 'https://example.com/synced',
    title: 'Synced Title',
    quote: 'Initial quote',
    note: 'Updated note',
    tags: ['v1', 'v2'],
  });
  assert.equal(updated.createdAt, originalCreatedAt);
  assert.equal(updated.platformResearchId, draftId);
  assert.equal(updated.platformOrigin, 'https://techradar.top');
  assert.deepEqual(methods, ['PUT']);
});

test('syncSession strips evidence[].url and invalid radarSummaryId, bounds arrays, and rejects 400 validation errors', async () => {
  const store = createMemoryStore();
  let capturedBody: any = null;
  let statusToReturn = 200;

  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    token: 'dr_reader.sync',
    tokenOrigin: 'https://techradar.top',
    store,
    fetchImpl: async (_input, init) => {
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
      if (statusToReturn === 400) {
        return new Response(JSON.stringify({ code: 'VALIDATION_FAILED', message: '无效会话状态' }), { status: 400 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    },
  });

  const manyEvidence = Array.from({ length: 10 }, (_, idx) => ({
    quote: `Quote ${idx}`,
    claim: `Claim ${idx}`,
    url: `https://example.com/ref/${idx}`,
    anchor: { quote: `Quote ${idx}`, prefix: 'p', suffix: 's', startOffset: idx, endOffset: idx + 5, contentHash: 'a'.repeat(64) },
  }));

  await connector.syncSession({
    id: 'sess-sanitize',
    url: 'https://example.com/sanitize',
    title: 'Sanitize Test',
    version: 'a'.repeat(64),
    stale: false,
    discussionScope: 'page',
    radarSummaryId: 'not-a-valid-uuid',
    turns: [
      {
        id: 't1',
        role: 'assistant',
        content: undefined as unknown as string,
        structured: {
          answer: 'Answer',
          evidence: manyEvidence,
          limitations: Array.from({ length: 10 }, (_, i) => `L${i}`),
          warnings: Array.from({ length: 25 }, (_, i) => `W${i}`),
        },
      },
    ],
    updatedAt: '2026-12-17T09:10:00.000Z',
  });

  assert.equal(capturedBody.state.radarSummaryId, null);
  assert.equal(capturedBody.state.discussion[0].content, '');
  assert.equal(capturedBody.state.answerStructured.evidence.length, 8);
  assert.equal('url' in capturedBody.state.answerStructured.evidence[0], false);
  assert.equal(capturedBody.state.discussion[0].structured.evidence.length, 8);
  assert.equal('url' in capturedBody.state.discussion[0].structured.evidence[0], false);
  assert.equal(capturedBody.state.answerStructured.limitations.length, 8);
  assert.equal(capturedBody.state.answerStructured.warnings.length, 20);

  statusToReturn = 400;
  await assert.rejects(
    () => connector.syncSession({
      id: 'sess-400',
      url: 'https://example.com/sanitize',
      title: 'Sanitize Test',
      version: 'a'.repeat(64),
      stale: false,
      discussionScope: 'page',
      turns: [],
      updatedAt: '2026-12-17T09:15:00.000Z',
    }),
    /无效会话状态/,
  );
});

test('DeepResearchConnector.listSessions deduplicates local session without clientId and same-device remote session', async () => {
  const store = createMemoryStore();
  const myClientId = await store.getClientId();
  await store.saveSession({
    id: 'https://example.com/dedupe::latest',
    url: 'https://example.com/dedupe',
    title: 'Local Draft Session',
    version: null,
    discussion: [{ id: 't1', role: 'user', content: 'Local question' }],
    discussionScope: 'page',
    updatedAt: '2026-12-17T08:00:00.000Z',
  });

  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    token: 'dr_reader.sync',
    tokenOrigin: 'https://techradar.top',
    store,
    fetchImpl: async () => new Response(JSON.stringify({
      ok: true,
      sessions: [
        {
          clientId: myClientId,
          deviceLabel: 'This MacBook',
          document: { url: 'https://example.com/dedupe', title: 'Local Draft Session', version: null },
          state: {
            discussion: [
              { id: 't1', role: 'user', content: 'Local question' },
              { id: 't2', role: 'assistant', content: 'Remote answer' },
            ],
            discussionScope: 'page',
          },
          updatedAt: '2026-12-17T09:00:00.000Z',
        },
        {
          clientId: '99999999-9999-4999-8999-999999999999',
          deviceLabel: 'Other iPad',
          document: { url: 'https://example.com/dedupe', title: 'Local Draft Session', version: null },
          state: {
            discussion: [{ id: 'r1', role: 'user', content: 'Other device question' }],
            discussionScope: 'page',
          },
          updatedAt: '2026-12-17T07:00:00.000Z',
        },
      ],
    }), { status: 200 }),
  });

  const list = await connector.listSessions({ url: 'https://example.com/dedupe' });
  assert.equal(list.length, 2);
  assert.equal(list[0]?.clientId, myClientId);
  assert.equal(list[0]?.turns.length, 2);
  assert.equal(list[1]?.clientId, '99999999-9999-4999-8999-999999999999');
});
