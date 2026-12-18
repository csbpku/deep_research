import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium, expect } from '../../web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir } from './temp-paths.mjs';
import { configureCustomProvider, translateWholeArticle } from './panel-actions.mjs';
import { selectSettingsModel } from './settings-model-picker.mjs';

const artifacts = await mkdtemp(join(tempDir(), 'reader-interaction-audit-'));
const requests = [];
let failTranslations = false;
let translationGate = null;
let releaseTranslationResponses = () => {};
function holdTranslationResponses() {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  translationGate = gate;
  releaseTranslationResponses = () => { if (translationGate === gate) translationGate = null; release(); };
  return releaseTranslationResponses;
}
const translationRequestCount = () => requests.filter((request) => /翻译编辑|技术文档翻译器|图片翻译器/u.test(String(request.messages?.[0]?.content))).length;
const source = 'A bounded queue protects memory and gives workers time to finish their current tasks.';

const server = createServer(async (req, res) => {
  res.setHeader('access-control-allow-origin', '*');
  if (req.url === '/article' || req.url === '/other') {
    res.setHeader('content-type', 'text/html');
    res.end(`<html><title>${req.url === '/other' ? 'Other article' : 'Interaction audit'}</title><body><article><h1>Bounded queues</h1><p id="source">${source}</p><p>Cancellation stops stale requests before they consume model capacity.</p><p>Translation and chat should remain independent tasks.</p><svg id="audit-diagram" xmlns="http://www.w3.org/2000/svg" width="360" height="180" role="img" aria-label="Queue diagram"><rect x="40" y="40" width="180" height="80" fill="#edf0ff"/><text x="60" y="85" font-size="22">Queue</text></svg><section class="article-footer"><svg width="162" height="162" viewBox="0 0 162 162"><circle cx="80" cy="80" r="60"/></svg></section><footer><svg width="180" height="100"><rect width="180" height="100"/></svg></footer></article></body></html>`);
    return;
  }
  res.setHeader('content-type', 'application/json');
  if (req.url === '/v1/models') { res.end('{"data":[{"id":"audit-chat"}]}'); return; }
  if (req.url !== '/v1/chat/completions') { res.writeHead(404); res.end('{}'); return; }
  let raw = ''; for await (const chunk of req) raw += chunk;
  const input = JSON.parse(raw || '{}'); requests.push(input);
  const system = String(input.messages?.[0]?.content || '');
  const user = String(input.messages?.at(-1)?.content || '');
  if (translationGate && /翻译编辑|技术文档翻译器|图片翻译器/u.test(system)) await translationGate;
  if (res.destroyed) return;
  if (failTranslations && system.includes('翻译编辑')) { res.writeHead(400); res.end('{"error":{"message":"audit translation failure"}}'); return; }
  let text = JSON.stringify({
    answer: '## Queue safety\n\nA bounded **queue** limits pending work.\n\n- Memory stays bounded.\n- Workers continue.',
    evidence: [{ quote: source, claim: 'Bounded memory' }],
    background: '',
    inference: '',
    limitations: [],
  });
  if (system.includes('视觉能力检查器')) text = 'READER_VISION_CHECK';
  else if (system.includes('图片翻译器')) text = JSON.stringify({ regions: [{ text: 'Queue', translation: '队列', x: 60, y: 63, width: 90, height: 30 }], confidence: 0.95, note: '' });
  else if (system.includes('翻译编辑')) {
    const data = user.split('<<<TRANSLATION_BATCH>>>\n')[1];
    text = data ? JSON.stringify({ translations: JSON.parse(data).blocks.map((b) => ({ id: b.id, text: `译文：${b.text}` })) }) : '有界队列可以保护内存。';
  }
  if (system.includes('技术文档翻译器')) text = '有界队列可以保护内存。';
  if (input.stream) {
    res.setHeader('content-type', 'text/event-stream');
    const answerStart = text.indexOf('"answer":"');
    const splitAt = answerStart >= 0 ? text.indexOf('Workers continue') : Math.ceil(text.length / 2);
    const frame = (chunk) => `data: ${JSON.stringify({ choices: [{ delta: { content: chunk } }] })}\n\n`;
    await new Promise((resolve) => setTimeout(resolve, user.includes('Switch test') ? 1600 : 500));
    res.write(frame(text.slice(0, splitAt)));
    await new Promise((resolve) => setTimeout(resolve, 400));
    res.write(frame(text.slice(splitAt)));
    await new Promise((resolve) => setTimeout(resolve, 100));
    res.end('data: [DONE]\n\n');
  } else {
    await new Promise((resolve) => setTimeout(resolve, 400));
    res.end(JSON.stringify({ choices: [{ message: { content: text } }] }));
  }
});
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
const extension = `${artifacts}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url).pathname, extension, { recursive: true });
const manifest = JSON.parse(await readFile(`${extension}/manifest.json`, 'utf8'));
manifest.host_permissions = ['http://127.0.0.1/*'];
await writeFile(`${extension}/manifest.json`, JSON.stringify(manifest));

const context = await chromium.launchPersistentContext(`${artifacts}/profile`, {
  executablePath: process.env.CHROME_FOR_TESTING || [
    '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ].find(existsSync),
  headless: true,
  locale: 'zh-CN',
  viewport: { width: 360, height: 720 },
  args: [`--disable-extensions-except=${extension}`, `--load-extension=${extension}`],
});

const checks = [];
const errors = [];
let page;

async function clearTranslationCache() {
  await page.locator('[data-testid="topchrome-settings-btn"]').click();
  await page.locator('[data-testid="settings-clear-cache-btn"]').click();
  await page.waitForFunction(async () => {
    const db = await new Promise((resolve) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
    });
    try {
      return await new Promise((resolve) => {
        const request = db.transaction('cache').objectStore('cache').count();
        request.onsuccess = () => resolve(request.result === 0);
      });
    } finally {
      db.close();
    }
  });
  await page.locator('[data-testid="settings-back-btn"]').click();
}

async function checkTopChromeLayout(language) {
  for (const width of [320, 360, 420, 529, 705]) {
    await page.setViewportSize({ width, height: 720 });
    const navStats = await page.locator('[data-testid="top-chrome"]').evaluate((chromeEl) => {
      const tabs = [...chromeEl.querySelectorAll('[data-nav-tab], [data-testid^="topchrome-"]')].map((el) => {
        const rect = el.getBoundingClientRect();
        return { x: rect.x, right: rect.right, width: rect.width, height: rect.height, clipped: el.scrollWidth > el.clientWidth + 1 };
      });
      const smallTargets = [...document.querySelectorAll('button,input,select,textarea')]
        .filter((el) => {
          const style = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
        })
        .flatMap((el) => {
          const hitTarget = el instanceof HTMLInputElement && ['checkbox', 'radio'].includes(el.type) && el.labels?.length ? el.labels[0] : el;
          const rect = hitTarget.getBoundingClientRect();
          return rect.width < 24 || rect.height < 24 ? [{ id: el.getAttribute('data-testid') || el.tagName, width: rect.width, height: rect.height }] : [];
        });
      return { overflow: document.documentElement.scrollWidth > innerWidth, tabs, smallTargets };
    });
    assert.equal(navStats.overflow, false, `${language} ${width}px: top chrome must not overflow horizontally`);
    assert.deepEqual(navStats.smallTargets, [], `${language} ${width}px: interactive targets must be at least 24x24px`);
    assert.ok(navStats.tabs.length >= 4);
    for (const tab of navStats.tabs) {
      assert.equal(tab.clipped, false, `${language} ${width}px: tab/action fits without clipping`);
      assert.ok(tab.x >= 0 && tab.right <= width + 1, `${language} ${width}px: fits viewport`);
    }
  }
  await page.setViewportSize({ width: 360, height: 720 });
}

try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN' }));
  const article = await context.newPage();
  await article.goto(`${origin}/article`);
  page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__readerCspViolations = [];
    document.addEventListener('securitypolicyviolation', (event) => {
      window.__readerCspViolations.push({ directive: event.effectiveDirective, blocked: event.blockedURI });
    });
  });

  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  if (await page.locator('[data-testid="onboarding-demo-btn"]').count()) {
    await page.locator('[data-testid="onboarding-demo-btn"]').click();
  }
  await page.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  await checkTopChromeLayout('zh-CN');
  checks.push('顶栏在 320–705px 保持紧凑不裁剪、零横向溢出');

  const surfaceTokens = await page.evaluate(() => ({
    primary: getComputedStyle(document.documentElement).getPropertyValue('--reader-color-primary').trim(),
    font: getComputedStyle(document.body).fontFamily,
    hasLegacyHistoryFrame: Boolean(document.querySelector('#history-frame')),
  }));
  assert.equal(surfaceTokens.primary, '#405c9d', 'extension exposes shared design-system primary color');
  assert.match(surfaceTokens.font, /system-ui/i, 'shared font stack');
  assert.equal(surfaceTokens.hasLegacyHistoryFrame, false, 'no legacy history iframe');

  await article.bringToFront();
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await page.locator('[data-testid="context-ribbon"]').waitFor({ state: 'visible' });
  const extractedImages = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { chrome.runtime.onMessage.removeListener(receive); reject(new Error('Full document image extraction timed out')); }, 10_000);
      function receive(message, sender) {
        const payload = message.type === 'deep-research:from-page' ? message.payload : message;
        if (payload?.type !== 'deep-research:full-document' || sender.tab?.id !== tab.id) return;
        clearTimeout(timer); chrome.runtime.onMessage.removeListener(receive);
        resolve({ candidates: payload.context.imageCandidateCount, items: payload.context.images.map((image) => image.alt) });
      }
      chrome.runtime.onMessage.addListener(receive);
      chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-full-document' }).catch((error) => { clearTimeout(timer); chrome.runtime.onMessage.removeListener(receive); reject(error); });
    });
  });
  assert.deepEqual(extractedImages, { candidates: 1, items: ['Queue diagram'] }, 'Keep article diagrams while excluding footer decorative SVGs');
  checks.push('正文技术图保留，footer 和 article-footer 中的大型装饰 SVG 不进入模型翻译');

  await configureCustomProvider(page, { url: `${origin}/v1`, model: 'audit-chat', key: 'audit-key' });
  await page.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible' });
  if (await page.locator('[data-testid="settings-back-btn"]').count()) {
    await page.locator('[data-testid="settings-back-btn"]').click();
  }
  await page.locator('[data-testid="topchrome-settings-btn"]').click();
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await page.locator('[data-testid="settings-model-select"] option[value="audit-chat"]').waitFor({ state: 'attached' });
  await selectSettingsModel(page, 'audit-chat');
  await page.locator('[data-testid="settings-save-provider-btn"]').click();
  await page.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible' });
  await page.locator('[data-testid="settings-back-btn"]').click();

  const data = () => worker.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
    });
    try {
      const values = await Promise.all(['insights', 'annotations'].map((name) => new Promise((resolve, reject) => {
        const request = db.transaction(name).objectStore(name).getAll();
        request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error);
      })));
      return { insights: values[0], annotations: values[1] };
    } finally { db.close(); }
  });

  const selection = async () => {
    await article.bringToFront();
    await article.locator('#source').evaluate((el) => {
      const range = document.createRange(); range.selectNodeContents(el);
      const s = getSelection(); s.removeAllRanges(); s.addRange(range);
      el.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
    });
    await page.waitForFunction(() => document.querySelector('[data-testid="composer-scope-pill"]')?.textContent?.includes('选段'), null, { timeout: 10_000 });
  };

  await page.locator('[data-testid="composer-input"]').fill('   ');
  assert.equal(await page.locator('[data-testid="composer-send-btn"]').isDisabled(), true);
  await page.locator('[data-testid="composer-input"]').fill('Explain the queue.');
  await page.locator('[data-testid="composer-input"]').press('Shift+Enter');
  assert.match(await page.locator('[data-testid="composer-input"]').inputValue(), /\n/);
  assert.equal(requests.length, 0);
  await page.locator('[data-testid="composer-input"]').press('Control+Enter');
  await page.locator('[data-testid="chat-stream"]').filter({ hasText: 'limits pending work' }).waitFor({ timeout: 10_000 });
  assert.equal(requests.length, 1);
  checks.push('空白禁发、Shift+Enter 换行、Ctrl+Enter 发送');

  await selection();
  await page.locator('[data-testid="composer-input"]').fill('解释当前选段');
  await page.locator('[data-testid="composer-send-btn"]').click();
  await page.locator('[data-testid="pending-answer"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="composer-stop-btn"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid="chat-stream"]').filter({ hasText: 'A bounded queue limits pending work.' }).waitFor({ timeout: 15_000 });
  await page.locator('[data-testid="pending-answer"]').waitFor({ state: 'hidden' });
  assert.equal(await page.locator('[data-testid="chat-stream"] .r-turn').count(), 4);
  assert.equal((await data()).insights.length, 0, '问答不会自动创建收藏');
  checks.push('选段提问、流式状态、停止按钮替换发送位置、保留历史轮次');

  await page.locator('[data-testid="clear-scope-btn"]').click();
  await page.waitForFunction(() => (document.querySelector('[data-testid="composer-scope-row"]')?.textContent || '').includes('整篇正文'));
  checks.push('清除选段切回全文范围');

  // Inline save turn & edit note
  await page.locator('[data-testid^="save-turn-"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="inline-note-input-"]').length > 0);
  await page.locator('[data-testid^="inline-note-input-"]').first().fill('audit note');
  await page.locator('[data-testid^="commit-note-"]').first().click();
  await page.waitForFunction(() => document.querySelectorAll('[data-testid^="inline-note-input-"]').length === 0);
  assert.equal((await data()).insights.length, 1, '内联保存只创建一条知识卡');

  // Export, invalid import, clear & restore data in SettingsView
  await page.locator('[data-testid="topchrome-settings-btn"]').click();
  const fileInput = page.locator('[data-testid="settings-view"] input[type="file"]');
  await fileInput.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"version":999}') });
  await page.locator('.r-toast').filter({ hasText: '版本不受支持' }).waitFor();
  assert.equal(await fileInput.inputValue(), '', '导入结束重置文件框');
  const downloadPromise = page.waitForEvent('download');
  await page.locator('[data-testid="settings-export-data-btn"]').click();
  const download = await downloadPromise;
  await download.saveAs(`${artifacts}/export.json`);
  const exportedFile = JSON.parse(await readFile(`${artifacts}/export.json`, 'utf8'));
  assert.equal(exportedFile.insights.length, 1);
  assert.equal(JSON.stringify(exportedFile).includes('audit-key'), false, '导出绝不包含 API Key');
  await page.locator('[data-testid="settings-clear-data-btn"]').click();
  await page.locator('[data-testid="settings-confirm-clear-data-btn"]').click();
  await page.locator('.r-toast').filter({ hasText: '数据已清除' }).waitFor();
  assert.equal((await data()).insights.length, 0);
  await fileInput.setInputFiles(`${artifacts}/export.json`);
  await page.locator('.r-toast').filter({ hasText: '导入' }).waitFor();
  assert.equal((await data()).insights.length, 1);
  await page.locator('[data-testid="settings-back-btn"]').click();
  checks.push('无效导入反馈、导出脱敏、二步确认清空与导入恢复');

  // Translation pause/resume/cancel/retry & Shadow DOM paragraph toggle
  const translationsBeforePause = translationRequestCount();
  const releasePausedTranslation = holdTranslationResponses();
  await translateWholeArticle(page, 'replace');
  await expect.poll(translationRequestCount, { timeout: 10_000 }).toBeGreaterThan(translationsBeforePause);
  await page.locator('[data-testid="translation-pause-btn"]').waitFor();
  await page.locator('[data-testid="translation-pause-btn"]').click();
  await page.locator('[data-testid="translation-resume-btn"]').waitFor();
  releasePausedTranslation();
  await page.locator('[data-testid="translation-resume-btn"]').click();
  await article.locator('[data-deep-research-translation-for]').first().waitFor();
  await page.locator('.r-toast').filter({ hasText: '全文翻译完成' }).waitFor({ timeout: 20_000 });

  const translatedParagraph = article.locator('[data-deep-research-translation-for]').first();
  await translatedParagraph.hover();
  const paragraphControl = article.locator('[data-deep-research-paragraph-control]');
  await paragraphControl.waitFor({ state: 'visible' });
  await paragraphControl.locator('button').click();
  await article.waitForFunction(() => {
    const translated = document.querySelector('[data-deep-research-translation-for]');
    const original = translated?.previousElementSibling;
    return translated?.style.display === 'none' && original && getComputedStyle(original).display !== 'none';
  });

  if (!(await page.locator('[data-testid="translation-popover"]').isVisible().catch(() => false))) {
    await page.locator('[data-testid="topchrome-translate-btn"]').click();
  }
  await page.locator('[data-trans-mode="off"]').click();
  await article.locator('[data-deep-research-translation-for]').waitFor({ state: 'detached' });

  await clearTranslationCache();
  failTranslations = true;
  await translateWholeArticle(page, 'replace');
  await page.locator('[data-testid="translation-failures"]').waitFor({ state: 'visible', timeout: 15_000 });
  const failedCount = await page.locator('[data-testid^="translation-retry-"]').count();
  assert.ok(failedCount > 0);
  failTranslations = false;
  await page.locator('[data-testid^="translation-retry-"]').first().click();
  await page.waitForFunction((c) => document.querySelectorAll('[data-testid^="translation-retry-"]').length < c, failedCount);
  if (!(await page.locator('[data-testid="translation-popover"]').isVisible().catch(() => false))) {
    await page.locator('[data-testid="topchrome-translate-btn"]').click();
  }
  await page.locator('[data-trans-mode="off"]').click();
  checks.push('翻译暂停/继续/恢复原文与失败项单独重试');

  // Unified Library notes + sessions subtab & inline resume
  await page.locator('[data-nav-tab="library"]').click();
  await page.locator('[data-testid="library-view"]').waitFor({ state: 'visible' });
  await page.locator('[data-testid^="library-note-"]').first().waitFor();
  await page.locator('[data-library-subtab="sessions"]').click();
  await page.locator('[data-testid^="library-session-"]').first().waitFor();
  await page.locator('[data-testid^="library-resume-"]').first().click();
  await page.locator('[data-testid="study-view"]').waitFor({ state: 'visible' });
  checks.push('统一知识库笔记/会话子标签与内联恢复');

  // Language switch zh-CN -> en
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'en' }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => document.documentElement.lang === 'en' && document.documentElement.dataset.readerReady === 'true');
  await checkTopChromeLayout('en');
  const firstChip = page.locator('[data-testid="followup-chips"] .r-followup-chip').first();
  await firstChip.waitFor({ state: 'visible' });
  const turnsBeforeChip = await page.locator('[data-testid^="turn-answer-"]').count();
  await firstChip.click();
  await page.waitForFunction((expected) => document.querySelectorAll('[data-testid^="turn-answer-"]').length > expected, turnsBeforeChip, { timeout: 15_000 });
  checks.push('中英文切换、点击追问芯片发送追问与英文窄栏布局');

  assert.deepEqual(errors, []);
  assert.deepEqual(await page.evaluate(() => window.__readerCspViolations), [], 'CSS/React must not violate extension CSP');
  await writeFile(`${artifacts}/report.json`, JSON.stringify({ version: manifest.version, checks, errors, artifacts }, null, 2));
  console.log(JSON.stringify({ pass: true, version: manifest.version, checks, artifacts }, null, 2));
} catch (error) {
  if (page) await page.screenshot({ path: `${artifacts}/failure.png` }).catch(() => {});
  console.error(JSON.stringify({ artifacts, checks, errors }));
  throw error;
} finally {
  releaseTranslationResponses();
  await context.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}
