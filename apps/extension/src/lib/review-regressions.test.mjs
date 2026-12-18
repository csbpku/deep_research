import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { readerStore } from './reader-store.js';
import { createBackgroundHarness, waitFor } from '../../test-helpers/background-runtime.mjs';
import { estimateTranslation } from './cost-estimate.js';
import { createUsageRecorder } from './usage-persistence.js';
import { parseLibraryAnswer } from './library-answer.js';
import { normalizeReasoningMode, providerReasoningCapability } from './model-policy.js';
import { loadTsModules } from '../../test-helpers/ts-module-loader.mjs';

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
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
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
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    },
  };
}

function setControlValue(dom, el, value) {
  el.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
  const proto = dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  if (setter) setter.call(el, value);
  else el.value = value;
  el.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('keyup', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
}

test('resuming an older history row uses the latest persisted turns, including across article versions', async () => {
  await readerStore.clearAll();
  const prevChrome = globalThis.chrome;
  const turn = (n) => [{ role: 'user', content: `Q${n}` }, { role: 'assistant', content: `A${n}` }];
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  const backend = createLocalBackend({ flavor: 'standalone', store: readerStore });

  try {
    for (const currentVersion of ['v1', 'v2']) {
      const listeners = [];
      const sentToPage = [];
      const url = `https://resume-history.test/${currentVersion}`;
      const pending = await readerStore.saveSession({ id: `legacy-${currentVersion}`, url, version: 'v1', answer: 'A1', discussion: turn(1) });
      await readerStore.saveSession({ ...pending, answer: 'A2', discussion: [...turn(1), ...turn(2)] });
      globalThis.chrome = {
        runtime: {
          onMessage: {
            addListener: (fn) => listeners.push(fn),
            removeListener: (fn) => {
              const idx = listeners.indexOf(fn);
              if (idx >= 0) listeners.splice(idx, 1);
            },
          },
          sendMessage: async (msg) => {
            if (msg?.type === 'deep-research:to-page') sentToPage.push(msg.payload);
            return { ok: true };
          },
        },
        storage: {
          local: { get: async () => ({}), set: async () => {} },
          session: {
            get: async () => ({
              readerPendingSession: { ...pending, resumedFromHistory: true, pendingEvidenceAnchor: { quote: 'chosen quote' } },
            }),
            remove: async () => {},
          },
          onChanged: { addListener() {}, removeListener() {} },
        },
      };

      let ctxRef = null;
      function Probe() {
        ctxRef = useReader();
        return null;
      }
      const root = createRoot(dom.document.getElementById('root'));
      await act(async () => {
        root.render(
          React.createElement(
            ReaderProvider,
            {
              flavor: 'standalone',
              backend,
              initialState: {
                activeTab: 'study',
                onboardingCompleted: true,
              },
            },
            React.createElement(Probe),
          ),
        );
      });
      await act(async () => {
        listeners.forEach((fn) =>
          fn({
            type: 'deep-research:page-context',
            tabId: 1,
            context: { url, title: 'Article', body: 'Body', contentHash: currentVersion },
          }),
        );
      });
      await waitFor(() => ctxRef?.turns?.length === 4);
      // Explicitly call resumeSession with an older snapshot + pendingEvidenceAnchor on same page
      await act(async () => {
        await ctxRef.resumeSession({
          id: pending.id,
          url,
          title: 'Article',
          version: 'v1',
          turns: [{ id: 'old-u1', role: 'user', content: 'Q1' }, { id: 'old-a1', role: 'assistant', content: 'A1' }],
          pendingEvidenceAnchor: { quote: 'chosen quote' },
        });
      });
      assert.equal(ctxRef.turns.length, 4, 'resuming older row must retain latest 4 persisted turns');
      assert.deepEqual(ctxRef.turns.filter((m) => m.role === 'user').map((m) => m.content), ['Q1', 'Q2']);
      const restoreMsg = sentToPage.find((m) => m.type === 'deep-research:restore-progress');
      assert.equal(restoreMsg?.anchor?.quote, 'chosen quote', 'resuming with pendingEvidenceAnchor forwards anchor to page');
      await readerStore.saveSession({
        url,
        version: currentVersion,
        answer: 'A3',
        discussion: [...ctxRef.turns.map((t) => ({ role: t.role, content: t.content })), ...turn(3)],
      });
      const latest = await readerStore.getSession(url, currentVersion);
      assert.deepEqual(latest.discussion.filter((m) => m.role === 'user').map((m) => m.content), ['Q1', 'Q2', 'Q3']);
      await act(async () => root.unmount());
    }
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('fatal authentication and quota failures stop the worker and display the failure instead of success', async () => {
  const originalFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider }, { TranslationPopover }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/TranslationPopover.tsx',
    'src/backend/local-backend.ts',
  ]);
  try {
    for (const status of [401, 429]) {
      await readerStore.clearAll();
      await readerStore.setSetting('provider', { baseUrl: `https://mock-${status}.test/v1`, model: 'generic', apiKey: 'mock-key' });
      let requests = 0;
      globalThis.fetch = async () => {
        requests += 1;
        return Response.json({ error: { message: 'rejected' } }, { status, headers: { 'retry-after': '0' } });
      };
      const worker = createBackgroundHarness({ Error });
      const id = `fatal-review-${status}`;
      await worker.dispatch({
        type: 'deep-research:translation-start',
        jobId: id,
        tabId: 1,
        context: { url: `https://fatal.test/${status}`, contentHash: 'v1', full: true, blocks: [{ id: 'p1', text: 'A paragraph to translate.' }], images: [] },
      });
      const message = await waitFor(() => worker.emitted.find((event) => event.type === 'deep-research:translation-complete' && event.jobId === id));
      assert.equal(message.job.status, 'failed');
      assert.equal(requests, status === 401 ? 1 : 3);

      const listeners = [];
      globalThis.chrome = {
        runtime: {
          onMessage: {
            addListener: (fn) => listeners.push(fn),
            removeListener: (fn) => {
              const idx = listeners.indexOf(fn);
              if (idx >= 0) listeners.splice(idx, 1);
            },
          },
          sendMessage: async () => ({ ok: true }),
        },
        storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
      };

      const root = createRoot(dom.document.getElementById('root'));
      await act(async () => {
        root.render(
          React.createElement(
            ReaderProvider,
            {
              flavor: 'standalone',
              backend: createLocalBackend(readerStore),
              initialState: {
                activeTab: 'study',
                onboardingCompleted: true,
                translationMode: 'stacked',
                translationProgress: { jobId: id, status: 'running', textDone: 0, textTotal: 1, imageDone: 0, imageTotal: 0 },
              },
            },
            React.createElement(TranslationPopover, { open: true, onClose: () => {} }),
          ),
        );
      });
      await act(async () => {
        listeners.forEach((fn) => fn(message));
      });
      const panelText = dom.document.querySelector('[data-testid="translation-progress-panel"]')?.textContent || '';
      assert.match(panelText, /翻译失败|Translation failed/u);
      assert.match(panelText, status === 401 ? /认证失败/u : /限流|额度/u);
      assert.doesNotMatch(panelText, /翻译完成/u);
      await act(async () => root.unmount());
    }
  } finally {
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('saving pricing settings does not overwrite the independently saved composer effort', async () => {
  await readerStore.clearAll();
  await readerStore.setSetting('answerReasoningMode', 'high');
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  let ctxRef = null;
  function Probe() {
    ctxRef = useReader();
    return null;
  }
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          { flavor: 'standalone', backend: createLocalBackend(readerStore), initialState: { activeTab: 'settings', onboardingCompleted: true, reasoningMode: 'high' } },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      await ctxRef.saveUsageConfig({ translationModel: '', inputPerMillion: 0, outputPerMillion: 0 });
    });
    assert.equal(await readerStore.getSetting('answerReasoningMode'), 'high');
  } finally {
    await act(async () => root.unmount());
    await readerStore.clearAll();
    cleanup();
  }
});

test('composer effort updates immediately, saves changes in order, disables unsupported controls, and rolls back on failure', async () => {
  await readerStore.clearAll();
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider, useReader }, { Composer }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/Composer.tsx',
    'src/backend/local-backend.ts',
  ]);
  const origSetSetting = readerStore.setSetting.bind(readerStore);
  const origGetSetting = readerStore.getSetting.bind(readerStore);
  let releaseFirst;
  const waitingFirst = new Promise((resolve) => { releaseFirst = resolve; });
  const savedOrder = [];
  let ctxRef = null;
  function Probe() {
    ctxRef = useReader();
    return null;
  }
  const root = createRoot(dom.document.getElementById('root'));
  try {
    readerStore.setSetting = async (key, val) => {
      if (key === 'answerReasoningMode') {
        savedOrder.push(val);
        if (savedOrder.length === 1) await waitingFirst;
      }
      return origSetSetting(key, val);
    };
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'standalone',
            backend: createLocalBackend(readerStore),
            initialState: {
              activeTab: 'study',
              onboardingCompleted: true,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'grok-4.7', apiKey: 'k' },
              reasoningMode: 'auto',
            },
          },
          React.createElement(Probe),
          React.createElement(Composer),
        ),
      );
    });
    let firstPromise;
    let secondPromise;
    await act(async () => {
      firstPromise = ctxRef.setReasoningMode('high');
    });
    assert.equal(ctxRef.reasoningMode, 'high');
    await act(async () => {
      secondPromise = ctxRef.setReasoningMode('low');
    });
    assert.equal(ctxRef.reasoningMode, 'low');
    await act(async () => {
      releaseFirst();
      await Promise.all([firstPromise, secondPromise]);
    });
    assert.deepEqual(savedOrder, ['high', 'low'], 'concurrent reasoning mode writes must serialize in order');
    assert.equal(await origGetSetting('answerReasoningMode'), 'low');
    assert.equal(normalizeReasoningMode('invalid-mode'), 'auto');
    assert.equal(providerReasoningCapability({ model: 'unknown-model' }), null);

    // Unsupported model disables composer-reasoning-select in the popover
    await act(async () => {
      await ctxRef.setProviderModel('unknown-model');
    });
    const modelMenuBtn = dom.document.querySelector('[data-testid="composer-model-btn"]');
    await act(async () => {
      modelMenuBtn.click();
    });
    const reasoningSelect = dom.document.querySelector('[data-testid="composer-reasoning-select"]');
    assert.equal(reasoningSelect.disabled, true, 'unsupported model must disable reasoning selector');

    // Storage failure rolls back UI state to stored value and surfaces an error notice
    readerStore.setSetting = async (key) => {
      if (key === 'answerReasoningMode') throw new Error('storage failed');
      return origSetSetting(key, undefined);
    };
    readerStore.getSetting = async (key) => (key === 'answerReasoningMode' ? 'medium' : origGetSetting(key));
    await act(async () => {
      await ctxRef.setReasoningMode('high');
    });
    assert.equal(ctxRef.reasoningMode, 'medium', 'failed reasoning save must roll back to stored value');
    assert.equal(ctxRef.toast?.tone, 'error');
  } finally {
    readerStore.setSetting = origSetSetting;
    readerStore.getSetting = origGetSetting;
    await act(async () => root.unmount());
    await readerStore.clearAll();
    cleanup();
  }
});

test('the real panel handoff and worker pipeline make exactly one model request without duplicate panel execution', async () => {
  const originalFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const requests = [];
  let workerCalls = 0;
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  try {
    await readerStore.clearAll();
    await readerStore.setSetting('provider', { baseUrl: 'http://127.0.0.1:1234/v1', model: 'chat-model', apiKey: '' });
    await readerStore.setSetting('translationModel', 'translation-model');
    await readerStore.setSetting('glossary', 'Backpressure => 背压');
    globalThis.fetch = async (_url, options) => {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: '背压保护队列。' }, finish_reason: 'stop' }] }), {
        headers: { 'content-type': 'application/json' },
      });
    };
    const listeners = [];
    const worker = createBackgroundHarness();
    globalThis.chrome = {
      runtime: {
        onMessage: {
          addListener: (fn) => listeners.push(fn),
          removeListener: (fn) => {
            const idx = listeners.indexOf(fn);
            if (idx >= 0) listeners.splice(idx, 1);
          },
        },
        sendMessage: async (msg) => {
          if (msg.type === 'deep-research:translation-start') {
            workerCalls += 1;
            return worker.dispatch(msg);
          }
          if (msg.type === 'deep-research:to-page') {
            return { ok: true };
          }
          return { ok: true };
        },
      },
      storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
    };

    let ctxRef = null;
    function Probe() {
      ctxRef = useReader();
      return null;
    }
    const root = createRoot(dom.document.getElementById('root'));
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'standalone',
            backend: createLocalBackend(readerStore),
            initialState: {
              activeTab: 'study',
              onboardingCompleted: true,
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:page-context',
          tabId: 1,
          context: {
            url: 'https://article.invalid/',
            title: 'Backpressure',
            body: 'Backpressure protects queues.',
            contentHash: 'fixture',
            full: true,
            blocks: [{ id: 'p1', text: 'Backpressure protects queues.', kind: 'paragraph' }],
            images: [],
          },
        }),
      );
    });
    await act(async () => {
      await ctxRef.setTranslationMode('stacked');
    });
    await waitFor(async () => requests.length === 1 && Boolean(worker.emitted.find((e) => e.type === 'deep-research:translation-complete')));
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(workerCalls, 1);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].model, 'translation-model');
    assert.match(requests[0].messages[0].content, /Backpressure/u);
    await act(async () => root.unmount());
  } finally {
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('platform library questions never send saved evidence through an old BYOK provider', async () => {
  const originalFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  const hitUrls = [];
  globalThis.fetch = async (url) => {
    hitUrls.push(String(url));
    return new Response(
      'event: done\ndata: {"reading":{"answer":"Platform answer.","citations":[]}}\n\n',
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  };
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({ readerToken: 'bound-token', readerTokenOrigin: 'https://platform.test' }), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  let ctxRef = null;
  function Probe() {
    ctxRef = useReader();
    return null;
  }
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'full',
            backend: createLocalBackend(readerStore),
            initialState: {
              activeTab: 'library',
              onboardingCompleted: true,
              readingMode: 'platform',
              account: { connected: true, origin: 'https://platform.test', user: { name: 'Tester' } },
              provider: { providerKind: 'openai', model: 'stale-byok', baseUrl: 'https://stale-provider.invalid', apiKey: 'stale-key' },
              notes: [{
                id: 'n1', kind: 'insight', url: 'https://source.test', title: 'Backpressure note',
                quote: 'Saved private quote about backpressure', note: 'My note', tags: ['backpressure'],
                createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', synced: true,
              }],
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    let result;
    await act(async () => {
      result = await ctxRef.askLibrary('Explain backpressure');
    });
    assert.equal(result.mode, 'platform');
    assert.equal(hitUrls.some((u) => u.includes('stale-provider.invalid')), false);
    assert.equal(hitUrls.some((u) => u.startsWith('https://platform.test')), true);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('first-run onboarding keeps standalone demo entry without platform primary CTA and ChatStream hides empty card on ordinary articles', async () => {
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider }, { OnboardingView }, { ChatStream }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/OnboardingView.tsx',
    'src/sidepanel/components/ChatStream.tsx',
    'src/backend/local-backend.ts',
  ]);
  const backend = createLocalBackend({ flavor: 'standalone', store: readerStore });
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          { flavor: 'standalone', backend, initialState: { flavor: 'standalone', onboardingOpen: true } },
          React.createElement(OnboardingView),
        ),
      );
    });
    assert.ok(dom.document.querySelector('[data-testid="onboarding-demo-btn"]'));
    assert.equal(dom.document.querySelector('[data-testid="onboarding-connector-link"]'), null);
    await act(async () => root.unmount());

    const root2 = createRoot(dom.document.getElementById('root'));
    await act(async () => {
      root2.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'standalone',
            backend,
            initialState: {
              flavor: 'standalone',
              activeTab: 'study',
              onboardingOpen: false,
              pageContext: { url: 'https://article.invalid/', title: 'Ordinary Article', body: 'Content' },
            },
          },
          React.createElement(ChatStream),
        ),
      );
    });
    assert.equal(dom.document.querySelector('[data-testid="activation-prompt"]'), null);
    await act(async () => root2.unmount());
  } finally {
    cleanup();
  }
});

test('panel usage events share the worker recorder without direct local storage writes', async () => {
  const originalFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  let stored;
  const storage = {
    get: async () => structuredClone(stored || {}),
    set: async (patch) => { stored = structuredClone(patch); },
  };
  const recorder = createUsageRecorder(storage);
  let recorderMessages = 0;

  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  globalThis.fetch = async () =>
    Response.json({ choices: [{ message: { content: 'Backpressure answer [1].' } }] });
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (message) => {
        if (message?.type === 'deep-research:record-usage') {
          recorderMessages += 1;
          return { ok: true, usage: await recorder(message.event) };
        }
        return { ok: true };
      },
    },
    storage: {
      local: {
        get: async () => ({}),
        set: async (patch) => {
          if ('readerUsage' in patch) throw new Error('panel must use worker for usage writes');
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  let ctxRef = null;
  function Probe() {
    ctxRef = useReader();
    return null;
  }
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'standalone',
            backend: createLocalBackend(readerStore),
            initialState: {
              activeTab: 'library',
              onboardingCompleted: true,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k' },
              notes: [{
                id: 'n1', kind: 'insight', url: 'https://source.test', title: 'Backpressure',
                quote: 'Bounded queues apply backpressure', note: 'My note', tags: [],
                createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', synced: false,
              }],
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      await ctxRef.askLibrary('Explain backpressure');
    });
    assert.equal(recorderMessages, 1);
    assert.equal(stored.readerUsage.totals.answer.requests, 1);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('a sparse library citation keeps the same number in the answer and rendered source', async () => {
  const { dom, cleanup } = setupDom();
  const [{ ReaderProvider }, { LibraryView }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/LibraryView.tsx',
    'src/backend/local-backend.ts',
  ]);
  const originalFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  const notes = [1, 2, 3].map((index) => ({
    id: `e${index}`,
    kind: 'insight',
    url: `https://source-${index}.invalid/`,
    title: `Source ${index}`,
    quote: `Backpressure evidence ${index}`,
    note: '',
    tags: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: `2026-01-0${4 - index}T00:00:00.000Z`,
    synced: false,
  }));
  const parsed = parseLibraryAnswer('{"answer":"Supported by [3].","citations":[3]}', notes);
  assert.equal(parsed.citations[0].number, 3);

  globalThis.fetch = async () =>
    Response.json({ choices: [{ message: { content: '{"answer":"Supported by [3].","citations":[3]}' } }] });
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          {
            flavor: 'standalone',
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: {
              activeTab: 'library',
              onboardingOpen: false,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'm', apiKey: 'k' },
              notes,
            },
          },
          React.createElement(LibraryView),
        ),
      );
    });
    const input = dom.document.querySelector('[data-testid="library-ask-input"]');
    await act(async () => {
      setControlValue(dom, input, 'backpressure');
    });
    await act(async () => {
      dom.document.querySelector('[data-testid="library-ask-btn"]').click();
    });
    const citations = dom.document.querySelectorAll('[data-testid="library-ask-citations"] button');
    assert.equal(citations.length, 1);
    assert.match(citations[0].textContent, /\[3\]/);
    assert.match(citations[0].textContent, /Source 3/);
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('opening another panel cannot overwrite a usage event committed while settings load', async () => {
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  let stored;
  let unblock;
  let started;
  const waiting = new Promise((resolve) => { unblock = resolve; });
  const settingsStarted = new Promise((resolve) => { started = resolve; });
  const storage = {
    get: async () => structuredClone(stored || {}),
    set: async (value) => { stored = structuredClone(value); },
  };
  const record = createUsageRecorder(storage);
  await record({ kind: 'translation', requests: 1 });

  const [{ ReaderProvider }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: {
      local: {
        get: async (keys) => {
          if (Array.isArray(keys) && keys.includes('readerUsage')) {
            started();
            await waiting;
          }
          return storage.get(keys);
        },
        set: (patch) => {
          if ('readerUsage' in patch) throw new Error('initialization must not write readerUsage');
          return Promise.resolve();
        },
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(
          ReaderProvider,
          { flavor: 'standalone', backend: createLocalBackend(readerStore) },
          null,
        ),
      );
    });
    await settingsStarted;
    await record({ kind: 'answer', requests: 1 });
    await act(async () => {
      unblock();
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    assert.equal(stored.readerUsage.totals.translation.requests, 1);
    assert.equal(stored.readerUsage.totals.answer.requests, 1);
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('the translation worker records usage only after the translation finishes', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await readerStore.clearAll();
    await readerStore.setSetting('provider', { baseUrl: 'http://127.0.0.1:1234/v1', model: 'chat-model', apiKey: '' });
    let release;
    let fetchStarted;
    const gate = new Promise((resolve) => { release = resolve; });
    const started = new Promise((resolve) => { fetchStarted = resolve; });
    let usageWrites = 0;
    const worker = createBackgroundHarness({
      createUsageRecorder: () => async () => { usageWrites += 1; },
    });
    globalThis.fetch = async () => {
      fetchStarted();
      await gate;
      return Response.json({ choices: [{ message: { content: '队列受到保护。' } }] });
    };
    const context = {
      url: 'https://article.invalid/',
      title: 'Backpressure',
      body: 'Backpressure protects queues.',
      contentHash: 'fixture',
      full: true,
      blocks: [{ id: 'p1', text: 'Backpressure protects queues.', kind: 'paragraph' }],
      images: [],
    };
    await worker.dispatch({ type: 'deep-research:translation-start', jobId: 'usage-timing', tabId: 1, context });
    await started;
    assert.equal(usageWrites, 0);
    release();
    await waitFor(() => worker.emitted.find((e) => e.type === 'deep-research:translation-complete' && e.jobId === 'usage-timing'));
    assert.equal(usageWrites, 1);
    assert.ok(estimateTranslation(context).requests >= 1);
  } finally {
    globalThis.fetch = originalFetch;
    await readerStore.clearAll();
  }
});
