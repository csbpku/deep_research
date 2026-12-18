import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { chromium } from '../../../apps/web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir, tempPath } from './temp-paths.mjs';
import { configureProvider } from './panel-actions.mjs';

const port = 8892;
const fixturePath = new URL('./fixture.html', import.meta.url);
const fakeProvider = new URL('./fake-openai.mjs', import.meta.url).pathname;
// This test restores a chat session and expects the reader to recognise the
// very same page version. The shared fixture appends a paragraph a moment
// after load, so the fingerprint taken while selecting a passage can differ
// from the one taken when the panel resumes. Strip the timer so the page is
// deterministic; dynamic content has its own coverage in the matrix test.
const fixtureHtml = (await readFile(fixturePath, 'utf8')).replace(/<script>[\s\S]*?<\/script>/u, '');
const fixtureServer = createServer(async (request, response) => {
  if (request.url === '/fixture.html') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(fixtureHtml);
    return;
  }
  response.writeHead(404);
  response.end('not found');
});
await new Promise((resolve, reject) => {
  fixtureServer.once('error', reject);
  fixtureServer.listen(port, '127.0.0.1', resolve);
});

const provider = spawn(process.execPath, [fakeProvider], { stdio: ['ignore', 'pipe', 'pipe'] });
const executablePath = process.env.CHROME_FOR_TESTING
  || [
    '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const extensionPath = new URL('../.output/chrome-mv3', import.meta.url).pathname;
const testExtensionPath = `${await mkdtemp(join(tempDir(), 'deep-research-reader-history-extension-'))}/extension`;
await cp(extensionPath, testExtensionPath, { recursive: true });
const testManifestPath = `${testExtensionPath}/manifest.json`;
const testManifest = JSON.parse(await readFile(testManifestPath, 'utf8'));
// The fixture and the spawned fake provider use different ports; grant the
// loopback origin once so saving the provider does not need a prompt.
testManifest.host_permissions = [...new Set([...(testManifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(testManifestPath, JSON.stringify(testManifest));
const profilePath = tempPath(`deep-research-reader-history-${Date.now()}`);
const context = await chromium.launchPersistentContext(profilePath, {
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

try {
  const serviceWorker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(serviceWorker.url()).host;
  const article = await context.newPage();
  await article.goto(`http://127.0.0.1:${port}/fixture.html`, { waitUntil: 'domcontentloaded' });
  await article.bringToFront();
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) throw new Error('fixture tab is not active');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });

  const panel = await context.newPage();
  // The panel binds to the article through `sourceTab`. Opening it without
  // that binding leaves the panel looking at the extension page itself,
  // which reports "当前页面不支持阅读".
  const articleTabId = await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:8892/*' });
    return tab?.id ?? null;
  });
  if (!articleTabId) throw new Error('fixture tab is not available');
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html?sourceTab=${articleTabId}`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true', null, { timeout: 10_000 });
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:8892/*' });
    if (!tab?.id) throw new Error('fixture tab is not available after opening the panel');
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await article.waitForTimeout(1_200);
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:8892/*' });
    if (!tab?.id) throw new Error('fixture tab is not available after dynamic content settles');
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await configureProvider(panel, { url: 'http://127.0.0.1:8799/v1', model: 'fake-reader', key: 'test-key' });
  await panel.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible', timeout: 10_000 });
  if (await panel.locator('[data-testid="settings-back-btn"]').count()) {
    await panel.locator('[data-testid="settings-back-btn"]').click();
  }
  await article.bringToFront();
  await serviceWorker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'http://127.0.0.1:8892/*' });
    if (!tab?.id) throw new Error('fixture tab is not available');
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid="study-empty-starter"]').waitFor({ state: 'visible', timeout: 10_000 });
  if (!(await panel.locator('[data-testid="study-empty-starter"]').innerText()).includes('文章讲了什么？')) {
    throw new Error('页面初始状态缺少“文章讲了什么？”入口');
  }

  const selectedQuote = await article.evaluate(() => {
    const node = document.querySelector('#target');
    if (!node) throw new Error('fixture target paragraph is missing');
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    return (node.textContent || '').trim();
  });
  await panel.waitForFunction(() => document.querySelector('[data-testid="composer-scope-pill"]')?.textContent?.includes('选段'), null, { timeout: 10_000 });
  await panel.locator('[data-testid="topchrome-summary-btn"]').click();
  await panel.locator('[data-testid="chat-stream"] .r-turn-assistant').first().waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid="clear-scope-btn"]').click();
  await panel.waitForFunction(() => (document.querySelector('[data-testid="composer-scope-row"]')?.textContent || '').includes('整篇正文'), null, { timeout: 5_000 });
  await article.bringToFront();
  await article.evaluate(() => {
    const node = document.querySelector('#target');
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await panel.waitForFunction(() => document.querySelector('[data-testid="composer-scope-pill"]')?.textContent?.includes('选段'), null, { timeout: 10_000 });
  await panel.locator('[data-testid="composer-input"]').fill('如果队列容量很小，会有什么取舍？');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="chat-stream"] .r-turn-assistant').nth(1).waitFor({ state: 'visible', timeout: 10_000 });

  // A page action is delivered to the active tab's content script, so the
  // article has to be in front.
  await article.bringToFront();
  await serviceWorker.evaluate(async () => {
    await chrome.runtime.sendMessage({ type: 'deep-research:page-action', action: 'summary' });
  });
  await panel.locator('[data-testid="chat-stream"] .r-turn-assistant').nth(2).waitFor({ state: 'visible', timeout: 10_000 });
  const lastEvidenceToggle = panel.locator('[data-testid^="evidence-toggle-"]').last();
  await lastEvidenceToggle.click();
  await panel.locator('[data-testid^="evidence-item-"]').first().waitFor({ state: 'visible', timeout: 5_000 });
  await article.bringToFront();
  await panel.locator('[data-testid^="evidence-locate-"]').first().click();
  await article.waitForFunction(() => Boolean(document.querySelector('#target')?.style.outline), null, { timeout: 5_000 });

  // Unified Library tab replaces legacy #history-overlay / reading-history.html iframe.
  const pageCountBeforeHistory = context.pages().length;
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  if (context.pages().length !== pageCountBeforeHistory || panel.frames().some((f) => f.url().includes('reading-history.html'))) {
    throw new Error('打开知识库不应创建新标签页或加载废弃 history iframe');
  }
  if (await panel.locator('[data-library-subtab="notes"]').getAttribute('aria-selected') !== 'true') {
    throw new Error('知识库默认子标签应为笔记与摘录');
  }
  await panel.locator('[data-library-subtab="sessions"]').click();
  if (await panel.locator('[data-library-subtab="sessions"]').getAttribute('aria-selected') !== 'true') {
    throw new Error('切换到阅读会话子标签失败');
  }
  const sessionCard = panel.locator('[data-testid^="library-session-"]').first();
  await sessionCard.waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid^="library-resume-"]').first().click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  const resumedMessages = await panel.locator('[data-testid="chat-stream"] .r-turn').count();
  if (resumedMessages !== 6) {
    throw new Error(`恢复会话消息数不完整：${resumedMessages}`);
  }

  await article.bringToFront();
  await article.evaluate(() => {
    const paragraph = document.querySelector('#target');
    if (!paragraph) throw new Error('fixture target paragraph is missing before version-change regression');
    paragraph.append(' Content changed after the previous discussion.');
  });
  await panel.locator('[data-testid="stale-session-banner"]').waitFor({ state: 'visible', timeout: 10_000 });
  const afterContentChange = await panel.evaluate(() => ({
    messages: document.querySelectorAll('[data-testid="chat-stream"] .r-turn').length,
    scope: document.querySelector('[data-testid="composer-scope-pill"]')?.textContent || '',
    staleBanner: document.querySelector('[data-testid="stale-session-banner"]')?.textContent || '',
  }));
  if (afterContentChange.messages !== 6) throw new Error(`page version change discarded the chat transcript: ${JSON.stringify(afterContentChange)}`);
  if (afterContentChange.scope.includes('选段')) throw new Error(`stale selection scope was not reset: ${JSON.stringify(afterContentChange)}`);
  await panel.locator('[data-testid="composer-input"]').fill('结合更新后的正文继续回答。');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="chat-stream"] .r-turn-assistant').nth(3).waitFor({ state: 'visible', timeout: 10_000 });
  if (await panel.locator('[data-testid="chat-stream"] .r-turn').count() !== 8) {
    throw new Error('the reader could not continue the preserved conversation after a page version change');
  }

  console.log(JSON.stringify({ ok: true, selectedQuoteLen: selectedQuote.length, resumedMessages, continuedInSidePanel: true, afterContentChange }, null, 2));
} finally {
  await context.close();
  provider.kill('SIGTERM');
  await new Promise((resolve) => fixtureServer.close(resolve));
}
