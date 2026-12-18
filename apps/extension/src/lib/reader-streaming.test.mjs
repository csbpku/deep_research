import test from 'node:test';
import assert from 'node:assert/strict';
import { translateBlocks, parseReadingAnswer, rankTranslationBlocks } from './reader-core.js';
import { readerStore } from './reader-store.js';
import { createResultBatcher } from './result-batcher.js';
import { streamingAnswerText } from './markdown-renderer.js';
import { createBackgroundHarness, waitFor } from '../../test-helpers/background-runtime.mjs';

const provider = { platform: true, baseUrl: 'https://platform.test', apiKey: 'reader-secret', model: 'configuration-v1', language: 'zh-CN' };
const blocks = [{ id: 'first', text: 'First paragraph.' }, { id: 'second', text: 'Second paragraph.' }];
const document = { url: 'https://article.test/a', title: 'Article', blocks };
const frame = value => JSON.stringify(value) + '\n';

test('Platform NDJSON paints a complete UTF-8 row before the tail and emits each paragraph only once', async () => {
  const previous = globalThis.fetch;
  await readerStore.clearCache();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let firstPaint;
  const painted = new Promise(resolve => { firstPaint = resolve; });
  const seen = [];
  globalThis.fetch = async () => new Response(new ReadableStream({ async start(controller) {
    const bytes = new TextEncoder().encode(frame({ i: 0, t: '第一段🌎' }));
    for (const byte of bytes) controller.enqueue(new Uint8Array([byte]));
    await gate;
    controller.enqueue(new TextEncoder().encode(frame({ i: 1, t: '第二段' }) + frame({ type: 'done' })));
    controller.close();
  } }), { headers: { 'content-type': 'application/x-ndjson' } });
  try {
    const task = translateBlocks(provider, document, blocks, { onResult: item => { seen.push(item); firstPaint(); } });
    await Promise.race([painted, new Promise((_, reject) => setTimeout(() => reject(new Error('first row buffered')), 300))]);
    assert.equal(seen[0].text, '第一段🌎');
    assert.equal(seen.length, 1);
    release();
    const results = await task;
    assert.equal(results.filter(item => item.text).length, 2);
    assert.equal(seen.length, 2);
  } finally { release(); globalThis.fetch = previous; }
});

test('a prematurely closed Platform stream invalidates provisional rows and cannot fill IDB cache', async () => {
  const previous = globalThis.fetch;
  await readerStore.clearCache();
  let calls = 0; const invalidated = [];
  globalThis.fetch = async () => { calls++; return new Response(frame({ i: 0, t: 'partial' }), { headers: { 'content-type': 'application/x-ndjson' } }); };
  try {
    const output = await translateBlocks(provider, document, blocks, { onInvalidate: ids => invalidated.push(...ids) });
    assert.ok(output.every(item => item.error && !item.text));
    assert.ok(invalidated.includes('first'));
    await translateBlocks(provider, document, blocks);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = previous; }
});

test('viewport ranking includes all source blocks and prioritizes nearby offscreen blocks', () => {
  const blocks = Array.from({ length: 287 }, (_, i) => ({ id: String(i), text: String(i) }));
  const ranked = rankTranslationBlocks(blocks, ['150', '151']);
  assert.deepEqual(ranked.slice(0, 4).map(item => item.id), ['150', '151', '149', '152']);
  assert.equal(new Set(ranked.map(item => item.id)).size, 287);
  const geometryRanked = rankTranslationBlocks(blocks, ['151', '150', '152', '149']);
  assert.deepEqual(geometryRanked.slice(0, 4).map(item => item.id), ['151', '150', '152', '149']);
});

test('result batching shares one IPC receipt without blocking other model callbacks', async () => {
  const deliveries = [];
  const batcher = createResultBatcher(async items => { deliveries.push(items); return { ok: true }; });
  await Promise.all(Array.from({ length: 287 }, (_, i) => batcher.add({ id: String(i), text: 'translation' })));
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].length, 287);
});

test('Markdown-first output hides the evidence trailer and validates verbatim quotes', () => {
  const raw = '## Conclusion\nA queue [1].\n<!--reader-evidence-->\n{"evidence":[{"quote":"First paragraph."},{"quote":"Invented"}]}';
  const parsed = parseReadingAnswer(raw, { body: blocks.map(b => b.text).join('\n') });
  assert.equal(parsed.answer, '## Conclusion\nA queue [1].');
  assert.deepEqual(parsed.evidence.map(item => item.quote), ['First paragraph.']);
  assert.equal(streamingAnswerText(raw), parsed.answer);
  assert.equal(streamingAnswerText('Answer\n<!--reader-evid'), 'Answer');
});

test('Platform worker owns the translation lifecycle with origin-bound credentials and durable nonsecret input', async () => {
  const previous = globalThis.fetch;
  await readerStore.clearAll();
  const worker = createBackgroundHarness();
  await worker.chrome.storage.local.set({ readerPlatformUrl: provider.baseUrl, readerTokenOrigin: provider.baseUrl, readerToken: provider.apiKey });
  const urls = [];
  globalThis.fetch = async (url, init = {}) => {
    urls.push(String(url));
    assert.equal(init.headers.authorization, 'Bearer reader-secret');
    if (!init.method) return Response.json({ cacheIdentity: 'current-config' });
    const wire = JSON.parse(init.body);
    return new Response(wire.blocks.map((_, i) => frame({ i, t: `译文 ${i}` })).join('') + frame({ type: 'done' }), { headers: { 'content-type': 'application/x-ndjson' } });
  };
  try {
    await worker.dispatch({ type: 'deep-research:translation-start', jobId: 'platform-worker', tabId: 1, context: { ...document, full: true, executionMode: 'platform', targetLanguage: 'zh-CN' } });
    await waitFor(async () => (await readerStore.getJob('platform-worker'))?.status === 'completed');
    const job = await readerStore.getJob('platform-worker');
    assert.equal(job.textDone, 2);
    assert.equal(worker.sent.filter(item => item.message.type === 'deep-research:apply-translations').length, 1);
    assert.ok(urls.every(url => url.startsWith(provider.baseUrl)));
    assert.equal((await readerStore.getTaskInput('platform-worker')), null);
    assert.ok(!JSON.stringify(job).includes('reader-secret'));
  } finally { globalThis.fetch = previous; }
});


for (const kind of ['json-length', 'sse-without-terminal']) test(`standalone ${kind} cannot cache provisional rows or replay the stream`, async () => {
  const previous = globalThis.fetch;
  await readerStore.clearCache();
  let calls = 0;
  const invalidated = [];
  globalThis.fetch = async () => {
    calls++;
    const text = frame({ i: 0, t: 'partial' });
    return kind === 'json-length'
      ? Response.json({ choices: [{ message: { content: text }, finish_reason: 'length' }] })
      : new Response('data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\n', { headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const output = await translateBlocks({ ...provider, platform: false, model: 'standalone-truncation' }, document, blocks, { onInvalidate: ids => invalidated.push(...ids) });
    assert.ok(output.every(item => item.error && !item.text));
    assert.equal(calls, 1);
    assert.ok(invalidated.includes('first'));
    await translateBlocks({ ...provider, platform: false, model: 'standalone-truncation' }, document, blocks);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = previous; }
});

test('a failed stream removes provisional IPC after pending paint receipts settle', async () => {
  const previous = globalThis.fetch;
  await readerStore.clearAll();
  const worker = createBackgroundHarness();
  await worker.chrome.storage.local.set({ readerPlatformUrl: provider.baseUrl, readerTokenOrigin: provider.baseUrl, readerToken: provider.apiKey });
  globalThis.fetch = async (_url, init = {}) => !init.method
    ? Response.json({ cacheIdentity: 'stream-race-config' })
    : new Response(frame({ i: 0, t: 'provisional' }), { headers: { 'content-type': 'application/x-ndjson' } });
  try {
    await worker.dispatch({ type: 'deep-research:translation-start', jobId: 'stream-race', tabId: 1, context: { ...document, full: true, executionMode: 'platform' } });
    await waitFor(async () => (await readerStore.getJob('stream-race'))?.status === 'completed_with_errors');
    const paints = worker.sent.filter(item => ['deep-research:apply-translations', 'deep-research:remove-translations'].includes(item.message.type));
    assert.equal(paints.at(-1).message.type, 'deep-research:remove-translations');
    assert.equal((await readerStore.getJob('stream-race')).appliedTextIds.length, 0);
  } finally { globalThis.fetch = previous; }
});

test('standalone translateBlocks isolates a 503-failing block via single-block fallback without failing healthy siblings', async () => {
  const previous = globalThis.fetch;
  await readerStore.clearCache();
  const threeBlocks = [
    { id: 'b0', text: 'First healthy paragraph.' },
    { id: 'b1', text: 'FAIL_ONCE poison paragraph.' },
    { id: 'b2', text: 'Third healthy paragraph.' },
  ];
  const doc = { url: 'https://article.test/batch-503', title: 'Batch 503', blocks: threeBlocks };
  globalThis.fetch = async (_url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    const userMsg = String(body.messages?.at(-1)?.content || '');
    if (userMsg.includes('FAIL_ONCE')) {
      return Response.json({ error: { message: 'temporary dynamic test rate limit' } }, { status: 503 });
    }
    const text = userMsg.includes('First healthy')
      ? '第一段译文'
      : '第三段译文';
    return Response.json({ choices: [{ message: { content: text } }] });
  };
  try {
    const output = await translateBlocks(
      { platform: false, providerKind: 'custom', baseUrl: 'http://127.0.0.1:41999/v1', apiKey: 'k', model: 'm-503', language: 'zh-CN' },
      doc,
      threeBlocks,
    );
    assert.equal(output[0].text, '第一段译文');
    assert.equal(output[0].error, undefined);
    assert.equal(output[1].text, '');
    assert.match(String(output[1].error || ''), /rate limit|临时/);
    assert.equal(output[2].text, '第三段译文');
    assert.equal(output[2].error, undefined);
  } finally {
    globalThis.fetch = previous;
    await readerStore.clearCache();
  }
});
