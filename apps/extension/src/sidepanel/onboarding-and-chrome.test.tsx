import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';

import { t } from '../../i18n.js';
import { ReaderProvider, useReader } from './state/ReaderContext.tsx';
import { TopChrome } from './components/TopChrome.tsx';
import { TranslationPopover } from './components/TranslationPopover.tsx';
import { OnboardingView } from './components/OnboardingView.tsx';
import { App } from './App.tsx';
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
