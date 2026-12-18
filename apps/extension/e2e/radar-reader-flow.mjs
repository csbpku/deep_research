import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { chromium } from '../../../apps/web/node_modules/@playwright/test/index.mjs';
import { tempPath } from './temp-paths.mjs';

let mockServer = null;
let baseUrl = (process.env.READER_PLATFORM_URL || '').replace(/\/$/u, '');
let item = null;

if (baseUrl) {
  const response = await fetch(`${baseUrl}/api/radar?limit=20`);
  if (!response.ok) throw new Error(`雷达 API 不可用: ${response.status}`);
  const payload = await response.json();
  item = Array.isArray(payload.items)
    ? payload.items.find((candidate) => /^https?:\/\//u.test(String(candidate.url || '')))
    : null;
  if (!item?.id || !item.url) throw new Error('雷达列表没有可打开原文的真实条目');
} else {
  // Disposable local platform + source server when READER_PLATFORM_URL is omitted.
  const radarId = '60000000-0000-4000-8000-000000000001';
  mockServer = createServer((req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    res.setHeader('access-control-allow-origin', '*');
    if (reqUrl.pathname === '/api/radar') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ items: [{ id: radarId, title: 'Bounded Queues', url: `${baseUrl}/source-article` }] }));
      return;
    }
    if (reqUrl.pathname === `/radar/${radarId}`) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(`<html><body><h1>Bounded Queues</h1><button type="button" onclick="window.open('${baseUrl}/source-article?deep-research-source=radar&deep-research-radar=${radarId}', '_blank')">打开原文</button></body></html>`);
      return;
    }
    if (reqUrl.pathname === '/source-article') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Bounded Queues Article</title></head><body><article><h1>Bounded Queues</h1><p>Backpressure protects downstream workers from overload.</p></article></body></html>');
      return;
    }
    if (reqUrl.pathname === '/api/reading/me') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, user: { id: 'u1', name: 'Tester' }, capabilities: { radarSubmit: true, knowledgeSync: true, aiResearch: true } }));
      return;
    }
    if (reqUrl.pathname === '/api/reading/page-brief') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        radar: { summaryId: radarId, tier: 'deep_read', reason: 'Strong concurrency analysis', interpretation: 'Explains bounded queues.', topics: ['concurrency'], detailUrl: `/radar/${radarId}` },
        relatedNotes: [{ id: 'rel-1', title: 'Related queue note', url: `${baseUrl}/source-article`, matchReason: '同一来源' }],
      }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, items: [], sessions: [] }));
  });
  await new Promise((resolve, reject) => {
    mockServer.once('error', reject);
    mockServer.listen(0, '127.0.0.1', resolve);
  });
  baseUrl = `http://127.0.0.1:${mockServer.address().port}`;
  item = { id: radarId, title: 'Bounded Queues', url: `${baseUrl}/source-article` };
}

const extensionRoot = await mkdtemp(tempPath('deep-research-reader-radar-ext-'));
const extensionPath = `${extensionRoot}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = `${extensionPath}/manifest.json`;
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));

const executablePath = process.env.CHROME_FOR_TESTING
  || [
    '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome for Testing，请设置 CHROME_FOR_TESTING');

async function seedProviderAndPlatform(page, originUrl) {
  await page.evaluate(async (platformOrigin) => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onupgradeneeded = () => {
        const db = request.result;
        ['sessions', 'insights', 'annotations', 'settings', 'cache', 'jobs', 'taskInputs']
          .forEach((name) => { if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: 'id' }); });
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('settings', 'readwrite');
      transaction.objectStore('settings').put({ id: 'onboardingDismissed', value: true });
      transaction.objectStore('settings').put({ id: 'readingMode', value: 'platform' });
      transaction.objectStore('settings').put({ id: 'platformUrl', value: platformOrigin });
      transaction.objectStore('settings').put({
        id: 'provider',
        value: {
          providerKind: 'custom',
          baseUrl: 'http://127.0.0.1:65535/v1',
          model: 'reader-e2e-placeholder',
          apiKey: 'reader-e2e-placeholder',
          language: 'zh-CN',
        },
        updatedAt: new Date().toISOString(),
      });
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
    await chrome.storage.local.set({
      readerToken: 'radar-e2e-token',
      readerPlatformUrl: platformOrigin,
      readerTokenOrigin: platformOrigin,
      readerUiLanguage: 'zh-CN',
    });
  }, originUrl);
}

const context = await chromium.launchPersistentContext(tempPath(`deep-research-reader-radar-${Date.now()}`), {
  executablePath,
  headless: process.env.READER_HEADLESS === '1',
  viewport: { width: 1360, height: 900 },
  args: [
    '--enable-extensions',
    `--disable-extensions-except=${extensionPath}`,
    `--load-extension=${extensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

try {
  const serviceWorker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(serviceWorker.url()).host;
  const radar = await context.newPage();
  const radarUrl = `${baseUrl}/radar/${encodeURIComponent(item.id)}`;
  await radar.goto(radarUrl, { waitUntil: 'domcontentloaded' });
  const openSourceButton = radar.getByRole('button', { name: /打开原文|打开 GitHub/u });
  await openSourceButton.waitFor({ state: 'visible', timeout: 20_000 });

  const sourcePromise = context.waitForEvent('page');
  await openSourceButton.click();
  const source = await sourcePromise;
  await source.waitForLoadState('domcontentloaded', { timeout: 30_000 }).catch(() => {});
  if (!source.url().includes('deep-research-source=radar')) {
    throw new Error(`原文 URL 没有保留雷达上下文: ${source.url()}`);
  }

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true', null, { timeout: 15_000 });
  await seedProviderAndPlatform(panel, baseUrl);
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true', null, { timeout: 15_000 });

  const sourceTabId = await serviceWorker.evaluate(async (sourceUrl) => {
    const tabs = await chrome.tabs.query({});
    const tab = tabs.find((candidate) => candidate.url === sourceUrl);
    if (!tab?.id) throw new Error(`找不到原文 tab: ${sourceUrl}`);
    await chrome.runtime.sendMessage({
      type: 'deep-research:page-activation-needed',
      tabId: tab.id,
      windowId: tab.windowId,
      url: tab.url,
      reason: 'permission',
    });
    return tab.id;
  }, source.url());

  const expectedTitles = [await source.title().catch(() => ''), item.title].filter(Boolean);
  await panel.locator('[data-testid="activate-site-btn"]').click();
  await panel.waitForFunction(
    (titles) => {
      const text = document.querySelector('[data-testid="context-ribbon"]')?.textContent || '';
      return Boolean(text) && !text.includes('未打开网页') && (!titles.length || titles.some((title) => text.includes(title)));
    },
    expectedTitles,
    { timeout: 30_000 },
  );
  await panel.locator('[data-testid="composer"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="context-ribbon-btn"]').click();
  await panel.locator('[data-testid="context-drawer"]').waitFor({ state: 'visible' });
  const drawerText = await panel.locator('[data-testid="context-drawer"]').innerText();
  if (mockServer) {
    if (!drawerText.includes('精读')) throw new Error(`抽屉未显示雷达等级“精读”: ${drawerText}`);
    if (!drawerText.includes('Explains bounded queues.')) throw new Error(`抽屉未显示雷达解读: ${drawerText}`);
    if (!drawerText.includes('Related queue note')) throw new Error(`抽屉未显示关联笔记: ${drawerText}`);
  }

  await source.bringToFront();
  const dockState = await source.evaluate(() => {
    const dock = document.querySelector('[data-deep-research-dock]');
    return {
      present: Boolean(dock),
      rightGap: dock ? innerWidth - dock.getBoundingClientRect().right : null,
      statusToastHost: Boolean(document.querySelector('[data-deep-research-status]')),
    };
  });
  if (!dockState.present || dockState.rightGap < 0) throw new Error(`原文页右侧入口不可见: ${JSON.stringify(dockState)}`);

  console.log(JSON.stringify({
    ok: true,
    radarId: item.id,
    radarTitle: item.title,
    sourceUrl: source.url(),
    extensionId,
    sourceTabId,
    originalOpened: true,
    dock: dockState,
  }, null, 2));
} finally {
  await context.close();
  if (mockServer) await new Promise((resolve) => mockServer.close(resolve));
}
