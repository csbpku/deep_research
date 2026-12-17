import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

import { t } from '../../i18n.js';
import { ReaderProvider, useReader } from './state/ReaderContext.tsx';
import { App } from './App.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import { SettingsView } from './components/SettingsView.tsx';
import { createLocalBackend } from '../backend/local-backend.ts';
import { createDeepResearchConnector } from '../backend/deep-research-connector.ts';
import type {
  KnowledgeRecord,
  ProductFlavor,
  ReaderBackend,
  ReaderStoreLike,
  SessionSummary,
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

function makeMemoryStore(initialInsights: any[] = [], initialSessions: any[] = []): ReaderStoreLike {
  const insights = [...initialInsights];
  const sessions = [...initialSessions];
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
    listSessions: async () => [...sessions],
    saveSession: async (s: any) => {
      const idx = sessions.findIndex((existing) => existing.id === s.id);
      if (idx >= 0) sessions[idx] = s;
      else sessions.unshift(s);
      return s;
    },
    getReadingSession: async () => null,
  };
}

function makeMemoryBackend(flavor: ProductFlavor, store = makeMemoryStore()): ReaderBackend {
  return createLocalBackend({ flavor, store });
}

test('LibraryView switches between notes and sessions without iframe and resumes session inline', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const sampleNotes: KnowledgeRecord[] = [
    {
      id: 'note-1',
      source: 'local',
      title: 'Backpressure in Queues',
      url: 'https://example.com/queues',
      quote: 'Bounded queues apply backpressure to slow producers.',
      note: 'Key distributed systems pattern',
      tags: ['systems', 'queues'],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    },
  ];

  const sampleSessions: SessionSummary[] = [
    {
      id: 'sess-1',
      url: 'https://example.com/raft',
      title: 'Raft Consensus Paper',
      version: 'v1',
      stale: false,
      discussionScope: 'page',
      deviceLabel: 'MacBook Pro',
      turns: [
        { id: 'u1', role: 'user', content: 'How does leader election avoid split votes?' },
        {
          id: 'a1',
          role: 'assistant',
          content: 'Raft uses randomized election timeouts [1].',
          structured: {
            answer: 'Raft uses randomized election timeouts [1].',
            evidence: [{ quote: 'Raft uses randomized election timeouts to resolve split votes.' }],
          },
        },
      ],
      updatedAt: '2026-12-10T09:30:00.000Z',
    },
  ];

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'library',
            notes: sampleNotes,
            sessions: sampleSessions,
            pageContext: {
              url: 'https://example.com/other',
              title: 'Other Page',
              body: 'Other content',
            },
          }}
        >
          <App />
        </ReaderProvider>,
      );
    });

    assert.equal(container.querySelectorAll('iframe').length, 0);
    assert.ok(container.querySelector('[data-testid="library-view"]'));
    assert.ok(container.textContent?.includes('Backpressure in Queues'));
    assert.ok(container.textContent?.includes(t('本地关键词检索')));

    const sessionsSubtab = container.querySelector('[data-library-subtab="sessions"]') as HTMLButtonElement;
    assert.ok(sessionsSubtab);
    await act(async () => {
      sessionsSubtab.click();
    });

    assert.equal(container.querySelectorAll('iframe').length, 0);
    assert.ok(container.querySelector('[data-testid="library-sessions-list"]'));
    assert.ok(container.textContent?.includes('Raft Consensus Paper'));

    const resumeBtn = container.querySelector('[data-testid="library-resume-sess-1"]') as HTMLButtonElement;
    assert.ok(resumeBtn);
    await act(async () => {
      resumeBtn.click();
    });

    assert.equal(container.querySelector('[data-testid="library-view"]'), null);
    assert.ok(container.querySelector('[data-testid="study-view"]'));
    assert.ok(container.textContent?.includes('How does leader election avoid split votes?'));
    assert.ok(container.textContent?.includes('Raft uses randomized election timeouts'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('LibraryView merges platform and local knowledge records when connected', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const remoteDraftId = '50000000-0000-4000-8000-000000000001';
  const platformOnlyId = '50000000-0000-4000-8000-000000000002';

  const store = makeMemoryStore([
    {
      id: 'local-synced-1',
      url: 'https://example.com/scheduler',
      title: 'Scheduler Architecture',
      quote: 'Work-stealing keeps cores busy.',
      note: 'Compare with Tokio',
      tags: ['concurrency', 'rust'],
      platformResearchId: remoteDraftId,
      platformOrigin: 'https://research.example',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-05T00:00:00.000Z',
    },
    {
      id: 'local-only-2',
      url: 'https://example.com/gc',
      title: 'Generational GC',
      quote: 'Most objects die young.',
      note: 'Weak generational hypothesis',
      tags: ['runtime'],
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-03T00:00:00.000Z',
    },
  ]);

  const connector = createDeepResearchConnector({
    origin: 'https://research.example',
    token: 'tok-123',
    tokenOrigin: 'https://research.example',
    store,
    fetchImpl: (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/api/reading/me')) {
        return new Response(
          JSON.stringify({
            user: { id: 'u-1', name: 'Alice', email: 'alice@example.com', avatarUrl: null },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.includes('/api/reading/knowledge')) {
        return new Response(
          JSON.stringify({
            items: [
              {
                id: remoteDraftId,
                title: 'Scheduler Architecture',
                url: 'https://example.com/scheduler',
                quote: 'Work-stealing keeps cores busy.',
                note: 'Compare with Tokio',
                tags: ['concurrency', 'rust'],
                status: 'published',
                updatedAt: '2026-12-05T00:00:00.000Z',
              },
              {
                id: platformOnlyId,
                title: 'Platform Memory Note',
                url: 'https://example.com/arena',
                quote: 'Arena allocators reduce fragmentation.',
                note: 'Synced from web',
                tags: ['rust'],
                status: 'draft',
                updatedAt: '2026-12-06T00:00:00.000Z',
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({}), { status: 200 });
    }) as typeof fetch,
  });

  function Loader({ children }: { children: React.ReactNode }) {
    const { reloadLibrary } = useReader();
    React.useEffect(() => {
      void reloadLibrary();
    }, [reloadLibrary]);
    return <>{children}</>;
  }

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={connector}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            onboardingOpen: false,
            activeTab: 'library',
            account: {
              connected: true,
              origin: 'https://research.example',
              user: { id: 'u-1', name: 'Alice', email: 'alice@example.com', avatarUrl: null },
            },
          }}
        >
          <Loader>
            <LibraryView />
          </Loader>
        </ReaderProvider>,
      );
    });
    // Allow async reloadLibrary effect to flush
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.ok(container.textContent?.includes(t('平台语义知识库')));
    assert.ok(container.textContent?.includes('Scheduler Architecture'));
    assert.ok(container.textContent?.includes('Platform Memory Note'));
    assert.ok(container.textContent?.includes('Generational GC'));
    assert.ok(container.textContent?.includes(t('已同步')));
    assert.ok(container.querySelector(`[data-testid="library-open-platform-local-synced-1"]`));
    assert.ok(container.querySelector(`[data-testid="library-open-platform-${platformOnlyId}"]`));

    // Tag filter narrows to 'rust' (excludes 'Generational GC')
    const rustTagPill = container.querySelector('[data-library-tag="rust"]') as HTMLButtonElement;
    assert.ok(rustTagPill);
    await act(async () => {
      rustTagPill.click();
    });
    assert.ok(container.textContent?.includes('Scheduler Architecture'));
    assert.ok(container.textContent?.includes('Platform Memory Note'));
    assert.ok(!container.textContent?.includes('Generational GC'));

    // Search input further narrows
    const searchInput = container.querySelector('[data-testid="library-search-input"]') as HTMLInputElement;
    assert.ok(searchInput);
    await act(async () => {
      setControlValue(dom, searchInput, 'Arena');
    });
    assert.ok(!container.textContent?.includes('Scheduler Architecture'));
    assert.ok(container.textContent?.includes('Platform Memory Note'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('SettingsView hides Deep Research connector section when flavor=standalone (canConnectPlatform=false) and shows account + disconnect when connected', async () => {
  const standaloneHtml = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('standalone')}
      initialState={{
        flavor: 'standalone',
        onboardingOpen: false,
        activeTab: 'settings',
      }}
    >
      <SettingsView />
    </ReaderProvider>,
  );

  assert.ok(standaloneHtml.includes('data-testid="settings-view"'));
  assert.ok(standaloneHtml.includes(t('返回研读')));
  assert.ok(!standaloneHtml.includes('data-testid="settings-connector-card"'));
  assert.ok(!standaloneHtml.includes(t('连接 Deep Research 平台')));
  assert.ok(!standaloneHtml.includes(t('断开连接（切回独立模式）')));

  const disconnectedFullHtml = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('full')}
      initialState={{
        flavor: 'full',
        onboardingOpen: false,
        activeTab: 'settings',
        account: { connected: false, origin: 'https://research.example' },
      }}
    >
      <SettingsView />
    </ReaderProvider>,
  );

  assert.ok(disconnectedFullHtml.includes('data-testid="settings-connector-card"'));
  assert.ok(disconnectedFullHtml.includes(t('连接 Deep Research 平台')));
  assert.ok(!disconnectedFullHtml.includes(t('断开连接（切回独立模式）')));

  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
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
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('full')}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            onboardingOpen: false,
            activeTab: 'settings',
            account: {
              connected: true,
              origin: 'https://research.example',
              user: { id: 'u1', name: 'Alice', email: 'alice@example.com', avatarUrl: null },
            },
          }}
        >
          <SettingsView />
        </ReaderProvider>,
      );
    });

    const connectorCard = container.querySelector('[data-testid="settings-connector-card"]');
    assert.ok(connectorCard);
    assert.equal(connectorCard.getAttribute('data-connected'), 'true');
    assert.ok(connectorCard.textContent?.includes('alice@example.com'));
    assert.ok(connectorCard.textContent?.includes(t('已连接')));
    assert.ok(connectorCard.textContent?.includes(t('自动带入雷达简报与专题关联')));
    assert.ok(connectorCard.textContent?.includes(t('跨设备自动续接阅读会话')));
    assert.ok(connectorCard.textContent?.includes(t('知识卡与研究库双向同步')));

    const disconnectBtn = container.querySelector('[data-testid="settings-disconnect-btn"]') as HTMLButtonElement;
    assert.ok(disconnectBtn);
    await act(async () => {
      disconnectBtn.click();
    });

    assert.ok(sentMessages.some((m) => m?.type === 'deep-research:disconnect'));
    assert.ok(!container.textContent?.includes('alice@example.com'));
  } finally {
    (globalThis as any).chrome = prevChrome;
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('LibraryView supports TagManagerInline rename/delete, 2-step note delete with undo, and askLibrary citations', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const prevFetch = globalThis.fetch;
  const openedTabs: string[] = [];
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      create: async (opts: { url: string }) => {
        openedTabs.push(opts.url);
        return { id: 99 };
      },
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };
  globalThis.fetch = (async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify({
                answer: 'Backpressure prevents unbounded queue growth [1].',
                citations: [1],
              }),
            },
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

  const sampleNotes: KnowledgeRecord[] = [
    {
      id: 'n-backpressure',
      source: 'local',
      title: 'Bounded Queues',
      url: 'https://example.com/queues',
      quote: 'Bounded queues apply backpressure.',
      note: 'Important stability rule',
      tags: ['systems', 'legacy'],
      createdAt: '2026-12-01T10:00:00.000Z',
      updatedAt: '2026-12-02T10:00:00.000Z',
    },
  ];

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'library',
            notes: sampleNotes,
            provider: {
              providerKind: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              apiKey: 'sk-test-123',
              model: 'gpt-4o-mini',
            },
          }}
        >
          <LibraryView />
        </ReaderProvider>,
      );
    });

    // Open TagManagerInline, rename 'legacy' -> 'reliability', and 2-step delete 'systems'
    const manageBtn = container.querySelector('[data-testid="library-manage-tags-btn"]') as HTMLButtonElement;
    await act(async () => {
      manageBtn.click();
    });
    assert.ok(container.querySelector('[data-testid="tag-manager-inline"]'));

    const renameBtn = container.querySelector('[data-testid="tag-rename-btn-legacy"]') as HTMLButtonElement;
    await act(async () => {
      renameBtn.click();
    });
    const renameInput = container.querySelector('[data-testid="tag-rename-input-legacy"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, renameInput, 'reliability');
    });
    const renameSave = container.querySelector('[data-testid="tag-rename-save-legacy"]') as HTMLButtonElement;
    await act(async () => {
      renameSave.click();
    });
    assert.ok(container.textContent?.includes('reliability'));

    const deleteTagBtn = container.querySelector('[data-testid="tag-delete-btn-systems"]') as HTMLButtonElement;
    await act(async () => {
      deleteTagBtn.click();
    });
    const confirmDeleteTagBtn = container.querySelector(
      '[data-testid="tag-confirm-delete-systems"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmDeleteTagBtn.click();
    });
    assert.equal(container.querySelector('[data-tag-row="systems"]'), null);

    // Ask Library & click citation
    const askInput = container.querySelector('[data-testid="library-ask-input"]') as HTMLInputElement;
    await act(async () => {
      setControlValue(dom, askInput, 'backpressure');
    });
    const askBtn = container.querySelector('[data-testid="library-ask-btn"]') as HTMLButtonElement;
    await act(async () => {
      askBtn.click();
    });
    assert.ok(container.textContent?.includes('Backpressure prevents unbounded queue growth'));
    const citationPill = container.querySelector('[data-testid="library-ask-citations"] button') as HTMLButtonElement;
    assert.ok(citationPill);
    await act(async () => {
      citationPill.click();
    });
    assert.deepEqual(openedTabs, ['https://example.com/queues']);

    // 2-step delete note + undo
    const deleteNoteBtn = container.querySelector(
      '[data-testid="library-delete-n-backpressure"]',
    ) as HTMLButtonElement;
    await act(async () => {
      deleteNoteBtn.click();
    });
    const confirmDeleteNoteBtn = container.querySelector(
      '[data-testid="library-confirm-delete-n-backpressure"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmDeleteNoteBtn.click();
    });
    assert.equal(container.querySelector('[data-testid="library-note-n-backpressure"]'), null);

    const undoBtn = container.querySelector('[data-testid="library-undo-delete-btn"]') as HTMLButtonElement;
    assert.ok(undoBtn);
    await act(async () => {
      undoBtn.click();
    });
    assert.ok(container.querySelector('[data-testid="library-note-n-backpressure"]'));
  } finally {
    globalThis.fetch = prevFetch;
    (globalThis as any).chrome = prevChrome;
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('SettingsView exportAllData omits provider apiKey and updates preferences cleanly', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  const storageSetCalls: Array<Record<string, unknown>> = [];
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async (data: Record<string, unknown>) => {
          storageSetCalls.push(data);
        },
        remove: async () => {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let exportedJson: Record<string, unknown> | null = null;
  function Probe() {
    const ctx = useReader();
    React.useEffect(() => {
      void ctx.exportAllData().then((data) => {
        exportedJson = data;
      });
    }, []);
    return null;
  }

  try {
    const { saveProvider } = await import('../../reader-core.js');
    await saveProvider({
      providerKind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-super-secret-do-not-export',
      model: 'gpt-4o-mini',
    });

    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{
            flavor: 'standalone',
            onboardingOpen: false,
            activeTab: 'settings',
          }}
        >
          <SettingsView />
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });

    assert.ok(exportedJson);
    assert.equal(JSON.stringify(exportedJson).includes('sk-super-secret-do-not-export'), false);

    const largeBtn = container.querySelector('[data-testid="settings-scale-large"]') as HTMLButtonElement;
    await act(async () => {
      largeBtn.click();
    });
    assert.ok(storageSetCalls.some((item) => item.readerTypeScale === 'large'));
  } finally {
    (globalThis as any).chrome = prevChrome;
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});
