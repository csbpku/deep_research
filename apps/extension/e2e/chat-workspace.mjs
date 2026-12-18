import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir } from './temp-paths.mjs';
import { configureCustomProvider, translateWholeArticle } from './panel-actions.mjs';
const requests = [];
const answer = JSON.stringify({ answer: 'Queues protect memory and keep work responsive.', evidence: [{ quote: 'A bounded queue protects memory.', claim: 'Memory bound' }], background: 'Context for the bounded queue [1].', inference: 'Capacity should match the available memory.', limitations: ['The article does not specify the queue capacity.'] });
const server = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  if (req.url === '/article') { res.setHeader('content-type', 'text/html'); res.end('<html><title>Queue guide</title><body><article><h1>Queue guide</h1><h2>Capacity</h2><p>A bounded queue protects memory.</p><p>It provides backpressure when workers are busy.</p><p>Tasks should continue when a reader selects another paragraph.</p></article></body></html>'); return; }
  if (req.url === '/v1/models') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'local-test-chat' }, { id: 'local-test-chat-alt' }, { id: 'local-test-vision' }] })); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw || '{}'); requests.push(input);
  res.setHeader('content-type', input.stream ? 'text/event-stream' : 'application/json');
  let text = answer;
  const user = String(input.messages?.at(-1)?.content || '');
  const system = String(input.messages?.[0]?.content || '');
  if (user.includes('Reply with OK')) text = 'OK';
  else if (system.includes('翻译编辑')) {
    const json = user.split('<<<TRANSLATION_BATCH>>>\n')[1];
    text = json ? JSON.stringify({ translations: JSON.parse(json).blocks.map(b => ({ id: b.id, text: '译文：'+b.text })) }) : '译文：A bounded queue protects memory.';
  }
  if (input.stream) {
    await new Promise(resolve => setTimeout(resolve, 800));
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(0, 80) } }] })}\n\n`);
    await new Promise(resolve => setTimeout(resolve, 1500));
    res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: text.slice(80) } }] })}\n\ndata: [DONE]\n\n`);
  } else res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
});
await new Promise(resolve => server.listen(8879, '127.0.0.1', resolve));
const root = await mkdtemp(join(tempDir(), 'reader-chat-workspace-'));
await cp(new URL('../.output/chrome-mv3', import.meta.url).pathname, root+'/extension', { recursive: true });
const manifest = JSON.parse(await readFile(root+'/extension/manifest.json', 'utf8'));
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(root+'/extension/manifest.json', JSON.stringify(manifest));
const executablePath = ['/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(existsSync);
const context = await chromium.launchPersistentContext(root+'/profile', { executablePath, headless: true, args: [`--disable-extensions-except=${root}/extension`, `--load-extension=${root}/extension`], viewport: { width: 380, height: 860 } });
try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  const fixture = await context.newPage(); await fixture.goto('http://127.0.0.1:8879/article');
  let panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await fixture.bringToFront();
  await worker.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] }); await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' }); });
  await panel.locator('[data-testid="onboarding-view"], [data-testid="study-view"]').first().waitFor({ state: 'visible' });
  await configureCustomProvider(panel, { url: 'http://127.0.0.1:8879/v1', model: 'local-test-chat', key: 'local-test-key' });
  await panel.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible' });
  assert.equal(requests.filter(r => r.messages).length, 0, 'saving configuration does not run model inference');
  if (await panel.locator('[data-testid="settings-back-btn"]').count()) {
    await panel.locator('[data-testid="settings-back-btn"]').click();
  }
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="composer-input"]').fill('Why does the queue have a bound?');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="composer-model-btn"]').click();
  await panel.locator('[data-testid="composer-model-popover"]').waitFor({ state: 'visible' });
  const altModelOption = panel.locator('[data-testid="composer-model-popover"] button[data-model-id="local-test-chat-alt"]');
  await altModelOption.waitFor({ state: 'visible' });
  await altModelOption.click();
  await panel.locator('[data-testid="composer-model-btn"]').filter({ hasText: 'local-test-chat-alt' }).waitFor();
  assert.ok(await panel.locator('[data-testid="composer-stop-btn"]').isVisible(), 'switching the next model does not stop a running answer');
  // A real selection event used to abort this request.
  await fixture.evaluate(() => { const p = document.querySelectorAll('p')[1]; const range = document.createRange(); range.selectNodeContents(p); const selection = getSelection(); selection.removeAllRanges(); selection.addRange(range); p.dispatchEvent(new MouseEvent('mouseup', { bubbles: true })); });
  await panel.waitForFunction(() => document.querySelector('[data-testid="composer-scope-pill"]')?.textContent?.includes('选段'), null, { timeout: 10_000 });
  assert.ok(await panel.locator('[data-testid="composer-stop-btn"]').isVisible());
  await panel.locator('[data-testid="clear-scope-btn"]').click();
  await panel.waitForFunction(() => (document.querySelector('[data-testid="composer-scope-row"]')?.textContent || '').includes('整篇正文'));
  await translateWholeArticle(panel);
  await fixture.locator('[data-deep-research-translation-for]').first().waitFor();
  await panel.close();
  await new Promise(resolve => setTimeout(resolve, 2500));
  panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html`);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await fixture.bringToFront();
  await worker.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' }); });
  await panel.locator('[data-testid="chat-stream"]').filter({ hasText: 'Queues protect memory' }).waitFor();
  assert.equal(await panel.locator('[data-testid^="evidence-drawer-"]').count(), 0, 'supplementary parts start collapsed');
  await panel.locator('[data-testid^="evidence-toggle-"]').first().click();
  await panel.locator('[data-testid^="evidence-drawer-"]').first().waitFor({ state: 'visible' });
  const responseType = await panel.locator('[data-testid^="turn-answer-"]').first().evaluate(el => { const c = getComputedStyle(el); return [c.fontFamily, c.fontSize, c.lineHeight]; });
  const backgroundType = await panel.locator('[data-testid^="evidence-drawer-"] .r-evidence-text').first().evaluate(el => { const c = getComputedStyle(el); return [c.fontFamily, c.fontSize, c.lineHeight]; });
  assert.ok(backgroundType[0] === responseType[0], 'evidence drawer and live response share the same font family');
  const sectionColors = await panel.locator('[data-testid^="evidence-drawer-"] .r-evidence-label').evaluateAll(labels => labels.map(el => ({ tone: el.dataset.tone, color: getComputedStyle(el).color })));
  assert.equal(new Set(sectionColors.map(s => s.color)).size, 4, 'each labeled section has a distinct heading color');
  await panel.locator('[data-testid^="evidence-toggle-"]').first().click();
  await panel.locator('[data-testid^="evidence-drawer-"]').waitFor({ state: 'detached' });

  const isAnswerStream = (r) => r.stream && !String(r.messages?.[0]?.content || '').includes('翻译编辑');
  const answerRequests = requests.filter(isAnswerStream);
  assert.equal(answerRequests.length, 1, 'reopening panel does not restart the answer');
  assert.equal(answerRequests[0].model, 'local-test-chat', 'the running request retains its original model');
  await panel.locator('[data-testid="composer-model-btn"]').filter({ hasText: 'local-test-chat-alt' }).waitFor();
  await panel.locator('[data-testid="composer-input"]').fill('Follow up with the switched model.');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.waitForFunction(() => document.querySelectorAll('[data-testid^="turn-answer-"]').length >= 2, null, { timeout: 15_000 });
  assert.equal(requests.filter(isAnswerStream).at(-1).model, 'local-test-chat-alt', 'follow-up question uses the newly selected Composer model');
  const translated = fixture.locator('[data-deep-research-translation-for]').first();
  const blockId = await translated.getAttribute('data-deep-research-translation-for');
  await worker.evaluate(() => {
    globalThis.readerMenuUpdates = [];
    const update = chrome.contextMenus.update.bind(chrome.contextMenus);
    chrome.contextMenus.update = (id, properties, callback) => update(id, properties, () => {
      const error = chrome.runtime.lastError?.message || null;
      if (id === 'reader:toggle-paragraph') globalThis.readerMenuUpdates.push({ ...properties, error });
      callback?.();
    });
  });
  await translated.hover();
  const paragraphControl = fixture.locator('[data-deep-research-paragraph-control] button');
  await paragraphControl.filter({hasText:'查看这一段原文'}).waitFor();
  const requestsBeforeToggle = requests.length;
  await paragraphControl.click();
  assert.ok(await translated.isHidden());
  const menuToTranslation = await worker.evaluate(async () => { for (let i = 0; i < 30; i++) { if (globalThis.readerMenuUpdates.some(p => p.visible && p.title === '查看这一段译文')) return true; await new Promise(resolve => setTimeout(resolve, 50)); } return false; });
  assert.equal(menuToTranslation, true, 'the native menu changes to return to the cached translation');
  assert.deepEqual(await worker.evaluate(() => globalThis.readerMenuUpdates.filter(p => p.error)), [], 'native menu updates succeed in Chrome, rather than only being attempted');
  await worker.evaluate(() => { globalThis.readerMenuUpdates = []; });
  await fixture.evaluate(id => {
    const p = document.querySelector(`[data-deep-research-block="${id}"]`);
    p.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, button: 2 }));
    document.body.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
  }, blockId);
  await worker.evaluate(async () => { for (let i = 0; i < 30 && !globalThis.readerMenuUpdates.length; i++) await new Promise(resolve => setTimeout(resolve, 50)); });
  assert.equal(await worker.evaluate(() => globalThis.readerMenuUpdates.some(p => p.visible === false)), false, 'an unrelated overlay hover cannot hide the paragraph action while the native menu opens');
  assert.equal(await worker.evaluate(() => globalThis.readerMenuUpdates.some(p => p.visible && p.title === '查看这一段译文' && !p.error)), true);
  await fixture.bringToFront();
  await worker.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); await chrome.tabs.sendMessage(tab.id, {type: 'deep-research:toggle-paragraph'}); });
  await translated.waitFor({state:'visible'});
  await paragraphControl.filter({hasText:'查看这一段原文'}).click();
  await paragraphControl.filter({hasText:'查看这一段译文'}).click();
  await translated.waitFor({state:'visible'});
  assert.equal(requests.length, requestsBeforeToggle, 'paragraph switching reuses the existing translation');

  await translated.hover(); await fixture.keyboard.press('Alt+Shift+KeyO');
  await fixture.locator(`[data-deep-research-block="${blockId}"]`).waitFor({ state: 'visible' });
  assert.ok(await translated.isHidden());
  await fixture.locator(`[data-deep-research-block="${blockId}"]`).hover(); await fixture.keyboard.press('Alt+Shift+KeyO');
  await translated.waitFor({ state: 'visible' });
  // A selection action survives a panel that has not mounted yet.
  await panel.locator('[data-testid="topchrome-translate-btn"]').click();
  await panel.locator('[data-trans-mode="off"]').click();
  await fixture.locator('[data-deep-research-translation-for]').first().waitFor({ state: 'hidden' });
  await panel.close();
  await fixture.evaluate(() => { const p = document.querySelectorAll('p')[2]; const range = document.createRange(); range.selectNodeContents(p); getSelection().removeAllRanges(); getSelection().addRange(range); });
  await fixture.bringToFront();
  await worker.evaluate(() => {
    globalThis.__origSidePanelOpen = chrome.sidePanel.open.bind(chrome.sidePanel);
    chrome.sidePanel.open = async () => { throw new Error('Simulated closed native sidepanel'); };
  });
  let sourceTab;
  try {
    await worker.evaluate(async () => { const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true }); await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:context-action', action: 'ask' }); });
    await worker.evaluate(async () => { for (let i = 0; i < 30; i++) { if ((await chrome.storage.session.get('readerPendingSelectionAction')).readerPendingSelectionAction) return; await new Promise(resolve => setTimeout(resolve, 50)); } throw new Error('selection action was not persisted'); });
    sourceTab = await worker.evaluate(async () => (await chrome.storage.session.get('readerPendingSelectionAction')).readerPendingSelectionAction.tabId);
  } finally {
    await worker.evaluate(() => {
      if (globalThis.__origSidePanelOpen) {
        chrome.sidePanel.open = globalThis.__origSidePanelOpen;
        delete globalThis.__origSidePanelOpen;
      }
    });
  }
  panel = await context.newPage(); await panel.goto(`chrome-extension://${id}/sidepanel.html?sourceTab=${sourceTab}`);
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await fixture.bringToFront();
  await panel.waitForFunction(() => document.querySelector('[data-testid="composer-scope-pill"]')?.textContent?.includes('选段'), null, { timeout: 10_000 });
  await panel.locator('[data-testid="clear-scope-btn"]').click();
  await panel.waitForFunction(() => (document.querySelector('[data-testid="composer-scope-row"]')?.textContent || '').includes('整篇正文'));

  await panel.locator('[data-testid="composer-input"]').fill('Stop this test answer.');
  await panel.locator('[data-testid="composer-send-btn"]').click();
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="composer-stop-btn"]').click();
  await panel.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'hidden' });
  assert.equal(await panel.locator('[data-testid="chat-stream"]').filter({ hasText: 'Stop this test answer.' }).count(), 0);
  const shortInputHeight = await panel.locator('[data-testid="composer-input"]').evaluate(el => el.getBoundingClientRect().height);
  await panel.locator('[data-testid="composer-input"]').fill(Array(8).fill('This is a longer question with several lines.').join('\n'));
  assert.ok(await panel.locator('[data-testid="composer-input"]').evaluate(el => el.getBoundingClientRect().height) > shortInputHeight);
  await panel.locator('[data-testid="composer-input"]').fill('');
  assert.equal(await panel.locator('[data-testid="composer-input"]').evaluate(el => el.getBoundingClientRect().height), shortInputHeight);

  const runtimeErrors = [];
  panel.on('pageerror', error => runtimeErrors.push(error.message));
  const layout = async () => panel.evaluate(() => {
    const bounds = selector => { const box = document.querySelector(selector).getBoundingClientRect(); return { x: box.x, y: box.y, width: box.width, height: box.height, bottom: box.bottom }; };
    return { viewport: { width: innerWidth, height: innerHeight }, overflow: document.documentElement.scrollWidth > innerWidth, transcript: bounds('[data-testid="chat-stream"]'), composer: bounds('[data-testid="composer"]'), header: bounds('[data-testid="top-chrome"]') };
  });
  const measurements = [];
  for (const viewport of [{width:320,height:560},{width:380,height:860},{width:520,height:720},{width:736,height:740}]) {
    await panel.setViewportSize(viewport);
    await panel.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const measured = await layout();
    assert.equal(measured.overflow, false, JSON.stringify(measured));
    assert.ok(measured.transcript.height >= viewport.height * .35, JSON.stringify(measured));
    assert.ok(measured.composer.bottom <= viewport.height, JSON.stringify(measured));
    measurements.push(measured);
    await panel.screenshot({path: root+`/chat-${viewport.width}.png`});
  }
  await panel.setViewportSize({width:380,height:860});
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
  await panel.locator('[data-library-subtab="sessions"]').click();
  await panel.locator('[data-testid^="library-session-"]').filter({ hasText: 'Queue guide' }).first().waitFor();
  await panel.screenshot({path: root+'/history.png'});
  await panel.locator('[data-testid^="library-resume-"]').first().click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  await panel.locator('[data-testid="chat-stream"]').filter({ hasText: 'Queues protect memory' }).waitFor();
  assert.equal(requests.filter(isAnswerStream).length, 3, 'history does not replay a stopped or completed answer');
  await panel.locator('[data-testid="topchrome-settings-btn"]').click();
  await panel.locator('[data-testid="settings-view"]').waitFor({ state: 'visible' });
  await panel.screenshot({path: root+'/settings.png'});
  await panel.locator('[data-testid="settings-back-btn"]').click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  assert.deepEqual(runtimeErrors, []);
  console.log(JSON.stringify({ pass: true, inferenceCallsOnSave: 0, answerCallsAfterSelectionTranslationAndPanelReopen: answerRequests.length, paragraphToggle: true, deferredSelectionAction: true, explicitStop: true, measurements, artifact: root+'/chat.png' }));
} catch (error) { for (const page of context.pages()) if (page.url().includes('sidepanel')) { await page.screenshot({ path: root+'/failure.png' }); console.error('Screenshot:', root+'/failure.png'); console.error(error); } throw error; } finally { await context.close(); server.close(); }
