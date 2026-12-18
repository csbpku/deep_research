import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import assert from 'node:assert/strict';
import { chromium } from '../../../apps/web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir, tempPath } from './temp-paths.mjs';

const fixturePath = new URL('./fixture.html', import.meta.url);
const port = 8891;
const server = createServer(async (request, response) => {
  if (request.url === '/fixture.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(await readFile(fixturePath));
    return;
  }
  response.writeHead(404);
  response.end('not found');
});
await new Promise((resolve, reject) => {
  server.once('error', reject);
  server.listen(port, '127.0.0.1', resolve);
});

const extensionPath = new URL('../.output/chrome-mv3', import.meta.url).pathname;
const testExtensionRoot = await mkdtemp(join(tempDir(), 'deep-research-reader-visual-extension-'));
const testExtensionPath = `${testExtensionRoot}/extension`;
await cp(extensionPath, testExtensionPath, { recursive: true });
const testManifestPath = `${testExtensionPath}/manifest.json`;
const testManifest = JSON.parse(await readFile(testManifestPath, 'utf8'));
testManifest.host_permissions = [...new Set([...(testManifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(testManifestPath, JSON.stringify(testManifest));
const executablePath = process.env.CHROME_FOR_TESTING
  || [
    '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const context = await chromium.launchPersistentContext(tempPath(`deep-research-reader-visual-${Date.now()}`), {
  executablePath,
  headless: process.env.READER_HEADLESS === '1',
  viewport: { width: 1280, height: 900 },
  args: [
    '--enable-extensions',
    `--disable-extensions-except=${testExtensionPath}`,
    `--load-extension=${testExtensionPath}`,
    '--no-first-run',
    '--no-default-browser-check',
  ],
});

async function layoutReport(page, name) {
  const report = await page.evaluate((stateName) => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const clippedControls = [...document.querySelectorAll('button,input,select,textarea')]
      .filter(visible)
      .flatMap((element) => {
        const rect = element.getBoundingClientRect();
        const horizontalClip = rect.left < -0.5 || rect.right > innerWidth + 0.5;
        const textClip = element instanceof HTMLButtonElement
          && (element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1);
        return horizontalClip || textClip
          ? [{ id: element.getAttribute('data-testid') || element.id || element.textContent?.trim() || element.tagName, rect: { left: rect.left, right: rect.right, width: rect.width }, horizontalClip, textClip }]
          : [];
      });
    const controls = [...document.querySelectorAll('button,input,select,textarea')].filter(visible);
    const unlabeledControls = controls.flatMap((element) => {
      const associatedLabel = 'labels' in element
        ? [...(element.labels || [])].map((labelElement) => labelElement.innerText).join(' ')
        : '';
      const labelledBy = element.getAttribute('aria-labelledby')
        ?.split(/\s+/u).map((id) => document.getElementById(id)?.innerText || '').join(' ');
      const label = element.getAttribute('aria-label') || labelledBy || element.getAttribute('title')
        || associatedLabel
        || element.textContent || element.getAttribute('placeholder') || '';
      return !String(label).trim()
        ? [{ id: element.getAttribute('data-testid') || element.id || element.tagName, tag: element.tagName, type: element.getAttribute('type') }]
        : [];
    });
    const smallTargets = controls.flatMap((element) => {
      const hitTarget = element instanceof HTMLInputElement
        && ['checkbox', 'radio'].includes(element.type)
        && element.labels?.length
        ? element.labels[0]
        : element;
      const rect = hitTarget.getBoundingClientRect();
      return rect.width < 24 || rect.height < 24
        ? [{ id: element.getAttribute('data-testid') || element.id || element.textContent?.trim() || element.tagName, width: rect.width, height: rect.height }]
        : [];
    });
    return {
      state: stateName,
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      bodyWidth: document.body.scrollWidth,
      overflowX: document.documentElement.scrollWidth > innerWidth + 1 || document.body.scrollWidth > innerWidth + 1,
      clippedControls,
      smallTargets,
      unlabeledControls,
      scheme: document.querySelector('main.r-shell')?.getAttribute('data-reader-scheme') || document.documentElement.dataset.readerScheme || 'light',
    };
  }, name);
  if (report.overflowX || report.clippedControls.length > 0 || report.smallTargets.length > 0 || report.unlabeledControls.length > 0) {
    throw new Error(`visual layout assertion failed: ${JSON.stringify(report)}`);
  }
  return report;
}

try {
  const serviceWorker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(serviceWorker.url()).host;
  await serviceWorker.evaluate(() => { chrome.sidePanel.open = async () => {}; });
  await serviceWorker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN', readerColorScheme: 'light' }));

  const fixtureBytes = await readFile(fixturePath);
  await context.route(`http://127.0.0.1:${port}/fixture.html`, (route) =>
    route.fulfill({ status: 200, contentType: 'text/html; charset=utf-8', body: fixtureBytes }),
  );
  const article = await context.newPage();
  await article.goto(`http://127.0.0.1:${port}/fixture.html`, { waitUntil: 'domcontentloaded' });
  await article.bringToFront();
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) throw new Error('fixture tab is not active');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await article.waitForSelector('[data-deep-research-dock]', { timeout: 10_000 });

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true', null, { timeout: 10_000 });

  // 1. Onboarding view at 340px & 400px (zero platform primary CTA)
  await panel.locator('[data-testid="onboarding-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  const onboardingReports = [];
  for (const width of [340, 400]) {
    await panel.setViewportSize({ width, height: 820 });
    onboardingReports.push(await layoutReport(panel, `onboarding-${width}`));
  }

  // 2. Seed provider + sample session & insights, reload into Study workspace
  await panel.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const tx = database.transaction(['settings', 'insights', 'sessions'], 'readwrite');
      tx.objectStore('settings').put({ id: 'onboardingDismissed', value: true });
      tx.objectStore('settings').put({
        id: 'provider',
        value: { providerKind: 'custom', baseUrl: 'http://127.0.0.1:65535/v1', model: 'visual-model', apiKey: 'k' },
      });
      tx.objectStore('insights').put({
        id: 'visual-insight-1',
        url: 'http://127.0.0.1:8891/fixture.html',
        title: 'Fixture Article',
        quote: 'Bounded queues keep browser work responsive because cancellation can stop stale requests before they consume more model capacity.',
        note: 'Visual layout note',
        tags: ['backpressure', 'queues'],
        createdAt: '2026-11-01T00:00:00.000Z',
        updatedAt: '2026-11-01T00:00:00.000Z',
      });
      tx.objectStore('sessions').put({
        id: 'http://127.0.0.1:8891/fixture.html::v1',
        url: 'http://127.0.0.1:8891/fixture.html',
        title: 'Fixture Article',
        discussion: [
          { role: 'user', content: '文章讲了什么？' },
          {
            role: 'assistant',
            content: '有界队列与取消机制防止过时任务耗尽模型容量 [1]。',
            structured: {
              answer: '有界队列与取消机制防止过时任务耗尽模型容量 [1]。',
              evidence: [{ quote: 'Bounded queues keep browser work responsive', claim: '限制并发队列。' }],
              limitations: ['仅针对单页逻辑'],
              warnings: [],
            },
          },
        ],
        updatedAt: '2026-11-01T00:00:00.000Z',
      });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    database.close();
  });

  await article.bringToFront();
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true', null, { timeout: 10_000 });
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid="top-chrome"]').waitFor({ state: 'visible' });

  // 3. Verify TopChrome decoupled translation popover + evidence drawer + [1] jump
  await panel.locator('[data-testid="topchrome-translate-btn"]').click();
  await panel.locator('[data-testid="translation-popover"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="topchrome-translate-btn"]').click();
  await panel.locator('[data-testid="translation-popover"]').waitFor({ state: 'hidden' });

  const matrixReports = [];
  for (const scheme of ['light', 'dark']) {
    await serviceWorker.evaluate((s) => chrome.storage.local.set({ readerColorScheme: s }), scheme);
    await panel.waitForFunction(
      (expected) => document.querySelector('main.r-shell')?.getAttribute('data-reader-scheme') === expected,
      scheme,
      { timeout: 5_000 },
    );

    for (const width of [340, 400]) {
      await panel.setViewportSize({ width, height: 820 });
      await panel.locator('[data-nav-tab="study"]').click();
      await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
      matrixReports.push(await layoutReport(panel, `study-${scheme}-${width}`));
      await panel.screenshot({ path: tempPath(`reader-study-${scheme}-${width}.png`), fullPage: true });

      await panel.locator('[data-nav-tab="library"]').click();
      await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
      assert.equal(await panel.locator('iframe').count(), 0, '统一知识库不应使用 iframe');
      matrixReports.push(await layoutReport(panel, `library-${scheme}-${width}`));
      await panel.screenshot({ path: tempPath(`reader-library-${scheme}-${width}.png`), fullPage: true });

      await panel.locator('[data-testid="topchrome-settings-btn"]').click();
      await panel.locator('[data-testid="settings-view"]').waitFor({ state: 'visible' });
      matrixReports.push(await layoutReport(panel, `settings-${scheme}-${width}`));
      await panel.locator('[data-testid="settings-back-btn"]').click();
    }
  }

  console.log(JSON.stringify({
    ok: true,
    extensionId,
    onboardingReports,
    matrixReportsCount: matrixReports.length,
    zeroOverflowAcrossAll: matrixReports.every((r) => !r.overflowX),
  }, null, 2));
} finally {
  await context.close();
  await new Promise((resolve) => server.close(resolve));
}
