import { cp, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { chromium } from '../../web/node_modules/@playwright/test/index.mjs';
import { tempPath } from './temp-paths.mjs';
import assert from 'node:assert/strict';

// The saved-items shelf must stay usable once it grows: tags narrow the list
// without re-reading storage, and the Markdown export is a real file the user
// can drop into an existing notes workflow.
const extensionPath = `${await mkdtemp(tempPath('reader-library-extension-'))}/extension`;
await cp(new URL('../.output/chrome-mv3', import.meta.url), extensionPath, { recursive: true });
const manifestPath = `${extensionPath}/manifest.json`;
const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
manifest.host_permissions = [...new Set([...(manifest.host_permissions || []), 'https://fixture.example.test/*'])];
await writeFile(manifestPath, JSON.stringify(manifest));

const fixture = await readFile(new URL('./fixture.html', import.meta.url));

const executablePath = process.env.CHROME_FOR_TESTING || [
  '/Users/shaobo.chen/Library/Caches/ms-playwright/chromium-1234/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find(existsSync);
if (!executablePath) throw new Error('找不到 Chrome，请设置 CHROME_FOR_TESTING');

const context = await chromium.launchPersistentContext(tempPath(`reader-library-profile-${Date.now()}`), {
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
  await worker.evaluate(() => chrome.storage.local.set({ readerUiLanguage: 'zh-CN', readerDemoMode: true }));
  await context.route('https://fixture.example.test/**', (route) => route.fulfill({
    status: 200,
    contentType: 'text/html; charset=utf-8',
    body: fixture,
  }));

  const panel = await context.newPage();
  await panel.goto(`chrome-extension://${extensionId}/sidepanel.html`, { waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');

  await panel.evaluate(async () => {
    const records = [
      { id: 'a1', url: 'https://example.com/a', title: 'Alpha guide', quote: 'Bounded queues keep work responsive.', note: '', aiAnswer: '', tags: ['架构', '性能'], createdAt: '2026-11-01T02:00:00.000Z', updatedAt: '2026-11-01T02:00:00.000Z' },
      { id: 'b1', url: 'https://docs.example.org/b', title: 'Beta reference', quote: 'Cancellation stops stale requests.', note: '待验证', aiAnswer: '', tags: ['架构'], createdAt: '2026-11-02T02:00:00.000Z', updatedAt: '2026-11-02T02:00:00.000Z' },
      { id: 'c1', url: 'https://blog.example.net/c', title: 'Gamma notes', quote: 'Backpressure moves cost upstream.', note: '', aiAnswer: '容量决定延迟', tags: ['性能'], createdAt: '2026-11-03T02:00:00.000Z', updatedAt: '2026-11-03T02:00:00.000Z' },
    ];
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onupgradeneeded = () => {
        const database = request.result;
        ['sessions', 'insights', 'annotations', 'settings', 'cache', 'jobs', 'taskInputs']
          .forEach((name) => { if (!database.objectStoreNames.contains(name)) database.createObjectStore(name, { keyPath: 'id' }); });
      };
      request.onsuccess = () => {
        const database = request.result;
        const transaction = database.transaction(['insights', 'settings'], 'readwrite');
        records.forEach((record) => transaction.objectStore('insights').put(record));
        transaction.objectStore('settings').put({ id: 'onboardingDismissed', value: true });
        transaction.oncomplete = () => { database.close(); resolve(); };
        transaction.onerror = () => reject(transaction.error);
      };
      request.onerror = () => reject(request.error);
    });
  });

  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');

  // The shelf lives in the unified Library tab while a readable tab is attached.
  const article = await context.newPage();
  await article.goto('https://fixture.example.test/fixture.html', { waitUntil: 'domcontentloaded' });
  await article.bringToFront();
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (!tab?.id) throw new Error('fixture tab is not active');
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['content.js'] });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await panel.locator('[data-testid="workspace-shell"]').waitFor({ state: 'visible', timeout: 10_000 });

  await panel.locator('[data-nav-tab="library"]').click();
  await panel.locator('[data-testid="library-view"]').waitFor({ state: 'visible', timeout: 10_000 });
  await panel.locator('[data-testid^="library-note-"]').first().waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await panel.locator('[data-testid^="library-note-"]').count(), 3, '收藏列表应显示全部三条');

  const tagButtons = await panel.locator('[data-library-tag]').evaluateAll((buttons) => buttons.map((button) => ({ value: button.dataset.libraryTag || '', text: button.textContent?.trim() || '' })));
  assert.ok(tagButtons.some((option) => option.value === '架构'), `标签筛选应包含“架构”：${JSON.stringify(tagButtons)}`);
  assert.ok(tagButtons.some((option) => option.value === '性能'), `标签筛选应包含“性能”：${JSON.stringify(tagButtons)}`);

  await panel.locator('[data-library-tag="架构"]').click();
  await panel.waitForFunction(() => document.querySelectorAll('[data-testid^="library-note-"]').length === 2, null, { timeout: 10_000 });
  const filteredText = await panel.locator('[data-testid="library-notes-list"]').innerText();
  assert.ok(filteredText.includes('Alpha guide') && filteredText.includes('Beta reference'), '标签筛选应保留两条“架构”记录');
  assert.equal(filteredText.includes('Gamma notes'), false, '标签筛选不应保留其他标签的记录');
  assert.equal(await panel.locator('[data-library-tag="架构"]').getAttribute('aria-pressed'), 'true', '已选标签应标记选中态');

  await panel.locator('[data-testid="library-search-input"]').fill('待验证');
  await panel.waitForFunction(() => document.querySelectorAll('[data-testid^="library-note-"]').length === 1, null, { timeout: 10_000 });
  assert.match(await panel.locator('[data-testid="library-notes-list"]').innerText(), /Beta reference/);

  await panel.locator('[data-library-tag=""]').click();
  await panel.locator('[data-testid="library-search-input"]').fill('');
  await panel.waitForFunction(() => document.querySelectorAll('[data-testid^="library-note-"]').length === 3, null, { timeout: 10_000 });

  const downloadPromise = panel.waitForEvent('download');
  await panel.locator('[data-testid="library-export-markdown"]').click();
  const download = await downloadPromise;
  assert.match(download.suggestedFilename(), /^reader-library-\d{4}-\d{2}-\d{2}\.md$/u, `导出文件名应以日期结尾：${download.suggestedFilename()}`);
  const stream = await download.createReadStream();
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  const markdown = Buffer.concat(chunks).toString('utf8');
  for (const expected of ['# Reader 收藏', '## Alpha guide', '> Bounded queues keep work responsive.', '**标签**', '来源：<https://example.com/a>', '**我的笔记**', '**AI 结论**']) {
    assert.ok(markdown.includes(expected), `Markdown 缺少“${expected}”:\n${markdown.slice(0, 400)}`);
  }
  assert.equal(markdown.endsWith('\n') && !markdown.endsWith('\n\n'), true, 'Markdown 应以单个换行结束');

  // Tag maintenance edits every matching record in place; it must not delete
  // the saved content or reorder the shelf by touching updatedAt.
  await panel.locator('[data-testid="library-manage-tags-btn"]').click();
  await panel.locator('[data-testid="tag-manager-inline"]').waitFor({ state: 'visible', timeout: 10_000 });
  // Visibility precedes the async IndexedDB load and React commit on slower
  // runners. Wait for the actual rows before asserting their contents.
  await panel.waitForFunction(() => document.querySelectorAll('[data-tag-row]').length === 2);
  assert.equal(await panel.locator('[data-tag-row]').count(), 2, '标签管理应列出全库两个标签');
  assert.equal(await panel.locator('[data-tag-row="架构"] .r-tnum').innerText(), '2', '标签管理应显示“架构”数量为 2');
  assert.equal(await panel.locator('[data-tag-row="性能"] .r-tnum').innerText(), '2', '标签管理应显示“性能”数量为 2');
  await panel.locator('[data-testid="tag-rename-btn-架构"]').click();
  await panel.locator('[data-testid="tag-rename-input-架构"]').fill('系统设计');
  await panel.locator('[data-testid="tag-rename-save-架构"]').click();
  await panel.waitForFunction(() => [...document.querySelectorAll('[data-library-tag]')].some((btn) => btn.dataset.libraryTag === '系统设计'), null, { timeout: 10_000 });
  assert.equal(await panel.locator('[data-library-tag="架构"]').count(), 0, '旧标签不应残留');
  assert.match(await panel.locator('[data-testid="library-notes-list"]').innerText(), /Alpha guide/, '重命名后收藏仍在原处');

  await panel.locator('[data-testid="tag-delete-btn-性能"]').click();
  await panel.locator('[data-testid="tag-confirm-delete-性能"]').click();
  await panel.waitForFunction(() => [...document.querySelectorAll('[data-library-tag]')].every((btn) => btn.dataset.libraryTag !== '性能'), null, { timeout: 10_000 });
  assert.equal(await panel.locator('[data-testid^="library-note-"]').count(), 3, '删除标签必须保留收藏内容');
  await panel.waitForFunction(() => document.querySelectorAll('[data-tag-row]').length === 1);
  assert.equal(await panel.locator('[data-tag-row]').count(), 1, '标签管理应只剩重命名后的标签');

  // Queue the real UI transaction behind a live IndexedDB writer, then queue
  // a note edit and deletion behind it. A split getAll/put implementation
  // would read stale rows before those edits and overwrite/resurrect them.
  await panel.evaluate(async () => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const original = IDBDatabase.prototype.transaction;
    const holder = original.call(database, 'insights', 'readwrite');
    const state = window.__tagRace = { database, original, release: false, queued: false };
    const keepAlive = () => {
      const request = holder.objectStore('insights').get('a1');
      request.onsuccess = () => { if (!state.release) keepAlive(); };
    };
    keepAlive();
    IDBDatabase.prototype.transaction = function (...args) {
      const transaction = original.apply(this, args);
      if (args[0] === 'insights') state.queued = true;
      return transaction;
    };
  });
  await panel.locator('[data-testid="tag-rename-btn-系统设计"]').click();
  await panel.locator('[data-testid="tag-rename-input-系统设计"]').fill('并发标签');
  await panel.locator('[data-testid="tag-rename-save-系统设计"]').click();
  await panel.waitForFunction(() => window.__tagRace.queued);
  await panel.evaluate(() => {
    const state = window.__tagRace;
    IDBDatabase.prototype.transaction = state.original;
    const transaction = state.database.transaction('insights', 'readwrite');
    const store = transaction.objectStore('insights');
    const request = store.get('a1');
    request.onsuccess = () => store.put({ ...request.result, note: 'Concurrent note retained', platformResearchId: 'new-platform-link' });
    store.delete('b1');
    state.done = new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    state.release = true;
  });
  await panel.locator('[data-tag-row="并发标签"]').waitFor();
  const raced = await panel.evaluate(async () => {
    const state = window.__tagRace;
    await state.done;
    const transaction = state.database.transaction('insights', 'readonly');
    const records = await new Promise((resolve, reject) => {
      const request = transaction.objectStore('insights').getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    state.database.close();
    delete window.__tagRace;
    return records;
  });
  assert.equal(raced.find(record => record.id === 'a1').note, 'Concurrent note retained', '标签批量改名不覆盖并发笔记');
  assert.equal(raced.find(record => record.id === 'a1').platformResearchId, 'new-platform-link', '标签批量改名不覆盖平台链接');
  assert.equal(raced.some(record => record.id === 'b1'), false, '标签批量改名不恢复已删除收藏');
  assert.equal(raced.find(record => record.id === 'a1').updatedAt, '2026-11-01T02:00:00.000Z', '标签批量改名不改变收藏排序');

  // Arbitrary user tags are dictionary keys, including Object prototype names.
  // Exercise them in the English UI to cover both rendering and translations.
  await panel.evaluate(async records => {
    const database = await new Promise((resolve, reject) => {
      const request = indexedDB.open('deep-research-reader');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise((resolve, reject) => {
      const transaction = database.transaction('insights', 'readwrite');
      records.forEach((record, index) => transaction.objectStore('insights').put({ ...record, tags: [...record.tags, ...(index ? ['__proto__', 'toString'] : ['constructor'])] }));
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error);
    });
    database.close();
    await chrome.storage.local.set({ readerUiLanguage: 'en' });
  }, raced);
  const pageErrors = [];
  panel.on('pageerror', error => pageErrors.push(error.message));
  await panel.reload({ waitUntil: 'domcontentloaded' });
  await panel.waitForFunction(() => document.documentElement.dataset.readerReady === 'true');
  await article.bringToFront();
  await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    await chrome.tabs.sendMessage(tab.id, { type: 'deep-research:request-page' });
  });
  await panel.locator('[data-nav-tab="library"]').click();
  await panel.getByRole('button', { name: 'Manage tags', exact: true }).click();
  await panel.locator('[data-testid="tag-manager-inline"]').waitFor();
  for (const tag of ['constructor', '__proto__', 'toString']) {
    const row = panel.locator(`[data-tag-row="${tag}"]`);
    assert.equal(await row.locator('.r-tag-chip').innerText(), tag);
    assert.equal(await row.locator('.r-tnum').innerText(), '1');
    await row.getByRole('button', { name: 'Rename', exact: true }).click();
    assert.equal(await row.getByRole('textbox', { name: 'New tag name', exact: true }).inputValue(), tag);
    assert.equal(await row.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
    await row.getByRole('button', { name: 'Cancel', exact: true }).click();
  }
  const constructorRow = panel.locator('[data-tag-row="constructor"]');
  await constructorRow.getByRole('button', { name: 'Rename', exact: true }).click();
  await constructorRow.getByRole('textbox', { name: 'New tag name', exact: true }).fill('constructor-safe');
  await constructorRow.getByRole('button', { name: 'Save', exact: true }).click();
  await panel.locator('[data-tag-row="constructor-safe"]').waitFor();
  assert.match(await panel.locator('.r-toast[role="status"]').innerText(), /Updated tag to “constructor-safe”\./);
  const protoRow = panel.locator('[data-tag-row="__proto__"]');
  await protoRow.getByRole('button', { name: 'Delete', exact: true }).click();
  await protoRow.getByRole('button', { name: 'Confirm deletion', exact: true }).waitFor();
  await protoRow.getByRole('button', { name: 'Confirm deletion', exact: true }).click();
  await protoRow.waitFor({ state: 'detached' });
  assert.match(await panel.locator('.r-toast[role="status"]').innerText(), /Removed tag “__proto__”\./);
  assert.deepEqual(pageErrors, [], '特殊标签名不会导致 React 渲染失败');

  console.log(JSON.stringify({
    ok: true,
    checks: [
      'the shelf lists every saved record before filtering',
      'tag facets render across the shelf and tag manager shows exact counts',
      'choosing a tag narrows the list without dropping search',
      'clearing filters restores the full list',
      'the Markdown export downloads a dated file with grouped pages, notes, tags and sources',
      'tag rename updates every matching record and tag delete keeps the records',
      'real IndexedDB serialization retains concurrent note edits, platform links and deletions',
      'prototype-name tags render, rename and delete safely',
      'tag management controls, counts, confirmation and feedback use English',
    ],
    tags: tagButtons.filter((option) => option.value).map((option) => option.value),
    markdownBytes: Buffer.byteLength(markdown),
  }, null, 2));
} finally {
  await context.close();
}
