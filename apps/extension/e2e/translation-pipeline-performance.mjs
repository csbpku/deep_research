// Real MV3 worker + real IndexedDB/IPC/content DOM, controlled provider latency.
// This measures system overhead, not a live model's semantic quality or decode speed.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, readFile, mkdtemp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempDir } from './temp-paths.mjs';
import { estimateTokens } from '../src/lib/cost-estimate.js';

const artifact = await mkdtemp(join(tempDir(), 'reader-pipeline-perf-'));
const paths = process.env.READER_BASELINE_EXTENSION
  ? [['before', resolve(process.env.READER_BASELINE_EXTENSION)], ['after', new URL('../.output/chrome-mv3', import.meta.url).pathname]]
  : [['after', new URL('../.output/chrome-mv3', import.meta.url).pathname]];
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
let model = { calls: 0, inputChars: 0, estimatedInputTokens: 0, active: 0, peak: 0 };
const paragraph = i => `Section ${i}: A durable queue keeps source identity and cancellation correct. ${'A bounded worker avoids repeated context, preserves exact evidence and delivers complete paragraphs. '.repeat(3)}`;
const html = `<!doctype html><meta charset="utf-8"><title>287 block Reader performance fixture</title><style>article{max-width:720px;margin:auto;font:16px/1.5 sans-serif}p{margin:16px 0}</style><article><h1>Reader architecture performance</h1>${Array.from({ length: 286 }, (_, i) => `<p>${paragraph(i)}</p>`).join('')}</article>`;
const server = createServer(async (request, response) => {
  if (!request.url.endsWith('/chat/completions')) { response.setHeader('content-type', 'text/html'); response.end(html); return; }
  let raw = ''; for await (const chunk of request) raw += chunk;
  const input = JSON.parse(raw); const content = input.messages.at(-1).content;
  const batch = content.includes('<<<TRANSLATION_BATCH>>>') ? JSON.parse(content.split('<<<TRANSLATION_BATCH>>>\n')[1]).blocks : null;
  const single = batch ? '' : content.match(/<<<SOURCE_TEXT>>>\n([\s\S]*?)\n<<<END_SOURCE_TEXT>>>/u)?.[1];
  assert.ok(batch || single);
  model.calls++; model.inputChars += input.messages.reduce((sum, item) => sum + item.content.length, 0);
  model.estimatedInputTokens += input.messages.reduce((sum, item) => sum + estimateTokens(item.content), 0);
  model.active++; model.peak = Math.max(model.peak, model.active);
  const items = batch || [{ id: 'single', text: single }];
  try {
    // Same per-character decode and first-token latency in both variants.
    if (input.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
      await pause(100);
      for (let i = 0; i < items.length; i++) {
        await pause(items[i].text.length * .15);
        const line = JSON.stringify({ i, t: `译文：${items[i].text}` }) + '\n';
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: line } }] })}\n\n`);
      }
      response.end(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`);
    } else {
      await pause(100 + items.reduce((sum, item) => sum + item.text.length, 0) * .15);
      const text = batch ? JSON.stringify({ translations: batch.map(item => ({ id: item.id, text: `译文：${item.text}` })) }) : `译文：${single}`;
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: 'stop' }] }));
    }
  } finally { model.active--; }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const executablePath = process.env.CHROME_FOR_TESTING || ['/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);
const reports = [];
try {
  for (const [variant, source] of paths) {
    // Keep the production bundle immutable; only the isolated test copy gains loopback access.
    const extension = join(artifact, `${variant}-extension`);
    await cp(source, extension, { recursive: true });
    const manifestPath = join(extension, 'manifest.json');
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
    await writeFile(manifestPath, JSON.stringify(manifest));
    const profile = await mkdtemp(join(artifact, variant + '-'));
    const context = await chromium.launchPersistentContext(profile, {
      executablePath, headless: process.env.READER_HEADLESS !== '0', viewport: { width: 1280, height: 900 },
      args: ['--enable-extensions', `--disable-extensions-except=${extension}`, `--load-extension=${extension}`, '--no-first-run', '--no-default-browser-check'],
    });
    try {
      const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
      const id = new URL(worker.url()).host;
      const page = await context.newPage(); await page.goto(origin + '/article');
      const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
      await panel.evaluate(async origin => {
        const open = indexedDB.open('deep-research-reader');
        const db = await new Promise((resolve, reject) => { open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error); });
        const transaction = db.transaction('settings', 'readwrite');
        transaction.objectStore('settings').put({ id: 'provider', value: { baseUrl: origin + '/v1', model: 'controlled-reader', apiKey: 'test-fixture', language: 'zh-CN' }, updatedAt: new Date().toISOString() });
        await new Promise((resolve, reject) => { transaction.oncomplete = resolve; transaction.onerror = reject; }); db.close();
        window.__perfMessages = [];
        chrome.runtime.onMessage.addListener(message => { window.__perfMessages.push(message); });
      }, origin);
      await page.bringToFront();
      const tabId = await worker.evaluate(async origin => {
        const [tab] = await chrome.tabs.query({ url: origin + '/article' });
        await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
        await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-full-document' });
        return tab.id;
      }, origin);
      await panel.waitForFunction(() => window.__perfMessages.some(message => message.type === 'deep-research:full-document'));
      const document = await panel.evaluate(() => window.__perfMessages.find(message => message.type === 'deep-research:full-document').context);
      assert.equal(document.blocks.length, 287);
      await worker.evaluate(() => {
        globalThis.__perf = { transactions: 0, opens: 0, ipc: 0 };
        const transact = IDBDatabase.prototype.transaction; const open = IDBFactory.prototype.open;
        IDBDatabase.prototype.transaction = function (...args) { globalThis.__perf.transactions++; return transact.apply(this, args); };
        IDBFactory.prototype.open = function (...args) { globalThis.__perf.opens++; return open.apply(this, args); };
        const send = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = function (...args) { if (args[1]?.type === 'deep-research:apply-translations') globalThis.__perf.ipc++; return send.apply(this, args); };
      });
      for (const temperature of ['cold', 'warm']) {
        if (temperature === 'warm') {
          await worker.evaluate(tabId => chrome.tabs.sendMessage(tabId, { type: 'deep-research:restore-translations', silent: true }).catch(() => {}), tabId);
          await page.waitForFunction(() => !document.querySelector('[data-deep-research-translation]'));
        }
        model = { calls: 0, inputChars: 0, estimatedInputTokens: 0, active: 0, peak: 0 };
        await worker.evaluate(() => { globalThis.__perf = { transactions: 0, opens: 0, ipc: 0 }; });
        const trace = []; const session = await context.newCDPSession(page);
        session.on('Tracing.dataCollected', ({ value }) => trace.push(...value));
        await session.send('Tracing.start', { categories: 'devtools.timeline,disabled-by-default-devtools.timeline,disabled-by-default-devtools.timeline.stack', transferMode: 'ReportEvents' });
        await page.evaluate(() => {
          const required = [...document.querySelectorAll('[data-deep-research-block]')].filter(node => { const rect = node.getBoundingClientRect(); return rect.bottom > 0 && rect.top < innerHeight; }).map(node => node.dataset.deepResearchBlock);
          window.__timing = { start: performance.now(), first: null, firstScreen: null };
          window.__observer = new MutationObserver(() => {
            const ids = new Set([...document.querySelectorAll('[data-deep-research-translation-for]')].map(node => node.dataset.deepResearchTranslationFor));
            if (ids.size && window.__timing.first === null) window.__timing.first = performance.now() - window.__timing.start;
            if (required.every(id => ids.has(id)) && window.__timing.firstScreen === null) window.__timing.firstScreen = performance.now() - window.__timing.start;
          });
          window.__observer.observe(document.querySelector('article'), { childList: true, subtree: true });
        });
        const jobId = `perf-${variant}-${temperature}`;
        await panel.evaluate(({ jobId, tabId, context }) => chrome.runtime.sendMessage({ type: 'deep-research:translation-start', jobId, tabId, context: { ...context, targetLanguage: 'zh-CN', executionMode: 'local' } }), { jobId, tabId, context: document });
        await panel.waitForFunction(jobId => window.__perfMessages.some(message => message.type === 'deep-research:translation-complete' && message.jobId === jobId), jobId, { timeout: 120_000 });
        const completion = await panel.evaluate(jobId => window.__perfMessages.find(message => message.type === 'deep-research:translation-complete' && message.jobId === jobId), jobId);
        assert.equal(completion.job.status, 'completed', JSON.stringify(completion.failures));
        const timing = await page.evaluate(() => { window.__observer.disconnect(); return { ...window.__timing, total: performance.now() - window.__timing.start, rendered: document.querySelectorAll('[data-deep-research-translation]').length }; });
        assert.equal(timing.rendered, 287);
        const ended = new Promise(resolve => session.once('Tracing.tracingComplete', resolve));
        await session.send('Tracing.end'); await ended; await session.detach();
        const counters = await worker.evaluate(() => globalThis.__perf);
        const layouts = trace.filter(item => item.name === 'Layout');
        const forcedLayouts = layouts.filter(item => item.args?.beginData?.stackTrace?.length);
        await writeFile(join(artifact, `${variant}-${temperature}-trace.json`), JSON.stringify({ traceEvents: trace }));
        reports.push({ variant, temperature, ...timing, ...counters, ...model, layouts: layouts.length, forcedLayoutsWithStack: forcedLayouts.length });
      }
    } finally { await context.close(); }
  }
  const report = { blocks: 287, fixture: 'generated technical article', provider: 'controlled 100ms TTFB + .15ms/source character, identical both variants', baseline: process.env.READER_BASELINE_EXTENSION || null, reports, artifact };
  await writeFile(join(artifact, 'results.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
} finally { await new Promise(resolve => server.close(resolve)); }
