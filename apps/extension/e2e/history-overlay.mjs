import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempPath } from './temp-paths.mjs';
import assert from 'node:assert/strict';

// Unified Library tab replaces the retired iframe history overlay. Switching
// between 研读 and 知识库 keeps one React document with zero iframes, reloads
// persisted sessions inline, and preserves global vs. tab-bound panel behavior.
const extensionPath = `${await mkdtemp(tempPath('reader-history-overlay-'))}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = `${extensionPath}/manifest.json`;
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));
const server = createServer((request, response) => {
  const title = request.url === '/b' ? 'Article B' : 'Article A';
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(`<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>An article with enough source words for testing a reader history resume.</p></article></body></html>`);
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(0, '127.0.0.1', resolve);
});
const origin = `http://127.0.0.1:${server.address().port}`;
const executablePath = process.env.CHROME_FOR_TESTING || [
  '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const context = await chromium.launchPersistentContext(tempPath(`reader-history-overlay-profile-${Date.now()}`), {
  executablePath,
  headless: process.env.READER_HEADLESS === '1',
  viewport: { width: 400, height: 900 },
  args: [
    '--enable-extensions',
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN' }));
  await context.route(`${origin}/*`, (route) => {
    const reqUrl = new URL(route.request().url());
    const title = reqUrl.pathname === '/b' ? 'Article B' : 'Article A';
    return route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: `<html><head><title>${title}</title></head><body><article><h1>${title}</h1><p>An article with enough source words for testing a reader history resume.</p></article></body></html>`,
    });
  });

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  // Seed onboardingDismissed + model so TopChrome & Study workspace are active
  await panel.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('deep-research-reader');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').put({ id: 'onboardingDismissed', value: true });
      tx.objectStore('settings').put({ id: 'provider', value: { providerKind: 'custom', baseUrl: 'http://127.0.0.1:65535/v1', model: 'history-e2e', apiKey: 'k' } });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');

  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  const before = panel.url();
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(panel.url(), before, '切换到知识库不应改变面板地址或重新加载');
  assert.equal(await panel.locator('iframe').count(), 0, '统一知识库视图不应使用 iframe');
  await panel.locator('[data-library-subtab="notes"]').waitFor({ state: 'visible' });
  await panel.locator('[data-library-subtab="sessions"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="library-search-input"]').waitFor({ state: 'visible' });

  await panel.locator('[data-nav-tab="study"]').click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });

  const saveTranscript = async (turns) => panel.evaluate(async ({ url, turns }) => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('sessions', 'readwrite');
      transaction.objectStore('sessions').put({
        id: `${url}::v1`, url, title: 'Resume Article A', version: 'v1',
        updatedAt: `2026-11-11T00:0${turns}:00.000Z`,
        discussion: Array.from({ length: turns }, (_, index) => [
          { role: 'user', content: `Question ${index + 1}` },
          { role: 'assistant', content: `Answer ${index + 1}` },
        ]).flat(),
      });
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
  }, { url: `${origin}/a`, turns });

  await saveTranscript(1);
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-library-subtab="sessions"]').click();
  await panel.locator('[data-testid="library-view"]').getByText('2 条消息', { exact: false }).waitFor();

  await saveTranscript(3);
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-library-subtab="sessions"]').click();
  await panel.locator('[data-testid="library-view"]').getByText('6 条消息', { exact: false }).waitFor();

  await panel.locator('[data-testid="library-view"]').getByRole('button', { name: '继续研读', exact: true }).first().click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(new URL(panel.url()).searchParams.has('sourceTab'), false, '普通侧栏恢复会话后仍跟随活动标签页');
  await panel.waitForFunction(() => document.querySelector('[data-testid="chat-stream"]')?.textContent?.includes('Answer 3'));
  for (const turn of ['Question 1', 'Question 2', 'Question 3']) {
    assert.ok((await panel.locator('[data-testid="chat-stream"]').innerText()).includes(turn), `恢复后保留 ${turn}`);
  }

  // Open Article A in a real tab and bind a separate panel to it
  const articleA = await context.newPage();
  await articleA.goto(`${origin}/a`, { waitUntil: 'domcontentloaded' });
  await articleA.bringToFront();
  const sourceTab = await worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ url }))[0];
    if (!tab?.id) throw new Error('missing article A tab');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
    await chrome.storage.session.set({ [`readingWindow:${tab.windowId}`]: true });
    return tab.id;
  }, `${origin}/a`);

  const articleB = await context.newPage();
  await articleB.goto(`${origin}/b`, { waitUntil: 'domcontentloaded' });
  await articleB.bringToFront();
  await worker.evaluate(async (url) => {
    const tab = (await chrome.tabs.query({ url }))[0];
    if (tab?.id) {
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
      await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
    }
  }, `${origin}/b`);
  await panel.waitForFunction(() => document.querySelector('[data-testid="context-ribbon"]')?.textContent?.includes('Article B'), null, { timeout: 10_000 });

  // Deliberately tab-bound panels must keep their original sourceTab binding.
  const bound = await context.newPage();
  await bound.goto(`chrome-extension://${extensionId}/sidepanel.html?sourceTab=${sourceTab}`);
  await bound.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await bound.locator('[data-nav-tab="library"]').click();
  await bound.locator('[data-library-subtab="sessions"]').click();
  await bound.locator('[data-testid="library-view"] article').filter({ hasText: 'Resume Article A' }).first().getByRole('button', { name: '继续研读', exact: true }).click();
  await bound.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(new URL(bound.url()).searchParams.get('sourceTab'), String(sourceTab), '独立绑定窗口恢复后保留原标签页绑定');
  await bound.waitForFunction(() => document.querySelector('[data-testid="context-ribbon"]')?.textContent?.includes('Article A'), null, { timeout: 10_000 });
  await articleB.bringToFront();
  assert.match(await bound.locator('[data-testid="context-ribbon"]').innerText(), /Article A/, '绑定窗口不跟随其他活动标签页');

  console.log(JSON.stringify({
    ok: true,
    checks: [
      'switching between study and unified library keeps one React document with zero iframes',
      'library keeps notes and sessions subtabs plus search',
      'sessions view reflects latest persisted turns',
      'resuming inline switches back to study with full transcript',
      'global panel follows active tabs while bound panel retains sourceTab',
    ],
  }, null, 2));
} finally {
  await context.close();
  await new Promise((resolve) => server.close(resolve));
}
