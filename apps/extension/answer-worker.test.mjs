import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

import { normalizeReasoningMode } from './model-policy.js';
import { readerStore } from './reader-store.js';
import { searchContext, safeSourceUrl } from './web-search.js';

const workerSource = readFileSync(new URL('./answer-worker.js', import.meta.url), 'utf8')
  .replace(/^import .*;\s*$/gmu, '');

function createWorkerHarness({ explainSelection, explainImage, requestPlatformAnswer, requestPlatformImageAnswer } = {}) {
  const sessionValues = {};
  const emitted = [];
  let listener = null;
  const chrome = {
    runtime: {
      id: 'reader-test',
      getURL: (path = '') => `chrome-extension://reader-test/${path}`,
      getPlatformInfo: async () => ({ os: 'mac' }),
      sendMessage: async (message) => { emitted.push(message); },
      onMessage: { addListener: (fn) => { listener = fn; } },
    },
    storage: {
      session: {
        async get(keys) {
          if (keys === null) return { ...sessionValues };
          const list = Array.isArray(keys) ? keys : [keys];
          return Object.fromEntries(list.filter((k) => k in sessionValues).map((k) => [k, sessionValues[k]]));
        },
        async set(patch) {
          Object.assign(sessionValues, patch);
        },
      },
    },
  };

  const sandbox = {
    chrome,
    readerStore,
    normalizeReasoningMode,
    searchContext,
    safeSourceUrl,
    standaloneSearch: async () => ({ status: 'skipped', sources: [] }),
    loadProvider: async () => ({ baseUrl: 'https://mock.test/v1', model: 'mock-model', apiKey: 'mock-key' }),
    explainSelection: explainSelection || (async () => ({ answer: 'Default answer', evidence: [], background: '', inference: '', limitations: [], warnings: [] })),
    explainImage: explainImage || (async () => ({ answer: 'Image answer', evidence: [], background: '', inference: '', limitations: [], warnings: [] })),
    requestPlatformAnswer: requestPlatformAnswer || (async () => ({ answer: 'Platform answer', evidence: [], background: '', inference: '', limitations: [], warnings: [] })),
    requestPlatformImageAnswer: requestPlatformImageAnswer || (async () => ({ answer: 'Platform image answer', evidence: [], background: '', inference: '', limitations: [], warnings: [] })),
    requestPlatformSearch: async () => ({ status: 'skipped', sources: [] }),
    AbortController,
    DOMException,
    Map,
    Set,
    setInterval,
    clearInterval,
    Date,
    console,
  };

  vm.createContext(sandbox);
  vm.runInContext(workerSource, sandbox);

  async function startAnswer(input) {
    let ack = null;
    listener(
      { type: 'deep-research:answer-start', input },
      { id: chrome.runtime.id, url: chrome.runtime.getURL('sidepanel.html') },
      (response) => { ack = response; },
    );
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const stored = sessionValues[`readerAnswer:${input.id}`];
      if (stored && stored.status !== 'running') {
        return { ack, task: stored };
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    throw new Error('answer-worker task did not finish');
  }

  return { startAnswer, emitted, sessionValues };
}

test('answer-worker stores structured evidence and limitations on the assistant turn in discussion[]', async () => {
  const url = 'https://answer-worker.test/article';
  const modelResult = {
    answer: 'Key takeaway [1]',
    evidence: [{ quote: 'Verbatim quote', claim: 'Supports takeaway' }],
    background: 'Necessary context',
    inference: 'Inferred consequence',
    limitations: ['Only tested on Linux'],
    warnings: ['Short section'],
  };

  const harness = createWorkerHarness({
    explainSelection: async () => ({ ...modelResult }),
  });

  const { ack, task } = await harness.startAnswer({
    id: 'ans-1',
    mode: 'standalone',
    scope: 'selection',
    intent: 'ask',
    userMessage: 'Explain this selection',
    history: [],
    context: {
      url,
      title: 'Test Article',
      contentHash: 'v1',
      selection: { quote: 'Verbatim quote', startOffset: 0, endOffset: 14 },
    },
  });

  assert.equal(ack.ok, true);
  assert.equal(task.status, 'completed');

  const saved = await readerStore.getReadingSession(url, 'v1');
  assert.ok(saved);
  assert.equal(saved.discussion.length, 2);

  const [userTurn, assistantTurn] = saved.discussion;
  assert.equal(userTurn.role, 'user');
  assert.equal(userTurn.scopeLabel, '选段');

  assert.equal(assistantTurn.role, 'assistant');
  assert.equal(assistantTurn.content, 'Key takeaway [1]');
  assert.equal(assistantTurn.scopeLabel, '选段');
  assert.deepEqual(structuredClone(assistantTurn.structured), {
    answer: 'Key takeaway [1]',
    evidence: [{ quote: 'Verbatim quote', claim: 'Supports takeaway' }],
    background: 'Necessary context',
    inference: 'Inferred consequence',
    limitations: ['Only tested on Linux'],
    warnings: ['Short section'],
  });
  assert.equal(saved.answerStructured.answer, 'Key takeaway [1]');
  assert.deepEqual(structuredClone(saved.answerStructured.evidence), modelResult.evidence);
});

test('answer-worker preserves prior turn structured evidence on follow-up turns and attaches explicit or image scopeLabel', async () => {
  const url = 'https://answer-worker.test/follow-up';
  let callIndex = 0;
  const results = [
    {
      answer: 'First image insight',
      evidence: [{ quote: 'Diagram caption', claim: 'Explains component' }],
      background: 'Image bg',
      inference: '',
      limitations: ['Low resolution'],
      warnings: [],
    },
    {
      answer: 'Follow-up page insight',
      evidence: [{ quote: 'Full page quote', claim: 'Supports follow-up' }],
      background: '',
      inference: 'Follow-up inference',
      limitations: [],
      warnings: ['Check appendix'],
    },
  ];

  const harness = createWorkerHarness({
    explainImage: async () => ({ ...results[callIndex++] }),
    explainSelection: async () => ({ ...results[callIndex++] }),
  });

  const first = await harness.startAnswer({
    id: 'ans-img',
    mode: 'standalone',
    scope: 'image',
    intent: 'explain',
    userMessage: '解读图示',
    history: [],
    image: { id: 'img-1', src: 'https://answer-worker.test/diagram.png', alt: 'Diagram' },
    context: { url, title: 'Follow Up Article', contentHash: 'v1' },
  });
  assert.equal(first.task.status, 'completed');

  const afterFirst = await readerStore.getReadingSession(url, 'v1');
  const second = await harness.startAnswer({
    id: 'ans-page',
    mode: 'standalone',
    scope: 'page',
    scopeLabel: '自定义范围',
    intent: 'ask',
    userMessage: 'Why does it scale?',
    history: afterFirst.discussion,
    context: { url, title: 'Follow Up Article', contentHash: 'v1' },
  });
  assert.equal(second.task.status, 'completed');

  const afterSecond = await readerStore.getReadingSession(url, 'v1');
  assert.equal(afterSecond.discussion.length, 4);
  assert.equal(afterSecond.discussion[0].scopeLabel, '图示');
  assert.deepEqual(structuredClone(afterSecond.discussion[1].structured), results[0]);
  assert.equal(afterSecond.discussion[2].scopeLabel, '自定义范围');
  assert.deepEqual(structuredClone(afterSecond.discussion[3].structured), results[1]);
});
