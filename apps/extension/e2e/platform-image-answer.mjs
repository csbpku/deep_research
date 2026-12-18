import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir, tempPath } from './temp-paths.mjs';

const directory = await mkdtemp(join(tempDir(), 'reader-platform-vision-'));
const requests = [];
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="180"><rect width="400" height="180" fill="white"/><text x="40" y="85" font-size="30">Queue → Workers</text></svg>';
const server = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  if (req.url === '/diagram.svg') { res.setHeader('content-type', 'image/svg+xml'); res.end(svg); return; }
  if (req.url === '/article') { res.setHeader('content-type', 'text/html'); res.end('<article><h1>Worker architecture</h1><p>A queue feeds two workers.</p><img src="/diagram.svg" alt="Queue to workers diagram"></article>'); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  if (req.url === '/api/reading/answer-image') {
    requests.push(JSON.parse(raw));
    const suggestion = JSON.stringify({ answer: `The queue feeds the workers. Turn ${requests.length}.`, evidence: [{ quote: 'A queue feeds two workers.', claim: 'Queue flow' }], limitations: [] });
    if (req.headers.accept?.includes('text/event-stream')) {
      res.setHeader('content-type', 'text/event-stream');
      const split = suggestion.indexOf('Turn');
      res.write(`event: delta\ndata: ${JSON.stringify({ text: suggestion.slice(0, split) })}\n\n`);
      await new Promise(resolve => setTimeout(resolve, 500));
      res.write(`event: delta\ndata: ${JSON.stringify({ text: suggestion.slice(split) })}\n\n`);
      res.end(`event: done\ndata: ${JSON.stringify({ suggestion, truncated: false, finishReason: 'stop' })}\n\n`);
    } else {
      res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ suggestion }));
    }
  } else if (req.url === '/api/reading/me') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, user: { id: 'u1', name: 'Tester' } }));
  } else { res.setHeader('content-type', 'application/json'); res.end('{}'); }
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const extension = `${directory}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url).pathname, extension, { recursive: true });
const manifest = JSON.parse(await readFile(`${extension}/manifest.json`, 'utf8'));
manifest.host_permissions.push('http://127.0.0.1/*');
await writeFile(`${extension}/manifest.json`, JSON.stringify(manifest));
const context = await chromium.launchPersistentContext(`${directory}/profile`, {
  executablePath: process.env.CHROME_FOR_TESTING || chromium.executablePath(),
  headless: true, locale: 'en', viewport: { width: 420, height: 780 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});
try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const article = await context.newPage(); await article.goto(`${origin}/article`);
  const panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await panel.evaluate(async origin => {
    await chrome.storage.local.set({ readerToken: 'test-token', readerTokenOrigin: origin, readerPlatformUrl: origin });
    const request = indexedDB.open('deep-research-reader');
    await new Promise((resolve, reject) => { request.onerror = () => reject(request.error); request.onsuccess = () => {
      const db = request.result; const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({ id: 'onboardingDismissed', value: true });
      tx.objectStore('settings').put({ id: 'readingMode', value: 'platform' });
      tx.objectStore('settings').put({ id: 'platformUrl', value: origin });
      tx.oncomplete = () => { db.close(); resolve(); };
    }; });
  }, origin);
  await panel.reload(); await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await article.bringToFront();
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, article.url());
  await worker.evaluate(async tabId => {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tabId, { type: 'deep-research:request-page' });
  }, tabId);
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  await worker.evaluate(({ tabId, src }) => chrome.tabs.sendMessage(tabId, { type: 'deep-research:select-image', src }), { tabId, src: `${origin}/diagram.svg` });
  await panel.waitForFunction(() => /图示|Figure|Image/u.test(document.querySelector('[data-testid="composer-scope-pill"]')?.textContent || ''), null, { timeout: 10_000 });
  await panel.locator('[data-testid="composer-input"]').fill('Explain this diagram.');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="pending-answer"]').filter({ hasText: 'The queue feeds the workers.' }).waitFor();
  assert.equal(await panel.locator('[data-testid="composer-stop-btn"]').isVisible(), true, 'partial image answer renders before completion');
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'hidden', timeout: 15000 });
  assert.match(await panel.locator('[data-testid="chat-stream"]').innerText(), /Turn 1/);
  await panel.locator('[data-testid="composer-input"]').fill('What feeds the workers?'); await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'hidden', timeout: 15000 });
  await panel.locator('[data-testid="chat-stream"]').filter({ hasText: 'Turn 2' }).waitFor();
  assert.equal(requests.length, 2);
  assert.ok(/^data:image\/(png|jpeg);base64,/u.test(requests[0].imageDataUrl), 'SVG is rasterized before worker/API handoff');
  assert.ok(requests[0].prompt.includes('Write all user-facing JSON fields in en'), 'generic explanation respects the English UI language');
  assert.ok(!Object.hasOwn(requests[0], 'imageUrl') && !Object.hasOwn(requests[0], 'src'));
  assert.ok(requests[1].history.some(turn => turn.content.includes('Turn 1')));
  await panel.setViewportSize({ width: 320, height: 480 });
  const composerGeometry = await panel.locator('[data-testid="composer-send-btn"]').evaluate(el => el.getBoundingClientRect().toJSON());
  const composerBox = await panel.locator('[data-testid="composer"]').evaluate(el => ({ top: el.getBoundingClientRect().top, bottom: el.getBoundingClientRect().bottom, height: el.getBoundingClientRect().height, scrollHeight: el.scrollHeight, maxHeight: getComputedStyle(el).maxHeight }));
  assert.ok(composerGeometry.bottom <= 480, `image context keeps Send inside a short viewport: ${JSON.stringify({ composerGeometry, composerBox })}`);
  await panel.setViewportSize({ width: 420, height: 780 });
  const messages = await panel.locator('[data-testid="chat-stream"] .r-turn').count();
  await panel.locator('[data-testid="clear-scope-btn"]').click();
  assert.equal(await panel.locator('[data-testid="chat-stream"] .r-turn').count(), messages, 'clearing the image preserves chat');
  const snapshots = await worker.evaluate(() => chrome.storage.session.get(null));
  assert.ok(!JSON.stringify(snapshots).includes('data:image/'), 'answer snapshots never persist image bytes');
  console.log(JSON.stringify({ pass: true, requests: requests.length, svgRasterized: true, followupContext: true, chatPreserved: true, noImageBytesInSnapshots: true, directory }));
} finally { await context.close(); await new Promise(resolve => server.close(resolve)); }
