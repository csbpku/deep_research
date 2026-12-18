import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';

import { clampPopoverPosition, createOverlayUI } from './overlay-ui.ts';
import { applyAnnotationHighlight, clearAnnotations, resolveAnchorRange, locateEvidenceInPage } from './annotations.ts';
import { contentHash } from './extractor.ts';
import { initContentScript } from './index.ts';
import {
  READER_TRANSLATION_LAYOUT_CSS,
  applyImageTranslation,
  applyTextTranslations,
  restoreImageTranslations,
  restoreTranslations,
  setReaderTranslationLayoutPreference,
} from './translator-dom.ts';

function setupDom(html = '<!doctype html><html><body><article><p id="p1">Bounded queues make backpressure explicit.</p></article></body></html>') {
  const dom = parseHTML(html);
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
    NodeFilter: globalThis.NodeFilter,
    Event: globalThis.Event,
    KeyboardEvent: globalThis.KeyboardEvent,
    MutationObserver: globalThis.MutationObserver,
    history: globalThis.history,
    location: globalThis.location,
    innerWidth: (globalThis as any).innerWidth,
    innerHeight: (globalThis as any).innerHeight,
  };
  Object.assign(dom.window, {
    innerWidth: 1024,
    innerHeight: 768,
    scrollX: 0,
    scrollY: 0,
  });
  class NoopMutationObserver {
    observe() {}
    disconnect() {}
  }
  const fakeHistory = {
    pushState() {},
    replaceState() {},
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
    NodeFilter: dom.NodeFilter || ({ SHOW_ELEMENT: 1, SHOW_TEXT: 4 } as any),
    Event: dom.Event,
    KeyboardEvent: dom.window.KeyboardEvent || dom.Event,
    MutationObserver: dom.window.MutationObserver || NoopMutationObserver,
    history: dom.window.history || fakeHistory,
    location: new URL('https://example.com/article'),
    innerWidth: 1024,
    innerHeight: 768,
  });
  return {
    dom,
    cleanup() {
      Object.assign(globalThis, prev);
    },
  };
}

test('clampPopoverPosition keeps 330px Quick Popover inside narrow and scrolled viewports', () => {
  const size = { width: 330, height: 220 };

  // Right-edge selection
  const rightClamped = clampPopoverPosition(
    { left: 900, right: 1014, top: 120, bottom: 140 },
    size,
    { width: 1024, height: 768, scrollY: 0 },
  );
  assert.ok(rightClamped.left >= 8);
  assert.ok(rightClamped.left + size.width <= 1024 - 8);

  // Left-edge selection
  const leftClamped = clampPopoverPosition(
    { left: 0, right: 60, top: 100, bottom: 120 },
    size,
    { width: 1024, height: 768, scrollY: 0 },
  );
  assert.equal(leftClamped.left, 8);

  // Bottom-edge selection flips above and stays inside viewport
  const bottomClamped = clampPopoverPosition(
    { left: 200, right: 420, top: 730, bottom: 758 },
    size,
    { width: 1024, height: 768, scrollY: 0 },
  );
  assert.equal(bottomClamped.placement, 'above');
  assert.ok(bottomClamped.top >= 8);
  assert.ok(bottomClamped.top + size.height <= 768 - 8);

  // Scrolled viewport retains fixed viewport coordinates inside bounds
  const scrolledClamped = clampPopoverPosition(
    { left: 980, right: 1020, top: 740, bottom: 760 },
    size,
    { width: 1024, height: 768, scrollY: 2400 },
  );
  assert.ok(scrolledClamped.left >= 8);
  assert.ok(scrolledClamped.left + size.width <= 1024 - 8);
  assert.ok(scrolledClamped.top >= 8);
  assert.ok(scrolledClamped.top + size.height <= 768 - 8);

  // Narrow viewport (< 330px) clamps width and left margin cleanly
  const narrowClamped = clampPopoverPosition(
    { left: 250, right: 310, top: 100, bottom: 124 },
    size,
    { width: 320, height: 568, scrollY: 500 },
  );
  assert.equal(narrowClamped.left, 8);
  assert.ok((narrowClamped.width ?? size.width) <= 320 - 16);
});

test('Quick Popover sends quick-selection-action and supports promote-to-sidepanel and highlight-save', async () => {
  const { dom, cleanup } = setupDom();
  const prevChrome = (globalThis as any).chrome;
  const runtimeMessages: any[] = [];
  const savedHighlights: any[] = [];
  const promotedPayloads: any[] = [];

  (globalThis as any).chrome = {
    runtime: {
      sendMessage: async (msg: any) => {
        runtimeMessages.push(msg);
        if (msg?.type === 'deep-research:quick-selection-action') {
          return {
            ok: true,
            result: {
              action: msg.action,
              answer: '有界队列通过限制容量把背压暴露给上游生产者。',
              evidence: [{ quote: 'Bounded queues make backpressure explicit.' }],
              warnings: [],
            },
          };
        }
        return { ok: true };
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  try {
    const context = {
      url: 'https://example.com/article',
      title: 'Bounded Queues',
      body: 'Bounded queues make backpressure explicit.',
      contentHash: 'abc123',
      scope: 'selection' as const,
      selection: {
        quote: 'Bounded queues make backpressure explicit.',
        prefix: '',
        suffix: '',
        startOffset: 0,
        endOffset: 42,
        contentHash: 'abc123',
      },
    };

    const overlay = createOverlayUI({
      onSelectionAction: (action, ctx) => {
        runtimeMessages.push({ type: 'deep-research:selection-action', action, context: ctx });
      },
      onQuickAction: async (action, ctx) => {
        return (globalThis as any).chrome.runtime.sendMessage({
          type: 'deep-research:quick-selection-action',
          action,
          context: ctx,
        });
      },
      onHighlightSave: async (ctx, result) => {
        savedHighlights.push({ ctx, result });
        await (globalThis as any).chrome.runtime.sendMessage({
          type: 'deep-research:quick-saved',
          context: ctx,
          quickResult: result,
        });
      },
      onPromote: (ctx, result) => {
        promotedPayloads.push({ ctx, result });
        runtimeMessages.push({
          type: 'deep-research:selection-action',
          action: 'ask',
          context: ctx,
          quickResult: result,
        });
      },
    });

    overlay.showSelectionToolbar(context, { left: 120, right: 320, top: 160, bottom: 184 });

    const toolbarHost = dom.document.querySelector('[data-deep-research-toolbar]') as HTMLElement;
    assert.ok(toolbarHost?.shadowRoot, 'selection toolbar should mount an open shadow root');

    const explainBtn = toolbarHost.shadowRoot.querySelector('button[data-action="explain"]') as HTMLButtonElement;
    assert.ok(explainBtn, 'toolbar should include explain (速解) button');
    explainBtn.click();

    await new Promise((resolve) => setTimeout(resolve, 15));

    const quickHost = dom.document.querySelector('[data-deep-research-quick-popover]') as HTMLElement;
    assert.ok(quickHost?.shadowRoot, 'Quick Popover should mount inside an open shadow root');
    assert.match(
      quickHost.shadowRoot.querySelector('.body')?.textContent || '',
      /有界队列通过限制容量把背压暴露给上游生产者/,
      'Quick Popover should render the returned explanation',
    );

    const quickActionReq = runtimeMessages.find((m) => m?.type === 'deep-research:quick-selection-action');
    assert.ok(quickActionReq, 'clicking 速解 should dispatch deep-research:quick-selection-action');
    assert.equal(quickActionReq.action, 'explain');

    const highlightBtn = quickHost.shadowRoot.querySelector('[data-quick-action="highlight-save"]') as HTMLButtonElement;
    assert.ok(highlightBtn, 'Quick Popover should expose 一键高亮保存 button');
    highlightBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(savedHighlights.length, 1);
    assert.ok(runtimeMessages.some((m) => m?.type === 'deep-research:quick-saved'));

    const promoteBtn = quickHost.shadowRoot.querySelector('[data-quick-action="promote"]') as HTMLButtonElement;
    assert.ok(promoteBtn, 'Quick Popover should expose 转入侧栏深聊 button');
    promoteBtn.click();
    assert.equal(promotedPayloads.length, 1);
    const promoteMsg = runtimeMessages.find(
      (m) => m?.type === 'deep-research:selection-action' && m?.action === 'ask',
    );
    assert.ok(promoteMsg, 'clicking 转入侧栏深聊 should dispatch selection-action ask promote payload');
    assert.equal(promoteMsg.context.selection.quote, context.selection.quote);
    assert.equal(dom.document.querySelector('[data-deep-research-quick-popover]'), null);

    overlay.cleanup();
  } finally {
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('stale contentHash refuses fuzzy jump and returns anchored: false', async () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="p1">Exact sentence that still appears in the page.</p></article></body></html>',
  );
  try {
    const root = dom.document.querySelector('article')!;
    const currentBody = 'Exact sentence that still appears in the page.';
    const currentHash = await contentHash(currentBody);
    assert.ok(currentHash);

    const staleAnchor = {
      quote: 'Exact sentence that still appears in the page.',
      contentHash: 'stale-hash-0000000000000000000000000000000000000000000000000000',
    };

    const resolved = await resolveAnchorRange(staleAnchor, root, currentHash);
    assert.ok(resolved.error, 'stale contentHash must refuse fuzzy match');
    assert.equal(resolved.target, undefined);

    const locateResult = await locateEvidenceInPage(
      { type: 'deep-research:locate-evidence', anchor: staleAnchor },
      { root, currentHash },
    );
    assert.deepEqual(locateResult, { ok: true, anchored: false, reason: resolved.error });
  } finally {
    cleanup();
  }
});

test('translator-dom preserves stacked bilingual layout, code-block exclusion, and restores original text', () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="p1" data-deep-research-block="block-0">Hello world</p><pre id="c1" data-deep-research-block="block-1"><code>const x = 1;</code></pre></article></body></html>',
  );
  try {
    // Verify READER_TRANSLATION_LAYOUT_CSS stays aligned with reader-ui.css
    const readerCss = readFileSync(resolve(process.cwd(), 'reader-ui.css'), 'utf8');
    const startMarker = '/* reader-translation-layout:start */';
    const endMarker = '/* reader-translation-layout:end */';
    const expectedCss = readerCss.slice(
      readerCss.indexOf(startMarker),
      readerCss.indexOf(endMarker) + endMarker.length,
    );
    assert.equal(
      READER_TRANSLATION_LAYOUT_CSS.replace(/\s+/gu, ''),
      expectedCss.replace(/\s+/gu, ''),
    );

    setReaderTranslationLayoutPreference('stacked');

    const receipt = applyTextTranslations([
      { id: 'block-0', text: '你好世界', sourceText: 'Hello world', targetLanguage: 'zh-CN' },
      { id: 'block-1', text: '常量 x = 1', sourceText: 'const x = 1;', targetLanguage: 'zh-CN' },
    ]);

    assert.deepEqual(receipt.appliedIds, ['block-0']);
    const p1 = dom.document.querySelector('#p1') as HTMLElement;
    const translated = p1.nextElementSibling as HTMLElement;
    assert.equal(p1.getAttribute('data-deep-research-bilingual-source'), 'true');
    assert.notEqual(p1.style.display, 'none');
    assert.equal(translated.getAttribute('data-deep-research-layout'), 'stacked');
    assert.equal(translated.textContent, '你好世界');

    // Code block must be excluded from translation DOM injection
    const c1 = dom.document.querySelector('#c1') as HTMLElement;
    assert.equal(c1.nextElementSibling, null);
    assert.equal(c1.textContent, 'const x = 1;');

    // Restore original text removes translation nodes and bilingual markers
    restoreTranslations({ silent: true });
    assert.equal(p1.getAttribute('data-deep-research-bilingual-source'), null);
    assert.equal(dom.document.querySelectorAll('[data-deep-research-translation]').length, 0);
    assert.equal(p1.style.display, '');
  } finally {
    cleanup();
  }
});

test('translator-dom image safety gate enforces MIN_INLINE_IMAGE_CONFIDENCE = 0.75 and overlap rejection', () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><img id="diagram" data-deep-research-image="image-0" width="800" height="600" src="https://example.com/diagram.png" /></article></body></html>',
  );
  try {
    const img = dom.document.querySelector('#diagram') as any;
    img.naturalWidth = 800;
    img.naturalHeight = 600;
    img.getBoundingClientRect = () => ({ left: 100, top: 40, right: 900, bottom: 640, width: 800, height: 600 });

    // Low confidence (< 0.75) refuses inline overlay and moves to side/fallback
    const lowConfOk = applyImageTranslation(
      'image-0',
      [{ text: 'Queue', translation: '队列', x: 20, y: 20, width: 80, height: 24 }],
      0.5,
      '队列',
    );
    assert.equal(lowConfOk, true);
    assert.equal(dom.document.querySelector('[data-deep-research-image-overlay]'), null);
    assert.ok(dom.document.querySelector('[data-deep-research-image-fallback="image-0"]'));

    restoreImageTranslations();

    // High confidence (>= 0.75) keeps non-overlapping small label and rejects overlapping pair to side callout
    const ok = applyImageTranslation(
      'image-0',
      [
        { text: 'Producer', translation: '生产者', x: 20, y: 20, width: 100, height: 24 },
        { text: 'Worker A', translation: '工作线程 A', x: 300, y: 200, width: 120, height: 28 },
        { text: 'Worker B', translation: '工作线程 B', x: 310, y: 202, width: 120, height: 28 },
      ],
      0.92,
    );
    assert.equal(ok, true);
    const overlay = dom.document.querySelector('[data-deep-research-image-overlay="image-0"]');
    assert.ok(overlay);
    assert.equal(overlay.children.length, 1);
    assert.equal(overlay.children[0]?.textContent, '生产者');
    const sideTranslations = dom.document.querySelectorAll('[data-deep-research-image-side-translation="true"]');
    assert.equal(sideTranslations.length, 2);

    restoreImageTranslations();
    assert.equal(dom.document.querySelector('[data-deep-research-image-wrap]'), null);
    assert.ok(dom.document.querySelector('#diagram'));
  } finally {
    cleanup();
  }
});

test('Quick Popover supports translate mode, error state + button re-enable on failed highlight-save, and Escape dismissal', async () => {
  const { dom, cleanup } = setupDom();
  let saveAttempts = 0;
  try {
    const context = {
      url: 'https://example.com/article',
      title: 'Bounded Queues',
      body: 'Bounded queues make backpressure explicit.',
      contentHash: 'abc123',
      scope: 'selection' as const,
      selection: {
        quote: 'Bounded queues make backpressure explicit.',
        prefix: '',
        suffix: '',
        startOffset: 0,
        endOffset: 42,
        contentHash: 'abc123',
      },
    };

    const overlay = createOverlayUI({
      onQuickAction: async (action) => {
        if (action === 'translate') {
          return {
            ok: true,
            result: { action: 'translate', answer: '有界队列显式暴露背压。' },
          };
        }
        return { ok: false, error: '模型调用失败' };
      },
      onHighlightSave: async () => {
        saveAttempts += 1;
        return saveAttempts > 1 ? true : false;
      },
    });

    overlay.showSelectionToolbar(context, { left: 100, right: 260, top: 140, bottom: 164 });
    const toolbarHost = dom.document.querySelector('[data-deep-research-toolbar]') as HTMLElement;
    const translateBtn = toolbarHost.shadowRoot!.querySelector('button[data-action="translate"]') as HTMLButtonElement;
    translateBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 15));

    const quickHost = dom.document.querySelector('[data-deep-research-quick-popover]') as HTMLElement;
    assert.ok(quickHost?.shadowRoot);
    assert.equal(quickHost.shadowRoot.querySelector('.title')?.textContent, '翻译结果');
    assert.match(quickHost.shadowRoot.querySelector('.body')?.textContent || '', /有界队列显式暴露背压/);

    const highlightBtn = quickHost.shadowRoot.querySelector('[data-quick-action="highlight-save"]') as HTMLButtonElement;
    highlightBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(highlightBtn.disabled, false, 'failed highlight-save must re-enable button');
    assert.equal(highlightBtn.querySelector('span')?.textContent, '一键高亮保存');

    // Retry succeeds and locks button
    highlightBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(highlightBtn.disabled, true);
    assert.equal(highlightBtn.querySelector('span')?.textContent, '已高亮保存');

    // Escape closes Quick Popover
    const esc = new dom.window.Event('keydown', { bubbles: true }) as any;
    esc.key = 'Escape';
    quickHost.dispatchEvent(esc);
    assert.equal(dom.document.querySelector('[data-deep-research-quick-popover]'), null);

    // Error state renders error text inside body
    overlay.openQuickPopover({ action: 'explain', context, anchorRect: { left: 100, right: 200, top: 100, bottom: 120 } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    const errPopover = dom.document.querySelector('[data-deep-research-quick-popover]') as HTMLElement;
    assert.equal(errPopover.shadowRoot?.querySelector('.popover')?.getAttribute('data-quick-state'), 'error');
    assert.match(errPopover.shadowRoot?.querySelector('.body')?.textContent || '', /模型调用失败/);

    overlay.cleanup();
  } finally {
    cleanup();
  }
});

test('content/index.ts skips highlight and reports error status when quick-saved returns ok: false', async () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="p1">Bounded queues make backpressure explicit.</p></article></body></html>',
  );
  const prevChrome = (globalThis as any).chrome;
  let quickSaveOutcome: any = { ok: false, error: '存储空间已满' };

  const p1 = dom.document.querySelector('#p1')!;
  const textNode = p1.firstChild!;
  const createMockRange = () => {
    let startNode: Node = textNode;
    const range: any = {
      commonAncestorContainer: p1,
      setStart(node: Node) {
        startNode = node;
        range.commonAncestorContainer = node.parentElement || p1;
      },
      setEnd() {},
      cloneRange: () => createMockRange(),
      getBoundingClientRect: () => ({ left: 40, top: 80, right: 300, bottom: 100, width: 260, height: 20 }),
      getClientRects: () => [{ left: 40, top: 80, right: 300, bottom: 100, width: 260, height: 20 }],
      toString: () => startNode.nodeValue || 'Bounded queues make backpressure explicit.',
    };
    return range;
  };
  (dom.document as any).createRange = createMockRange;
  const range = createMockRange();

  const selection = {
    rangeCount: 1,
    anchorNode: textNode,
    focusNode: textNode,
    toString: () => 'Bounded queues make backpressure explicit.',
    getRangeAt: () => range,
    removeAllRanges() {},
  };
  (dom.window as any).getSelection = () => selection;

  (globalThis as any).chrome = {
    runtime: {
      onMessage: { addListener() {}, removeListener() {} },
      sendMessage: async (msg: any) => {
        if (msg?.type === 'deep-research:quick-selection-action') {
          return { ok: true, result: { action: 'explain', answer: '解释内容' } };
        }
        if (msg?.type === 'deep-research:quick-saved') {
          return quickSaveOutcome;
        }
        return { ok: true };
      },
    },
    storage: {
      local: { get: async () => ({}), set: async () => {} },
      onChanged: { addListener() {}, removeListener() {} },
    },
  };

  try {
    initContentScript();
    p1.dispatchEvent(new dom.window.Event('mouseup', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 25));

    const toolbarHost = dom.document.querySelector('[data-deep-research-toolbar]') as HTMLElement;
    assert.ok(toolbarHost?.shadowRoot);
    (toolbarHost.shadowRoot.querySelector('button[data-action="explain"]') as HTMLButtonElement).click();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const quickHost = dom.document.querySelector('[data-deep-research-quick-popover]') as HTMLElement;
    const highlightBtn = quickHost.shadowRoot!.querySelector('[data-quick-action="highlight-save"]') as HTMLButtonElement;
    highlightBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 25));

    // When ok: false -> NO annotation highlight applied, button stays enabled, status shows error
    assert.equal(dom.document.querySelector('[data-deep-research-annotation-highlight]'), null);
    assert.equal(highlightBtn.disabled, false);
    assert.equal(highlightBtn.querySelector('span')?.textContent, '一键高亮保存');
    const statusHost = dom.document.querySelector('[data-deep-research-status]') as HTMLElement;
    assert.ok(statusHost?.shadowRoot?.querySelector('.status.error'));
    assert.match(statusHost?.shadowRoot?.querySelector('.label')?.textContent || '', /存储空间已满/);

    // Now succeed -> highlight IS applied and button relabels
    quickSaveOutcome = { ok: true, saved: { id: 'saved-1' } };
    highlightBtn.click();
    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.ok(dom.document.querySelector('[data-deep-research-annotation-highlight="saved-1"]'));
    assert.equal(highlightBtn.disabled, true);
    assert.equal(highlightBtn.querySelector('span')?.textContent, '已高亮保存');
  } finally {
    (dom.window as any).__deepResearchReaderCleanup?.();
    (globalThis as any).chrome = prevChrome;
    cleanup();
  }
});

test('resolveAnchorRange and applyAnnotationHighlight support cross-paragraph quotes and still reject ambiguous matches', async () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="first">Alpha sentence with unique ending.</p><p id="second">Beta sentence starts here and continues.</p><p id="third">Unrelated tail.</p></article></body></html>',
  );
  const p1 = dom.document.querySelector('#first')!;
  const p2 = dom.document.querySelector('#second')!;
  const createCrossRange = () => {
    const r: any = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 0,
      setStart(node: Node, offset: number) {
        r.startContainer = node;
        r.startOffset = offset;
      },
      setEnd(node: Node, offset: number) {
        r.endContainer = node;
        r.endOffset = offset;
      },
      getClientRects: () => [
        { left: 10, top: 20, width: 120, height: 18 },
        { left: 10, top: 44, width: 140, height: 18 },
      ],
    };
    return r;
  };
  (dom.document as any).createRange = createCrossRange;

  try {
    const root = dom.document.querySelector('article')!;
    const currentBody =
      'Alpha sentence with unique ending.\n\nBeta sentence starts here and continues.\n\nUnrelated tail.';
    const currentHash = await contentHash(currentBody);
    const quote = 'unique ending.\n\nBeta sentence starts';
    const anchor = { quote, contentHash: currentHash };

    const resolved = await resolveAnchorRange(anchor, root, currentHash);
    assert.equal(resolved.error, undefined);
    assert.ok(resolved.range);
    assert.equal((resolved.range as any).startContainer, p1.firstChild);
    assert.equal(
      (p1.firstChild!.nodeValue || '').slice((resolved.range as any).startOffset),
      'unique ending.',
    );
    assert.equal((resolved.range as any).endContainer, p2.firstChild);
    assert.equal(
      (p2.firstChild!.nodeValue || '').slice(0, (resolved.range as any).endOffset),
      'Beta sentence starts',
    );

    const highlighted = await applyAnnotationHighlight(
      { id: 'cross-1', anchor },
      { root, currentHash },
    );
    assert.equal(highlighted, true);
    assert.equal(
      dom.document.querySelectorAll('[data-deep-research-annotation-highlight="cross-1"] span').length,
      2,
    );
    clearAnnotations();

    // Ambiguous duplicate cross-paragraph pair without prefix/suffix must reject safely
    const dupDom = parseHTML(
      '<!doctype html><html><body><article><p id="a1">Prefix one. Foo end</p><p id="a2">Bar start suffix one.</p><p id="b1">Prefix two. Foo end</p><p id="b2">Bar start suffix two.</p></article></body></html>',
    );
    (globalThis as any).document = dupDom.document;
    (globalThis as any).window = dupDom.window;
    (dupDom.document as any).createRange = createCrossRange;
    const dupRoot = dupDom.document.querySelector('article')!;
    const dupResolved = await resolveAnchorRange({ quote: 'Foo end\n\nBar start' }, dupRoot);
    assert.ok(dupResolved.error);
    assert.equal(dupResolved.range, undefined);
  } finally {
    clearAnnotations();
    cleanup();
  }
});

test('restoreTranslations also removes standalone [data-deep-research-selection-translation] nodes', () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="p1">Original text</p><div data-deep-research-selection-translation="true">译文弹层</div></article></body></html>',
  );
  try {
    assert.ok(dom.document.querySelector('[data-deep-research-selection-translation]'));
    restoreTranslations({ silent: true });
    assert.equal(dom.document.querySelector('[data-deep-research-selection-translation]'), null);
  } finally {
    cleanup();
  }
});

test('contentHash falls back to a deterministic 64-hex digest when crypto.subtle is unavailable', async () => {
  const originalCrypto = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    const hashA = await contentHash('Article body first snapshot');
    const hashASame = await contentHash('Article body first snapshot');
    const hashB = await contentHash('Article body first snapshot\n\nDynamic block');
    assert.match(String(hashA), /^[a-f0-9]{64}$/);
    assert.equal(hashA, hashASame);
    assert.notEqual(hashA, hashB);
  } finally {
    if (originalCrypto) {
      Object.defineProperty(globalThis, 'crypto', originalCrypto);
    } else {
      delete (globalThis as any).crypto;
    }
  }
});

test('resolveAnchorRange disambiguates repeated short quotes inside a single long block using prefix/suffix', async () => {
  const { dom, cleanup } = setupDom(
    '<!doctype html><html><body><article><p id="long">First prefix alpha target token first suffix. Unrelated middle words. Second prefix target token second suffix.</p></article></body></html>',
  );
  (dom.document as any).createRange = () => {
    const r: any = {
      startContainer: null,
      startOffset: 0,
      endContainer: null,
      endOffset: 0,
      setStart(node: Node, offset: number) { r.startContainer = node; r.startOffset = offset; },
      setEnd(node: Node, offset: number) { r.endContainer = node; r.endOffset = offset; },
    };
    return r;
  };
  try {
    const root = dom.document.querySelector('article')!;
    const resolved = await resolveAnchorRange(
      {
        quote: 'target token',
        prefix: 'Second prefix ',
        suffix: ' second suffix.',
      },
      root,
    );
    assert.equal(resolved.error, undefined);
    assert.ok(resolved.range);
    const pText = dom.document.querySelector('#long')!.firstChild!.nodeValue || '';
    const expectedStart = pText.indexOf('target token', pText.indexOf('Second prefix'));
    assert.equal((resolved.range as any).startOffset, expectedStart);
  } finally {
    cleanup();
  }
});
