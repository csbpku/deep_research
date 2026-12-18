import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

import { t } from '../lib/i18n.js';
import { readerStore } from '../lib/reader-store.js';
import { ReaderProvider, useReader } from './state/ReaderContext.tsx';
import { App } from './App.tsx';
import { Composer } from './components/Composer.tsx';
import { ContextRibbon } from './components/ContextRibbon.tsx';
import { ChatStream } from './components/ChatStream.tsx';
import { createLocalBackend } from '../backend/local-backend.ts';
import { createDeepResearchConnector } from '../backend/deep-research-connector.ts';
import type {
  KnowledgeRecord,
  PageBrief,
  ProductFlavor,
  ReaderBackend,
  ReaderStoreLike,
  ReadingTurn,
  SaveKnowledgeInput,
} from '../backend/types.ts';

function setupDom() {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  if (!('attachEvent' in dom.HTMLElement.prototype)) {
    Object.defineProperties(dom.HTMLElement.prototype, {
      attachEvent: { value: () => {}, configurable: true },
      detachEvent: { value: () => {}, configurable: true },
    });
  }
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: (globalThis as any).IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    dom,
    cleanup() {
      Object.assign(globalThis, prev);
    },
  };
}

function setControlValue(dom: any, el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  el.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
  const proto =
    el.tagName === 'TEXTAREA'
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('keyup', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
}

function makeMemoryStore(initialInsights: any[] = []): ReaderStoreLike {
  const insights = [...initialInsights];
  return {
    pageKey: (u: string) => u,
    knowledgePageKey: (u: string) => u,
    getClientId: async () => '11111111-1111-4111-8111-111111111111',
    getSessionSyncKey: async () => '22222222-2222-4222-8222-222222222222',
    listInsights: async () => [...insights],
    getInsight: async (id: string) => insights.find((item) => item.id === id) ?? null,
    saveInsight: async (item: any) => {
      const now = new Date().toISOString();
      const record = {
        ...item,
        id: item.id || `insight-${insights.length + 1}`,
        createdAt: item.createdAt || now,
        updatedAt: now,
      };
      const idx = insights.findIndex((existing) => existing.id === record.id);
      if (idx >= 0) insights[idx] = record;
      else insights.unshift(record);
      return record;
    },
    listAnnotations: async () => [],
    listPageKnowledge: async (url: string) =>
      insights.filter((item) => (item.url || item.document?.url) === url),
    linkInsightToPlatform: async (id: string, researchId: string, origin: string) => {
      const idx = insights.findIndex((item) => item.id === id);
      if (idx >= 0) {
        insights[idx] = { ...insights[idx], platformResearchId: researchId, platformOrigin: origin };
        return insights[idx];
      }
      return null;
    },
    listSessions: async () => [],
    saveSession: async (s: any) => s,
    getReadingSession: async () => null,
  };
}

function makeMemoryBackend(flavor: ProductFlavor, store = makeMemoryStore()): ReaderBackend {
  return createLocalBackend({ flavor, store });
}

test('each assistant turn retains its own independent evidence drawer across multiple turns', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const initialTurns: ReadingTurn[] = [
    { id: 'u1', role: 'user', content: 'First question?' },
    {
      id: 'a1',
      role: 'assistant',
      content: 'First answer with citation [1].',
      structured: {
        answer: 'First answer with citation [1].',
        evidence: [
          {
            claim: 'Claim from turn 1',
            quote: 'Exact quote one from article.',
            anchor: { quote: 'Exact quote one from article.', contentHash: 'a'.repeat(64) },
          },
        ],
        limitations: ['Limitation specific to turn 1'],
        warnings: [],
      },
    },
    { id: 'u2', role: 'user', content: 'Second question?' },
    {
      id: 'a2',
      role: 'assistant',
      content: 'Second answer with citation [1].',
      structured: {
        answer: 'Second answer with citation [1].',
        evidence: [
          {
            claim: 'Claim from turn 2',
            quote: 'Exact quote two from article.',
            anchor: { quote: 'Exact quote two from article.', contentHash: 'a'.repeat(64) },
          },
        ],
        limitations: ['Limitation specific to turn 2', 'Second limit on turn 2'],
        warnings: [],
      },
    },
  ];

  let updateTurns: ((next: ReadingTurn[]) => void) | null = null;
  function Harness() {
    const [turnsState, setTurnsState] = React.useState(initialTurns);
    updateTurns = setTurnsState;
    return (
      <ReaderProvider
        backend={makeMemoryBackend('standalone')}
        initialState={{
          flavor: 'standalone',
          onboardingOpen: false,
          activeTab: 'study',
          pageContext: {
            url: 'https://example.com/async',
            title: 'Async Backpressure',
            body: 'Exact quote one from article. Exact quote two from article.',
            contentHash: 'a'.repeat(64),
          },
          turns: turnsState,
        }}
      >
        <ChatStream />
      </ReaderProvider>
    );
  }

  try {
    await act(async () => {
      root.render(<Harness />);
    });

    const toggle1 = container.querySelector('[data-testid="evidence-toggle-a1"]') as HTMLButtonElement;
    const toggle2 = container.querySelector('[data-testid="evidence-toggle-a2"]') as HTMLButtonElement;
    assert.ok(toggle1 && toggle2);
    assert.ok((toggle1.textContent || '').includes(t('{0} 条原文证据 · {1} 项边界', 1, 1)));
    assert.ok((toggle2.textContent || '').includes(t('{0} 条原文证据 · {1} 项边界', 1, 2)));

    // Expand turn 1 only
    await act(async () => {
      toggle1.click();
    });
    assert.ok(container.querySelector('[data-testid="evidence-drawer-a1"]'));
    assert.equal(container.querySelector('[data-testid="evidence-drawer-a2"]'), null);
    assert.match(container.querySelector('[data-testid="evidence-drawer-a1"]')?.textContent || '', /Claim from turn 1/);
    assert.match(container.querySelector('[data-testid="evidence-drawer-a1"]')?.textContent || '', /Limitation specific to turn 1/);

    // Expand turn 2; turn 1 stays open and keeps its own evidence/limitations
    await act(async () => {
      toggle2.click();
    });
    assert.ok(container.querySelector('[data-testid="evidence-drawer-a1"]'));
    assert.ok(container.querySelector('[data-testid="evidence-drawer-a2"]'));
    assert.match(container.querySelector('[data-testid="evidence-drawer-a2"]')?.textContent || '', /Claim from turn 2/);
    assert.match(container.querySelector('[data-testid="evidence-drawer-a2"]')?.textContent || '', /Limitation specific to turn 2/);

    // Verify turn 1 still retains its own evidence after a new turn 3 arrives
    assert.ok(updateTurns);
    await act(async () => {
      updateTurns!([
        ...initialTurns,
        { id: 'u3', role: 'user', content: 'Third question?' },
        {
          id: 'a3',
          role: 'assistant',
          content: 'Third answer.',
          structured: {
            answer: 'Third answer.',
            evidence: [{ claim: 'Claim 3', quote: 'Quote 3', anchor: { quote: 'Quote 3' } }],
            limitations: [],
            warnings: [],
          },
        },
      ]);
    });

    assert.ok(container.querySelector('[data-testid="evidence-drawer-a1"]'));
    assert.match(container.querySelector('[data-testid="evidence-drawer-a1"]')?.textContent || '', /Exact quote one from article\./);
    assert.equal(container.querySelector('[data-testid="evidence-drawer-a3"]'), null);
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('clicking [1] citation dispatches locate-evidence message with exact quote and anchor', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  const anchor = {
    quote: 'Unbounded queues hide overload until memory exhaustion triggers an out-of-memory kill.',
    prefix: 'Intro ',
    suffix: ' Next',
    contentHash: 'b'.repeat(64),
  };

  const turns: ReadingTurn[] = [
    { id: 'u1', role: 'user', content: 'Why avoid unbounded queues?' },
    {
      id: 'a1',
      role: 'assistant',
      content: 'Because they hide overload [1].',
      structured: {
        answer: 'Because they hide overload [1].',
        evidence: [
          {
            claim: 'Unbounded queues hide overload',
            quote: anchor.quote,
            anchor,
          },
        ],
        limitations: [],
        warnings: [],
      },
    },
  ];

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async Backpressure',
              contentHash: 'b'.repeat(64),
            },
            turns,
          }}
        >
          <ChatStream />
        </ReaderProvider>,
      );
    });

    const inlineCitation = container.querySelector('[data-reader-citation="1"]') as HTMLElement;
    assert.ok(inlineCitation, 'inline [1] citation link should render');

    await act(async () => {
      inlineCitation.click();
    });

    const locateMsgs = sentMessages.filter(
      (msg) =>
        msg?.type === 'deep-research:to-page' &&
        msg?.payload?.type === 'deep-research:focus-anchor',
    );
    assert.equal(locateMsgs.length, 1);
    assert.deepEqual(locateMsgs[0].payload.anchor, anchor);

    // Also verify clicking the evidence card locate button inside EvidenceDrawer
    const evToggle = container.querySelector('[data-testid="evidence-toggle-a1"]') as HTMLButtonElement;
    await act(async () => {
      evToggle.click();
    });
    const evCardBtn = container.querySelector('[data-testid="evidence-locate-a1-1"]') as HTMLButtonElement;
    assert.ok(evCardBtn);
    await act(async () => {
      evCardBtn.click();
    });

    const locateMsgsAfter = sentMessages.filter(
      (msg) =>
        msg?.type === 'deep-research:to-page' &&
        msg?.payload?.type === 'deep-research:focus-anchor',
    );
    assert.equal(locateMsgsAfter.length, 2);
    assert.deepEqual(locateMsgsAfter[1].payload.anchor, anchor);
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('1-click save persists knowledge optimistically without modal and opens inline note editor', async () => {
  const { dom, cleanup } = setupDom();
  const saveCalls: SaveKnowledgeInput[] = [];
  const baseBackend = makeMemoryBackend('standalone');
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    saveKnowledge: async (input: SaveKnowledgeInput) => {
      saveCalls.push(input);
      return baseBackend.saveKnowledge(input);
    },
  };

  const turns: ReadingTurn[] = [
    { id: 'u1', role: 'user', content: 'What is the main tradeoff?' },
    {
      id: 'a1',
      role: 'assistant',
      content: 'Drop-oldest keeps p99 latency flat [1].',
      structured: {
        answer: 'Drop-oldest keeps p99 latency flat [1].',
        evidence: [
          {
            claim: 'Drop-oldest keeps p99 flat',
            quote: 'bounded channels with drop-oldest semantics keeps p99 latency flat',
            anchor: { quote: 'bounded channels with drop-oldest semantics keeps p99 latency flat' },
          },
        ],
        limitations: [],
        warnings: [],
      },
    },
  ];

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async Backpressure',
              contentHash: 'c'.repeat(64),
            },
            turns,
          }}
        >
          <ChatStream />
        </ReaderProvider>,
      );
    });

    const saveBtn = container.querySelector('[data-testid="save-turn-a1"]') as HTMLButtonElement;
    assert.ok(saveBtn);
    assert.ok((saveBtn.textContent || '').includes(t('存为知识卡')));

    await act(async () => {
      saveBtn.click();
    });

    // No blocking modal should exist
    assert.equal(container.querySelector('[role="dialog"]'), null);
    // Button transitioned optimistically and inline note editor is open
    assert.ok((saveBtn.textContent || '').includes(t('已存 · 补充笔记')));
    const noteInput = container.querySelector('[data-testid="inline-note-input-a1"]') as HTMLTextAreaElement;
    const tagsInput = container.querySelector('[data-testid="inline-tags-input-a1"]') as HTMLInputElement;
    const commitBtn = container.querySelector('[data-testid="commit-note-a1"]') as HTMLButtonElement;
    assert.ok(noteInput && tagsInput && commitBtn);
    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0]?.quote, 'bounded channels with drop-oldest semantics keeps p99 latency flat');

    // Update note & tags inline
    await act(async () => {
      noteInput.value = 'Only safe for telemetry streams.';
      noteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      tagsInput.value = '背压, 架构';
      tagsInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      commitBtn.click();
    });

    assert.equal(saveCalls.length, 2);
    assert.equal(saveCalls[1]?.note, 'Only safe for telemetry streams.');
    assert.deepEqual(saveCalls[1]?.tags, ['背压', '架构']);
    assert.equal(container.querySelector('[data-testid="inline-note-input-a1"]'), null);
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('Composer hides knowledge-base toggle in standalone mode and shows it when connected', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const connectedBackend: ReaderBackend = {
    ...makeMemoryBackend('full'),
    getCapabilities: () => ({
      canConnectPlatform: true,
      radarBrief: true,
      crossDeviceSession: true,
      remoteKnowledgeSync: true,
      knowledgeAugmentedAsk: true,
      submitRadar: true,
      launchDeepResearch: true,
    }),
  };

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            pageContext: { url: 'https://example.com/async', title: 'Async' },
          }}
        >
          <Composer />
        </ReaderProvider>,
      );
    });

    assert.ok(container.querySelector('[data-testid="composer-web-btn"]'));
    assert.equal(container.querySelector('[data-testid="composer-kb-btn"]'), null);

    await act(async () => {
      root.render(
        <ReaderProvider
          backend={connectedBackend}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            account: { connected: true, origin: 'https://techradar.top' },
            onboardingOpen: false,
            pageContext: { url: 'https://example.com/async', title: 'Async' },
          }}
        >
          <Composer />
        </ReaderProvider>,
      );
    });

    const kbBtn = container.querySelector('[data-testid="composer-kb-btn"]') as HTMLButtonElement;
    assert.ok(kbBtn, 'knowledge-base toggle should be visible when connected');
    assert.equal(kbBtn.getAttribute('aria-pressed'), 'true');
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('401 from connector during sync/brief degrades to local notice without crashing', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const listeners: Array<(msg: any) => void> = [];

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener(fn: (msg: any) => void) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
    },
    storage: {
      local: {
        get: async () => ({ readerToken: 'expired-token', readerTokenOrigin: 'https://techradar.top' }),
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let authExpiredCount = 0;
  const store = makeMemoryStore([
    {
      id: 'local-note-1',
      url: 'https://example.com/async',
      title: 'Local Cached Note',
      quote: 'Local quote',
      note: 'Still intact after 401',
      tags: ['backpressure'],
      createdAt: '2026-12-17T00:00:00.000Z',
      updatedAt: '2026-12-17T00:00:00.000Z',
    },
  ]);

  const connector = createDeepResearchConnector({
    origin: 'https://techradar.top',
    token: 'expired-token',
    tokenOrigin: 'https://techradar.top',
    store,
    fetchImpl: async () =>
      new Response(JSON.stringify({ message: 'Unauthorized' }), {
        status: 401,
        headers: { 'content-type': 'application/json' },
      }),
    onAuthExpired: () => {
      authExpiredCount += 1;
    },
  });

  // Wrap connector so ReaderProvider sees both onAuthExpired and can verify graceful degradation
  let latestCtx: any = null;
  function Probe() {
    latestCtx = useReader();
    return (
      <div>
        <ContextRibbon />
        <ChatStream />
      </div>
    );
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={connector}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            account: { connected: true, origin: 'https://techradar.top' },
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async Backpressure',
              body: 'Body content',
              contentHash: 'd'.repeat(64),
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    // Trigger page-context hydration which calls backend.getPageBrief -> 401
    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 1,
          context: {
            url: 'https://example.com/async',
            title: 'Async Backpressure',
            body: 'Body content',
            contentHash: 'd'.repeat(64),
          },
        });
      }
    });

    assert.ok(authExpiredCount >= 1);
    // Local fallback pageBrief still keeps local related notes intact
    assert.equal(latestCtx!.pageBrief?.radar, null);
    assert.equal(latestCtx!.pageBrief?.relatedNotes.length, 1);
    assert.equal(latestCtx!.pageBrief?.relatedNotes[0]?.title, 'Local Cached Note');

    // Trigger submitCurrentPageToRadar -> 401, must degrade to toast without throwing
    await act(async () => {
      const submitted = await latestCtx!.submitCurrentPageToRadar();
      assert.equal(submitted, null);
    });
    assert.ok(latestCtx!.toast?.message);
    assert.ok(container.querySelector('[data-testid="context-ribbon"]'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('App renders full study workspace with ContextRibbon, ChatStream, Composer, and handles activation + stale session banners', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const brief: PageBrief = {
    url: 'https://example.com/async',
    radar: {
      summaryId: '33333333-3333-4333-8333-333333333333',
      title: 'Async Backpressure',
      tier: 'deep_read',
      interpretation: '核心探讨有界通道与背压。',
      topics: [{ id: 't1', slug: 'systems', name: '分布式系统' }],
      detailUrl: '/radar/33333333-3333-4333-8333-333333333333',
    },
    relatedNotes: [
      {
        id: 'rn-1',
        title: 'Tokio MPSC Notes',
        conclusion: 'Use bounded mpsc',
        status: 'published',
        matchReason: '同一专题',
        updatedAt: '2026-12-17T00:00:00.000Z',
      },
    ],
    latestRemoteSession: null,
  };

  const connectedBackend: ReaderBackend = {
    ...makeMemoryBackend('full'),
    getCapabilities: () => ({
      canConnectPlatform: true,
      radarBrief: true,
      crossDeviceSession: true,
      remoteKnowledgeSync: true,
      knowledgeAugmentedAsk: true,
      submitRadar: true,
      launchDeepResearch: true,
    }),
  };

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={connectedBackend}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            account: { connected: true, origin: 'https://techradar.top' },
            onboardingOpen: false,
            activeTab: 'study',
            sessionStale: true,
            pageBrief: brief,
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async Backpressure',
              wordCount: 3240,
            },
          }}
        >
          <App />
        </ReaderProvider>,
      );
    });

    assert.ok(container.querySelector('[data-testid="study-view"]'));
    assert.ok(container.querySelector('[data-testid="context-ribbon"]'));
    assert.ok(container.querySelector('[data-testid="stale-session-banner"]'));
    assert.ok(container.querySelector('[data-testid="study-empty-starter"]'));
    assert.ok(container.querySelector('[data-testid="composer"]'));

    const ribbonBtn = container.querySelector('[data-testid="context-ribbon-btn"]') as HTMLButtonElement;
    assert.ok((ribbonBtn.textContent || '').includes(t('雷达 · {0} · 关联 {1}', t('精读'), 1)));
    await act(async () => {
      ribbonBtn.click();
    });
    const drawer = container.querySelector('[data-testid="context-drawer"]');
    assert.ok(drawer);
    assert.match(drawer.textContent || '', /核心探讨有界通道与背压/);
    assert.match(drawer.textContent || '', /Tokio MPSC Notes/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('Composer clears selection context synchronously and sends on Enter without Shift', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async Backpressure',
            },
            selectionContext: {
              url: 'https://example.com/async',
              selection: { quote: 'Bounded channels isolate spikes.' },
            },
          }}
        >
          <Composer />
        </ReaderProvider>,
      );
    });

    const scopePill = container.querySelector('[data-testid="composer-scope-pill"]');
    assert.ok(scopePill);
    assert.ok((scopePill.textContent || '').includes(t('选段 · {0} 字', 32)));

    const clearBtn = container.querySelector('[data-testid="clear-scope-btn"]') as HTMLButtonElement;
    assert.ok(clearBtn);
    await act(async () => {
      clearBtn.click();
    });
    assert.equal(container.querySelector('[data-testid="composer-scope-pill"]'), null);
    assert.ok(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:clear-native-selection',
      ),
    );

    const textarea = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      textarea.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
      textarea.value = 'Explain the architecture';
      textarea.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });
    // Shift+Enter should not send
    await act(async () => {
      textarea.dispatchEvent(
        Object.assign(new dom.window.Event('keydown', { bubbles: true }), {
          key: 'Enter',
          shiftKey: true,
        }),
      );
    });
    assert.equal(
      sentMessages.some((m) => m?.type === 'deep-research:answer-start'),
      false,
    );

    // Enter without Shift should send with page scope (since selection was cleared synchronously)
    await act(async () => {
      textarea.dispatchEvent(
        Object.assign(new dom.window.Event('keydown', { bubbles: true }), {
          key: 'Enter',
          shiftKey: false,
        }),
      );
      textarea.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    });
    const answerStart = sentMessages.find((m) => m?.type === 'deep-research:answer-start');
    assert.ok(answerStart);
    assert.equal(answerStart.input.scope, 'page');
    assert.equal(answerStart.input.userMessage, 'Explain the architecture');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('typing in inline note editor while saveKnowledge is pending is not overwritten when save resolves', async () => {
  const { dom, cleanup } = setupDom();
  const baseBackend = makeMemoryBackend('standalone');
  let resolveSave: ((record: KnowledgeRecord) => void) | null = null;
  const saveCalls: SaveKnowledgeInput[] = [];

  const deferredBackend: ReaderBackend = {
    ...baseBackend,
    saveKnowledge: (input: SaveKnowledgeInput) => {
      saveCalls.push(input);
      if (saveCalls.length === 1) {
        return new Promise<KnowledgeRecord>((resolve) => {
          resolveSave = async (record) => {
            void record;
            resolve(await baseBackend.saveKnowledge(input));
          };
        });
      }
      return baseBackend.saveKnowledge(input);
    },
  };

  const turns: ReadingTurn[] = [
    { id: 'u1', role: 'user', content: 'Question?' },
    {
      id: 'a1',
      role: 'assistant',
      content: 'Answer [1].',
      structured: {
        answer: 'Answer [1].',
        evidence: [{ claim: 'Claim', quote: 'Source quote', anchor: { quote: 'Source quote' } }],
        limitations: [],
        warnings: [],
      },
    },
  ];

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={deferredBackend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/async', title: 'Async' },
            turns,
          }}
        >
          <ChatStream />
        </ReaderProvider>,
      );
    });

    const saveBtn = container.querySelector('[data-testid="save-turn-a1"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    const noteInput = container.querySelector('[data-testid="inline-note-input-a1"]') as HTMLTextAreaElement;
    const tagsInput = container.querySelector('[data-testid="inline-tags-input-a1"]') as HTMLInputElement;
    assert.ok(noteInput && tagsInput);

    // User types while initial saveKnowledge is still in flight
    await act(async () => {
      setControlValue(dom, noteInput, 'User typed note before resolve');
      setControlValue(dom, tagsInput, 'backpressure');
    });

    assert.ok(resolveSave);
    await act(async () => {
      resolveSave!({} as KnowledgeRecord);
    });

    assert.equal(noteInput.value, 'User typed note before resolve');
    assert.equal(tagsInput.value, 'backpressure');
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('clicking update card while initial saveKnowledge is pending awaits real ID and updates once without duplicate card', async () => {
  const { dom, cleanup } = setupDom();
  const store = makeMemoryStore();
  const baseBackend = makeMemoryBackend('standalone', store);
  let resolveFirstSave: (() => void) | null = null;
  const saveCalls: SaveKnowledgeInput[] = [];

  const deferredBackend: ReaderBackend = {
    ...baseBackend,
    saveKnowledge: (input: SaveKnowledgeInput) => {
      saveCalls.push(input);
      if (saveCalls.length === 1) {
        return new Promise<KnowledgeRecord>((resolve) => {
          resolveFirstSave = () => {
            void baseBackend.saveKnowledge(input).then(resolve);
          };
        });
      }
      return baseBackend.saveKnowledge(input);
    },
  };

  const turns: ReadingTurn[] = [
    { id: 'u1', role: 'user', content: 'Question?' },
    {
      id: 'a1',
      role: 'assistant',
      content: 'Answer [1].',
      structured: {
        answer: 'Answer [1].',
        evidence: [{ claim: 'Claim', quote: 'Source quote', anchor: { quote: 'Source quote' } }],
        limitations: [],
        warnings: [],
      },
    },
  ];

  let latestCtx: any = null;
  function Harness() {
    latestCtx = useReader();
    return <ChatStream />;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={deferredBackend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/async', title: 'Async' },
            turns,
          }}
        >
          <Harness />
        </ReaderProvider>,
      );
    });

    const saveBtn = container.querySelector('[data-testid="save-turn-a1"]') as HTMLButtonElement;
    await act(async () => {
      saveBtn.click();
    });

    const noteInput = container.querySelector('[data-testid="inline-note-input-a1"]') as HTMLTextAreaElement;
    const commitBtn = container.querySelector('[data-testid="commit-note-a1"]') as HTMLButtonElement;
    assert.ok(noteInput && commitBtn);

    await act(async () => {
      noteInput.value = 'Fast committed note';
      noteInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    });

    // Click commit while initial saveKnowledge is still pending
    await act(async () => {
      commitBtn.click();
    });
    assert.equal(saveCalls.length, 1);

    // Resolve initial save; second saveKnowledge must run with the real ID from the first save
    assert.ok(resolveFirstSave);
    await act(async () => {
      resolveFirstSave!();
    });

    assert.equal(saveCalls.length, 2);
    assert.equal(saveCalls[0]?.id, undefined);
    assert.equal(saveCalls[1]?.id, 'insight-1');
    assert.equal(saveCalls[1]?.note, 'Fast committed note');
    assert.equal(latestCtx!.notes.length, 1);
    assert.equal(latestCtx!.notes[0]?.id, 'insight-1');
    assert.equal(latestCtx!.notes[0]?.note, 'Fast committed note');
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('ReaderProvider handles quick-promote and quick-saved messages cleanly', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const listeners: Array<(msg: any) => void> = [];
  const store = makeMemoryStore();
  const backend = makeMemoryBackend('standalone', store);

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener(fn: (msg: any) => void) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: any = null;
  function Harness() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={backend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'library',
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async',
              contentHash: 'h1',
            },
          }}
        >
          <Harness />
        </ReaderProvider>,
      );
    });

    assert.equal(listeners.length, 1);

    await act(async () => {
      listeners[0]?.({
        type: 'deep-research:selection-action',
        action: 'ask',
        actionId: 'promote-1',
        context: {
          url: 'https://example.com/async',
          title: 'Async',
          contentHash: 'h1',
          selection: { quote: 'Bounded queue', contentHash: 'h1' },
        },
        quickResult: {
          action: 'explain',
          answer: '快速解释内容',
          evidence: [{ quote: 'Bounded queue' }],
        },
      });
    });

    assert.equal(latestCtx!.activeTab, 'study');
    assert.equal(latestCtx!.selectionContext?.selection.quote, 'Bounded queue');
    assert.equal(latestCtx!.turns.length, 2);
    assert.equal(latestCtx!.turns[1]?.content, '快速解释内容');

    await act(async () => {
      listeners[0]?.({
        type: 'deep-research:quick-saved',
        context: {
          url: 'https://example.com/async',
          title: 'Async',
          contentHash: 'h1',
          selection: { quote: 'Bounded queue', contentHash: 'h1' },
        },
        quickResult: { action: 'explain', answer: '快速解释内容' },
      });
    });

    assert.equal(latestCtx!.notes.length, 1);
    assert.equal(latestCtx!.notes[0]?.quote, 'Bounded queue');
    assert.equal(latestCtx!.notes[0]?.aiAnswer, '快速解释内容');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('cold-start ReaderProvider awaits hydration before replaying quick-promote and persists promoted turns', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  await readerStore.clearAll();
  const url = 'https://example.com/cold-promote';
  await readerStore.saveSession({
    url,
    title: 'Cold Article',
    version: 'h-cold',
    discussion: [
      { id: 'prev-u1', role: 'user', content: 'Previous question' },
      { id: 'prev-a1', role: 'assistant', content: 'Previous answer' },
    ],
  });

  const sessionStorage: Record<string, any> = {
    'readerContext:7': {
      type: 'deep-research:page-context',
      context: { url, title: 'Cold Article', contentHash: 'h-cold' },
    },
    readerPendingSelectionAction: {
      type: 'deep-research:quick-promote',
      tabId: 7,
      actionId: 'cold-promote-1',
      createdAt: Date.now(),
      context: {
        url,
        title: 'Cold Article',
        contentHash: 'h-cold',
        selection: { quote: 'Bounded queue', contentHash: 'h-cold' },
      },
      quickResult: {
        action: 'explain',
        answer: '冷启动速解答案',
        evidence: [{ quote: 'Bounded queue' }],
      },
    },
  };

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: {
        get: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in sessionStorage).map((k) => [k, sessionStorage[k]]));
        },
        set: async (next: Record<string, any>) => Object.assign(sessionStorage, next),
        remove: async (keys: string | string[]) => {
          for (const k of Array.isArray(keys) ? keys : [keys]) delete sessionStorage[k];
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    windows: { getCurrent: async () => ({ id: 1 }) },
    tabs: {
      query: async () => [{ id: 7, windowId: 1, url, active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  const baseBackend = makeMemoryBackend('standalone');
  const delayedBackend: ReaderBackend = {
    ...baseBackend,
    async getPageBrief(targetUrl, radarId) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return baseBackend.getPageBrief(targetUrl, radarId);
    },
  };

  let latestCtx: any = null;
  function Harness() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider backend={delayedBackend}>
          <Harness />
        </ReaderProvider>,
      );
    });

    const getLatest = () => latestCtx;
    for (let i = 0; i < 40 && !getLatest()?.hydrated; i += 1) {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
    }

    assert.equal(latestCtx!.hydrated, true);
    assert.equal(latestCtx!.activeTab, 'study');
    assert.equal(latestCtx!.selectionContext?.selection.quote, 'Bounded queue');
    assert.equal(latestCtx!.turns.length, 4);
    assert.equal(latestCtx!.turns[0]?.content, 'Previous question');
    assert.equal(latestCtx!.turns[3]?.content, '冷启动速解答案');

    const persisted = await (
      readerStore.getSession as (targetUrl: string, version?: string | null) => Promise<any>
    )(url, 'h-cold');
    assert.ok(persisted);
    assert.equal(persisted.discussion.length, 4);
    assert.equal(persisted.discussion[3]?.content, '冷启动速解答案');
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('ReaderProvider syncs locally-saved quick-saved insight to platform when remoteKnowledgeSync is enabled', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const listeners: Array<(msg: any) => void> = [];
  const saveCalls: SaveKnowledgeInput[] = [];
  const baseBackend = makeMemoryBackend('full');
  const syncBackend: ReaderBackend = {
    ...baseBackend,
    getCapabilities: () => ({
      canConnectPlatform: true,
      radarBrief: true,
      crossDeviceSession: true,
      remoteKnowledgeSync: true,
      knowledgeAugmentedAsk: true,
      submitRadar: true,
      launchDeepResearch: true,
    }),
    getAccount: async () => ({ connected: true, origin: 'https://platform.test' }),
    async saveKnowledge(input) {
      saveCalls.push(input);
      const local = await baseBackend.saveKnowledge(input);
      return {
        ...local,
        source: 'synced',
        platformResearchId: 'remote-draft-1',
        platformOrigin: 'https://platform.test',
      };
    },
  };

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener(fn: (msg: any) => void) {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={syncBackend}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            account: { connected: true, origin: 'https://platform.test' },
            onboardingOpen: false,
            activeTab: 'study',
            syncPrefs: { remoteKnowledgeSync: true },
            pageContext: {
              url: 'https://example.com/async',
              title: 'Async',
              contentHash: 'h-sync',
              radarSummaryId: '90000000-0000-4000-8000-000000000001',
            },
          }}
        >
          <div />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      listeners[0]?.({
        type: 'deep-research:quick-saved',
        saved: {
          id: 'local-saved-1',
          url: 'https://example.com/async',
          title: 'Async',
          quote: 'Bounded queue',
          note: '',
          aiAnswer: '快速解释',
          tags: [],
          anchor: { quote: 'Bounded queue', contentHash: 'h-sync' },
          documentVersion: 'h-sync',
        },
        context: {
          url: 'https://example.com/async',
          title: 'Async',
          contentHash: 'h-sync',
          selection: { quote: 'Bounded queue', contentHash: 'h-sync' },
        },
        quickResult: { action: 'explain', answer: '快速解释' },
      });
    });

    assert.equal(saveCalls.length, 1);
    assert.equal(saveCalls[0]?.id, 'local-saved-1');
    assert.equal(saveCalls[0]?.documentVersion, 'h-sync');
    assert.equal(saveCalls[0]?.radarSummaryId, '90000000-0000-4000-8000-000000000001');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('ChatTurn rewrites [data-reader-citation] href to source URL and Composer exposes explain-image-btn for image scope', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/async', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/async', title: 'Async', contentHash: 'h1' },
            imageContext: { url: 'https://example.com/async', title: 'Async', image: { id: 'img-1', src: 'https://example.com/fig.svg', alt: 'Diagram' } },
            turns: [
              { id: 'u1', role: 'user', content: 'Why?' },
              {
                id: 'a1',
                role: 'assistant',
                content: 'Because [1].',
                structured: {
                  answer: 'Because [1].',
                  evidence: [{ quote: 'Queue quote', claim: 'Claim' }],
                  limitations: [],
                  warnings: [],
                },
              },
            ],
          }}
        >
          <>
            <ChatStream />
            <Composer />
          </>
        </ReaderProvider>,
      );
    });

    const citationLink = container.querySelector('[data-reader-citation="1"]') as HTMLAnchorElement;
    assert.ok(citationLink);
    assert.equal(citationLink.getAttribute('href'), 'https://example.com/async');

    const explainBtn = container.querySelector('[data-testid="explain-image-btn"]') as HTMLButtonElement;
    assert.ok(explainBtn);
    await act(async () => {
      explainBtn.click();
    });
    const answerStart = sentMessages.find((m) => m?.type === 'deep-research:answer-start');
    assert.ok(answerStart);
    assert.equal(answerStart.input.scope, 'image');
    assert.equal(answerStart.input.intent, 'explain');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('deep-research:quick-saved from sender.tab does not duplicate saveKnowledge, whereas worker broadcast reloads library once', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any, sender?: any) => void> = [];
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener: (fn: (msg: any, sender?: any) => void) => listeners.push(fn),
        removeListener: (fn: (msg: any, sender?: any) => void) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  let saveCalls = 0;
  let listCalls = 0;
  const baseBackend = makeMemoryBackend('standalone');
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    async saveKnowledge(input) {
      saveCalls += 1;
      return baseBackend.saveKnowledge(input);
    },
    async listKnowledge(query) {
      listCalls += 1;
      return baseBackend.listKnowledge(query);
    },
  };

  let latestCtx: any = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const root = createRoot(dom.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/dup', title: 'Dup', contentHash: 'h1' },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });
    const listBefore = listCalls;
    const contextPayload = {
      url: 'https://example.com/dup',
      title: 'Dup',
      contentHash: 'h1',
      selection: { quote: 'Bounded queue', contentHash: 'h1' },
    };

    // Content-script raw message carries sender.tab -> must be ignored by open panel
    await act(async () => {
      listeners.forEach((fn) =>
        fn(
          { type: 'deep-research:quick-saved', context: contextPayload, quickResult: { answer: 'Quick' } },
          { tab: { id: 7 } },
        ),
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(saveCalls, 0, 'open sidepanel must not duplicate saveKnowledge on content-script quick-saved');

    // Background broadcast carries saved record and no sender.tab -> reloads library + shows toast cleanly
    const savedRecord = await baseBackend.saveKnowledge({
      id: 'worker-saved-1',
      url: 'https://example.com/dup',
      title: 'Dup',
      quote: 'Bounded queue',
      highlight: true,
    });
    saveCalls = 0;
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:quick-saved',
          saved: savedRecord,
          context: contextPayload,
          quickResult: { answer: 'Quick' },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(saveCalls, 0, 'worker broadcast must not save again in standalone mode');
    assert.ok(listCalls > listBefore, 'worker broadcast must reload library');
    assert.equal(latestCtx?.toast?.tone, 'success');
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('deep-research:selection-action with action="ask" and no quickResult switches to study scope without sending answer-start', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any, sender?: any) => void> = [];
  const sentMessages: any[] = [];
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener: (fn: (msg: any, sender?: any) => void) => listeners.push(fn),
        removeListener: (fn: (msg: any, sender?: any) => void) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: any = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const root = createRoot(dom.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'library',
            provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'k' },
            pageContext: { url: 'https://example.com/ask-scope', title: 'Ask Scope', contentHash: 'h1' },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });
    assert.equal(latestCtx?.activeTab, 'library');

    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:selection-action',
          action: 'ask',
          actionId: 'ask-scope-1',
          context: {
            url: 'https://example.com/ask-scope',
            title: 'Ask Scope',
            contentHash: 'h1',
            selection: { quote: 'Tasks continue independently.', contentHash: 'h1' },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    assert.equal(latestCtx?.activeTab, 'study');
    assert.equal(latestCtx?.selectionContext?.selection?.quote, 'Tasks continue independently.');
    assert.equal(
      sentMessages.filter((m) => m?.type === 'deep-research:answer-start').length,
      0,
      'action="ask" without quickResult must not auto-start answer-start',
    );
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('cold selection-action preserves readerPendingSelectionAction until hydration completes and replays it', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any, sender?: any) => void> = [];
  const sessionStorage: Record<string, any> = {
    readerPendingSelectionAction: {
      type: 'deep-research:selection-action',
      action: 'ask',
      actionId: 'cold-keep-1',
      createdAt: Date.now(),
    },
  };
  let removedBeforeHydration: string[] = [];
  let releaseSessionRead: (() => void) | undefined;
  const sessionReadGate = new Promise<void>((resolve) => {
    releaseSessionRead = resolve;
  });

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener: (fn: (msg: any, sender?: any) => void) => listeners.push(fn),
        removeListener: (fn: (msg: any, sender?: any) => void) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: {
        get: async () => {
          await sessionReadGate;
          return {};
        },
        set: async () => {},
        remove: async (keys: string | string[]) => {
          const list = Array.isArray(keys) ? keys : [keys];
          removedBeforeHydration.push(...list);
          for (const k of list) delete sessionStorage[k];
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: { query: async () => [{ id: 7, url: 'https://example.com/cold' }] },
  };

  let latestCtx: any = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const root = createRoot(dom.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider backend={makeMemoryBackend('standalone')}>
          <Probe />
        </ReaderProvider>,
      );
    });
    // Send live selection-action while mount hydration is still awaiting session.get
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:selection-action',
          action: 'ask',
          actionId: 'cold-keep-1',
          tabId: 7,
          context: {
            url: 'https://example.com/cold',
            title: 'Cold',
            selection: { quote: 'Preserved quote', contentHash: 'c1' },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 15));
    });
    assert.equal(
      removedBeforeHydration.includes('readerPendingSelectionAction'),
      false,
      'must not remove readerPendingSelectionAction while still unhydrated',
    );
    assert.ok(sessionStorage.readerPendingSelectionAction);

    // Finish hydration -> queued action consumes and cleans up readerPendingSelectionAction
    await act(async () => {
      releaseSessionRead?.();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(latestCtx?.selectionContext?.selection?.quote, 'Preserved quote');
    assert.equal(removedBeforeHydration.includes('readerPendingSelectionAction'), true);
  } finally {
    releaseSessionRead?.();
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('saveTurnKnowledge with selection anchor sets highlight=false and updateKnowledgeNote preserves highlight=false', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  (globalThis as any).chrome = {
    runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener() {}, removeListener() {} } },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  let latestCtx: any = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }
  const backend = createLocalBackend({ flavor: 'standalone', store: readerStore });
  const root = createRoot(dom.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={backend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/turn-hl', title: 'Turn HL', contentHash: 'h-turn' },
            selectionContext: {
              url: 'https://example.com/turn-hl',
              title: 'Turn HL',
              contentHash: 'h-turn',
              selection: { quote: 'Bounded queue', contentHash: 'h-turn' },
            },
            turns: [
              { id: 'u-hl', role: 'user', content: 'Why?' },
              { id: 'a-hl', role: 'assistant', content: 'Because queues bound work.' },
            ],
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });
    let savedRecord: any = null;
    await act(async () => {
      savedRecord = await latestCtx.saveTurnKnowledge('a-hl');
    });
    assert.ok(savedRecord?.id);
    assert.equal(savedRecord.highlight, false, 'saving a chat turn must not mark highlight=true even with anchor + contentHash');

    let updatedRecord: any = null;
    await act(async () => {
      updatedRecord = await latestCtx.updateKnowledgeNote(savedRecord.id, 'Edited card note', ['tag-a']);
    });
    assert.equal(updatedRecord?.highlight, false, 'updating note/tags on a saved turn must preserve highlight=false');

    const stored = await readerStore.getInsight(savedRecord.id);
    assert.equal(stored?.highlight, false);
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('Composer standalone model menu shows 管理模型 without 连接器, and Enter without pageContext preserves draft', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }
  const readToast = () => latestCtx?.toast;

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            provider: {
              providerKind: 'openai',
              baseUrl: 'https://api.example.com/v1',
              apiKey: 'sk-test',
              model: 'gpt-4o-mini',
            },
          }}
        >
          <Composer />
          <Probe />
        </ReaderProvider>,
      );
    });

    const modelBtn = container.querySelector('[data-testid="composer-model-btn"]') as HTMLButtonElement;
    assert.ok(modelBtn);
    await act(async () => {
      modelBtn.click();
    });
    const popover = container.querySelector('[data-testid="composer-model-popover"]');
    assert.ok(popover);
    assert.ok(popover.textContent?.includes(t('管理模型')));
    assert.equal(popover.textContent?.includes(t('连接器')), false);

    const textarea = container.querySelector('[data-testid="composer-input"]') as HTMLTextAreaElement;
    await act(async () => {
      setControlValue(dom, textarea, 'Keep this draft');
    });
    await act(async () => {
      textarea.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
      textarea.dispatchEvent(
        Object.assign(new dom.window.Event('keydown', { bubbles: true }), {
          key: 'Enter',
          shiftKey: false,
        }),
      );
      textarea.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    });

    assert.equal(textarea.value, 'Keep this draft');
    assert.equal(readToast()?.tone, 'warning');
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test('selection action save surfaces error toast on failure and applies annotation highlight only on success', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any, sender?: any) => void> = [];
  const sentMessages: any[] = [];
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener: (fn: (msg: any, sender?: any) => void) => listeners.push(fn),
        removeListener: (fn: (msg: any, sender?: any) => void) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  let shouldFailSave = true;
  const baseBackend = makeMemoryBackend('standalone');
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    async saveKnowledge(input) {
      if (shouldFailSave) throw new Error('disk full');
      return baseBackend.saveKnowledge(input);
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }
  const readToast = () => latestCtx?.toast;

  const root = createRoot(dom.document.getElementById('root')!);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'study',
            pageContext: { url: 'https://example.com/save-sel', title: 'Save Sel', contentHash: 'h-save' },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:selection-action',
          action: 'save',
          actionId: 'save-fail-1',
          context: {
            url: 'https://example.com/save-sel',
            title: 'Save Sel',
            contentHash: 'h-save',
            selection: { quote: 'Bounded queue excerpt', contentHash: 'h-save' },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(readToast()?.tone, 'error');
    assert.equal(readToast()?.message, t('保存失败，请重试。'));
    assert.equal(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:apply-annotations',
      ),
      false,
    );

    shouldFailSave = false;
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:selection-action',
          action: 'save',
          actionId: 'save-ok-2',
          context: {
            url: 'https://example.com/save-sel',
            title: 'Save Sel',
            contentHash: 'h-save',
            selection: { quote: 'Bounded queue excerpt', contentHash: 'h-save' },
          },
        }),
      );
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(readToast()?.tone, 'success');
    assert.equal(readToast()?.message, t('已保存到知识库'));
    assert.ok(
      sentMessages.some(
        (m) =>
          m?.type === 'deep-research:to-page' &&
          m?.payload?.type === 'deep-research:apply-annotations' &&
          Array.isArray(m.payload.annotations) &&
          m.payload.annotations.some((a: any) => a?.anchor?.quote === 'Bounded queue excerpt'),
      ),
    );
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('ChatTurn sync badge shows 已存本地 when syncPrefs.remoteKnowledgeSync is false even while connected', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const connectedBackend: ReaderBackend = {
    ...makeMemoryBackend('full'),
    getCapabilities: () => ({
      canConnectPlatform: true,
      radarBrief: true,
      crossDeviceSession: true,
      remoteKnowledgeSync: true,
      knowledgeAugmentedAsk: false,
      submitRadar: true,
      launchDeepResearch: true,
    }),
  };

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={connectedBackend}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            onboardingOpen: false,
            activeTab: 'study',
            account: { connected: true, origin: 'https://techradar.top' },
            syncPrefs: { remoteKnowledgeSync: false },
            pageContext: { url: 'https://example.com/chat-sync', title: 'Sync' },
            notes: [
              {
                id: 'local-1',
                source: 'local',
                url: 'https://example.com/chat-sync',
                title: 'Sync',
                quote: 'Quote',
                note: '',
                tags: [],
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
              },
            ],
            turns: [
              { id: 'u1', role: 'user', content: 'Question' },
              { id: 'a1', role: 'assistant', content: 'Answer', savedInsightId: 'local-1' },
            ],
          }}
        >
          <ChatStream />
        </ReaderProvider>,
      );
    });

    assert.ok(container.textContent?.includes(t('已存本地')));
    assert.equal(container.textContent?.includes(t('已同步研究库')), false);
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});
