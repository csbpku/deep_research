import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import nodeVm from 'node:vm';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { parseHTML } from 'linkedom';
import { applyTextTranslations, mergeTranslationFailures, responseLanguageInstruction, translationBatches, translateBlocks } from './reader-core.js';
import { answerTaskPresentation } from './answer-task.js';
import { readerStore } from './reader-store.js';
import { createBackgroundHarness, waitFor } from '../../test-helpers/background-runtime.mjs';
import { loadTsModules } from '../../test-helpers/ts-module-loader.mjs';

const t = (message, ...values) => message.replace(/\{(\d+)\}/gu, (_, index) => String(values[index] ?? ''));
const vm = {
  ...nodeVm,
  createContext: (sandbox) => nodeVm.createContext(Object.assign(sandbox, {
    t,
    responseLanguageInstruction,
    currentTranslationLanguage: sandbox.currentTranslationLanguage || sandbox.currentReadingLanguage || (() => 'zh-CN'),
    updateTranslationLanguageUi: () => {},
    platformDemoUnsupported: sandbox.platformDemoUnsupported || (() => false),
    renderGuide: sandbox.renderGuide || (() => {}),
    saveGuideState: sandbox.saveGuideState || (async () => {}),
    translationModel: sandbox.translationModel || '',
  })),
  runInNewContext: (source, sandbox, options) => nodeVm.runInNewContext(source, Object.assign(sandbox, {
    t,
    responseLanguageInstruction,
    currentTranslationLanguage: sandbox.currentTranslationLanguage || sandbox.currentReadingLanguage || (() => 'zh-CN'),
    updateTranslationLanguageUi: () => {},
    platformDemoUnsupported: sandbox.platformDemoUnsupported || (() => false),
    renderGuide: sandbox.renderGuide || (() => {}),
    saveGuideState: sandbox.saveGuideState || (async () => {}),
    translationModel: sandbox.translationModel || '',
  }), options),
};

function extract(source, start, end) {
  const begin = source.indexOf(start);
  const finish = source.indexOf(end, begin);
  assert.ok(begin >= 0 && finish > begin, `extract boundaries not found: ${start}`);
  return source.slice(begin, finish);
}

function setupDom(html = '<!doctype html><html><body><div id="root"></div></body></html>') {
  const dom = parseHTML(html);
  if (!('attachEvent' in dom.HTMLElement.prototype)) {
    Object.defineProperties(dom.HTMLElement.prototype, {
      attachEvent: { value: () => {}, configurable: true },
      detachEvent: { value: () => {}, configurable: true },
    });
  }
  class NoopMutationObserver {
    observe() {}
    disconnect() {}
  }
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Event: globalThis.Event,
    CustomEvent: globalThis.CustomEvent,
    KeyboardEvent: globalThis.KeyboardEvent,
    MutationObserver: globalThis.MutationObserver,
    location: globalThis.location,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  };
  Object.assign(dom.window, { innerWidth: 1024, innerHeight: 768, scrollX: 0, scrollY: 0 });
  if (!dom.Node.DOCUMENT_POSITION_FOLLOWING) {
    dom.Node.DOCUMENT_POSITION_FOLLOWING = 4;
  }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    NodeFilter: dom.NodeFilter || { SHOW_ELEMENT: 1, SHOW_TEXT: 4 },
    Event: dom.Event,
    CustomEvent: dom.CustomEvent,
    KeyboardEvent: dom.KeyboardEvent || dom.Event,
    MutationObserver: NoopMutationObserver,
    history: dom.window.history || { pushState() {}, replaceState() {} },
    location: new URL('https://article.test/post'),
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

test('unconfigured study workspace shows onboarding guidance until model setup completes', async () => {
  await readerStore.clearAll();
  const prevChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;
  const { dom, cleanup } = setupDom();
  globalThis.fetch = async () => Response.json({ data: [{ id: 'gpt-4o-mini' }] });
  globalThis.chrome = {
    permissions: { request: async () => true },
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider, useReader }, { App }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/App.tsx',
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
          { flavor: 'standalone', backend: createLocalBackend({ flavor: 'standalone', store: readerStore }), initialState: { flavor: 'standalone', onboardingOpen: true } },
          React.createElement(Probe),
          React.createElement(App),
        ),
      );
    });
    assert.ok(dom.document.querySelector('[data-testid="onboarding-view"]'));
    await act(async () => {
      await ctxRef.saveProviderConfig({ providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKey: 'test-key' });
    });
    assert.equal(ctxRef.modelReady, true);
    assert.equal(dom.document.querySelector('[data-testid="onboarding-view"]'), null);
    assert.ok(dom.document.querySelector('[data-testid="composer"]'));
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('selection action deduplicates repeated actionId and hydrates selection scope cleanly', async () => {
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const listeners = [];
  const removedSessionKeys = [];
  let answerStarts = 0;
  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
      sendMessage: async (msg) => {
        if (msg?.type === 'deep-research:answer-start') {
          answerStarts += 1;
          return { ok: true, id: msg.input?.id };
        }
        return { ok: true };
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      session: {
        get: async () => ({}),
        remove: async (key) => removedSessionKeys.push(key),
      },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };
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
          {
            flavor: 'standalone',
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: {
              flavor: 'standalone',
              onboardingOpen: false,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKey: 'k' },
              pageContext: { url: 'https://article.test', title: 'Article', body: 'Selected text in article.' },
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    const message = {
      type: 'deep-research:selection-action',
      actionId: 'selection-action-1',
      action: 'ask',
      context: { url: 'https://article.test', title: 'Article', body: 'Selected text in article.', selection: { quote: 'Selected text' } },
      quickResult: { action: 'explain', answer: 'Explained once.', evidence: [] },
    };
    await act(async () => {
      listeners.forEach((fn) => fn(message));
      listeners.forEach((fn) => fn(message));
    });
    assert.equal(ctxRef.turns.length, 2);
    assert.equal(answerStarts, 0);
    assert.ok(removedSessionKeys.includes('readerPendingSelectionAction'));
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('cross-paragraph selection retains the exact original slice for platform validation', async () => {
  const body = 'First paragraph.\n\nSecond paragraph.';
  const { dom, cleanup } = setupDom(`<!doctype html><html><body><article><p>First paragraph.</p><p>Second paragraph.</p></article></body></html>`);
  const prevGetSelection = dom.window.getSelection;
  dom.window.getSelection = () => ({ toString: () => body, rangeCount: 0 });
  globalThis.window.getSelection = dom.window.getSelection;
  try {
    const [extractor] = await loadTsModules(['src/content/extractor.ts']);
    const result = await extractor.extractSelectionContext();
    assert.ok(result);
    assert.equal(result.selection.quote, result.body.slice(result.selection.startOffset, result.selection.endOffset));
    assert.equal(result.selection.quote, body);
  } finally {
    dom.window.getSelection = prevGetSelection;
    cleanup();
  }
});

test('platform selection validation errors keep actionable context and request id', async () => {
  const { platformAnswerErrorMessage } = await import('./platform-answer.js');
  const message = platformAnswerErrorMessage({ code: 'VALIDATION_FAILED', message: '原文摘录与锚点位置不一致，请重新选择原文', requestId: 'request-anchor' }, 400);
  assert.match(message, /重新选择原文/);
  assert.match(message, /request-anchor/);
  assert.doesNotMatch(message, /平台 AI 暂时无法完成/);
  assert.match(platformAnswerErrorMessage({}, 401), /重新连接平台/);
  assert.match(platformAnswerErrorMessage({ message: 'invalid_api_key' }, 401), /模型服务鉴权失败/);
  assert.match(platformAnswerErrorMessage({ message: 'insufficient_balance' }, 400), /模型额度不足/);
});

test('a failed quick action surfaces an error without appending broken turns to model history', async () => {
  await readerStore.clearAll();
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (msg) => {
        if (msg?.type === 'deep-research:answer-start') {
          return { ok: false, error: 'Model failed' };
        }
        return { ok: true };
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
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
          {
            flavor: 'standalone',
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: {
              flavor: 'standalone',
              onboardingOpen: false,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-4o-mini', apiKey: 'k' },
              pageContext: { url: 'https://article.test/fail', title: 'Article', body: 'Body' },
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      await ctxRef.sendQuestion('解释当前选段');
    });
    assert.equal(ctxRef.turns.length, 0);
    assert.equal(ctxRef.toast?.tone, 'error');
    const saved = await readerStore.getSession('https://article.test/fail', null);
    assert.equal(saved, null);
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('selection actions open the native side panel without awaiting its promise', () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const opener = extract(background, "    if (['deep-research:image-action'", '    // Inactive articles still emit');
  let opened = 0;
  vm.runInNewContext(opener, {
    message: { payload: { type: 'deep-research:selection-action', action: 'explain' } },
    sender: { tab: { windowId: 7 } },
    chrome: { sidePanel: { open: ({ windowId }) => { assert.equal(windowId, 7); opened++; return new Promise(() => {}); } } },
  });
  assert.equal(opened, 1);
});

test('dock open feedback finishes on success, failure or timeout without replacing newer progress', async () => {
  const prevChrome = globalThis.chrome;
  const [overlayMod] = await loadTsModules(['src/content/overlay-ui.ts']);
  try {
    for (const outcome of ['success', 'failure', 'reject', 'throw', 'timeout', 'newer-task']) {
      const { dom, cleanup } = setupDom('<!doctype html><html><body><article><p>Text</p></article></body></html>');
      const timers = new Map();
      let nextId = 1;
      const origSetTimeout = dom.window.setTimeout;
      const origClearTimeout = dom.window.clearTimeout;
      dom.window.setTimeout = (cb, delay) => {
        const id = nextId++;
        timers.set(id, { cb, delay });
        return id;
      };
      dom.window.clearTimeout = (id) => {
        timers.delete(id);
      };

      let resolve;
      const pending = new Promise((done) => { resolve = done; });
      globalThis.chrome = {
        runtime: {
          sendMessage() {
            if (outcome === 'throw') throw new Error('extension unavailable');
            if (outcome === 'reject') return Promise.reject(new Error('worker unavailable'));
            return pending;
          },
        },
      };

      try {
        const overlay = overlayMod.createOverlayUI({});
        overlay.ensureReaderDock();
        const dockHost = dom.document.querySelector('[data-deep-research-dock]');
        const openBtn = dockHost.shadowRoot.querySelector('[data-action="open"]');
        openBtn.click();

        const statusHost = () => dom.document.querySelector('[data-deep-research-status]');
        const statusEl = () => statusHost()?.shadowRoot?.querySelector('.status');
        assert.ok(statusEl()?.classList.contains('visible'));
        if (outcome !== 'throw') {
          assert.equal(statusEl().classList.contains('error'), false);
        }

        if (outcome === 'timeout') {
          const timeoutEntry = [...timers.values()].find((t) => t.delay === 5000);
          assert.ok(timeoutEntry);
          timeoutEntry.cb();
        }
        if (outcome === 'newer-task') {
          overlay.setReaderStatus('Translation in progress', 'loading');
        }
        resolve({ ok: outcome === 'success' || outcome === 'newer-task' });
        await new Promise((done) => origSetTimeout(done, 0));

        if (outcome === 'newer-task') {
          assert.equal(statusEl().querySelector('.label').textContent, 'Translation in progress');
        } else if (outcome === 'success') {
          assert.equal(statusEl().classList.contains('ready'), true);
        } else {
          assert.equal(statusEl().classList.contains('error'), true);
        }
      } finally {
        dom.window.setTimeout = origSetTimeout;
        dom.window.clearTimeout = origClearTimeout;
        cleanup();
      }
    }
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('open-panel replies reflect Chrome completion and bound pending promises', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const handler = extract(background, "  if (message?.type === 'deep-research:open-panel')", "  if (message?.type === 'deep-research:activate-current-page')");
  for (const outcome of ['success', 'reject', 'throw', 'timeout']) {
    const replies = [];
    const timers = new Map();
    let resolve;
    const pending = new Promise((done) => { resolve = done; });
    const sandbox = {
      message: { type: 'deep-research:open-panel' },
      sender: { tab: { id: 12, windowId: 7 } },
      sendResponse: (result) => replies.push(result),
      activateTabForReading() {},
      setTimeout(callback, delay) { timers.set(delay, callback); return delay; },
      clearTimeout(id) { timers.delete(id); },
      chrome: {
        sidePanel: {
          open({ windowId }) {
            assert.equal(windowId, 7);
            if (outcome === 'throw') throw new Error('gesture expired');
            if (outcome === 'reject') return Promise.reject(new Error('gesture expired'));
            return pending;
          },
        },
      },
    };
    vm.createContext(sandbox);
    assert.equal(vm.runInNewContext(`(function () { ${handler} })()`, sandbox), true);
    if (outcome === 'timeout') timers.get(4000)();
    resolve();
    await new Promise((done) => setImmediate(done));
    assert.equal(timers.size, 0);
    assert.equal(replies.length, 1);
    assert.equal(replies[0].ok, outcome === 'success');
  }
});

test('platform output-limit failures retain their cause and either request-id spelling', () => {
  const source = readFileSync(new URL('./platform-answer.js', import.meta.url), 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(extract(source, 'export function platformAnswerErrorMessage(', '\n// end').replace('export ', ''), sandbox);
  for (const key of ['request_id', 'requestId']) {
    sandbox.payload = { code: 'AI_RESPONSE_TRUNCATED', [key]: 'request-123' };
    const result = vm.runInContext('platformAnswerErrorMessage(payload)', sandbox);
    assert.match(result, /输出上限/);
    assert.match(result, /request-123/);
    assert.doesNotMatch(result, /联系平台管理员/);
  }
});

test('answer recovery separates quick-action labels, typed drafts and legacy internal prompts', () => {
  const prompt = 'Internal summary instructions: use four Markdown sections and evidence cards.';
  const cases = [
    { status: 'failed', question: '总结本页', prompt, expected: '' },
    { status: 'interrupted', question: '总结本页', prompt, expected: '' },
    { status: 'failed', question: 'Why a queue?', prompt: 'Why a queue?', expected: 'Why a queue?' },
    { status: 'failed', userMessage: '总结本页', intent: 'summary', draft: '', expected: '' },
    { status: 'failed', userMessage: '总结本页', intent: 'ask', draft: 'My next question', expected: 'My next question' },
    { status: 'running', question: '总结本页', prompt, expected: '' },
  ];
  for (const item of cases) {
    const recovered = answerTaskPresentation(item);
    assert.equal(recovered.draft, item.expected);
    assert.equal(recovered.userMessage, item.question === 'Why a queue?' ? 'Why a queue?' : '总结本页');
  }
});

test('new background answer snapshots omit model instructions and retain only display labels and typed drafts', async () => {
  const source = readFileSync(new URL('./answer-worker.js', import.meta.url), 'utf8');
  for (const intent of ['summary', 'ask']) {
    const stored = [];
    let listener;
    const sandbox = {
      tasks: new Map(),
      AbortController,
      key: (id) => id,
      execute: () => {},
      chrome: {
        runtime: { id: 'test', getURL: () => 'chrome-extension://test/', onMessage: { addListener: (fn) => { listener = fn; } } },
        storage: { session: { set: async (value) => stored.push(value) } },
      },
    };
    vm.runInNewContext(source.slice(source.indexOf('chrome.runtime.onMessage.addListener(')), sandbox);
    listener(
      {
        type: 'deep-research:answer-start',
        input: {
          id: 'job',
          context: { url: 'https://article.test' },
          history: [],
          intent,
          userMessage: intent === 'summary' ? '总结本页' : 'My actual question',
          question: 'Internal model instruction',
        },
      },
      { id: 'test', url: 'chrome-extension://test/sidepanel.html' },
      () => {},
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(!('prompt' in stored[0].job));
    assert.equal(stored[0].job.draft, intent === 'ask' ? 'My actual question' : '');
  }
});

test('a fast failed answer is not reported as interrupted while its final state is being saved', async () => {
  const source = readFileSync(new URL('./answer-worker.js', import.meta.url), 'utf8');
  let releaseWrite;
  let writeStarted;
  const writing = new Promise((resolve) => { writeStarted = resolve; });
  let stored = { id: 'job', status: 'running' };
  const sandbox = {
    setInterval,
    clearInterval,
    AbortController,
    chrome: {
      runtime: { sendMessage: async () => {}, getPlatformInfo: async () => {} },
      storage: {
        session: {
          get: async () => ({ 'readerAnswer:job': stored }),
          set: async (value) => {
            writeStarted();
            await new Promise((resolve) => { releaseWrite = resolve; });
            stored = value['readerAnswer:job'];
          },
        },
      },
    },
    requestPlatformAnswer: async () => { throw new Error('selection validation failed'); },
  };
  vm.createContext(sandbox);
  vm.runInContext(extract(source, 'const tasks = new Map();', 'chrome.runtime.onMessage.addListener('), sandbox);
  const result = vm.runInContext(`(() => {
    const task = { id: 'job', status: 'running', streamed: '' };
    const controller = new AbortController();
    tasks.set(task.id, { task, controller });
    return execute({ mode: 'platform', scope: 'selection', context: {}, history: [] }, task, controller);
  })()`, sandbox);
  await writing;
  const duringWrite = await vm.runInContext("snapshot('job')", sandbox);
  assert.equal(duringWrite.status, 'failed');
  assert.equal(duringWrite.error, 'selection validation failed');
  releaseWrite();
  await result;
  const afterWrite = await vm.runInContext("snapshot('job')", sandbox);
  assert.equal(afterWrite.status, 'failed');
  assert.equal(afterWrite.error, 'selection validation failed');
});

test('automatic reading-position restoration cannot replace an unrelated answer error', async () => {
  const { dom, cleanup } = setupDom('<!doctype html><html><body><article><p>Different text</p></article></body></html>');
  const contentIndexSource = readFileSync(new URL('../content/index.ts', import.meta.url), 'utf8');
  assert.match(contentIndexSource, /focusAnchor\(message\.anchor,\s*\{\s*silent:\s*true/u);
  try {
    const [annotations] = await loadTsModules(['src/content/annotations.ts']);
    const messages = [];
    await annotations.focusAnchor({ quote: 'Missing quote' }, { silent: true, send: (m) => messages.push(m) });
    assert.equal(messages.length, 0);
    await annotations.focusAnchor({ quote: 'Missing quote' }, { send: (m) => messages.push(m) });
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'deep-research:anchor-unresolved');
  } finally {
    cleanup();
  }
});

test('background annotation failures preserve an active answer task and show warning when idle', async () => {
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const listeners = [];
  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
      sendMessage: async () => ({ ok: true }),
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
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
          {
            flavor: 'standalone',
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: {
              flavor: 'standalone',
              onboardingOpen: false,
              provider: { providerKind: 'openai', baseUrl: 'https://api.example.com/v1', model: 'gpt-test', apiKey: 'k' },
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    // While an answer task is active, neither annotation-unresolved nor anchor-unresolved may clobber state
    globalThis.chrome.runtime.sendMessage = async (msg) => {
      if (msg?.type === 'deep-research:answer-start') return { ok: true };
      if (msg?.type === 'deep-research:answer-state') return null;
      return { ok: true };
    };
    let answerPromise;
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:page-context',
          tabId: 1,
          context: { url: 'https://annot-fail.test/article', title: 'Article', body: 'Body', contentHash: 'v1' },
        }),
      );
    });
    await act(async () => {
      answerPromise = ctxRef.sendQuestion('Why does this fail?');
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    assert.ok(ctxRef.activeAnswerTask, 'answer task must remain active');
    await act(async () => {
      listeners.forEach((fn) => fn({ type: 'deep-research:annotation-unresolved', id: 'saved', reason: '定位失败' }));
      listeners.forEach((fn) => fn({ type: 'deep-research:anchor-unresolved', reason: '锚点失败' }));
    });
    assert.ok(ctxRef.activeAnswerTask, 'unresolved annotation/anchor must preserve activeAnswerTask');
    assert.equal(ctxRef.toast, null, 'active answer must not be overwritten by unresolved warning toast');

    // Finish active answer and return to idle with no error toast
    const runningId = ctxRef.activeAnswerTask.id;
    await act(async () => {
      listeners.forEach((fn) =>
        fn({
          type: 'deep-research:answer-update',
          task: {
            id: runningId,
            status: 'completed',
            result: { answer: 'Done', structured: { answer: 'Done', evidence: [] } },
          },
        }),
      );
      await answerPromise;
    });
    assert.equal(ctxRef.activeAnswerTask, null);

    // When idle, both annotation-unresolved and anchor-unresolved surface warning toasts
    await act(async () => {
      listeners.forEach((fn) => fn({ type: 'deep-research:annotation-unresolved', id: 'saved', reason: '定位失败' }));
    });
    assert.equal(ctxRef.toast?.message, '定位失败');
    assert.equal(ctxRef.toast?.tone, 'warning');

    // An existing error toast is still preserved over unresolved notices
    await act(async () => {
      ctxRef.showToast('回答失败', 'error');
    });
    await act(async () => {
      listeners.forEach((fn) => fn({ type: 'deep-research:anchor-unresolved', reason: '锚点失败' }));
    });
    assert.equal(ctxRef.toast?.message, '回答失败');

    await act(async () => {
      ctxRef.dismissToast();
    });
    await act(async () => {
      listeners.forEach((fn) => fn({ type: 'deep-research:anchor-unresolved', reason: '锚点失败' }));
    });
    assert.equal(ctxRef.toast?.message, '锚点失败');
    assert.equal(ctxRef.toast?.tone, 'warning');
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('translation progress reports confirmed page counts and errors in TranslationPopover', async () => {
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const listeners = [];
  globalThis.chrome = {
    runtime: {
      onMessage: {
        addListener: (fn) => listeners.push(fn),
        removeListener: (fn) => {
          const i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        },
      },
      sendMessage: async () => ({ ok: true }),
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider }, { TranslationPopover }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/TranslationPopover.tsx',
    'src/backend/local-backend.ts',
  ]);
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
              flavor: 'standalone',
              onboardingOpen: false,
              translationMode: 'stacked',
              translationProgress: { jobId: 'j1', status: 'running', textDone: 0, textTotal: 410, imageDone: 0, imageTotal: 0 },
            },
          },
          React.createElement(TranslationPopover, { open: true, onClose: () => {} }),
        ),
      );
    });
    assert.match(dom.document.querySelector('[data-testid="translation-progress-panel"]').textContent, /0\/410/);
    await act(async () => {
      listeners.forEach((fn) => fn({
        type: 'deep-research:translation-progress',
        jobId: 'j1',
        progress: { status: 'running', textDone: 2, textTotal: 2, imageDone: 0, imageTotal: 0, failedItems: [] },
      }));
    });
    assert.match(dom.document.querySelector('[data-testid="translation-progress-panel"]').textContent, /2\/2/);
    await act(async () => {
      listeners.forEach((fn) => fn({
        type: 'deep-research:translation-complete',
        jobId: 'j1',
        job: { status: 'completed', textDone: 2, textTotal: 2, imageDone: 0, imageTotal: 0, failedItems: [] },
      }));
    });
    const completedPanel = dom.document.querySelector('[data-testid="translation-progress-panel"]');
    assert.ok(completedPanel, 'completed translation keeps confirmed progress counts visible');
    assert.match(completedPanel.textContent || '', /2\/2/);
    assert.match(completedPanel.textContent || '', /全文翻译完成|Article translated/);
    assert.equal(dom.document.querySelector('[data-testid="translation-pause-btn"]'), null);
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('section traversal terminates through nested trailing containers and stops at peer heading', async () => {
  const { dom, cleanup } = setupDom('<!doctype html><html><body><article><h2 id="h1">First</h2><p id="p1">Selected</p><div><p>Nested tail</p></div><h2 id="h2">Second</h2><p>After second</p></article></body></html>');
  try {
    const [extractor] = await loadTsModules(['src/content/extractor.ts']);
    const h1 = dom.document.getElementById('h1');
    const h2 = dom.document.getElementById('h2');
    const p1 = dom.document.getElementById('p1');
    h1.compareDocumentPosition = () => 4;
    h2.compareDocumentPosition = () => 2;
    const origWalk = dom.document.createTreeWalker.bind(dom.document);
    dom.document.createTreeWalker = (root, what) => {
      const w = origWalk(root, what);
      w.nextNode = () => {
        const order = [h1, p1, dom.document.querySelector('div'), dom.document.querySelector('div p'), h2];
        const idx = order.indexOf(w.currentNode);
        w.currentNode = idx >= 0 && idx + 1 < order.length ? order[idx + 1] : null;
        return w.currentNode;
      };
      return w;
    };
    const result = extractor.sectionForSelection({ anchorNode: p1, rangeCount: 0 });
    assert.equal(result, 'First\n\nSelected\n\nNested tail');
  } finally {
    cleanup();
  }
});

test('composer clears draft on send and preserves scope on page update', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider }, { Composer }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/Composer.tsx',
    'src/backend/local-backend.ts',
  ]);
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
              flavor: 'standalone',
              onboardingOpen: false,
              pageContext: { url: 'https://a.test', title: 'A', body: 'Body A' },
            },
          },
          React.createElement(Composer),
        ),
      );
    });
    const input = dom.document.querySelector('[data-testid="composer-input"]');
    const proto = dom.window.HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    await act(async () => {
      input.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
      setter.call(input, 'Question about A');
      input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      input.dispatchEvent(new dom.window.Event('keyup', { bubbles: true }));
      input.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    });
    assert.equal(input.value, 'Question about A');
    await act(async () => {
      dom.document.querySelector('[data-testid="composer-send-btn"]').click();
    });
    assert.equal(input.value, '');
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('pause during image request retains pending image without false failure and skips late image application', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await readerStore.clearAll();
    await readerStore.setSetting('provider', { baseUrl: 'http://127.0.0.1:1234/v1', model: 'vision-model', apiKey: '' });
    let release;
    let started;
    const gate = new Promise((resolve) => { release = resolve; });
    const reqStarted = new Promise((resolve) => { started = resolve; });
    globalThis.fetch = async () => {
      started();
      await gate;
      return Response.json({ choices: [{ message: { content: '{"fallbackText":"Late translation","regions":[]}' } }] });
    };
    const worker = createBackgroundHarness();
    await worker.dispatch({
      type: 'deep-research:translation-start',
      jobId: 'img-pause',
      tabId: 1,
      context: {
        url: 'https://a.test',
        contentHash: 'v1',
        full: true,
        blocks: [],
        images: [{ id: 'image-0', kind: 'image', dataUrl: 'data:image/png;base64,iVBORw0KGgo=' }],
      },
    });
    await reqStarted;
    await worker.dispatch({ type: 'deep-research:translation-cancel', jobId: 'img-pause' });
    release();
    const complete = await waitFor(() => worker.emitted.find((e) => e.type === 'deep-research:translation-complete' && e.jobId === 'img-pause'));
    assert.equal(complete.cancelled, true);
    assert.equal(complete.job.imageDone, 0);
    assert.equal(complete.job.failedItems?.length || 0, 0);
    assert.equal(worker.sent.filter((s) => s.message?.type === 'deep-research:apply-image-translations').length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await readerStore.clearAll();
  }
});

test('background page updates cannot replace the visible tab context', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const forwarding = extract(background, '    // Inactive articles still emit', "  if (message?.type === 'deep-research:selection-action')").replace(/\s*return;\s*\}\s*$/u, '');
  for (const [pageTabId, expected] of [[7, 1], [9, 0]]) {
    const sent = [];
    const sandbox = {
      pageTabId,
      sender: { tab: { windowId: 2 } },
      forwarded: { context: 'article' },
      chrome: {
        tabs: { query: async () => [{ id: 7 }] },
        runtime: { sendMessage: async (m) => { sent.push(m); } },
      },
    };
    vm.runInNewContext(forwarding, sandbox);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(sent.length, expected);
  }
});

test('platform stream rejects truncated and missing completion instead of saving partial answers', async () => {
  for (const frame of [
    'event: done\ndata: {"truncated":true,"reading":{"answer":"half a sentence"}}\n\n',
    'event: done\ndata: {"finishReason":"length","reading":{"answer":"half a sentence"}}\n\n',
    'event: delta\ndata: {"text":"half a sentence"}\n\n',
  ]) {
    let emitted = false;
    const sandbox = {
      readingAnswerText: (text) => text,
      TextDecoder,
      scope: 'page',
      sourceContext: { url: 'https://a.test', title: 'Article', body: 'Source' },
      discussionHistory: [],
      platformUrl: 'https://platform.test',
      chrome: { storage: { local: { get: async () => ({ readerToken: 'test' }) } } },
      fetch: async () => ({
        ok: true,
        body: {
          getReader: () => ({
            read: async () => {
              if (emitted) return { done: true };
              emitted = true;
              return { done: false, value: new TextEncoder().encode(frame) };
            },
          }),
        },
      }),
    };
    vm.createContext(sandbox);
    vm.runInContext(extract(readFileSync(new URL('./platform-answer.js', import.meta.url), 'utf8'), 'export async function requestPlatformAnswer(', 'export function platformAnswerErrorMessage(').replace('export ', ''), sandbox);
    await assert.rejects(vm.runInContext("requestPlatformAnswer(sourceContext, 'question', scope, { platformUrl: 'https://platform.test', history: [] })", sandbox), /未保存为完整结论/);
  }
});

test('macOS Option letter symbols still trigger selection shortcuts; editors remain excluded', async () => {
  const { dom, cleanup } = setupDom('<!doctype html><html><body><article><p>Selected text</p><textarea id="ed"></textarea></article></body></html>');
  const prevChrome = globalThis.chrome;
  const origSetTimeout = dom.window.setTimeout;
  const pendingTimers = new Set();
  dom.window.setTimeout = (cb, ms) => {
    const id = origSetTimeout(() => {
      pendingTimers.delete(id);
      cb();
    }, ms);
    pendingTimers.add(id);
    return id;
  };
  const actions = [];
  globalThis.chrome = {
    runtime: {
      sendMessage: async (msg) => {
        if (msg?.type === 'deep-research:from-page' && msg.payload?.type === 'deep-research:selection-action') {
          actions.push(msg.payload);
        }
        return { ok: true };
      },
      onMessage: { addListener() {}, removeListener() {} },
    },
    storage: { local: { get: async () => ({}), onChanged: { addListener() {}, removeListener() {} } } },
  };
  try {
    const [contentIndex, extractor] = await loadTsModules(['src/content/index.ts', 'src/content/extractor.ts']);
    contentIndex.initContentScript();
    extractor.setLastSelectionContext({ url: 'https://article.test', selection: { quote: 'selected' } });

    const event = new dom.window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      key: { value: 'Í' },
      code: { value: 'KeyS' },
      altKey: { value: true },
      shiftKey: { value: true },
      ctrlKey: { value: false },
      metaKey: { value: false },
    });
    dom.document.dispatchEvent(event);
    assert.equal(actions.at(-1)?.action, 'summary');

    const countBefore = actions.length;
    const editor = dom.document.getElementById('ed');
    const edEvent = new dom.window.Event('keydown', { bubbles: true, cancelable: true });
    Object.defineProperties(edEvent, {
      key: { value: 'Í' },
      code: { value: 'KeyS' },
      altKey: { value: true },
      shiftKey: { value: true },
      ctrlKey: { value: false },
      metaKey: { value: false },
    });
    editor.dispatchEvent(edEvent);
    assert.equal(actions.length, countBefore);
  } finally {
    dom.window.__deepResearchReaderCleanup?.();
    for (const id of pendingTimers) dom.window.clearTimeout(id);
    dom.window.setTimeout = origSetTimeout;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('Escape closes selection translation and Quick Popover even when focus is outside its shadow root', async () => {
  const { dom, cleanup } = setupDom('<!doctype html><html><body><article><p id="p1">Selected text</p></article></body></html>');
  const prevChrome = globalThis.chrome;
  const origSetTimeout = dom.window.setTimeout;
  const pendingTimers = new Set();
  dom.window.setTimeout = (cb, ms) => {
    const id = origSetTimeout(() => {
      pendingTimers.delete(id);
      cb();
    }, ms);
    pendingTimers.add(id);
    return id;
  };
  globalThis.chrome = {
    runtime: { sendMessage: async () => ({ ok: true }), onMessage: { addListener() {}, removeListener() {} } },
    storage: { local: { get: async () => ({}), onChanged: { addListener() {}, removeListener() {} } } },
  };
  try {
    const [contentIndex, translatorDom, extractor] = await loadTsModules([
      'src/content/index.ts',
      'src/content/translator-dom.ts',
      'src/content/extractor.ts',
    ]);
    contentIndex.initContentScript();
    const p1 = dom.document.getElementById('p1');
    extractor.setLastSelectionNode(p1);
    extractor.setLastSelectionRange({
      commonAncestorContainer: p1,
      toString: () => 'Selected text',
      getBoundingClientRect: () => ({ left: 20, top: 40, right: 120, bottom: 60, width: 100, height: 20 }),
    });
    assert.equal(translatorDom.applySelectionTranslation('译文', 'Selected text'), true);
    assert.ok(dom.document.querySelector('[data-deep-research-selection-translation]'));
    const esc = new dom.window.Event('keydown', { bubbles: true });
    Object.defineProperty(esc, 'key', { value: 'Escape' });
    dom.document.dispatchEvent(esc);
    assert.equal(dom.document.querySelector('[data-deep-research-selection-translation]'), null);
  } finally {
    dom.window.__deepResearchReaderCleanup?.();
    for (const id of pendingTimers) dom.window.clearTimeout(id);
    dom.window.setTimeout = origSetTimeout;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('duplicate saved insight explicitly updates the cloud and reports unsupported servers as unsynced', async () => {
  const [{ createDeepResearchConnector }] = await loadTsModules(['src/backend/deep-research-connector.ts']);
  try {
    for (const updateOk of [true, false]) {
      const methods = [];
      let expired = 0;
      const connector = createDeepResearchConnector({
        origin: 'https://platform.test',
        getToken: async () => ({ token: 'test', tokenOrigin: 'https://platform.test' }),
        store: readerStore,
        onAuthExpired: () => { expired += 1; },
        fetchImpl: async (_url, request) => {
          methods.push(request?.method || 'GET');
          if (request?.method === 'POST') return Response.json({ deduplicated: true });
          return new Response(JSON.stringify(updateOk ? { updated: true, draft: { id: 'draft-1' } } : {}), { status: updateOk ? 200 : 405 });
        },
      });
      await readerStore.clearAll();
      const saved = await connector.saveKnowledge({ id: 'saved-id', url: 'https://source.test', title: 'Source', quote: 'Quote', note: 'Edited' });
      assert.deepEqual(methods, ['POST', 'PUT']);
      assert.equal(saved.source, updateOk ? 'synced' : 'local');
      assert.equal(expired, 0);
    }
  } finally {
    await readerStore.clearAll();
  }
});

test('saving freezes radar and version at capture; editing never borrows the current radar or anchor', async () => {
  await readerStore.clearAll();
  const prevChrome = globalThis.chrome;
  const { dom, cleanup } = setupDom();
  const radarId = '30000000-0000-4000-8000-000000000001';
  const originalRadarId = '30000000-0000-4000-8000-000000000002';
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  try {
    const savedCalls = [];
    const base = createLocalBackend({ flavor: 'standalone', store: readerStore });
    const backend = {
      ...base,
      saveKnowledge: async (input) => {
        savedCalls.push(input);
        return base.saveKnowledge(input);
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
              flavor: 'standalone',
              onboardingOpen: false,
              pageBrief: { radar: { summaryId: originalRadarId, tier: 'DEEP_READ', reason: 'Good' }, relatedNotes: [] },
              pageContext: { url: 'https://save-source.test/original', title: 'Original', body: 'Quote', contentHash: 'v1', radarSummaryId: originalRadarId },
              turns: [
                { id: 'u1', role: 'user', content: 'Q' },
                { id: 'a1', role: 'assistant', content: 'AI answer', structured: { answer: 'AI answer', evidence: [{ quote: 'Source quote' }], limitations: [], warnings: [] } },
              ],
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    let savedRecord;
    await act(async () => {
      savedRecord = await ctxRef.saveTurnKnowledge('a1');
    });
    await act(async () => {
      await ctxRef.updateKnowledgeNote(savedRecord.id, 'Updated note', ['tag1']);
    });
    assert.equal(savedCalls[0].url, 'https://save-source.test/original');
    assert.equal(savedCalls[0].documentVersion, 'v1');
    assert.equal(savedCalls[0].radarSummaryId, originalRadarId);
    assert.equal(savedCalls[1].radarSummaryId, undefined);
    assert.equal(savedCalls[1].anchor, undefined);
    const persisted = await readerStore.getInsight(savedRecord.id);
    assert.equal(persisted.radarSummaryId, originalRadarId);
    assert.notEqual(persisted.radarSummaryId, radarId);
    await act(async () => root.unmount());
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    await readerStore.clearAll();
    cleanup();
  }
});

test('insight sync sends only valid radarSummaryId on session sync and retains returned draft identity and origin', async () => {
  const [{ createDeepResearchConnector }] = await loadTsModules(['src/backend/deep-research-connector.ts']);
  const draftId = '40000000-0000-4000-8000-000000000001';
  try {
    for (const radarSummaryId of [draftId, 'not-a-uuid', undefined]) {
      await readerStore.clearAll();
      const saveReqs = [];
      const syncReqs = [];
      const connector = createDeepResearchConnector({
        origin: 'https://platform.test',
        getToken: async () => ({ token: 'bound-token', tokenOrigin: 'https://platform.test' }),
        store: readerStore,
        fetchImpl: async (url, request) => {
          const parsed = JSON.parse(request.body);
          if (String(url).includes('/api/reading/save')) {
            saveReqs.push(parsed);
            return Response.json({ draft: { id: draftId } });
          }
          syncReqs.push(parsed);
          return Response.json({ ok: true });
        },
      });
      const saved = await connector.saveKnowledge({
        id: 'local',
        url: 'https://source.test',
        quote: 'Evidence',
        ...(radarSummaryId !== undefined ? { radarSummaryId } : {}),
      });
      assert.equal(saveReqs.length, 1);
      if (radarSummaryId === draftId) {
        assert.equal(saveReqs[0].radarSummaryId, draftId);
      } else {
        assert.equal(Object.hasOwn(saveReqs[0], 'radarSummaryId'), false, 'non-UUID radarSummaryId must be stripped from saveKnowledge');
      }
      assert.equal(saved.platformResearchId, draftId);
      assert.equal(saved.platformOrigin, 'https://platform.test');
      await connector.syncSession({
        id: 's1',
        url: 'https://source.test',
        title: 'Source',
        radarSummaryId,
        turns: [{ id: 'u1', role: 'user', content: 'Q' }, { id: 'a1', role: 'assistant', content: 'A' }],
      });
      assert.equal(syncReqs[0].state.radarSummaryId, radarSummaryId === draftId ? draftId : null);
      assert.equal(Object.hasOwn(syncReqs[0].state, 'radarSummaryId'), true);
    }
  } finally {
    await readerStore.clearAll();
  }
});

test('same-page recall is offline while disconnected and rejects late results after page or connection changes', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  const [{ ReaderProvider, useReader }, { createDeepResearchConnector }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/deep-research-connector.ts',
  ]);
  for (const transition of ['offline', 'page', 'disconnect', 'connected']) {
    await readerStore.clearAll();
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
    let release;
    const slowArticleBrief = new Promise((resolve) => { release = resolve; });
    const calls = [];
    const token = transition === 'offline' ? '' : 'bound-token';
    const connector = createDeepResearchConnector({
      origin: 'https://platform.test',
      getToken: async () => ({ token, tokenOrigin: token ? 'https://platform.test' : '' }),
      store: readerStore,
      fetchImpl: async (url, request) => {
        const parsed = new URL(String(url));
        calls.push({ url: parsed.toString(), request });
        if (parsed.pathname === '/api/reading/me') {
          return Response.json(token ? { user: { id: 'u1', email: 'u@test' } } : {});
        }
        if (parsed.pathname === '/api/reading/page-brief') {
          if (parsed.searchParams.get('url')?.includes('/other')) {
            return Response.json({
              radar: null,
              relatedNotes: [{ id: 'other-local-safe', title: 'Other note', url: 'https://recall-source.test/other', matchReason: '同一来源' }],
            });
          }
          await slowArticleBrief;
          return Response.json({
            radar: null,
            relatedNotes: [{ id: 'remote', title: 'Remote note', url: 'https://recall-source.test/article', matchReason: '同一来源' }],
          });
        }
        return Response.json({ items: [] });
      },
    });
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
              backend: connector,
              initialState: {
                flavor: 'full',
                onboardingOpen: false,
                readingMode: transition === 'offline' ? 'local' : 'platform',
                account: { connected: transition !== 'offline', origin: 'https://platform.test' },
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
            context: { url: 'https://recall-source.test/article?utm_source=radar#intro', title: 'Article', body: 'Body', contentHash: 'v1' },
          }),
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
      });
      const briefCallsBeforeTransition = calls.filter((c) => c.url.includes('/api/reading/page-brief'));
      if (transition === 'offline') {
        assert.equal(briefCallsBeforeTransition.length, 0);
      } else {
        assert.equal(briefCallsBeforeTransition.length, 1);
      }
      if (transition === 'page') {
        await act(async () => {
          listeners.forEach((fn) =>
            fn({
              type: 'deep-research:page-context',
              tabId: 1,
              context: { url: 'https://recall-source.test/other', title: 'Other', body: 'Other body', contentHash: 'v2' },
            }),
          );
          await new Promise((resolve) => setTimeout(resolve, 15));
        });
      }
      if (transition === 'disconnect') {
        await act(async () => {
          await ctxRef.disconnectPlatform();
        });
      }
      await act(async () => {
        release();
        await new Promise((resolve) => setTimeout(resolve, 25));
      });
      const renderedRemote = Boolean(ctxRef.pageBrief?.relatedNotes?.some((item) => item.id === 'remote'));
      assert.equal(renderedRemote, transition === 'connected', `transition=${transition} renderedRemote=${renderedRemote}`);
    } finally {
      await act(async () => root.unmount());
    }
  }
  if (prevChrome === undefined) delete globalThis.chrome;
  else globalThis.chrome = prevChrome;
  await readerStore.clearAll();
  cleanup();
});

test('session restoration recovers explicit radar and marks stale sessions without focusing old anchors', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  const sentToPage = [];
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (msg) => {
        if (msg?.type === 'deep-research:to-page') sentToPage.push(msg.payload);
        return { ok: true };
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider, useReader }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/backend/local-backend.ts',
  ]);
  const radarId = '50000000-0000-4000-8000-000000000001';
  const url = 'https://restore-source.test/article';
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
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: {
              flavor: 'standalone',
              onboardingOpen: false,
              pageContext: { url, title: 'Article', body: 'Body', contentHash: 'current' },
            },
          },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      ctxRef.resumeSession({
        id: 's1',
        url,
        title: 'Article',
        version: 'old',
        radarSummaryId: radarId,
        stale: true,
        updatedAt: '2026-01-01T00:00:00.000Z',
        turnCount: 2,
        discussionScope: 'selection',
        selection: { quote: 'Old evidence' },
        turns: [{ id: 'u1', role: 'user', content: 'Q' }, { id: 'a1', role: 'assistant', content: 'A' }],
      });
    });
    assert.equal(ctxRef.sessionStale, true);
    assert.equal(sentToPage.some((m) => m.type === 'deep-research:focus-anchor'), false);
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('worker resumes completed batches without requesting them again and re-translates on language change', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await readerStore.clearAll();
    await readerStore.setSetting('provider', { baseUrl: 'http://127.0.0.1:1234/v1', model: 'chat-model', apiKey: '' });
    const batches = [];
    globalThis.fetch = async (_url, options) => {
      const body = JSON.parse(options.body);
      const text = body.messages[body.messages.length - 1].content;
      batches.push(text);
      return Response.json({ choices: [{ message: { content: '译文' } }] });
    };
    const worker = createBackgroundHarness();
    const jobId = 'resume-lang-job';
    await readerStore.saveJob({
      id: jobId,
      url: 'https://a.test',
      contentHash: 'v1',
      status: 'paused',
      targetLanguage: 'zh-CN',
      processedTextIds: ['a'],
      appliedTextIds: ['a'],
      textTranslations: [{ id: 'a', sourceText: 'First', text: '第一' }],
      textDone: 1,
      textTotal: 2,
    });
    await worker.dispatch({
      type: 'deep-research:translation-start',
      jobId,
      tabId: 1,
      context: {
        url: 'https://a.test',
        contentHash: 'v1',
        full: true,
        targetLanguage: 'zh-CN',
        blocks: [{ id: 'b', text: 'Second' }],
        images: [],
      },
    });
    await waitFor(() => worker.emitted.find((e) => e.type === 'deep-research:translation-complete' && e.jobId === jobId));
    assert.equal(batches.length, 1);
    assert.match(batches[0], /Second/);

    // Changing language clears old-language reuse and re-translates all blocks
    batches.length = 0;
    await worker.dispatch({
      type: 'deep-research:translation-start',
      jobId: 'lang-change-job',
      tabId: 1,
      context: {
        url: 'https://a.test',
        contentHash: 'v1',
        full: true,
        targetLanguage: 'ja',
        blocks: [{ id: 'a', text: 'First' }],
        images: [],
      },
    });
    await waitFor(() => worker.emitted.find((e) => e.type === 'deep-research:translation-complete' && e.jobId === 'lang-change-job'));
    assert.equal(batches.length, 1);
    assert.match(batches[0], /First/);
  } finally {
    globalThis.fetch = originalFetch;
    await readerStore.clearAll();
  }
});

test('workspace navigation selects one view and composer textarea handles keyboard submit', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider }, { App }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/App.tsx',
    'src/backend/local-backend.ts',
  ]);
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
              flavor: 'standalone',
              onboardingOpen: false,
              activeTab: 'study',
              pageContext: { url: 'https://a.test', title: 'Article', body: 'Body' },
            },
          },
          React.createElement(App),
        ),
      );
    });
    assert.equal(dom.document.querySelector('[data-nav-tab="study"]').getAttribute('aria-selected'), 'true');
    assert.equal(dom.document.querySelector('[data-nav-tab="library"]').getAttribute('aria-selected'), 'false');
    await act(async () => {
      dom.document.querySelector('[data-nav-tab="library"]').click();
    });
    assert.equal(dom.document.querySelector('[data-nav-tab="library"]').getAttribute('aria-selected'), 'true');
    assert.ok(dom.document.querySelector('[data-testid="library-view"]'));
    await act(async () => {
      dom.document.querySelector('[data-nav-tab="study"]').click();
    });
    assert.equal(dom.document.querySelector('[data-nav-tab="study"]').getAttribute('aria-selected'), 'true');
    assert.ok(dom.document.querySelector('[data-testid="composer-input"]'));
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('source messages target the bound article instead of the extension tab', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const handler = extract(background, "  if (message?.type === 'deep-research:to-page')", '\n});');
  const sent = [];
  const sandbox = {
    message: { type: 'deep-research:to-page', tabId: 42, payload: { type: 'deep-research:request-page' } },
    sender: { url: 'chrome-extension://test/sidepanel.html?sourceTab=42' },
    sendResponse: () => {},
    chrome: {
      runtime: { getURL: (path) => `chrome-extension://test/${path}` },
      tabs: {
        sendMessage: async (id, payload) => sent.push([id, payload.type]),
        query: () => { throw new Error('Must not query the popup as current article'); },
      },
    },
  };
  vm.runInNewContext(`(function () { ${handler} })()`, sandbox);
  assert.deepEqual(sent, [[42, 'deep-research:request-page']]);
});

test('source navigation keeps chat in place and targets the original article', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  const sent = [];
  globalThis.chrome = {
    runtime: {
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (msg) => {
        if (msg?.type === 'deep-research:to-page') sent.push(msg.payload);
        return { ok: true };
      },
    },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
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
          {
            flavor: 'standalone',
            backend: createLocalBackend({ flavor: 'standalone', store: readerStore }),
            initialState: { flavor: 'standalone', onboardingOpen: false, activeTab: 'study' },
          },
          React.createElement(Probe),
        ),
      );
    });
    await act(async () => {
      await ctxRef.locateEvidence({ quote: 'original evidence' });
      await ctxRef.locateEvidence(null);
    });
    assert.equal(ctxRef.activeTab, 'study');
    assert.equal(sent[0].type, 'deep-research:focus-anchor');
    assert.equal(sent[0].anchor.quote, 'original evidence');
    assert.equal(sent[1].type, 'deep-research:focus-page');
  } finally {
    await act(async () => root.unmount());
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('the sidebar has no popup entry or duplicated article reader', () => {
  const mainUi = readFileSync(new URL('../../entrypoints/sidepanel/main.tsx', import.meta.url), 'utf8');
  const appUi = readFileSync(new URL('../sidepanel/App.tsx', import.meta.url), 'utf8');
  const chromeUi = readFileSync(new URL('../sidepanel/components/TopChrome.tsx', import.meta.url), 'utf8');
  for (const ui of [mainUi, appUi, chromeUi]) {
    assert.doesNotMatch(ui, /open-wide-window|article-reader|reader-to-chat|chrome\.windows\.create|wide-workspace/);
  }
});

test('source block extraction excludes nested translations and stays stable when hidden', async () => {
  const { dom, cleanup } = setupDom('<!doctype html><html><body><article><p id="p1">Original<span data-deep-research-translation="true">原文译文</span></p></article></body></html>');
  try {
    const [extractor] = await loadTsModules(['src/content/extractor.ts']);
    const p1 = dom.document.getElementById('p1');
    assert.equal(extractor.sourceBlockText(p1), 'Original');
    p1.style.display = 'none';
    assert.equal(extractor.sourceBlockText(p1), 'Original');
  } finally {
    cleanup();
  }
});

test('copy excerpt in EvidenceDrawer copies the original quote and never the answer', async () => {
  const { dom, cleanup } = setupDom();
  let copied = '';
  const [{ EvidenceDrawer }] = await loadTsModules(['src/sidepanel/components/EvidenceDrawer.tsx']);
  const root = createRoot(dom.document.getElementById('root'));
  try {
    await act(async () => {
      root.render(
        React.createElement(EvidenceDrawer, {
          turnId: 'turn-1',
          open: true,
          onToggle: () => {},
          structured: { evidence: [{ quote: 'Original selected passage.' }], limitations: [], warnings: [] },
          onLocateEvidence: () => {},
          onCopyQuote: (q) => { copied = q; },
        }),
      );
    });
    const copyBtn = dom.document.querySelector('[data-testid="evidence-copy-turn-1-1"]');
    assert.ok(copyBtn);
    await act(async () => {
      copyBtn.click();
    });
    assert.equal(copied, 'Original selected passage.');
  } finally {
    await act(async () => root.unmount());
    cleanup();
  }
});

test('paragraph context menu toggles the clicked page without opening chat or starting a task', () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const sent = [];
  let handler;
  let opens = 0;
  const sandbox = {
    chrome: {
      contextMenus: { onClicked: { addListener(fn) { handler = fn; } } },
      sidePanel: { open() { opens++; return Promise.resolve(); } },
    },
    sendToTab: (id, payload) => { sent.push([id, payload.type]); return Promise.resolve(); },
  };
  vm.createContext(sandbox);
  vm.runInContext(extract(background, 'chrome.contextMenus?.onClicked.addListener(', 'chrome.action.onClicked.addListener('), sandbox);
  handler({ menuItemId: 'reader:toggle-paragraph', frameId: 0 }, { id: 12, windowId: 3 });
  assert.deepEqual(sent, [[12, 'deep-research:toggle-paragraph']]);
  assert.equal(opens, 0);
  handler({ menuItemId: 'reader:toggle-paragraph', frameId: 5 }, { id: 12, windowId: 3 });
  assert.equal(sent.length, 1, 'a subframe cannot toggle an unrelated top-page paragraph');
});

test('paragraph menu updates in message order and hiding preserves its direction', () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const updates = [];
  const sandbox = { chrome: { contextMenus: { update(id, properties) { updates.push({ id, ...properties }); } } } };
  vm.createContext(sandbox);
  const branch = extract(background, "if (pagePayload?.type === 'deep-research:paragraph-menu') {", 'if (pageTabId !== undefined && (');
  const update = vm.runInContext(`(function(pagePayload, sender) { const pageTabId = sender.tab?.id; ${branch} })`, sandbox);
  const active = { tab: { id: 12, active: true }, frameId: 0 };
  update({ type: 'deep-research:paragraph-menu', available: true, showingTranslation: true }, active);
  update({ type: 'deep-research:paragraph-menu', available: false, showingTranslation: false }, active);
  update({ type: 'deep-research:paragraph-menu', available: true, showingTranslation: false }, active);
  assert.deepEqual(updates.map((p) => [p.visible, p.title]), [[true, '查看这一段原文'], [false, undefined], [true, '查看这一段译文']]);
  update({ type: 'deep-research:paragraph-menu', available: true, showingTranslation: true }, { tab: { id: 13, active: false }, frameId: 0 });
  update({ type: 'deep-research:paragraph-menu', available: true, showingTranslation: true }, { ...active, frameId: 3 });
  assert.equal(updates.length, 3, 'inactive tabs and subframes cannot overwrite the top-page menu');
});

test('a second translation start during the job-record read is queued instead of dropped', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const start = background.indexOf('async function executeTranslationJob(');
  const end = background.indexOf('  // Commit the recoverable job', start);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const translationJobs = new Map();
  const sandbox = {
    translationJobs,
    AbortController,
    DOMException,
    translationConfiguration: async () => ({ glossaryPrompt: '', translationModel: '' }),
    boundTaskContext: (context) => context,
    mergeTranslationFailures,
    readerStore: { getJob: async () => { await gate; return null; }, saveJob: async () => { throw new Error('stop'); } },
  };
  vm.createContext(sandbox);
  vm.runInContext(`${background.slice(start, end)}\n  throw new Error('stop');\n}`, sandbox);
  const first = vm.runInContext("executeTranslationJob({ jobId: 'j', tabId: 1, context: { url: 'u', contentHash: 'a' } }).catch(() => {})", sandbox);
  const entry = translationJobs.get('j');
  await vm.runInContext("executeTranslationJob({ jobId: 'j', tabId: 1, context: { url: 'u', contentHash: 'b' } })", sandbox);
  entry.preserveForRecovery = true;
  release();
  await first;
  assert.equal(translationJobs.get('j'), entry, 'entry is mutated in place, not replaced');
  assert.equal(entry.pending?.context.contentHash, 'b');
  assert.equal(entry.preserveForRecovery, true);
  assert.ok(entry.job, 'job assigned after the await');
  assert.equal(entry.controller.signal.aborted, true);
});

test('platform translation keeps at most six requests in flight via shared executor', async () => {
  const originalFetch = globalThis.fetch;
  try {
    await readerStore.clearAll();
    let inFlight = 0;
    let peak = 0;
    const blocks = Array.from({ length: 240 }, (_, index) => ({
      id: `block-${index}`,
      sourceBlockId: `block-${index}`,
      text: `原文 ${index}`,
      partCount: 1,
      kind: 'text',
    }));
    const worker = createBackgroundHarness({
      platformTranslationProvider: async () => ({
        platform: true,
        baseUrl: 'https://platform.test',
        apiKey: 'token',
        model: 'concurrency-test',
        language: 'zh-CN',
      }),
    });
    await worker.chrome.storage.local.set({
      readerToken: 'token',
      readerTokenOrigin: 'https://platform.test',
      readerPlatformUrl: 'https://platform.test',
    });
    globalThis.fetch = async (_url, options) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const rows = JSON.parse(options.body).blocks.map((_, i) => JSON.stringify({ i, t: `translated ${i}` })).join('\n');
      return new Response(rows + '\n{"type":"done"}\n', { headers: { 'content-type': 'application/x-ndjson' } });
    };
    await worker.dispatch({
      type: 'deep-research:translation-start',
      jobId: 'concurrency-job',
      tabId: 1,
      context: { url: 'https://a.test', title: 'T', contentHash: 'v1', full: true, executionMode: 'platform', blocks, images: [] },
    });
    const done = await waitFor(() => worker.emitted.find((e) => e.type === 'deep-research:translation-complete' && e.jobId === 'concurrency-job'));
    assert.equal(done.job.textDone, blocks.length);
    assert.ok(peak > 0 && peak <= 6, `expected peak concurrency <= 6, got ${peak}`);
  } finally {
    globalThis.fetch = originalFetch;
    await readerStore.clearAll();
  }
});

test('a model list that resolves after a newer settings action keeps consistent state without stale overwrite', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;
  let releaseModels;
  const modelsPending = new Promise((resolve) => { releaseModels = resolve; });
  globalThis.fetch = async () => modelsPending;
  globalThis.chrome = {
    permissions: { request: async () => true },
    runtime: { onMessage: { addListener() {}, removeListener() {} }, sendMessage: async () => ({ ok: true }) },
    storage: { local: { get: async () => ({}), set: async () => {} }, onChanged: { addListener() {}, removeListener() {} } },
  };
  const [{ ReaderProvider }, { SettingsView }, { createLocalBackend }] = await loadTsModules([
    'src/sidepanel/state/ReaderContext.tsx',
    'src/sidepanel/components/SettingsView.tsx',
    'src/backend/local-backend.ts',
  ]);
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
              flavor: 'standalone',
              onboardingOpen: false,
              activeTab: 'settings',
              provider: { providerKind: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'local-test-chat', apiKey: '' },
            },
          },
          React.createElement(SettingsView),
        ),
      );
    });
    const fetchBtn = dom.document.querySelector('[data-testid="settings-discover-models-btn"]');
    const urlInput = dom.document.querySelector('[data-testid="settings-provider-url"]');
    assert.ok(fetchBtn);
    assert.ok(urlInput);
    await act(async () => {
      fetchBtn.click();
      await Promise.resolve();
    });
    // Trigger a newer settings action (changing provider endpoint) BEFORE the slow /models response resolves
    await act(async () => {
      urlInput.dispatchEvent(new dom.window.Event('focusin', { bubbles: true }));
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
      if (setter) setter.call(urlInput, 'https://newer.provider.test/v1');
      else urlInput.value = 'https://newer.provider.test/v1';
      urlInput.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
      urlInput.dispatchEvent(new dom.window.Event('keyup', { bubbles: true }));
      urlInput.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    });
    assert.equal(urlInput.value, 'https://newer.provider.test/v1');
    await act(async () => {
      releaseModels(Response.json({ data: [{ id: 'stale-model-from-old-url' }] }));
      await new Promise((resolve) => setTimeout(resolve, 15));
    });
    const modelInput = dom.document.querySelector('[data-testid="settings-model-input"]');
    const selectEl = dom.document.querySelector('[data-testid="settings-model-select"]');
    assert.equal(Boolean(selectEl), false, 'stale model list resolving after URL change must not render into Settings');
    assert.equal(modelInput.value, 'local-test-chat');
  } finally {
    await act(async () => root.unmount());
    globalThis.fetch = originalFetch;
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
    cleanup();
  }
});

test('executeTranslationJob skips cancelled status/event when aborted for a pending dynamic snapshot and translates new blocks', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const fnSource = extract(background, 'async function executeTranslationJob(', '\nfunction cancelTranslationJob(');
  const translationJobs = new Map();
  let savedJob = null;
  let deletedInputs = 0;
  const commits = [];
  const events = [];
  const appliedIds = [];
  let releaseFirst;
  const firstInFlight = new Promise((resolve) => { releaseFirst = resolve; });
  let translateCall = 0;

  const sandbox = {
    translationJobs,
    AbortController,
    DOMException,
    Map,
    Set,
    Math,
    Date,
    Promise,
    JSON,
    Number,
    Array,
    queueMicrotask,
    translationConfiguration: async () => ({ glossaryPrompt: '', translationModel: '' }),
    boundTaskContext: (context) => context,
    mergeTranslationFailures,
    mergeProcessedIds: (prev = [], next = []) => [...new Set([...prev, ...next])],
    loadProvider: async () => ({ providerKind: 'custom', baseUrl: 'http://127.0.0.1:41999/v1', model: 'm1', apiKey: '' }),
    providerReady: () => true,
    makeDocument: (ctx) => ({ url: ctx.url, title: ctx.title || '', blocks: ctx.blocks || [] }),
    createResultBatcher: () => ({ add: async () => {}, flush: async () => {} }),
    applyTextTranslations: async (items) => {
      items.forEach((item) => appliedIds.push(item.id));
      return items.map((item) => ({ id: item.id, text: item.text }));
    },
    sendToTab: async () => ({ ok: true }),
    estimateTranslation: () => ({ requests: 0, chars: 0, tokens: 0 }),
    recordReaderUsage: async () => {},
    summarizeFailure: (item, kind) => ({ id: item.id, kind, error: item.error || 'err' }),
    commitJob: async (job, patch) => {
      Object.assign(job, patch);
      savedJob = { ...job };
      commits.push({ ...job });
    },
    patchJob: (job, patch) => {
      Object.assign(job, patch);
      savedJob = { ...job };
    },
    sendWorkerEvent: async (event) => { events.push(event); },
    readerStore: {
      getJob: async () => savedJob,
      saveJob: async (job) => { savedJob = { ...job }; },
      saveTaskInput: async () => {},
      deleteTaskInput: async () => { deletedInputs += 1; },
    },
    translateBlocks: async (_provider, _doc, blocks, opts) => {
      translateCall += 1;
      if (translateCall === 1) {
        await firstInFlight;
        if (opts.signal?.aborted) throw new DOMException('Aborted for pending snapshot', 'AbortError');
      }
      return blocks.map((b) => ({ id: b.id, text: `译：${b.text}` }));
    },
  };
  vm.createContext(sandbox);
  vm.runInContext(fnSource, sandbox);

  const firstRun = vm.runInContext(
    "executeTranslationJob({ jobId: 'dyn-job', tabId: 7, context: { url: 'https://example.com/dyn', contentHash: 'h1', full: true, blocks: [{ id: 'b1', text: 'One', kind: 'paragraph' }], images: [] } })",
    sandbox,
  );
  await new Promise((r) => setTimeout(r, 15));
  await vm.runInContext(
    "executeTranslationJob({ jobId: 'dyn-job', tabId: 7, context: { url: 'https://example.com/dyn', contentHash: 'h2', full: true, blocks: [{ id: 'b1', text: 'One', kind: 'paragraph' }, { id: 'b2', text: 'Dynamic', kind: 'paragraph' }], images: [] } })",
    sandbox,
  );
  releaseFirst();
  await firstRun;
  await new Promise((r) => setTimeout(r, 30));

  const completeEvents = events.filter((e) => e.type === 'deep-research:translation-complete');
  assert.equal(commits.some((c) => c.status === 'cancelled'), false, 'pending handoff must not commit cancelled status');
  assert.equal(deletedInputs, 1, 'task input must only be deleted once the replacement run finishes');
  assert.equal(completeEvents.length, 1);
  assert.equal(completeEvents[0].cancelled, undefined);
  assert.equal(completeEvents[0].job.status, 'completed');
  assert.equal(appliedIds.includes('b2'), true, 'dynamic block b2 must be translated');
});

test('deep-research:disconnect revokes readerToken against token origin before removing stored credentials', async () => {
  const background = readFileSync(new URL('./background.js', import.meta.url), 'utf8');
  const handler = extract(
    background,
    "  if (message?.type === 'deep-research:disconnect')",
    "  if (message?.type === 'deep-research:exchange-code')",
  );
  const events = [];
  const replies = [];
  const removedKeys = [];
  const fetchCalls = [];
  const sandbox = {
    message: { type: 'deep-research:disconnect' },
    resolvePlatformOrigin: (value) => String(value || '').replace(/\/$/u, ''),
    webAppUrl: async () => 'https://default.platform.test',
    fetch: async (url, init) => {
      fetchCalls.push({ url, method: init?.method, authorization: init?.headers?.authorization });
      return { ok: true };
    },
    sendResponse: (res) => replies.push(res),
    chrome: {
      storage: {
        local: {
          get: async () => ({
            readerToken: 'tok-abc',
            readerTokenOrigin: 'http://127.0.0.1:41999',
          }),
          remove: async (keys) => {
            removedKeys.push(...(Array.isArray(keys) ? keys : [keys]));
          },
        },
      },
      runtime: {
        sendMessage: async (msg) => { events.push(msg); },
      },
    },
  };
  vm.createContext(sandbox);
  const returned = vm.runInContext(`(function () { ${handler} })()`, sandbox);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(returned, true);
  assert.deepEqual(fetchCalls, [{
    url: 'http://127.0.0.1:41999/api/reading/token/revoke',
    method: 'POST',
    authorization: 'Bearer tok-abc',
  }]);
  assert.equal(removedKeys.includes('readerToken'), true);
  assert.equal(replies[0]?.ok, true);
  assert.equal(events[0]?.type, 'deep-research:connection-state');
});
