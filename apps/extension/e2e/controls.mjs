import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempPath } from './temp-paths.mjs';
import {
  installPageMutationRecorder,
  readerFailureSnapshot,
  readerMessageMark,
  readerMessagesSince,
  waitForPageMutationQuiet,
  waitForPanelMessage,
  waitForPanelSelection,
} from './helpers/panel-state.mjs';

const extensionPath = `${await mkdtemp(tempPath('reader-controls-extension-'))}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = `${extensionPath}/manifest.json`;
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));
const fixturePath = new URL('./fixture.html', import.meta.url);
const fixturePort = 8770;
const providerPort = 8804;
const fixtureHtml = (await readFile(fixturePath, 'utf8')).replace(/<script>[\s\S]*?<\/script>/u, '');
const failingTargetText = 'Bounded queues keep browser work responsive';
let allowTargetSuccess = false;
let failingTargetAttempts = 0;
let requestCount = 0;
const requestKinds = [];

const fixtureServer = createServer((_request, response) => {
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(fixtureHtml);
});
await new Promise((resolve, reject) => {
  fixtureServer.once('error', reject);
  fixtureServer.listen(fixturePort, '127.0.0.1', resolve);
});

const providerServer = createServer(async (request, response) => {
  if (request.method === 'OPTIONS') {
    response.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type, authorization',
      'access-control-allow-methods': 'POST, OPTIONS',
    });
    response.end();
    return;
  }
  let raw = '';
  for await (const chunk of request) raw += chunk;
  const payload = raw ? JSON.parse(raw) : {};
  requestCount += 1;
  const system = String(payload.messages?.find((item) => item.role === 'system')?.content || '');
  requestKinds.push(system.slice(0, 80));
  const user = payload.messages?.at(-1);
  const content = Array.isArray(user?.content)
    ? user.content.map((part) => part.text || '').join('\n')
    : String(user?.content || '');
  const hasImage = Array.isArray(user?.content) && user.content.some((part) => part.type === 'image_url');

  if (system.includes('视觉能力检查器')) {
    response.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    response.end(JSON.stringify({ choices: [{ message: { content: 'READER_VISION_CHECK' } }] }));
    return;
  }
  if ((system.includes('技术文档翻译器') || system.includes('图片翻译器') || system.includes('技术文档翻译编辑'))
    && content.includes(failingTargetText) && !allowTargetSuccess) {
    failingTargetAttempts += 1;
    response.writeHead(503, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    response.end(JSON.stringify({ error: { message: 'temporary test rate limit' } }));
    return;
  }
  let answer = '有界队列可以让浏览器工作保持响应。';
  if (system.includes('图片翻译器')) {
    const raster = content.includes('Raster queue diagram');
    answer = JSON.stringify({
      regions: [raster
        ? { text: 'Raster Queue', translation: '栅格队列', x: 16, y: 34, width: 180, height: 44 }
        : { text: 'Bounded Queue', translation: '有界队列', x: 286, y: 22, width: 190, height: 72 }],
      confidence: 0.95,
      fallbackTranslation: '',
      note: '',
    });
  } else if (system.includes('图示解读助手')) {
    answer = JSON.stringify({ answer: '图示展示了有界队列和工作器之间的处理关系。', evidence: [], background: '', inference: '', limitations: [] });
  } else if (hasImage) {
    answer = '图中展示了一个有界队列。';
  } else if (system.includes('技术阅读助手')) {
    answer = JSON.stringify({ answer: '有界队列限制同时处理的工作量。', evidence: [], background: '', inference: '', limitations: [] });
  }
  await new Promise((resolve) => setTimeout(resolve, 260));
  response.writeHead(200, {
    'content-type': payload.stream ? 'text/event-stream' : 'application/json',
    'access-control-allow-origin': '*',
  });
  const result = { choices: [{ message: { content: answer } }] };
  if (payload.stream) {
    response.end(`data: ${JSON.stringify({ choices: [{ delta: { content: answer } }] })}\n\ndata: [DONE]\n\n`);
  } else {
    response.end(JSON.stringify(result));
  }
});
await new Promise((resolve, reject) => {
  providerServer.once('error', reject);
  providerServer.listen(providerPort, '127.0.0.1', resolve);
});

const executablePath = process.env.CHROME_FOR_TESTING
  || [
    '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const profilePath = tempPath(`deep-research-reader-controls-${Date.now()}`);
const context = await chromium.launchPersistentContext(profilePath, {
  executablePath,
  headless: process.env.READER_HEADLESS === '1',
  viewport: { width: 1280, height: 900 },
  args: ['--enable-extensions', `--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`, '--no-first-run', '--no-default-browser-check'],
});

try {
  const ensurePopoverOpen = async (panel) => {
    const popover = panel.locator('[data-testid="translation-popover"]');
    if (!(await popover.isVisible().catch(() => false))) {
      await panel.locator('[data-testid="topchrome-translate-btn"]').click();
      await popover.waitFor({ state: 'visible' });
    }
    return popover;
  };
  const translateWholePage = async (panel) => {
    const clearScope = panel.locator('[data-testid="clear-scope-btn"]');
    while (await clearScope.count()) {
      await clearScope.first().click();
    }
    const popover = await ensurePopoverOpen(panel);
    await popover.locator('[data-trans-mode="replace"]').click();
  };
  const restorePage = async (panel) => {
    const popover = await ensurePopoverOpen(panel);
    await popover.locator('[data-trans-mode="off"]').click();
  };

  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN' }));
  const fixture = await context.newPage();
  await fixture.goto(`http://127.0.0.1:${fixturePort}/fixture.html`, { waitUntil: 'domcontentloaded' });
  await installPageMutationRecorder(fixture);
  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await panel.evaluate(() => {
    window.__readerMessages = [];
    chrome.runtime.onMessage.addListener((message) => {
      window.__readerMessages.push({
        at: Date.now(),
        type: message?.type,
        jobId: message?.jobId,
        cancelled: message?.cancelled,
        status: message?.job?.status,
        error: message?.job?.error,
        quote: message?.context?.selection?.quote,
      });
    });
  });

  await fixture.bringToFront();
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) throw new Error('fixture tab 未激活');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });

  // Configure custom provider from OnboardingView
  await panel.locator('[data-onb-provider="custom"]').click();
  await panel.locator('[data-testid="onb-custom-url"]').fill(`http://127.0.0.1:${providerPort}/v1`);
  await panel.locator('[data-testid="onb-custom-model"]').fill('controls-reader');
  await panel.locator('[data-testid="onb-api-key"]').fill('local-test-key');
  await panel.locator('[data-testid="onb-start-btn"]').click();
  await panel.locator('[data-testid="study-view"]').waitFor({ state: 'visible', timeout: 10_000 });

  // Verify settings export safety note
  await panel.locator('[data-testid="topchrome-settings-btn"]').click();
  await panel.locator('[data-testid="settings-view"]').waitFor({ state: 'visible' });
  if (!await panel.getByText('导出文件中不包含任何 API Key 或平台凭据。').isVisible()) {
    throw new Error('设置页没有显示无密钥导出提示');
  }
  await panel.locator('[data-testid="settings-back-btn"]').click();

  // Table block indexing check
  await fixture.evaluate(() => {
    document.querySelector('article')?.insertAdjacentHTML('beforeend', `
      <h2 id="table-heading">Runtime choices</h2>
      <table id="reading-table">
        <thead><tr><th>Component</th><th>Decision</th></tr></thead>
        <tbody><tr>
          <td id="plain-table-cell">Bounded queue capacity</td>
          <td id="nested-table-cell"><p id="nested-table-p">Cancellation should stop stale work before it consumes model capacity.</p></td>
        </tr></tbody>
      </table>`);
  });
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await fixture.waitForFunction(() => {
    const plain = document.querySelector('#plain-table-cell');
    const nestedCell = document.querySelector('#nested-table-cell');
    const nestedParagraph = document.querySelector('#nested-table-p');
    return Boolean(plain?.getAttribute('data-deep-research-block')
      && !nestedCell?.getAttribute('data-deep-research-block')
      && nestedParagraph?.getAttribute('data-deep-research-block'));
  }, null, { timeout: 10_000 });
  await worker.evaluate(async ({ quote }) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:focus-anchor', anchor: { quote } });
  }, { quote: 'Cancellation should stop stale work before it consumes model capacity.' });
  await fixture.waitForFunction(() => Boolean(document.querySelector('#nested-table-p')?.style.outline), null, { timeout: 10_000 });

  // 1. Single-item retry in TranslationPopover
  await translateWholePage(panel);
  await panel.locator('[data-testid="translation-failures"]').waitFor({ state: 'visible', timeout: 60_000 });
  allowTargetSuccess = true;
  await panel.locator('[data-testid^="translation-retry-"]').first().click();
  await panel.locator('[data-testid="translation-failures"]').waitFor({ state: 'detached', timeout: 30_000 });

  // Clear cache and restore source before pause/cancel tests
  await panel.locator('[data-testid="topchrome-settings-btn"]').click();
  await panel.locator('[data-testid="settings-clear-cache-btn"]').click();
  await panel.locator('[data-testid="settings-back-btn"]').click();
  await restorePage(panel);
  await fixture.waitForSelector('[data-deep-research-translation]', { state: 'detached', timeout: 10_000 });

  // 2. Pause & resume controls
  await translateWholePage(panel);
  await panel.locator('[data-testid="translation-pause-btn"]').waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid="translation-pause-btn"]').click();
  await panel.locator('[data-testid="translation-resume-btn"]').waitFor({ state: 'visible', timeout: 10_000 });

  await panel.locator('[data-testid="topchrome-settings-btn"]').click();
  await panel.locator('[data-testid="settings-clear-cache-btn"]').click();
  await panel.locator('[data-testid="settings-back-btn"]').click();
  await restorePage(panel);
  await fixture.waitForSelector('[data-deep-research-translation]', { state: 'detached', timeout: 10_000 });

  // 3. Cancel preserves applied overlays without implicit restore
  await translateWholePage(panel);
  await panel.locator('[data-testid="translation-cancel-btn"]').waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid="translation-cancel-btn"]').click();
  await panel.locator('[data-testid="translation-progress-panel"]').waitFor({ state: 'detached', timeout: 10_000 });
  const preservedAfterCancel = await fixture.locator('[data-deep-research-translation]').count();

  // 4. Alt+Shift+T partial selection translation
  const partialQuote = 'Bounded queues keep browser';
  await fixture.bringToFront();
  let shortcutForwarded = false;
  let actionMark = 0;
  for (let attempt = 0; attempt < 2 && !shortcutForwarded; attempt += 1) {
    await waitForPageMutationQuiet(fixture);
    actionMark = await readerMessageMark(panel);
    await fixture.evaluate((quote) => {
      const node = document.querySelector('#target');
      const text = node?.firstChild;
      const range = document.createRange();
      range.setStart(text, 0);
      range.setEnd(text, quote.length);
      const selection = window.getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
      node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    }, partialQuote);
    await waitForPanelSelection(panel, partialQuote);
    await fixture.keyboard.press('Alt+Shift+t');
    try {
      await waitForPanelMessage(panel, 'deep-research:selection-action', { from: actionMark, timeout: 8_000 });
      shortcutForwarded = true;
    } catch (error) {
      if (attempt === 1) throw new Error(`Alt+Shift+T 没有触发选段翻译：${error.message}`, { cause: error });
    }
  }
  await fixture.waitForSelector('[data-deep-research-selection-translation]', { timeout: 30_000 });
  const translationText = fixture.locator('[data-deep-research-selection-translation] .text');
  await translationText.evaluate((element) => {
    const text = element.firstChild;
    if (!text) throw new Error('选段译文文本节点为空');
    const range = document.createRange();
    range.setStart(text, 0);
    range.setEnd(text, Math.min(6, text.textContent.length));
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    element.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, composed: true }));
  });
  await fixture.waitForTimeout(100);
  if (!(await translationText.isVisible())) throw new Error('拖选译文后浮层被删除');
  await fixture.locator('[data-deep-research-selection-translation] .expand').click();
  if ((await fixture.locator('[data-deep-research-selection-translation] .expand').getAttribute('aria-pressed')) !== 'true') {
    throw new Error('译文放大没有生效');
  }
  await fixture.locator('[data-deep-research-selection-translation] .expand').click();
  await panel.locator('[data-testid="topchrome-summary-btn"]').click();
  await panel.waitForFunction(() => document.querySelector('[data-testid="chat-stream"]')?.textContent?.includes('有界队列'), null, { timeout: 15_000 });
  await restorePage(panel);
  await fixture.waitForSelector('[data-deep-research-selection-translation]', { state: 'detached', timeout: 10_000 });

  // 5. Quick Popover highlight-save -> Library delete & undo -> turn save -> export -> clear -> import
  await fixture.bringToFront();
  await waitForPageMutationQuiet(fixture);
  await fixture.evaluate(() => {
    const node = document.querySelector('#target');
    const range = document.createRange();
    range.selectNodeContents(node);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    node.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
  });
  await fixture.locator('[data-deep-research-toolbar] button[data-action="explain"]').click();
  await fixture.locator('[data-deep-research-quick-popover] [data-quick-action="highlight-save"]').click();
  await panel.locator('.r-toast').filter({ hasText: /高亮并保存|已保存到本地知识库/ }).waitFor({ state: 'visible', timeout: 10_000 });
  await fixture.waitForSelector('[data-deep-research-annotation-highlight] span', { timeout: 10_000 });
  const annotationState = await fixture.evaluate(() => ({
    hosts: document.querySelectorAll('[data-deep-research-annotation-highlight]').length,
    marks: document.querySelectorAll('[data-deep-research-annotation-highlight] span').length,
  }));
  if (annotationState.hosts !== 1 || annotationState.marks < 1) {
    throw new Error(`标注没有在原文中高亮：${JSON.stringify(annotationState)}`);
  }

  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
  const highlightedCard = panel.locator('[data-testid^="library-note-"]').filter({ hasText: 'Bounded queues keep browser work responsive' }).first();
  await highlightedCard.locator('[data-testid^="library-delete-"]').click();
  await highlightedCard.locator('[data-testid^="library-confirm-delete-"]').click();
  await fixture.waitForSelector('[data-deep-research-annotation-highlight] span', { state: 'detached', timeout: 10_000 });
  await panel.locator('[data-testid="library-undo-delete-btn"]').click();
  await fixture.waitForSelector('[data-deep-research-annotation-highlight] span', { timeout: 10_000 });
  await panel.locator('[data-nav-tab="study"]').click();

  const saveTurnBtn = panel.locator('[data-testid^="save-turn-"]').first();
  await saveTurnBtn.click();
  await panel.locator('[data-testid^="inline-note-input-"]').first().fill('可复用的本地阅读判断');
  await panel.locator('[data-testid^="commit-note-"]').first().click();
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.waitForFunction(() => document.querySelector('[data-testid="library-notes-list"]')?.textContent?.includes('可复用的本地阅读判断'), null, { timeout: 10_000 });

  const downloadPromise = panel.waitForEvent('download');
  await panel.locator('[data-testid="topchrome-settings-btn"]').click();
  await panel.locator('[data-testid="settings-export-data-btn"]').click();
  const download = await downloadPromise;
  const downloadStream = await download.createReadStream();
  const downloadChunks = [];
  for await (const chunk of downloadStream) downloadChunks.push(chunk);
  const exported = JSON.parse(Buffer.concat(downloadChunks).toString('utf8'));
  if (JSON.stringify(exported).includes('local-test-key') || JSON.stringify(exported).includes('taskInputs')) {
    throw new Error('导出文件包含 API Key 或临时任务输入');
  }
  if (!Array.isArray(exported.annotations) || exported.annotations.length !== 0 || exported.insights.filter((item) => item.highlight).length !== 1) {
    throw new Error(`导出文件没有包含唯一标注：${JSON.stringify({ annotations: exported.annotations?.length, highlighted: exported.insights?.filter((item) => item.highlight).length })}`);
  }
  const savedInsight = exported.insights?.find((item) => item.quote?.startsWith('Bounded queues keep browser'));
  const savedAnchorHash = savedInsight?.anchor?.contentHash || '';
  if (!savedInsight?.document?.version || !savedAnchorHash || savedInsight.document.version !== savedAnchorHash) {
    throw new Error(`收藏没有保存原文版本指纹：${JSON.stringify({ documentVersion: savedInsight?.document?.version, anchorHash: savedAnchorHash })}`);
  }

  await panel.locator('[data-testid="settings-clear-data-btn"]').click();
  await panel.locator('[data-testid="settings-confirm-clear-data-btn"]').click();
  await panel.locator('[data-testid="settings-view"] input[type="file"]').setInputFiles({
    name: 'reader-export.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(exported)),
  });
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.waitForFunction(() => document.querySelector('[data-testid="library-notes-list"]')?.textContent?.includes('可复用的本地阅读判断'), null, { timeout: 10_000 });

  // 6. Imported annotation re-attach & DOM drift invalidation
  await fixture.bringToFront();
  const reattachMark = await readerMessageMark(panel);
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id) await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await waitForPanelMessage(panel, 'deep-research:annotation-resolved', { from: reattachMark, timeout: 15_000 });
  await fixture.waitForSelector('[data-deep-research-annotation-highlight]', { state: 'attached', timeout: 10_000 });
  await fixture.evaluate(() => {
    const target = document.querySelector('#target');
    if (!target) throw new Error('标注漂移测试缺少目标段落');
    target.textContent = `${target.textContent} Changed after the annotation was saved.`;
  });
  await fixture.waitForFunction(() => document.querySelectorAll('[data-deep-research-annotation-highlight]').length === 0, null, { timeout: 10_000 });
  await waitForPageMutationQuiet(fixture, { timeout: 15_000 }).catch(() => {});

  // 7. Low-confidence image must keep labels outside the source image
  const lowConfidenceImageId = await fixture.locator('[data-deep-research-image]').nth(1).getAttribute('data-deep-research-image');
  if (!lowConfidenceImageId) throw new Error('低置信度图片断言缺少图片 ID');
  await worker.evaluate(async ({ imageId }) => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tab?.id) {
      await chrome.tabs.sendMessage(tab.id, {
        type: 'deep-research:apply-image-translations',
        translations: [{
          id: imageId,
          confidence: 0.5,
          regions: [{ translation: '不可靠覆盖', x: 1, y: 1, width: 10, height: 10 }],
          fallbackText: '保留原图的旁侧译文',
          fallbackRegions: [
            { text: 'tiny', translation: '锚定在原文旁', x: 1, y: 1, width: 10, height: 10 },
            { text: 'middle', translation: '图片外部下方', x: 155, y: 1, width: 10, height: 10 },
          ],
        }],
      });
    }
  }, { imageId: lowConfidenceImageId });
  await fixture.waitForFunction(() => document.querySelectorAll('[data-deep-research-image-side-translations] [data-deep-research-image-side-translation]').length === 2, null, { timeout: 10_000 });
  const lowConfidenceState = await fixture.evaluate(() => ({
    overlays: document.querySelectorAll('[data-deep-research-image-overlay]').length,
    fallbacks: document.querySelectorAll('[data-deep-research-image-fallback]').length,
    sideTranslations: document.querySelectorAll('[data-deep-research-image-side-translations] [data-deep-research-image-side-translation]').length,
    outsideCount: Array.from(document.querySelectorAll('[data-deep-research-image-side-translation]')).filter((node) => {
      const image = node.closest('[data-deep-research-image-wrap]')?.querySelector('img,svg');
      if (!image) return false;
      const label = node.getBoundingClientRect();
      const source = image.getBoundingClientRect();
      return label.top >= source.bottom || label.right <= source.left || label.left >= source.right;
    }).length,
  }));
  if (lowConfidenceState.overlays !== 0 || lowConfidenceState.fallbacks !== 0 || lowConfidenceState.sideTranslations !== 2 || lowConfidenceState.outsideCount !== 2) {
    throw new Error(`低置信度图片旁侧译文位置不正确：${JSON.stringify(lowConfidenceState)}`);
  }

  console.log(JSON.stringify({
    extensionId,
    requestCount,
    paused: true,
    retried: true,
    partialSelectionTranslation: true,
    cancelledPreservedCount: preservedAfterCancel,
    exportedWithoutSecret: !JSON.stringify(exported).includes('local-test-key'),
    importedInsight: true,
  }, null, 2));
} finally {
  await context.close().catch(() => {});
  await new Promise((resolve) => providerServer.close(resolve));
  await new Promise((resolve) => fixtureServer.close(resolve));
}
