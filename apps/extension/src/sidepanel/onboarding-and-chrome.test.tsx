import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

import { initializeLocale, setUiLanguage, t } from '../lib/i18n.js';
import { readerStore } from '../lib/reader-store.js';
import { ReaderProvider, useReader } from './state/ReaderContext.tsx';
import { TopChrome } from './components/TopChrome.tsx';
import { TranslationPopover } from './components/TranslationPopover.tsx';
import { OnboardingView } from './components/OnboardingView.tsx';
import { App } from './App.tsx';
import { makeDocument, translateBlocks } from '../lib/reader-core.js';
import { createLocalBackend } from '../backend/local-backend.ts';
import type { ProductFlavor, ReaderBackend, ReadingTurn } from '../backend/types.ts';

function setupDom() {
  const dom = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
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
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  return {
    dom,
    cleanup() {
      Object.assign(globalThis, prev);
    },
  };
}

function makeMemoryBackend(flavor: ProductFlavor): ReaderBackend {
  return createLocalBackend({
    flavor,
    store: {
      pageKey: (u: string) => u,
      knowledgePageKey: (u: string) => u,
      getClientId: async () => '11111111-1111-4111-8111-111111111111',
      getSessionSyncKey: async () => '22222222-2222-4222-8222-222222222222',
      listInsights: async () => [],
      saveInsight: async (i: any) => i,
      listAnnotations: async () => [],
      listPageKnowledge: async () => [],
      listSessions: async () => [],
      saveSession: async (s: any) => s,
      getReadingSession: async () => null,
    },
  });
}

test('OnboardingView renders local model detection & API key setup with zero platform primary CTA and hides connector link when canConnectPlatform is false', () => {
  const fullHtml = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('full')}
      initialState={{ flavor: 'full', onboardingOpen: true }}
    >
      <OnboardingView />
    </ReaderProvider>,
  );

  assert.ok(fullHtml.includes(t('开始研读当前网页')));
  assert.ok(fullHtml.includes(t('本机模型')));
  assert.ok(fullHtml.includes(t('检测本机模型')));
  assert.ok(fullHtml.includes(t('自有 API Key')));
  assert.ok(fullHtml.includes('DeepSeek'));
  assert.ok(fullHtml.includes('OpenAI'));
  assert.ok(fullHtml.includes('Claude'));
  assert.ok(fullHtml.includes(t('先用内置示例体验 60 秒')));
  assert.ok(fullHtml.includes(t('已有外部知识库连接器？去设置配置')));

  // Zero platform jargon as primary CTA, and no eyebrow/kicker class
  assert.doesNotMatch(fullHtml, /连接调研平台|登录调研平台|平台 AI Engine/);
  assert.doesNotMatch(fullHtml, /class="eyebrow"/);

  const standaloneHtml = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('standalone')}
      initialState={{ flavor: 'standalone', onboardingOpen: true }}
    >
      <OnboardingView />
    </ReaderProvider>,
  );

  assert.ok(standaloneHtml.includes(t('检测本机模型')));
  assert.ok(standaloneHtml.includes(t('自有 API Key')));
  assert.ok(!standaloneHtml.includes(t('已有外部知识库连接器？去设置配置')));
});

test('TopChrome renders exactly 2 primary tabs (研读, 知识库), translation pill, summary button, and settings gear', () => {
  const html = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('full')}
      initialState={{ flavor: 'full', onboardingOpen: false, activeTab: 'study' }}
    >
      <TopChrome />
    </ReaderProvider>,
  );

  const dom = parseHTML(`<!doctype html><html><body>${html}</body></html>`);
  const tabs = [...dom.document.querySelectorAll('[role="tab"]')];
  assert.equal(tabs.length, 2);
  assert.deepEqual(
    tabs.map((node: any) => node.textContent.trim()),
    [t('研读'), t('知识库')],
  );
  assert.ok(dom.document.querySelector('[data-testid="topchrome-translate-btn"]'));
  assert.ok(dom.document.querySelector('[data-testid="topchrome-summary-btn"]'));
  assert.ok(dom.document.querySelector('[data-testid="topchrome-settings-btn"]'));
});

test('TranslationPopover toggles stacked/replace/off translation actions without appending messages to chat turns', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const storageSetCalls: any[] = [];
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
      local: {
        get: async () => ({}),
        set: async (patch: any) => {
          storageSetCalls.push(patch);
        },
      },
      session: {
        get: async () => ({}),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 1, url: 'https://example.com/post', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return (
      <div>
        <TopChrome />
        <div data-testid="turn-count">{latestCtx.turns.length}</div>
      </div>
    );
  }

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
            turns: [] as ReadingTurn[],
            pageContext: {
              url: 'https://example.com/post',
              title: 'Async Backpressure',
              body: 'Unbounded queues hide overload.',
              blocks: [{ id: 'b1', text: 'Unbounded queues hide overload.', kind: 'p' }],
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    const translateBtn = container.querySelector('[data-testid="topchrome-translate-btn"]') as HTMLButtonElement;
    assert.ok(translateBtn);
    await act(async () => {
      translateBtn.click();
    });

    const stackedBtn = container.querySelector('[data-trans-mode="stacked"]') as HTMLButtonElement;
    const replaceBtn = container.querySelector('[data-trans-mode="replace"]') as HTMLButtonElement;
    const offBtn = container.querySelector('[data-trans-mode="off"]') as HTMLButtonElement;
    assert.ok(stackedBtn && replaceBtn && offBtn);

    await act(async () => {
      stackedBtn.click();
    });
    assert.equal(latestCtx!.translationMode, 'stacked');
    assert.equal(latestCtx!.turns.length, 0);
    assert.ok(storageSetCalls.some((c) => c.readerTranslationLayout === 'stacked'));

    await act(async () => {
      replaceBtn.click();
    });
    assert.equal(latestCtx!.translationMode, 'replace');
    assert.equal(latestCtx!.turns.length, 0);
    assert.ok(storageSetCalls.some((c) => c.readerTranslationLayout === 'replace'));

    await act(async () => {
      offBtn.click();
    });
    assert.equal(latestCtx!.translationMode, 'off');
    assert.equal(latestCtx!.turns.length, 0);
    assert.ok(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:restore-translations',
      ),
    );
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('TranslationPopover renders progress, pause/cancel, and retry controls when translationProgress is active', () => {
  const html = renderToStaticMarkup(
    <ReaderProvider
      backend={makeMemoryBackend('standalone')}
      initialState={{
        flavor: 'standalone',
        onboardingOpen: false,
        translationMode: 'stacked',
        translationProgress: {
          jobId: 'job-1',
          status: 'completed_with_errors',
          textDone: 4,
          textTotal: 5,
          imageDone: 0,
          imageTotal: 0,
          failedItems: [{ id: 'b5', kind: 'text', label: 'Paragraph 5' }],
        },
      }}
    >
      <TranslationPopover open={true} onClose={() => {}} />
    </ReaderProvider>,
  );

  assert.ok(html.includes('4/5'));
  assert.ok(html.includes('data-testid="translation-cancel-btn"'));
  assert.ok(html.includes('data-testid="translation-retry-b5"'));
});

test('App switches between OnboardingView, Study, Library, and Settings via TopChrome and OnboardingView connector link', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('full')}
          initialState={{ flavor: 'full', onboardingOpen: true }}
        >
          <App />
        </ReaderProvider>,
      );
    });

    const connectorLink = container.querySelector('[data-testid="onboarding-connector-link"]') as HTMLButtonElement;
    assert.ok(connectorLink);

    await act(async () => {
      connectorLink.click();
    });

    assert.equal(container.querySelector('[data-testid="onboarding-view"]'), null);
    assert.ok(container.querySelector('[data-testid="settings-view"]'));

    const libraryTab = container.querySelector('[data-nav-tab="library"]') as HTMLButtonElement;
    assert.ok(libraryTab);
    await act(async () => {
      libraryTab.click();
    });
    assert.ok(container.querySelector('[data-testid="library-view"]'));

    const studyTab = container.querySelector('[data-nav-tab="study"]') as HTMLButtonElement;
    assert.ok(studyTab);
    await act(async () => {
      studyTab.click();
    });
    assert.ok(container.querySelector('[data-testid="study-view"]'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('setTranslationMode("stacked") requests full document when pageContext.full is not true, and dispatches translation-start on full-document', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const listeners: Array<(msg: any) => void> = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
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
      query: async () => [{ id: 12, windowId: 1, url: 'https://example.com/long', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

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
              url: 'https://example.com/long',
              title: 'Long Article',
              blocks: Array.from({ length: 24 }, (_, i) => ({
                id: `b${i}`,
                text: `Preview block ${i}`,
                kind: 'p',
              })),
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    // Trigger page-context message so activeTabIdRef is bound to tab 12
    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 12,
          context: {
            url: 'https://example.com/long',
            title: 'Long Article',
            blocks: Array.from({ length: 24 }, (_, i) => ({
              id: `b${i}`,
              text: `Preview block ${i}`,
              kind: 'p',
            })),
          },
        });
      }
    });

    await act(async () => {
      await latestCtx!.setTranslationMode('stacked');
    });

    assert.ok(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:request-full-document',
      ),
    );
    assert.equal(
      sentMessages.some((m) => m?.type === 'deep-research:translation-start'),
      false,
    );

    const fullBlocks = Array.from({ length: 30 }, (_, i) => ({
      id: `b${i}`,
      text: `Full block ${i}`,
      kind: 'p',
    }));

    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:full-document',
          tabId: 12,
          context: {
            url: 'https://example.com/long',
            title: 'Long Article',
            full: true,
            blocks: fullBlocks,
            images: [{ id: 'img-1', src: 'https://example.com/fig1.png' }],
          },
        });
      }
    });

    const startMsg = sentMessages.find((m) => m?.type === 'deep-research:translation-start');
    assert.ok(startMsg);
    assert.equal(startMsg.context.blocks.length, 30);
    assert.equal(startMsg.context.images.length, 1);

    // Changing target language while active cancels old job, restores page, and restarts full-document translation
    await act(async () => {
      await latestCtx!.setTargetLanguage('en');
    });

    assert.ok(sentMessages.some((m) => m?.type === 'deep-research:translation-cancel'));
    assert.ok(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:restore-translations',
      ),
    );
    const startMessages = sentMessages.filter((m) => m?.type === 'deep-research:translation-start');
    assert.equal(startMessages.length, 2);
    assert.equal(startMessages[1].context.targetLanguage, 'en');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('saveProviderConfig requests chrome.permissions.request for provider origin and rejects when denied', async () => {
  const { dom, cleanup } = setupDom();
  const permissionRequests: any[] = [];
  let allowPermission = false;
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    permissions: {
      request: async (opts: any) => {
        permissionRequests.push(opts);
        return allowPermission;
      },
    },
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
      query: async () => [],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('standalone')}
          initialState={{ flavor: 'standalone', onboardingOpen: true }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await assert.rejects(
      () =>
        latestCtx!.saveProviderConfig({
          providerKind: 'deepseek',
          baseUrl: 'https://api.deepseek.com/v1',
          apiKey: 'sk-test-denied',
          model: 'deepseek-chat',
        }),
      new RegExp(t('未允许访问这个服务，模型配置未保存')),
    );
    assert.deepEqual(permissionRequests[0], { origins: ['https://api.deepseek.com/*'] });
    assert.equal(latestCtx!.onboardingOpen, true);
    assert.equal(latestCtx!.provider, null);

    allowPermission = true;
    await act(async () => {
      await latestCtx!.saveProviderConfig({
        providerKind: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        apiKey: 'sk-test-allowed',
        model: 'deepseek-chat',
      });
    });

    assert.deepEqual(permissionRequests[1], { origins: ['https://api.deepseek.com/*'] });
    assert.equal(latestCtx!.onboardingOpen, false);
    assert.equal((latestCtx!.provider as any)?.model, 'deepseek-chat');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('readerContext cached as deep-research:selection is not treated as pageContext and restores readerPendingPageAction', async () => {
  const { dom, cleanup } = setupDom();
  const sentMessages: any[] = [];
  const removedSessionKeys: string[] = [];
  const listeners: Array<(msg: any) => void> = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    windows: {
      getCurrent: async () => ({ id: 7 }),
    },
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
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
      session: {
        get: async () => ({
          'readerContext:55': {
            type: 'deep-research:selection',
            context: {
              url: 'https://example.com/cached',
              selection: { quote: 'Cached quote snippet' },
            },
          },
          readerPendingPageAction: {
            action: 'translate',
            tabId: 55,
            windowId: 7,
            createdAt: Date.now(),
          },
        }),
        set: async () => {},
        remove: async (key: string) => {
          removedSessionKeys.push(key);
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 55, windowId: 7, url: 'https://example.com/cached', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider backend={makeMemoryBackend('standalone')}>
          <Probe />
        </ReaderProvider>,
      );
    });

    assert.equal(latestCtx!.pageContext, null);
    assert.equal(latestCtx!.selectionContext?.selection.quote, 'Cached quote snippet');
    assert.ok(
      sentMessages.some((m) => m?.type === 'deep-research:activate-current-page' && m?.tabId === 55),
    );
    assert.ok(removedSessionKeys.includes('readerPendingPageAction'));

    // Once page-context arrives, the queued pending page action ('translate') triggers request-full-document
    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 55,
          windowId: 7,
          context: {
            url: 'https://example.com/cached',
            title: 'Cached Article',
            blocks: [{ id: 'b1', text: 'First paragraph', kind: 'p' }],
          },
        });
      }
    });

    assert.equal((latestCtx!.pageContext as any)?.title, 'Cached Article');
    assert.equal(latestCtx!.translationMode, 'stacked');
    assert.ok(
      sentMessages.some(
        (m) => m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:request-full-document',
      ),
    );

    // Runtime deep-research:page-action ('summary') starts answer-start and disables summary button while active
    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-action',
          action: 'summary',
          tabId: 55,
          windowId: 7,
        });
      }
    });

    const answerStart = sentMessages.find((m) => m?.type === 'deep-research:answer-start');
    assert.ok(answerStart);
    assert.equal(answerStart.input.intent, 'summary');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('platform mode blocks translation and ask on chrome-extension demo page', async () => {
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
      query: async () => [{ id: 10, windowId: 1, url: 'chrome-extension://ext-id/demo.html', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('full')}
          initialState={{
            flavor: 'full',
            readingMode: 'platform',
            account: { connected: true, origin: 'https://platform.test' },
            onboardingOpen: false,
            pageContext: {
              url: 'chrome-extension://ext-id/demo.html',
              title: 'Demo Article',
              blocks: [{ id: 'b1', text: 'Demo text', kind: 'p' }],
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      await latestCtx!.setTranslationMode('stacked');
    });
    assert.equal(latestCtx!.translationMode, 'off');
    assert.equal(
      sentMessages.filter(
        (m) =>
          m?.type === 'deep-research:translation-start' ||
          (m?.type === 'deep-research:to-page' && m?.payload?.type === 'deep-research:request-full-document'),
      ).length,
      0,
    );
    assert.ok(latestCtx!.toast);

    await act(async () => {
      await latestCtx!.sendQuestion('Summarize demo');
    });
    assert.equal(sentMessages.filter((m) => m?.type === 'deep-research:answer-start').length, 0);
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('activeTabIdRef ignores chrome-extension sidepanel tabs and onActivated on extension tabs so webpage tab events are accepted', async () => {
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any) => void> = [];
  const onActivatedListeners: Array<(info: { tabId: number; windowId?: number }) => void> = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener() {},
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 99, windowId: 1, url: 'chrome-extension://ext-id/sidepanel.html', active: true }],
      get: async (tabId: number) =>
        tabId === 99
          ? { id: 99, windowId: 1, url: 'chrome-extension://ext-id/sidepanel.html', active: true }
          : { id: tabId, windowId: 1, url: 'https://example.com/radar', active: true },
      onActivated: {
        addListener(fn: any) {
          onActivatedListeners.push(fn);
        },
        removeListener() {},
      },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={makeMemoryBackend('full')}
          initialState={{ flavor: 'full', onboardingOpen: false }}
        >
          <Probe />
        </ReaderProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await act(async () => {
      for (const fn of onActivatedListeners) fn({ tabId: 99, windowId: 1 });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-activation-needed',
          tabId: 12,
          url: 'https://example.com/radar',
        });
      }
    });

    assert.equal(latestCtx!.activationNeeded?.tabId, 12);

    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 12,
          context: {
            url: 'https://example.com/radar',
            title: 'Radar Article',
            blocks: [{ id: 'b1', text: 'Radar paragraph', kind: 'p' }],
          },
        });
      }
    });

    assert.equal((latestCtx!.pageContext as any)?.title, 'Radar Article');
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('siteRules always automatically starts full-document translation on page-context once per URL', async () => {
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any) => void> = [];
  const sentMessages: any[] = [];
  const prevChrome = (globalThis as any).chrome;

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener() {},
      },
    },
    storage: {
      local: {
        get: async () => ({
          readerSiteRules: { '127.0.0.1': 'always' },
        }),
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 12, windowId: 1, url: 'http://127.0.0.1:8900/fixture.html', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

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
            provider: { providerKind: 'custom', baseUrl: 'http://127.0.0.1:8799/v1', model: 'gpt-4o-mini', apiKey: '' },
            siteRules: { '127.0.0.1': 'always' },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
      await new Promise((resolve) => setTimeout(resolve, 25));
    });

    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 12,
          context: {
            url: 'http://127.0.0.1:8900/fixture.html',
            title: 'Site Rule Article',
            full: true,
            blocks: [{ id: 'b1', text: 'First paragraph', kind: 'p' }],
          },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    });

    assert.equal(latestCtx!.translationMode, 'stacked');
    assert.ok(sentMessages.some((m) => m?.type === 'deep-research:translation-start'));
  } finally {
    await act(async () => {
      root.unmount();
    });
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('cold selection-action arriving before hydration waits and replays once, pause preserves paused status, and anchor/translation toasts surface cleanly', async () => {
  const { dom, cleanup } = setupDom();
  const listeners: Array<(msg: any) => void> = [];
  const sentMessages: any[] = [];
  const prevChrome = (globalThis as any).chrome;
  let releaseStorage!: () => void;
  const storageGate = new Promise<void>((resolve) => {
    releaseStorage = resolve;
  });

  await readerStore.clearAll();
  await readerStore.saveJob({
    id: 'job-recover',
    documentUrl: 'https://example.com/cached',
    contentHash: 'h-rec',
    targetLanguage: 'zh-CN',
    status: 'queued',
    recoveryRequired: true,
    inputReady: true,
    textDone: 0,
    textTotal: 1,
    imageDone: 0,
    imageTotal: 0,
  });

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener(fn: (msg: any) => void) {
          listeners.push(fn);
        },
        removeListener() {},
      },
    },
    storage: {
      local: {
        get: async () => {
          await storageGate;
          return {};
        },
        set: async () => {},
      },
      session: {
        get: async () => ({
          'readerContext:55': {
            type: 'deep-research:page-context',
            context: {
              url: 'https://example.com/cached',
              title: 'Cached Article',
              contentHash: 'h-rec',
              full: true,
              blocks: [{ id: 'b1', text: 'First paragraph', kind: 'p' }],
            },
          },
          readerPendingSelectionAction: {
            type: 'deep-research:selection-action',
            tabId: 55,
            action: 'explain',
            actionId: 'cold-sel-1',
            createdAt: Date.now(),
            context: {
              url: 'https://example.com/cached',
              title: 'Cached Article',
              contentHash: 'h-rec',
              selection: { quote: 'Cold quote', contentHash: 'h-rec' },
            },
          },
        }),
        set: async () => {},
        remove: async () => {},
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
    tabs: {
      query: async () => [{ id: 55, windowId: 1, url: 'https://example.com/cached', active: true }],
      onActivated: { addListener() {}, removeListener() {} },
      onUpdated: { addListener() {}, removeListener() {} },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);

  try {
    await act(async () => {
      root.render(
        <ReaderProvider backend={makeMemoryBackend('standalone')}>
          <Probe />
        </ReaderProvider>,
      );
      await new Promise((r) => setTimeout(r, 15));
    });

    // Cold selection-action emitted while hydration is still blocked must wait, not fire prematurely or poison dedup
    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:selection-action',
          tabId: 55,
          action: 'explain',
          actionId: 'cold-sel-1',
          context: {
            url: 'https://example.com/cached',
            title: 'Cached Article',
            contentHash: 'h-rec',
            selection: { quote: 'Cold quote', contentHash: 'h-rec' },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 10));
    });
    assert.equal(sentMessages.filter((m) => m?.type === 'deep-research:answer-start').length, 0);

    await readerStore.setSetting('provider', { providerKind: 'custom', baseUrl: 'http://127.0.0.1:8799/v1', model: 'm1', apiKey: '' });

    await act(async () => {
      releaseStorage();
      await new Promise((r) => setTimeout(r, 35));
    });

    assert.equal(sentMessages.filter((m) => m?.type === 'deep-research:answer-start').length, 1);
    assert.ok(sentMessages.some((m) => m?.type === 'deep-research:translation-start' && m?.jobId === 'job-recover'));

    // Pause preserves 'paused' state even when background echoes translation-complete { cancelled: true }
    await act(async () => {
      await latestCtx!.pauseTranslation();
      for (const fn of listeners) {
        fn({
          type: 'deep-research:translation-complete',
          jobId: 'job-recover',
          cancelled: true,
          job: { status: 'cancelled', textDone: 0, textTotal: 1, imageDone: 0, imageTotal: 0 },
        });
      }
    });
    assert.equal(latestCtx!.translationProgress?.status, 'paused');

    // Anchor resolved & translation complete surface expected toasts
    await act(async () => {
      for (const fn of listeners) {
        fn({ type: 'deep-research:anchor-resolved' });
      }
    });
    assert.match(latestCtx!.toast?.message || '', /已回到原文证据|Source evidence located/);

    await act(async () => {
      for (const fn of listeners) {
        fn({
          type: 'deep-research:translation-complete',
          jobId: 'job-recover',
          cancelled: false,
          job: { status: 'completed', textDone: 1, textTotal: 1, imageDone: 0, imageTotal: 0 },
        });
      }
    });
    assert.match(latestCtx!.toast?.message || '', /全文翻译完成|Article translated/);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('webSearch setting persists across ReaderProvider unmount and remount', async () => {
  await readerStore.clearAll();
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  (globalThis as any).chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: { addListener() {}, removeListener() {} },
    },
    tabs: { query: async () => [] },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  let root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });
    assert.equal(latestCtx!.webSearch, false);

    await act(async () => {
      latestCtx!.setWebSearch(true);
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(latestCtx!.webSearch, true);
    assert.equal(await readerStore.getSetting('webSearch'), true);

    await act(async () => {
      root.unmount();
    });
    latestCtx = null;
    root = createRoot(container);
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.equal(latestCtx!.webSearch, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('page-context with changed contentHash on active translation restarts incremental full-document fetch', async () => {
  await readerStore.clearAll();
  await readerStore.setSetting('provider', {
    providerKind: 'openai',
    baseUrl: 'http://127.0.0.1:41999/v1',
    model: 'gpt-test',
    apiKey: 'sk-test',
  });
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const tabMessages: any[] = [];
  const runtimeMessages: any[] = [];
  const runtimeListeners: Array<(msg: any) => void> = [];

  (globalThis as any).chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      sendMessage: async (msg: any) => {
        runtimeMessages.push(msg);
        return { ok: true };
      },
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    tabs: {
      query: async () => [{ id: 12, url: 'https://example.com/dynamic', active: true }],
      sendMessage: async (_tabId: number, msg: any) => {
        tabMessages.push(msg);
        return { ok: true };
      },
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 12,
          context: {
            url: 'https://example.com/dynamic',
            title: 'Dynamic Page',
            text: 'Initial paragraph',
            blocks: [{ id: 'p-1', text: 'Initial paragraph', kind: 'paragraph' }],
            images: [],
            contentHash: 'hash-v1',
            full: true,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      await latestCtx!.setTranslationMode('stacked');
      await new Promise((r) => setTimeout(r, 20));
    });
    tabMessages.length = 0;
    runtimeMessages.length = 0;

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 12,
          context: {
            url: 'https://example.com/dynamic',
            title: 'Dynamic Page',
            text: 'Initial paragraph',
            excerpt: 'Initial paragraph',
            contentHash: 'hash-v2',
            full: false,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(
      runtimeMessages.some(
        (m) => m.type === 'deep-research:to-page' && m.payload?.type === 'deep-research:request-full-document',
      ),
      true,
      'must request full document when contentHash changes during active translation',
    );

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:full-document',
          tabId: 12,
          context: {
            url: 'https://example.com/dynamic',
            title: 'Dynamic Page',
            text: 'Initial paragraph\n\nAppended dynamic paragraph',
            blocks: [
              { id: 'p-1', text: 'Initial paragraph', kind: 'paragraph' },
              { id: 'p-2', text: 'Appended dynamic paragraph', kind: 'paragraph' },
            ],
            images: [],
            contentHash: 'hash-v2',
            full: true,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 20));
    });

    const restartMsg = runtimeMessages.find((m) => m.type === 'deep-research:translation-start');
    assert.ok(restartMsg, 'must dispatch incremental translation-start after updated full context arrives');
    assert.equal(restartMsg.reapply, false);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('hydratePageSession marks sessionStale when a prior translation job has a different contentHash without localSession', async () => {
  await readerStore.clearAll();
  await readerStore.saveJob({
    id: 'job-stale-only',
    documentUrl: 'https://example.com/stale-job',
    title: 'Stale Job Page',
    mode: 'stacked',
    targetLanguage: 'zh-CN',
    contentHash: 'old-hash-1',
    status: 'completed',
    textDone: 2,
    textTotal: 2,
    imageDone: 0,
    imageTotal: 0,
    updatedAt: new Date().toISOString(),
  });
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const runtimeListeners: Array<(msg: any) => void> = [];
  (globalThis as any).chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    tabs: { query: async () => [] },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 19,
          context: {
            url: 'https://example.com/stale-job',
            title: 'Stale Job Page',
            text: 'Mutated content',
            contentHash: 'new-hash-2',
            full: true,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    assert.equal(latestCtx!.sessionStale, true);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('TranslationPopover keeps completed progress panel visible with image tally', async () => {
  const { dom, cleanup } = setupDom();
  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          initialState={{
            translationMode: 'stacked',
            translationProgress: {
              jobId: 'job-done',
              status: 'completed',
              textDone: 4,
              textTotal: 4,
              imageDone: 2,
              imageTotal: 2,
              targetLanguage: 'zh-CN',
              failedItems: [],
            },
          }}
        >
          <TranslationPopover open onClose={() => {}} />
        </ReaderProvider>,
      );
    });

    const panelEl = container.querySelector('[data-testid="translation-progress-panel"]');
    assert.ok(panelEl, 'completed translation must keep progress panel visible');
    assert.match(panelEl.textContent || '', /4\s*\/\s*4/);
    assert.match(panelEl.textContent || '', /图\s*2\s*\/\s*2|Img\s*2\s*\/\s*2/u);
    assert.equal(container.querySelector('[data-testid="translation-pause-btn"]'), null);
    assert.equal(container.querySelector('[data-testid="translation-resume-btn"]'), null);
    assert.equal(container.querySelector('[data-testid="translation-cancel-btn"]'), null);
  } finally {
    await act(async () => {
      root.unmount();
    });
    cleanup();
  }
});

test('updateKnowledgeNote preserves existing documentVersion null without borrowing current page contentHash', async () => {
  await readerStore.clearAll();
  const { dom, cleanup } = setupDom();
  const baseBackend = createLocalBackend({ flavor: 'standalone', store: readerStore });
  const savedPayloads: any[] = [];
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    async saveKnowledge(payload) {
      savedPayloads.push(payload);
      return baseBackend.saveKnowledge(payload);
    },
  };
  await baseBackend.saveKnowledge({
    id: 'note-null-ver',
    url: 'https://example.com/article',
    title: 'Article Title',
    quote: 'Original quote',
    note: 'Initial note',
    tags: ['v0'],
    documentVersion: null,
  });

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            onboardingOpen: false,
            pageContext: {
              url: 'https://example.com/article',
              title: 'Article Title',
              contentHash: 'new-page-hash',
            },
            notes: await baseBackend.listKnowledge(),
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      await latestCtx!.updateKnowledgeNote('note-null-ver', 'Updated note text', ['v1']);
    });

    assert.equal(savedPayloads.length, 1);
    assert.equal(savedPayloads[0].documentVersion, null);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    cleanup();
  }
});

test('summary prompt uses localized Chinese/English copy containing 核心结论 in zh-CN', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const sentRuntimeMsgs: any[] = [];
  const storageState: Record<string, unknown> = {};
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: string) =>
          typeof key === 'string' ? { [key]: storageState[key] } : { ...storageState },
        set: async (patch: Record<string, unknown>) => {
          Object.assign(storageState, patch);
        },
      },
      session: { get: async () => ({}), set: async () => {} },
    },
    runtime: {
      sendMessage: async (msg: any) => {
        sentRuntimeMsgs.push(msg);
        if (msg?.type === 'deep-research:answer-start') {
          return { ok: false, error: 'captured-by-test' };
        }
        return { ok: true, taskId: msg?.input?.id || 't1' };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
  };
  const prevLang = await readerStore.getSetting('uiLanguage').catch(() => null);

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await setUiLanguage('zh-CN');
    await initializeLocale();
    await act(async () => {
      root.render(
        <ReaderProvider
          initialState={{
            onboardingOpen: false,
            provider: {
              providerKind: 'custom',
              baseUrl: 'http://127.0.0.1:41999/v1',
              model: 'gpt-test',
              apiKey: 'sk-test',
            },
            pageContext: {
              url: 'https://example.com/summary',
              title: 'Summary Page',
              text: 'Article body text for summary.',
              body: 'Article body text for summary.',
              contentHash: 'sum-1',
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      await latestCtx!.sendQuestion('', { intent: 'summary' });
    });

    const zhStart = sentRuntimeMsgs.find((m) => m?.type === 'deep-research:answer-start');
    assert.match(String(zhStart?.input?.question || ''), /核心结论/);

    sentRuntimeMsgs.length = 0;
    await setUiLanguage('en');
    await initializeLocale();
    await act(async () => {
      await latestCtx!.sendQuestion('', { intent: 'summary' });
    });
    const enStart = sentRuntimeMsgs.find((m) => m?.type === 'deep-research:answer-start');
    assert.match(String(enStart?.input?.question || ''), /Summarize/i);
  } finally {
    await act(async () => {
      root.unmount();
    });
    storageState.readerUiLanguage = typeof prevLang === 'string' && prevLang ? prevLang : 'system';
    await initializeLocale();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('selection save and turn save fall back to pageContext.entrySummaryId when radarSummaryId is absent', async () => {
  await readerStore.clearAll();
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const runtimeListeners: Array<(msg: any) => void> = [];
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: any) =>
          key === 'readerUiLanguage' ? { readerUiLanguage: 'zh-CN' } : { readerUiLanguage: 'zh-CN' },
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    tabs: { query: async () => [] },
  };

  const baseBackend = createLocalBackend({ flavor: 'standalone', store: readerStore });
  const savedPayloads: any[] = [];
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    async saveKnowledge(payload) {
      savedPayloads.push(payload);
      return baseBackend.saveKnowledge(payload);
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            onboardingOpen: false,
            pageContext: {
              url: 'https://example.com/radar-entry',
              title: 'Radar Entry Article',
              contentHash: 'h-radar-1',
              entrySummaryId: '60000000-0000-4000-8000-000000000001',
            },
            turns: [
              { id: 'u1', role: 'user', content: 'Summarize' },
              {
                id: 'a1',
                role: 'assistant',
                content: 'Answer with evidence.',
                structured: { answer: 'Answer with evidence.', evidence: [{ quote: 'Turn quote', claim: 'Claim' }], limitations: [] },
              },
            ],
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:selection-action',
          action: 'save',
          context: {
            url: 'https://example.com/radar-entry',
            title: 'Radar Entry Article',
            selection: { quote: 'Saved selection quote' },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 25));
    });

    await act(async () => {
      await latestCtx!.saveTurnKnowledge('a1');
    });

    assert.equal(savedPayloads.length, 2);
    assert.equal(savedPayloads[0].radarSummaryId, '60000000-0000-4000-8000-000000000001');
    assert.equal(savedPayloads[1].radarSummaryId, '60000000-0000-4000-8000-000000000001');
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('dispatchTranslationStart falls back locally when worker returns ok:false, reconciles failures using cache with zero model calls', async () => {
  await readerStore.clearAll();
  const providerConfig = {
    providerKind: 'custom',
    baseUrl: 'http://127.0.0.1:41999/v1',
    model: 'm-fallback',
    apiKey: 'k-test',
  };
  await readerStore.setSetting('provider', providerConfig);

  const pageUrl = 'https://example.com/fallback-scope';
  const blocks = [{ id: 'b0', text: 'Cached source paragraph.', kind: 'paragraph' }];
  const docInput = {
    url: pageUrl,
    title: 'Fallback Scope',
    blocks,
    images: [] as any[],
    imageTruncated: false,
    imageCandidateCount: 0,
    contentHash: 'h-fb-1',
    full: true,
  };

  // Pre-populate readerStore translation cache using translateBlocks
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () =>
    Response.json({ choices: [{ message: { content: '已缓存译文。' } }] })) as any;
  await translateBlocks(
    { ...providerConfig, language: 'zh-CN' },
    makeDocument(docInput),
    blocks,
  );
  let fallbackFetchCalls = 0;
  globalThis.fetch = (async () => {
    fallbackFetchCalls += 1;
    throw new Error('Fallback must not invoke model when cached');
  }) as any;

  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const toPagePayloads: any[] = [];
  const runtimeListeners: Array<(msg: any) => void> = [];
  (globalThis as any).chrome = {
    storage: {
      local: {
        get: async (key: any) =>
          key === 'readerUiLanguage' ? { readerUiLanguage: 'zh-CN' } : { readerUiLanguage: 'zh-CN' },
        set: async () => {},
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:translation-start') {
          return { ok: false };
        }
        if (msg?.type === 'deep-research:to-page') {
          toPagePayloads.push(msg.payload);
          if (msg.payload?.type === 'deep-research:apply-translations') {
            return {
              ok: true,
              appliedIds: (msg.payload.translations || []).map((item: any) => item.id),
              failedItems: [],
            };
          }
          return { ok: true };
        }
        return { ok: true };
      },
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    tabs: { query: async () => [{ id: 33, url: pageUrl, active: true }] },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    const staleJobId = 'fallback-job-1';
    await readerStore.saveJob({
      id: staleJobId,
      documentUrl: pageUrl,
      title: 'Fallback Scope',
      mode: 'stacked',
      targetLanguage: 'zh-CN',
      contentHash: 'h-fb-1',
      status: 'completed_with_errors',
      textDone: 1,
      textTotal: 1,
      imageDone: 0,
      imageTotal: 0,
      failedItems: [{ id: 'Removed footer ornament', kind: 'image', error: 'missing image' }],
      processedImageIds: [],
      workerManaged: false,
      updatedAt: new Date().toISOString(),
    });

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 33,
          context: docInput,
        });
      }
      await new Promise((r) => setTimeout(r, 30));
    });

    await act(async () => {
      await latestCtx!.setTranslationMode('stacked');
      await new Promise((r) => setTimeout(r, 40));
    });

    assert.equal(fallbackFetchCalls, 0);
    assert.ok(toPagePayloads.some((p) => p?.type === 'deep-research:apply-translations'));
    assert.equal(latestCtx!.translationProgress?.status, 'completed');
    assert.deepEqual(latestCtx!.translationProgress?.failedItems || [], []);
    assert.match(latestCtx!.toast?.message || '', /全文翻译完成|Article translated/);
    const persisted = await readerStore.getJob(staleJobId);
    assert.equal(persisted?.status, 'completed');
    assert.deepEqual(persisted?.failedItems || [], []);
  } finally {
    await act(async () => {
      root.unmount();
    });
    globalThis.fetch = prevFetch;
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    await initializeLocale();
    cleanup();
  }
});

test('sendQuestion preserves explain action and syncs session to platform backend on completion', async () => {
  await readerStore.clearAll();
  const pageUrl = 'https://example.com/platform-sync-test';
  await readerStore.saveSession({
    id: 'sess-plat-1',
    url: pageUrl,
    title: 'Platform Sync Test',
    version: 'h-plat-1',
    discussion: [
      { id: 't1', role: 'user', content: '解释这段' },
      { id: 't2', role: 'assistant', content: '平台解释回答。' },
    ],
  });

  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const startedInputs: any[] = [];
  (globalThis as any).chrome = {
    storage: {
      local: { get: async () => ({ readerToken: 'tok-sync', readerPlatformUrl: 'http://127.0.0.1:41999' }), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:answer-start') {
          startedInputs.push(msg.input);
          return { ok: true, id: msg.input.id };
        }
        if (msg?.type === 'deep-research:answer-state') {
          return { id: msg.id, status: 'completed', result: { answer: '平台解释回答。' } };
        }
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    tabs: { query: async () => [] },
  };

  const baseBackend = createLocalBackend({ flavor: 'full', store: readerStore });
  const syncedSessions: any[] = [];
  const spyBackend: ReaderBackend = {
    ...baseBackend,
    flavor: 'full',
    getCapabilities() {
      return {
        ...baseBackend.getCapabilities(),
        canConnectPlatform: true,
        crossDeviceSession: true,
      };
    },
    async syncSession(session) {
      syncedSessions.push(session);
      return baseBackend.syncSession(session);
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={spyBackend}
          initialState={{
            onboardingOpen: false,
            readingMode: 'platform',
            account: { connected: true, origin: 'http://127.0.0.1:41999' },
            pageContext: {
              url: pageUrl,
              title: 'Platform Sync Test',
              contentHash: 'h-plat-1',
            },
            selectionContext: {
              url: pageUrl,
              selection: { quote: 'Bounded queues expose backpressure.' },
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      await latestCtx!.sendQuestion('', { scope: 'selection', intent: 'explain' });
      await new Promise((r) => setTimeout(r, 20));
    });

    assert.equal(startedInputs.length, 1);
    assert.equal(startedInputs[0].action, 'explain');
    assert.equal(syncedSessions.length, 1);
    assert.equal(syncedSessions[0].url, pageUrl);
    assert.equal(syncedSessions[0].turns.length, 2);
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('follow-up sendQuestion is not blocked while previous turn post-answer syncSession is still pending', async () => {
  await readerStore.clearAll();
  const pageUrl = 'https://example.com/non-blocking-sync';
  await readerStore.saveSession({
    id: 'sess-nb-1',
    url: pageUrl,
    title: 'Non-blocking Sync',
    version: 'h-nb-1',
    discussion: [
      { id: 't1', role: 'user', content: 'Q1' },
      { id: 't2', role: 'assistant', content: 'A1' },
    ],
  });

  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const startedInputs: any[] = [];
  (globalThis as any).chrome = {
    storage: {
      local: { get: async () => ({ readerToken: 'tok-nb', readerPlatformUrl: 'http://127.0.0.1:41999' }), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:answer-start') {
          startedInputs.push(msg.input);
          return { ok: true, id: msg.input.id };
        }
        if (msg?.type === 'deep-research:answer-state') {
          return { id: msg.id, status: 'completed', result: { answer: 'Answer ready.' } };
        }
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    tabs: { query: async () => [] },
  };

  let releaseFirstSync: () => void = () => {};
  let syncCalls = 0;
  const baseBackend = createLocalBackend({ flavor: 'full', store: readerStore });
  const slowSyncBackend: ReaderBackend = {
    ...baseBackend,
    flavor: 'full',
    getCapabilities() {
      return {
        ...baseBackend.getCapabilities(),
        canConnectPlatform: true,
        crossDeviceSession: true,
      };
    },
    async syncSession(session) {
      syncCalls += 1;
      if (syncCalls === 1) {
        await new Promise<void>((resolve) => {
          releaseFirstSync = resolve;
        });
      }
      return baseBackend.syncSession(session);
    },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={slowSyncBackend}
          initialState={{
            onboardingOpen: false,
            readingMode: 'platform',
            account: { connected: true, origin: 'http://127.0.0.1:41999' },
            pageContext: {
              url: pageUrl,
              title: 'Non-blocking Sync',
              contentHash: 'h-nb-1',
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      void latestCtx!.sendQuestion('First question', { scope: 'page', intent: 'summary' });
      await new Promise((r) => setTimeout(r, 25));
    });

    // While Turn 1 syncSession is still pending, activeAnswerTask must be cleared
    // and Turn 2 must start immediately without blocking.
    assert.equal(latestCtx!.activeAnswerTask, null);

    await act(async () => {
      await latestCtx!.sendQuestion('Follow-up explain', { scope: 'selection', intent: 'explain' });
      await new Promise((r) => setTimeout(r, 25));
    });

    assert.equal(startedInputs.length, 2);
    assert.equal(startedInputs[1].action, 'explain');
  } finally {
    releaseFirstSync();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 15));
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('active running translation job is not marked stale when contentHash changes mid-translation', async () => {
  await readerStore.clearAll();
  const pageUrl = 'https://example.com/active-dynamic';
  const activeJobId = 'job-active-dyn-1';
  await readerStore.saveJob({
    id: activeJobId,
    documentUrl: pageUrl,
    title: 'Active Dynamic Page',
    mode: 'stacked',
    targetLanguage: 'zh-CN',
    contentHash: 'hash-run-1',
    status: 'running',
    textDone: 1,
    textTotal: 2,
    imageDone: 0,
    imageTotal: 0,
    updatedAt: new Date().toISOString(),
  });

  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const runtimeListeners: Array<(msg: any) => void> = [];
  (globalThis as any).chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    runtime: {
      sendMessage: async () => ({ ok: true }),
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    tabs: { query: async () => [{ id: 44, url: pageUrl, active: true }] },
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await readerStore.setSetting('provider', {
      providerKind: 'custom',
      baseUrl: 'http://127.0.0.1:41999/v1',
      model: 'gpt-test',
      apiKey: 'sk-test',
    });
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 44,
          context: {
            url: pageUrl,
            title: 'Active Dynamic Page',
            text: 'First block',
            blocks: [{ id: 'b0', text: 'First block', kind: 'paragraph' }],
            images: [],
            contentHash: 'hash-run-1',
            full: true,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 25));
    });

    assert.equal(latestCtx!.translationProgress?.status, 'queued');

    await act(async () => {
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:page-context',
          tabId: 44,
          context: {
            url: pageUrl,
            title: 'Active Dynamic Page',
            text: 'First block\n\nSecond dynamic block',
            blocks: [
              { id: 'b0', text: 'First block', kind: 'paragraph' },
              { id: 'b1', text: 'Second dynamic block', kind: 'paragraph' },
            ],
            images: [],
            contentHash: 'hash-run-2',
            full: false,
          },
        });
      }
      await new Promise((r) => setTimeout(r, 35));
    });

    const jobAfterUpdate = await readerStore.getJob(activeJobId);
    assert.notEqual(jobAfterUpdate?.status, 'stale', 'actively running job must not be poisoned as stale mid-translation');
    assert.equal(latestCtx!.sessionStale, false, 'sessionStale banner must not flash mid-translation');
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('cold-start panel drains pending selection action and runtime queue even when chrome.tabs.query is unavailable', async () => {
  await readerStore.clearAll();
  const pageUrl = 'https://example.com/no-tabs-query';
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const runtimeListeners: Array<(msg: any) => void> = [];
  const startedInputs: any[] = [];
  let pendingSelectionStore: any = {
    type: 'deep-research:selection-action',
    action: 'explain',
    tabId: 91,
    actionId: 'cold-no-query-1',
    createdAt: Date.now(),
    context: {
      url: pageUrl,
      title: 'No Query Page',
      selection: { quote: 'Cold quote without tabs.query' },
    },
  };

  (globalThis as any).chrome = {
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async () => ({ readerPendingSelectionAction: pendingSelectionStore }),
        remove: async (key: string) => {
          if (key === 'readerPendingSelectionAction') pendingSelectionStore = null;
        },
        set: async () => {},
      },
    },
    runtime: {
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:answer-start') {
          startedInputs.push(msg.input);
          return { ok: false, error: 'captured' };
        }
        return { ok: true };
      },
      onMessage: {
        addListener(fn: (msg: any) => void) {
          runtimeListeners.push(fn);
        },
        removeListener() {},
      },
    },
    // Intentionally omit chrome.tabs.query
  };

  let latestCtx: ReturnType<typeof useReader> | null = null;
  function Probe() {
    latestCtx = useReader();
    return null;
  }

  const container = dom.document.getElementById('root')!;
  const root = createRoot(container);
  try {
    await readerStore.setSetting('provider', {
      providerKind: 'custom',
      baseUrl: 'http://127.0.0.1:41999/v1',
      model: 'gpt-test',
      apiKey: 'sk-test',
    });
    await act(async () => {
      root.render(
        <ReaderProvider>
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      // Queue a runtime selection action BEFORE hydration completes
      for (const fn of runtimeListeners) {
        fn({
          type: 'deep-research:selection-action',
          action: 'explain',
          actionId: 'queued-no-query-2',
          context: {
            url: pageUrl,
            title: 'No Query Page',
            selection: { quote: 'Queued cold quote' },
          },
        });
      }
      await new Promise((r) => setTimeout(r, 40));
    });

    assert.equal(pendingSelectionStore, null, 'readerPendingSelectionAction must be drained even without chrome.tabs.query');
    assert.equal(startedInputs.length >= 1, true, 'drained cold selection action must run');
    assert.equal(latestCtx!.selectionContext?.selection.quote, 'Queued cold quote');
  } finally {
    await act(async () => {
      root.unmount();
    });
    await readerStore.clearAll();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('local translation fallback updates image progress, aborts on cancel, and persists failed status on error', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const prevFetch = globalThis.fetch;
  const providerConfig = {
    providerKind: 'custom',
    baseUrl: 'http://127.0.0.1:41999/v1',
    model: 'm-fb-unit',
    apiKey: 'k-test',
  };
  await readerStore.setSetting('provider', providerConfig);

  (globalThis as any).chrome = {
    storage: { local: { get: async () => ({}), set: async () => {} } },
    runtime: { sendMessage: async () => ({ ok: true }) },
  };

  const { runLocalTranslationFallback } = await import('./state/local-translation-fallback.ts');
  const docUrl = 'https://example.com/fb-unit';
  const bounded: any = {
    url: docUrl,
    title: 'Fallback Unit',
    contentHash: 'h-fb-u',
    full: true,
    blocks: [{ id: 'b0', text: 'One block.', kind: 'paragraph' }],
    images: [{ id: 'img-1', src: 'https://example.com/a.png', alt: 'Diagram' }],
    imageTruncated: false,
    imageCandidateCount: 1,
  };

  const progressUpdates: any[] = [];
  const toasts: any[] = [];
  const abortController = new AbortController();

  // Case A: error path persists status: 'failed'
  globalThis.fetch = (async () =>
    Response.json({ error: { message: 'unauthorized' } }, { status: 401 })) as any;

  await runLocalTranslationFallback({
    jobId: 'job-fb-fail',
    tabId: 10,
    mode: 'stacked',
    bounded,
    resolvedLang: 'zh-CN',
    isPlatform: false,
    platformOrigin: 'https://example.com',
    signal: abortController.signal,
    isCurrent: () => !abortController.signal.aborted,
    sendToPage: async () => ({ ok: true }),
    onProgress: (p: any) => progressUpdates.push(p),
    onToast: (msg: string, tone?: string) => toasts.push({ msg, tone }),
  });

  const failedJob = await readerStore.getJob('job-fb-fail');
  assert.equal(failedJob?.status, 'failed');
  assert.equal(progressUpdates.at(-1)?.status, 'failed');

  // Case B: user abort exits cleanly without marking status: 'failed'
  const abort2 = new AbortController();
  let releaseHang: (() => void) | undefined;
  globalThis.fetch = (async () => {
    await new Promise<void>((resolve) => { releaseHang = resolve; });
    return Response.json({ choices: [{ message: { content: '译文' } }] });
  }) as any;

  const progress2: any[] = [];
  const toasts2: any[] = [];
  const p = runLocalTranslationFallback({
    jobId: 'job-fb-abort',
    tabId: 10,
    mode: 'stacked',
    bounded: { ...bounded, images: [] },
    resolvedLang: 'zh-CN',
    isPlatform: false,
    platformOrigin: 'https://example.com',
    signal: abort2.signal,
    isCurrent: () => true,
    sendToPage: async () => ({ ok: true }),
    onProgress: (prog: any) => progress2.push(prog),
    onToast: (msg: string, tone?: string) => toasts2.push({ msg, tone }),
  });
  await new Promise((r) => setTimeout(r, 20));
  abort2.abort();
  if (releaseHang) releaseHang();
  await p;
  assert.equal(toasts2.some((tItem) => tItem.tone === 'error'), false);

  globalThis.fetch = prevFetch;
  await readerStore.clearAll();
  (globalThis as any).chrome = prevChrome;
});

test('deleteKnowledge and undoDeleteKnowledge synchronize page annotations and hydratePageSession re-applies highlighted notes', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: any[] = [];
  const sentToPage: any[] = [];
  (globalThis as any).chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: any) => listeners.push(fn),
        removeListener: (fn: any) => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:to-page') sentToPage.push(msg.payload);
        return { ok: true };
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  let ctxRef: any = null;
  function Probe() {
    ctxRef = useReader();
    return null;
  }
  const backend = createLocalBackend({ flavor: 'standalone', store: readerStore });
  const root = createRoot(dom.document.getElementById('root')!);
  try {
    const saved = await backend.saveKnowledge({
      id: 'hl-note-1',
      url: 'https://annots.test/article',
      title: 'Note',
      quote: 'Bounded queues keep browser work responsive.',
      note: 'Highlight note',
      highlight: true,
      documentVersion: 'v1',
      anchor: { quote: 'Bounded queues keep browser work responsive.', prefix: '', suffix: '', contentHash: 'v1' },
    });
    await act(async () => {
      root.render(
        <ReaderProvider
          backend={backend}
          initialState={{
            activeTab: 'library',
            onboardingOpen: false,
            notes: [saved],
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:page-context',
          tabId: 1,
          context: { url: 'https://annots.test/article', title: 'Article', body: 'Body', contentHash: 'v1' },
        }),
      );
      await new Promise((r) => setTimeout(r, 25));
    });
    const initialApply = sentToPage.find((m) => m.type === 'deep-research:apply-annotations');
    assert.ok(initialApply, 'hydratePageSession must re-apply highlighted notes for matching page');
    assert.equal(initialApply.annotations[0].id, 'hl-note-1');

    sentToPage.length = 0;
    await act(async () => {
      await ctxRef.deleteKnowledge(saved);
    });
    assert.ok(
      sentToPage.some((m) => m.type === 'deep-research:clear-annotations'),
      'deleteKnowledge removing last highlighted note on page must clear page highlights',
    );

    sentToPage.length = 0;
    await act(async () => {
      await ctxRef.undoDeleteKnowledge();
    });
    const reapplied = sentToPage.find((m) => m.type === 'deep-research:apply-annotations');
    assert.ok(reapplied, 'undoDeleteKnowledge must re-apply restored highlight on page');
    assert.equal(reapplied.annotations[0].anchor.quote, 'Bounded queues keep browser work responsive.');
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('completed translation job receiving dynamic contentHash change on active translation is not marked stale', async () => {
  await readerStore.clearAll();
  const prevChrome = (globalThis as any).chrome;
  const { dom, cleanup } = setupDom();
  const listeners: any[] = [];
  const sentMessages: any[] = [];
  (globalThis as any).chrome = {
    runtime: {
      onMessage: {
        addListener: (fn: any) => listeners.push(fn),
        removeListener: (fn: any) => {
          const idx = listeners.indexOf(fn);
          if (idx >= 0) listeners.splice(idx, 1);
        },
      },
      sendMessage: async (msg: any) => {
        sentMessages.push(msg);
        return { ok: true };
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  await readerStore.saveJob({
    id: 'job-dyn-done',
    documentUrl: 'https://example.com/dyn',
    contentHash: 'h1',
    targetLanguage: 'zh-CN',
    status: 'completed',
    textDone: 1,
    textTotal: 1,
    imageDone: 0,
    imageTotal: 0,
  });

  let ctxRef: any = null;
  function Probe() {
    ctxRef = useReader();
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
            activeTab: 'study',
            onboardingOpen: false,
            provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'k' },
            translationMode: 'stacked',
            translationProgress: {
              jobId: 'job-dyn-done',
              status: 'completed',
              textDone: 1,
              textTotal: 1,
              imageDone: 0,
              imageTotal: 0,
            },
            pageContext: {
              url: 'https://example.com/dyn',
              title: 'Dyn',
              contentHash: 'h1',
              full: true,
              blocks: [{ id: 'b1', text: 'First paragraph', kind: 'p' }],
            },
          }}
        >
          <Probe />
        </ReaderProvider>,
      );
    });

    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:page-context',
          tabId: 1,
          context: {
            url: 'https://example.com/dyn',
            title: 'Dyn',
            contentHash: 'h2',
            full: true,
            blocks: [
              { id: 'b1', text: 'First paragraph', kind: 'p' },
              { id: 'b2', text: 'Appended paragraph', kind: 'p' },
            ],
          },
        }),
      );
      const waitStart = Date.now();
      while (
        !sentMessages.some((m) => m?.type === 'deep-research:translation-start' && m?.jobId === 'job-dyn-done') &&
        Date.now() - waitStart < 1000
      ) {
        await new Promise((r) => setTimeout(r, 5));
      }
    });

    const jobAfter = await readerStore.getJob('job-dyn-done');
    assert.notEqual(jobAfter?.status, 'stale', 'completed active job must not be marked stale on dynamic content append');
    assert.equal(ctxRef?.sessionStale, false, 'dynamic content append on active translation must not flash sessionStale');
    assert.ok(sentMessages.some((m) => m?.type === 'deep-research:translation-start' && m?.jobId === 'job-dyn-done'));
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    if (prevChrome === undefined) delete (globalThis as any).chrome;
    else (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});
