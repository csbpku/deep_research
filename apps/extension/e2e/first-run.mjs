import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempPath } from './temp-paths.mjs';
import assert from 'node:assert/strict';

// First-run contract: a user without any API key can reach a configured model
// from the empty state alone. The loopback services are intercepted, so this
// test never depends on a real Ollama or LM Studio install.
const extensionPath = `${await mkdtemp(tempPath('reader-first-run-'))}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = `${extensionPath}/manifest.json`;
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'http://127.0.0.1/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));

const executablePath = process.env.CHROME_FOR_TESTING || [
  '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const context = await chromium.launchPersistentContext(tempPath(`reader-first-run-profile-${Date.now()}`), {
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

let ollamaRequests = 0;
await context.route('http://127.0.0.1:11434/**', async (route) => {
  ollamaRequests += 1;
  await route.fulfill({
    status: 200,
    contentType: 'application/json',
    headers: { 'access-control-allow-origin': '*' },
    body: JSON.stringify({ data: [{ id: 'nomic-embed-text' }, { id: 'qwen2.5-coder:7b' }] }),
  });
});

try {
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const extensionId = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN' }));

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');

  await panel.locator('[data-testid="onboarding-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await panel.locator('[data-testid="library-view"]').count(), 0, '首次安装不应直接展示知识库视图');
  assert.equal(await panel.locator('[data-testid="local-models-list"]').count(), 0, '未检测前不应显示结果区');
  const onboardingText = await panel.locator('[data-testid="onboarding-view"]').innerText();
  assert.doesNotMatch(onboardingText, /连接调研平台|登录调研平台|平台 AI Engine/, '首次引导不应把平台作为主入口');

  // The first-run block must hold up at the narrowest supported panel width.
  await panel.setViewportSize({ width: 320, height: 820 });
  const narrow = await panel.evaluate(() => {
    const visible = (element) => {
      const style = getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
    };
    const clipped = [...document.querySelectorAll('[data-testid="onboarding-view"] button')].filter(visible).flatMap((element) => {
      const rect = element.getBoundingClientRect();
      return rect.left < -0.5 || rect.right > innerWidth + 0.5 || element.scrollWidth > element.clientWidth + 1
        ? [{ id: element.getAttribute('data-testid') || element.textContent.trim(), left: rect.left, right: rect.right }]
        : [];
    });
    return {
      overflowX: document.documentElement.scrollWidth > innerWidth + 1,
      clipped,
      primaryInViewport: document.querySelector('[data-testid="detect-local-btn"]').getBoundingClientRect().bottom <= innerHeight,
    };
  });
  assert.equal(narrow.overflowX, false, `首次运行在 320px 出现横向溢出：${JSON.stringify(narrow)}`);
  assert.deepEqual(narrow.clipped, [], `首次运行按钮文字被裁切：${JSON.stringify(narrow.clipped)}`);
  assert.equal(narrow.primaryInViewport, true, '320px 下主操作应在首屏内');
  await panel.setViewportSize({ width: 400, height: 900 });

  // The demo must be reachable before any model exists: it is the product
  // tour, not a reward for finishing setup.
  assert.equal(await panel.locator('[data-testid="onboarding-demo-btn"]').isVisible(), true, '未配置模型也应提供示例入口');
  const demoOpened = context.waitForEvent('page');
  await panel.locator('[data-testid="onboarding-demo-btn"]').click();
  const demoPage = await demoOpened;
  await demoPage.waitForLoadState('domcontentloaded');
  assert.match(demoPage.url(), /demo\.html$/, '示例入口打开打包的示例文章');
  await panel.waitForFunction(() => Boolean(document.querySelector('[data-testid="context-ribbon"]')?.textContent?.match(/队列|Queue/i)), null, { timeout: 10_000 });
  assert.equal(await panel.locator('[data-testid="composer-input"]').isVisible(), true, '示例打开后直接进入可提问的阅读工作台');
  await demoPage.close();
  // Reload back to the empty state so the rest of onboarding still exercises
  // local detection from a fresh panel.
  await panel.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const req = indexedDB.open('deep-research-reader');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    await new Promise((resolve, reject) => {
      const tx = db.transaction('settings', 'readwrite');
      tx.objectStore('settings').delete('onboardingDismissed');
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  });
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await panel.locator('[data-testid="onboarding-view"]').waitFor({ state: 'visible', timeout: 10_000 });

  await panel.locator('[data-testid="detect-local-btn"]').click();
  const ollamaUseBtn = panel.locator('[data-testid="use-local-ollama"]');
  await ollamaUseBtn.waitFor({ state: 'visible', timeout: 10_000 });
  assert.ok(ollamaRequests > 0, '检测应该请求本机 /models');
  const listText = await panel.locator('[data-testid="local-models-list"]').innerText();
  assert.match(listText, /Ollama/);
  assert.match(listText, /2 个模型/);
  assert.match(listText, /qwen2\.5-coder:7b/, '默认模型应跳过 embedding 模型');
  assert.equal(await panel.locator('[data-testid="use-local-lmstudio"]').count(), 0, '未运行的服务不应出现在结果里');

  await ollamaUseBtn.click();
  await panel.locator('[data-testid="onboarding-view"]').waitFor({ state: 'hidden', timeout: 10_000 });
  await panel.waitForFunction(() => document.querySelector('.r-toast')?.textContent?.includes('Ollama'), null, { timeout: 10_000 });

  const configured = await panel.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const value = await new Promise((resolve, reject) => {
      const store = database.transaction('settings', 'readonly').objectStore('settings').get('provider');
      store.onsuccess = () => resolve(store.result?.value || null);
      store.onerror = () => reject(store.error);
    });
    database.close();
    return value;
  });
  assert.equal(configured?.baseUrl, 'http://127.0.0.1:11434/v1');
  assert.equal(configured?.model, 'qwen2.5-coder:7b');
  assert.equal(configured?.providerKind, 'ollama');
  assert.equal(configured?.apiKey, '');

  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  assert.equal(await panel.locator('[data-testid="onboarding-view"]').count(), 0);
  await panel.locator('[data-testid="composer-model-btn"]').waitFor({ state: 'visible', timeout: 10_000 });
  assert.match(await panel.locator('[data-testid="composer-model-btn"]').innerText(), /qwen2\.5-coder:7b/);

  console.log(JSON.stringify({
    ok: true,
    checks: [
      'first run shows the local option, the provider option and hides empty history',
      'the demo article opens without a configured model',
      '320px first run keeps the primary action in view without clipping',
      'detection probes loopback /models and reports reachable services with a chat default',
      'one click saves the local provider without an API key and leaves first-run state',
      'the saved provider survives a panel reload',
    ],
    ollamaRequests,
    model: configured.model,
  }, null, 2));
} finally {
  await context.close();
}
