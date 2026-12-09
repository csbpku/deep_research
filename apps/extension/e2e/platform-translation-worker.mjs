import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempDir } from './temp-paths.mjs';

const directory = await mkdtemp(join(tempDir(), 'reader-platform-worker-'));
const calls = [];
const server = createServer(async (req, res) => {
  if (req.url === '/article') {
    res.setHeader('content-type', 'text/html');
    res.end('<article><h1>Platform worker lifecycle</h1>' + Array.from({ length: 286 }, (_, i) => `<p>Source paragraph ${i}: preserve this exact source passage.</p>`).join('') + '</article>'); return;
  }
  if (req.url === '/api/reading/translate' && req.method === 'GET') {
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ cacheIdentity: 'reader-fast-v1', visionCacheIdentity: 'vision-v1' })); return;
  }
  if (req.url === '/api/reading/translate') {
    let raw = ''; for await (const chunk of req) raw += chunk;
    const input = JSON.parse(raw); calls.push({ authorization: req.headers.authorization, blocks: input.blocks.length, firstSource: input.blocks[0].text });
    await new Promise(resolve => setTimeout(resolve, 350));
    res.setHeader('content-type', 'application/x-ndjson');
    for (let i = 0; i < input.blocks.length; i++) res.write(JSON.stringify({ i, t: '译文：' + input.blocks[i].text }) + '\n');
    res.end('{"type":"done","cacheable":true}\n'); return;
  }
  res.setHeader('content-type', 'application/json'); res.end('{}');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const extension = join(directory, 'extension'); await cp(new URL('../.output/chrome-mv3', import.meta.url).pathname, extension, { recursive: true });
const manifest = JSON.parse(await readFile(join(extension, 'manifest.json'), 'utf8'));
manifest.host_permissions.push('http://127.0.0.1/*'); await writeFile(join(extension, 'manifest.json'), JSON.stringify(manifest));
const executablePath = process.env.CHROME_FOR_TESTING || ['/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);
const context = await chromium.launchPersistentContext(join(directory, 'profile'), { executablePath, headless: true,
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`] });
try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  const article = await context.newPage(); await article.goto(origin + '/article');
  const panel = await context.newPage(); await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await worker.evaluate(origin => chrome.storage.local.set({ readerToken: 'reader-fixture-secret', readerTokenOrigin: origin, readerPlatformUrl: origin }), origin);
  await article.bringToFront();
  const tabId = await worker.evaluate(async origin => {
    const [tab] = await chrome.tabs.query({ url: origin + '/article' });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' }); return tab.id;
  }, origin);
  await article.waitForSelector('[data-deep-research-block]');
  await article.evaluate(() => window.scrollTo(0, Math.floor(document.documentElement.scrollHeight / 2)));
  const expectedViewport = await article.evaluate(() => {
    const nodes = [...document.querySelectorAll('[data-deep-research-block]')];
    const index = nodes.findIndex(node => { const rect = node.getBoundingClientRect(); return rect.bottom > 0 && rect.top < innerHeight; });
    return { index, id: nodes[index].dataset.deepResearchBlock, text: nodes[index].textContent.trim() };
  });
  assert.ok(expectedViewport.index > 100 && expectedViewport.index < 200, 'fixture must start in the article middle');
  await panel.evaluate(() => {
    window.__fullDocument = null;
    chrome.runtime.onMessage.addListener(message => { if (message.type === 'deep-research:full-document') window.__fullDocument = message.context; });
  });
  await worker.evaluate(tabId => chrome.tabs.sendMessage(tabId, { type: 'deep-research:request-full-document' }), tabId);
  await panel.waitForFunction(() => window.__fullDocument?.blocks?.length === 287);
  const document = await panel.evaluate(() => ({ ...window.__fullDocument, executionMode: 'platform', targetLanguage: 'zh-CN' }));
  assert.equal(document.visibleBlockIds[0], expectedViewport.id, 'actual viewport must precede nearby offscreen rows');
  assert.equal(document.blocks.length, 287);
  const accepted = await panel.evaluate(({ tabId, document }) => chrome.runtime.sendMessage({ type: 'deep-research:translation-start', jobId: 'platform-close-panel', tabId, context: document }), { tabId, document });
  assert.ok(accepted.ok);
  await panel.close();
  await article.waitForFunction(() => document.querySelectorAll('[data-deep-research-translation]').length === 287, null, { timeout: 30_000 });
  const reopened = await context.newPage(); await reopened.goto(`chrome-extension://${extensionId}/sidepanel.html`);
  await reopened.waitForFunction(async () => {
    const request = indexedDB.open('deep-research-reader');
    return new Promise(resolve => { request.onsuccess = () => { const db = request.result; const query = db.transaction('jobs').objectStore('jobs').get('platform-close-panel'); query.onsuccess = () => { db.close(); resolve(query.result?.status === 'completed'); }; }; });
  });
  const record = await reopened.evaluate(async () => {
    const request = indexedDB.open('deep-research-reader');
    const db = await new Promise(resolve => { request.onsuccess = () => resolve(request.result); });
    const read = store => new Promise(resolve => { const query = db.transaction(store).objectStore(store).get('platform-close-panel'); query.onsuccess = () => resolve(query.result); });
    const result = { job: await read('jobs'), input: await read('taskInputs') }; db.close(); return result;
  });
  assert.equal(record.job.textDone, 287); assert.equal(record.job.failedItems.length, 0);
  assert.equal(record.input, undefined);
  assert.ok(!JSON.stringify(record).includes('reader-fixture-secret'));
  assert.ok(calls.length > 1 && calls.every(call => call.authorization === 'Bearer reader-fixture-secret'));
  assert.equal(calls[0].firstSource, expectedViewport.text, 'first model request must begin in the actual viewport');
  console.log(JSON.stringify({ passed: true, translated: 287, viewportFirstFromMiddle: true, panelClosedDuringTranslation: true, durableCompletion: true, noPersistedCredential: true, calls: calls.length, directory }));
} finally { await context.close(); await new Promise(resolve => server.close(resolve)); }
