import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { chromium, expect } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempDir } from './temp-paths.mjs';

const calls = [];
const saves = [];
let rejectNext = false;
const server = createServer(async (request, response) => {
  response.setHeader('access-control-allow-origin', '*');
  response.setHeader('access-control-allow-headers', 'content-type, authorization');
  if (request.method === 'OPTIONS') { response.writeHead(204); response.end(); return; }
  if (request.url === '/article') {
    response.setHeader('content-type', 'text/html; charset=utf-8');
    response.end('<html lang="en"><title>Selection fixture</title><main><article><h1>Bounded work</h1><p id="first">A bounded queue keeps browser work responsive.</p><p id="second">Cancellation stops stale requests before they consume model capacity.</p></article></main></html>');
    return;
  }
  if (request.url === '/api/reading/me') {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify({
      ok: true,
      user: { id: 'u1', name: 'Tester', email: 't@example.test' },
      capabilities: { radarSubmit: true, knowledgeSync: true, aiResearch: true },
    }));
    return;
  }
  if (request.url === '/api/reading/answer/stream') {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw);
    calls.push(input);
    const { body, selection } = input.context;
    const valid = selection?.quote === body.slice(selection.startOffset, selection.endOffset)
      && selection.contentHash === createHash('sha256').update(body).digest('hex');
    if (!valid || rejectNext) {
      rejectNext = false;
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ code: 'VALIDATION_FAILED', message: '原文摘录与锚点位置不一致，请重新选择原文', requestId: 'selection-validation-test' }));
      return;
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('event: delta\ndata: {"text":"正在解释选段"}\n\n');
    setTimeout(() => response.end(`event: done\ndata: ${JSON.stringify({ reading: {
      answer: '有界队列与取消机制共同限制过期工作。', evidence: [{ quote: selection.quote, claim: '原文描述队列与取消机制。' }],
      background: '', inference: '', limitations: [], warnings: [],
    } })}\n\n`), 200);
    return;
  }
  if (request.url === '/api/reading/save') {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    saves.push(JSON.parse(raw));
    response.writeHead(201, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ ok: true, draft: { id: '10000000-0000-4000-8000-000000000001' } }));
    return;
  }
  response.writeHead(200, { 'content-type': 'application/json' });
  response.end(JSON.stringify({ ok: true, sessions: [], insights: [], items: [], relatedNotes: [] }));
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const origin = `http://127.0.0.1:${server.address().port}`;
const root = await mkdtemp(join(tempDir(), 'reader-selection-explain-'));
const extensionPath = join(root, 'extension');
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = join(extensionPath, 'manifest.json');
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));
const executablePath = process.env.CHROME_FOR_TESTING || [
  '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);
assert.ok(executablePath, 'Set CHROME_FOR_TESTING to an installed Chrome binary');
const browser = await chromium.launchPersistentContext(join(root, 'profile'), {
  executablePath, headless: process.env.READER_HEADLESS === '1', viewport: { width: 1280, height: 900 },
  args: ['--enable-extensions', `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, '--no-first-run', '--no-default-browser-check'],
});

let testedPanel;
try {
  const worker = browser.serviceWorkers()[0] || await browser.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => { chrome.sidePanel.open = async () => {}; });
  const article = await browser.newPage();
  await article.goto(`${origin}/article`);
  await article.bringToFront();
  const tabId = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    return tab.id;
  });
  const panel = await browser.newPage();
  const panelUrl = `chrome-extension://${extensionId}/sidepanel.html?sourceTab=${tabId}`;
  await panel.goto(panelUrl);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  // Seed authenticated platform settings; PKCE has a separate E2E.
  await panel.evaluate(async (originUrl) => {
    const database = await new Promise((resolve, reject) => {
      const open = indexedDB.open('deep-research-reader');
      open.onsuccess = () => resolve(open.result); open.onerror = () => reject(open.error);
    });
    const transaction = database.transaction('settings', 'readwrite');
    for (const [id, value] of Object.entries({ readingMode: 'platform', platformUrl: originUrl, onboardingDismissed: true })) {
      transaction.objectStore('settings').put({ id, value });
    }
    await new Promise((resolve, reject) => { transaction.oncomplete = resolve; transaction.onerror = () => reject(transaction.error); });
    database.close();
    await chrome.storage.local.set({ readerToken: 'selection-e2e-token', readerPlatformUrl: originUrl, readerTokenOrigin: originUrl, readerUiLanguage: 'zh-CN' });
  }, origin);
  await panel.close();

  // 1. Cross-paragraph selection -> Toolbar -> Quick Popover (explain + highlight-save + promote)
  await article.bringToFront();
  await worker.evaluate(() => {
    chrome.runtime.onMessage.addListener((message) => {
      if (message.type === 'deep-research:from-page' && message.payload?.type === 'deep-research:selection') {
        globalThis.readerSelectionTestContext = message.payload.context;
      }
    });
  });
  await article.evaluate(() => {
    const range = document.createRange();
    range.setStartBefore(document.querySelector('#first'));
    range.setEndAfter(document.querySelector('#second'));
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.querySelector('#second').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await article.locator('[data-deep-research-toolbar]').waitFor();
  await expect.poll(() => worker.evaluate(() => Boolean(globalThis.readerSelectionTestContext?.selection?.quote))).toBe(true);
  const selectedContext = await worker.evaluate(() => globalThis.readerSelectionTestContext);
  assert.ok(selectedContext.selection.quote.includes('\n\n'));

  // Trigger In-Page Quick Popover explain
  await article.locator('[data-deep-research-toolbar] button[data-action="explain"]').click();
  await article.locator('[data-deep-research-quick-popover]').waitFor({ state: 'visible' });
  await article.waitForFunction(() => {
    const host = document.querySelector('[data-deep-research-quick-popover]');
    return host?.shadowRoot?.querySelector('.popover')?.getAttribute('data-quick-state') === 'ready';
  }, null, { timeout: 10_000 });
  const quickText = await article.evaluate(() =>
    document.querySelector('[data-deep-research-quick-popover]')?.shadowRoot?.querySelector('.body')?.textContent || '',
  );
  assert.match(quickText, /有界队列与取消机制/);
  assert.equal(calls.length, 1);

  // One-click highlight-save inside Quick Popover highlights page & saves record
  await article.locator('[data-deep-research-quick-popover] [data-quick-action="highlight-save"]').click();
  await article.waitForFunction(() => document.querySelectorAll('[data-deep-research-annotation-highlight] span').length >= 1, null, { timeout: 10_000 });
  assert.equal(saves.length, 1);

  // Promote from Quick Popover -> cold panel replay & sidepanel turn
  await article.locator('[data-deep-research-quick-popover] [data-quick-action="promote"]').click();
  await article.locator('[data-deep-research-quick-popover]').waitFor({ state: 'detached' });

  // 2. Cold-start panel replay via readerPendingSelectionAction
  await worker.evaluate(async ({ tabId: tId, context }) => {
    await chrome.storage.session.set({
      readerPendingSelectionAction: {
        type: 'deep-research:selection-action',
        tabId: tId,
        context,
        action: 'explain',
        actionId: 'cold-selection-action',
        createdAt: Date.now(),
      },
    });
  }, { tabId, context: selectedContext });
  const reopened = await browser.newPage();
  testedPanel = reopened;
  await reopened.setViewportSize({ width: 420, height: 900 });
  await reopened.addInitScript(() => {
    const read = chrome.storage.local.get.bind(chrome.storage.local);
    chrome.storage.local.get = async (keys) => {
      if (Array.isArray(keys) && keys.includes('readerToken') && !window.readerSettingsReleased) {
        window.readerSettingsLoading = true;
        await new Promise((resolve) => { window.releaseReaderSettings = () => { window.readerSettingsReleased = true; resolve(); }; });
      }
      return read(keys);
    };
  });
  await reopened.goto(panelUrl);
  await reopened.waitForFunction(() => window.readerSettingsLoading);
  await worker.evaluate(async ({ tabId: tId, context }) => {
    await chrome.runtime.sendMessage({
      type: 'deep-research:selection-action',
      tabId: tId,
      context,
      action: 'explain',
      actionId: 'cold-selection-action',
    });
  }, { tabId, context: selectedContext });
  assert.equal(calls.length, 1, 'An action arriving during settings loading must wait');
  assert.ok(
    await worker.evaluate(async () => (await chrome.storage.session.get('readerPendingSelectionAction')).readerPendingSelectionAction),
    'readerPendingSelectionAction must stay persisted while settings loading is paused',
  );
  await reopened.evaluate(() => window.releaseReaderSettings());
  await reopened.waitForFunction(() => document.querySelector('[data-testid="chat-stream"]')?.textContent?.includes('有界队列与取消机制'), null, { timeout: 10_000 });
  assert.equal(calls.length, 2, 'A cold-panel action should submit exactly one request');
  assert.equal(await reopened.locator('[data-testid="composer-input"]').inputValue(), '');

  // 3. 1-click Save Card + inline note edit -> platform save
  const saveCardBtn = reopened.locator('[data-testid^="save-turn-"]').first();
  await saveCardBtn.click();
  await reopened.locator('[data-testid^="inline-note-input-"]').first().fill('Only my note');
  await reopened.locator('[data-testid^="commit-note-"]').first().click();
  await reopened.waitForFunction(() => document.querySelector('.r-toast')?.textContent?.includes('笔记已更新') || document.querySelector('.r-toast')?.textContent?.includes('已同步'), null, { timeout: 10_000 });
  assert.ok(saves.length >= 2);

  // 4. Live toolbar 'ask' failure surfaces actionable validation message
  rejectNext = true;
  await article.bringToFront();
  await article.evaluate(() => {
    const range = document.createRange(); range.selectNodeContents(document.querySelector('#first'));
    const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(range);
    document.querySelector('#first').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await article.locator('[data-deep-research-toolbar] button[data-action="ask"]').click();
  await reopened.locator('[data-testid="composer-scope-pill"]').filter({ hasText: '选段' }).waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(calls.length, 2, 'toolbar ask prepares the composer scope without auto-sending');
  await reopened.locator('[data-testid="composer-input"]').fill('Why bounded?');
  await reopened.locator('[data-testid="composer-send-btn"]').click();
  await reopened.waitForFunction(() => document.querySelector('.r-toast')?.textContent?.includes('重新选择原文'), null, { timeout: 10_000 });
  assert.ok((await reopened.locator('.r-toast').innerText()).includes('selection-validation-test'));

  const screenshot = join(root, 'selection-explain.png');
  await reopened.screenshot({ path: screenshot, fullPage: true });
  console.log(JSON.stringify({
    ok: true,
    requests: calls.length,
    quickPopoverVerified: true,
    coldPanelAutoAsk: true,
    crossParagraphAnchor: true,
    inlineSaveAndNote: true,
    platformSaves: saves.length,
    screenshot,
  }));
} catch (error) {
  const state = testedPanel ? await testedPanel.evaluate(async () => {
    const stored = await chrome.storage.session.get(null);
    return {
      toast: document.querySelector('.r-toast')?.textContent,
      tasks: Object.entries(stored).filter(([key]) => key.startsWith('readerAnswer:')).map(([, task]) => ({ status: task.status, error: task.error })),
    };
  }).catch(() => null) : null;
  console.error(JSON.stringify({ requests: calls.length, platformSaves: saves.length, state }));
  throw error;
} finally {
  await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
