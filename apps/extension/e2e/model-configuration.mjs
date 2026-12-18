import assert from 'node:assert/strict';
import { selectSettingsModel } from './settings-model-picker.mjs';
import { createServer } from 'node:http';
import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { join } from 'node:path';
import { tempDir, tempPath } from './temp-paths.mjs';

const artifacts = await mkdtemp(join(tempDir(), 'reader-model-configuration-'));
const build = new URL('../.output/chrome-mv3/', import.meta.url).pathname;
const requests = [];
let chatCalls = 0;
const inventory = Array.from({ length: 125 }, (_, i) => ({ id: `chat-${String(i).padStart(3, '0')}` }));
const server = createServer(async (request, response) => {
  requests.push(request.url);
  response.setHeader('content-type', 'application/json');
  if (request.url.startsWith('/unauthorized/')) { response.writeHead(401); response.end('{}'); return; }
  if (request.url.startsWith('/unsupported/') && request.url.endsWith('/models')) { response.writeHead(404); response.end('{}'); return; }
  if (request.url.startsWith('/empty/')) { response.end('{"data":[]}'); return; }
  if (request.url.startsWith('/html/')) { response.end('<html>Not an API</html>'); return; }
  if (request.url.startsWith('/timeout/')) return;
  if (request.url.startsWith('/slow/')) {
    setTimeout(() => { if (!response.destroyed) response.end('{"data":[{"id":"stale-model"}]}'); }, 900);
    return;
  }
  if (request.url.startsWith('/fast/')) { response.end('{"data":[{"id":"current-model"}]}'); return; }
  if (request.url.endsWith('/models')) { response.end(JSON.stringify({ data: inventory })); return; }
  if (request.url.endsWith('/chat/completions')) {
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const input = JSON.parse(raw);
    assert.ok(input.model);
    chatCalls += 1;
    response.end('{"choices":[{"message":{"content":"OK"}}]}');
    return;
  }
  response.writeHead(404); response.end('{}');
});
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const port = server.address().port;
const executablePath = process.env.CHROME_FOR_TESTING
  || '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const contexts = [];
const checks = [];
async function launch(path, name) {
  const context = await chromium.launchPersistentContext(`${artifacts}/${name}-profile`, {
    executablePath, headless: true, viewport: { width: 430, height: 820 },
    args: [`--disable-extensions-except=${path}`, `--load-extension=${path}`, '--no-first-run'],
  });
  contexts.push(context);
  const worker = context.serviceWorkers()[0] || await context.waitForEvent('serviceworker');
  const id = new URL(worker.url()).host;
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN' }));
  const page = await context.newPage();
  await page.goto(`chrome-extension://${id}/sidepanel.html`);
  await page.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  if (await page.locator('[data-testid="onboarding-connector-link"]').count()) {
    await page.locator('[data-testid="onboarding-connector-link"]').click();
  } else {
    await page.locator('[data-testid="topchrome-settings-btn"]').click();
  }
  await page.locator('[data-testid="settings-model-card"]').waitFor({ state: 'visible' });
  return page;
}
async function status(page, pattern) {
  await page.waitForFunction(
    (raw) => {
      const card = document.querySelector('[data-testid="settings-model-card"]');
      return new RegExp(raw, 'u').test(card?.textContent || '');
    },
    pattern instanceof RegExp ? pattern.source : String(pattern),
    { timeout: 12000 },
  );
}
async function configure(page, path = '', key = '') {
  await page.locator('[data-testid="settings-provider-select"]').selectOption('local-proxy');
  await page.locator('[data-testid="settings-provider-url"]').fill(`http://127.0.0.1:${port}${path}/v1`);
  await page.locator('[data-testid="settings-provider-key"]').fill(key);
}
try {
  // Start from the untouched production permissions: auto-discovery must never
  // bypass the user's optional host permission, unlike a pregranted fixture.
  const builtManifest = JSON.parse(await readFile(`${build}/manifest.json`, 'utf8'));
  const prodHosts = (builtManifest.host_permissions || []).filter(
    (entry) => entry !== 'http://127.0.0.1/*' && entry !== 'http://localhost/*',
  );
  assert.deepEqual(prodHosts, ['https://techradar.top/*', 'https://www.techradar.top/*']);
  let prodBuildPath = build;
  if (prodHosts.length !== (builtManifest.host_permissions || []).length) {
    prodBuildPath = `${artifacts}/production-extension`;
    await cp(build, prodBuildPath, { recursive: true });
    await writeFile(`${prodBuildPath}/manifest.json`, JSON.stringify({ ...builtManifest, host_permissions: prodHosts }));
  }
  const production = await launch(prodBuildPath, 'production');
  await production.locator('[data-testid="settings-provider-select"]').selectOption('gemini');
  assert.match(await production.locator('[data-testid="settings-provider-url"]').inputValue(), /generativelanguage/u);
  await production.locator('[data-testid="settings-provider-select"]').selectOption('openai');
  await production.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(production, /API Key/);
  checks.push('missing Key gives an actionable error');
  await production.locator('[data-testid="settings-provider-url"]').fill('');
  await production.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(production, /API 地址|地址/);
  checks.push('an empty API address is validated instead of silently using a different endpoint');
  await configure(production);
  await production.waitForTimeout(700);
  assert.equal(requests.length, 0);
  checks.push('production auto-discovery sends no request without origin permission');

  // Other provider behavior uses only this temporary fixture permission.
  // The production/test delivery archives are never changed by the harness.
  const fixture = `${artifacts}/extension`;
  await cp(build, fixture, { recursive: true });
  const manifest = JSON.parse(await readFile(`${fixture}/manifest.json`, 'utf8'));
  manifest.host_permissions = ['http://127.0.0.1/*'];
  await writeFile(`${fixture}/manifest.json`, JSON.stringify(manifest));
  const page = await launch(fixture, 'fixture');
  await configure(page);
  await page.locator('[data-testid="settings-provider-url"]').fill(`http://127.0.0.1:${port}/v1/chat/completions`);
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /125/);
  assert.equal(await page.locator('[data-testid="settings-model-select"] option[value]').evaluateAll(opts => opts.filter(o => o.value).length), 125);
  await page.screenshot({ path: `${artifacts}/model-picker-125.png` });
  await selectSettingsModel(page, 'chat-011');
  assert.equal(await page.locator('[data-testid="settings-model-input"]').inputValue(), 'chat-011');
  checks.push('full completion URL normalizes and discovered models populate select');
  await page.locator('[data-testid="settings-save-provider-btn"]').click();
  await page.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible' });
  assert.equal(chatCalls, 0);
  assert.equal(await page.locator('[data-testid="settings-provider-url"]').inputValue(), `http://127.0.0.1:${port}/v1`);
  checks.push('saving normalized settings performs no model inference');
  await page.locator('[data-testid="settings-test-connection-btn"]').click();
  await status(page, /连接成功/);
  assert.equal(chatCalls, 1);
  checks.push('explicit connection test receives a model reply');

  await page.locator('[data-testid="settings-key-toggle"]').click();
  assert.equal(await page.locator('[data-testid="settings-provider-key"]').getAttribute('type'), 'text');
  await page.locator('[data-testid="settings-back-btn"]').click();
  await page.locator('[data-testid="topchrome-settings-btn"]').click();
  assert.equal(await page.locator('[data-testid="settings-provider-key"]').getAttribute('type'), 'password');
  checks.push('Key visibility is explicit and resets when settings close');

  await configure(page, '/unauthorized', 'wrong-fixture-key');
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /认证|Key|401/);
  checks.push('authentication failure surfaces error cleanly');
  await configure(page, '/unsupported');
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /没有提供模型列表|读取模型列表失败|404/);
  await page.locator('[data-testid="settings-model-input"]').fill('manual-chat');
  const callsBeforeSave = chatCalls;
  await page.locator('[data-testid="settings-save-provider-btn"]').click();
  await page.locator('.r-toast').filter({ hasText: '模型配置已保存' }).waitFor({ state: 'visible' });
  assert.equal(chatCalls, callsBeforeSave);
  await page.locator('[data-testid="settings-test-connection-btn"]').click();
  await status(page, /连接成功/);
  checks.push('a service without /models remains usable through an explicit model ID');
  await configure(page, '/html');
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /API|地址|HTML|失败/);
  checks.push('an HTML endpoint gives an address error');
  await configure(page, '/fast');
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /已读取\s*1\s*个模型/);
  assert.equal(await page.locator('[data-testid="settings-model-select"] option[value="current-model"]').count(), 1);
  checks.push('model discovery updates cleanly for fast responses');

  await configure(page);
  await page.locator('[data-testid="settings-discover-models-btn"]').click();
  await status(page, /125/);
  for (const width of [320, 360, 430]) {
    await page.setViewportSize({ width, height: 820 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    const overflow = await page.locator('[data-testid="settings-model-card"]').evaluate(root => [...root.querySelectorAll('button,input,select')].filter(n => n.getBoundingClientRect().width > 0).filter(n => n.getBoundingClientRect().right > innerWidth + 1 || n.getBoundingClientRect().left < 0).map(n => n.dataset.testid || n.id));
    assert.deepEqual(overflow, []);
    await page.screenshot({ path: `${artifacts}/settings-${width}.png` });
  }
  checks.push('320/360/430px settings have no horizontal overflow or clipped controls');
  await writeFile(`${artifacts}/report.json`, JSON.stringify({ version: manifest.version, checks, chatCalls, artifacts, realModelsUsed: false }, null, 2) + '\n');
  console.log(JSON.stringify({ version: manifest.version, checks, chatCalls, artifacts, realModelsUsed: false }, null, 2));
} catch (error) {
  for (const context of contexts) for (const page of context.pages()) if (page.url().includes('sidepanel')) {
    await page.screenshot({ path: `${artifacts}/failure-${contexts.indexOf(context)}.png` }).catch(() => {});
  }
  console.error('Artifacts:', artifacts);
  throw error;
} finally {
  for (const context of contexts) await context.close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
}
