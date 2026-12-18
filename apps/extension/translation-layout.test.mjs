import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parseHTML } from 'linkedom';
import {
  TRANSLATION_LAYOUTS,
  TRANSLATION_LAYOUT_KEY,
  layoutForBlock,
  normalizeTranslationLayout,
  resolveTranslationLayout,
} from './translation-layout.js';
import { loadTsModules } from './test-helpers/ts-module-loader.mjs';

const cssSource = readFileSync(new URL('./reader-ui.css', import.meta.url), 'utf8');
const themeSource = readFileSync(new URL('./src/content/theme.ts', import.meta.url), 'utf8');
const translatorDomSource = readFileSync(new URL('./src/content/translator-dom.ts', import.meta.url), 'utf8');

function cssBlock(source, label) {
  const startMarker = '/* reader-translation-layout:start */';
  const endMarker = '/* reader-translation-layout:end */';
  const start = source.indexOf(startMarker);
  const end = source.indexOf(endMarker);
  assert.ok(start >= 0 && end > start, `${label} must carry the mirrored layout rule block`);
  return source.slice(start + startMarker.length, end);
}

function normalizeCss(css) {
  return css.replace(/\/\*[\s\S]*?\*\//gu, ' ').replace(/\s+/gu, '');
}

function withDom(html, fn) {
  const dom = parseHTML(html);
  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    HTMLElement: globalThis.HTMLElement,
    Element: globalThis.Element,
    Node: globalThis.Node,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.document,
    HTMLElement: dom.HTMLElement,
    Element: dom.Element,
    Node: dom.Node,
  });
  return Promise.resolve()
    .then(() => fn(dom))
    .finally(() => {
      for (const [key, value] of Object.entries(prev)) {
        if (value === undefined) delete globalThis[key];
        else globalThis[key] = value;
      }
    });
}

test('the storage key stays the one the settings surface writes and content theme listens to', async () => {
  assert.equal(TRANSLATION_LAYOUT_KEY, 'readerTranslationLayout');
  assert.match(themeSource, /from\s+['"]\.\.\/\.\.\/translation-layout\.js['"]/u);

  const listeners = [];
  const requestedKeys = [];
  const observedLayouts = [];
  const prevChrome = globalThis.chrome;
  globalThis.chrome = {
    storage: {
      local: {
        get: async (key) => {
          requestedKeys.push(key);
          return key === TRANSLATION_LAYOUT_KEY ? { [TRANSLATION_LAYOUT_KEY]: 'stacked' } : {};
        },
      },
      onChanged: {
        addListener: (fn) => listeners.push(fn),
        removeListener: () => {},
      },
    },
  };

  try {
    const [theme] = await loadTsModules(['src/content/theme.ts']);
    const dispose = theme.initThemeAndStorageListeners({
      onLayoutChange: (layout) => observedLayouts.push(layout),
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.ok(requestedKeys.includes(TRANSLATION_LAYOUT_KEY), 'theme.ts must read TRANSLATION_LAYOUT_KEY');
    assert.deepEqual(observedLayouts, ['stacked']);
    listeners[0]({ [TRANSLATION_LAYOUT_KEY]: { newValue: 'replace' } }, 'local');
    assert.deepEqual(observedLayouts, ['stacked', 'replace']);
    dispose();
  } finally {
    if (prevChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = prevChrome;
  }
});

test('the supported layouts are replace and stacked, in that order', () => {
  assert.deepEqual([...TRANSLATION_LAYOUTS], ['replace', 'stacked']);
});

test('a missing or unknown preference keeps the existing replacement behavior', () => {
  for (const value of [undefined, null, '', 'auto', 'side-by-side', 'bilingual', 0, 1, true, {}, [], () => {}]) {
    assert.equal(normalizeTranslationLayout(value), 'replace', `value=${String(value)}`);
    assert.equal(resolveTranslationLayout(value), 'replace', `value=${String(value)}`);
  }
});

test('explicit layouts are accepted with surrounding whitespace and any case', () => {
  for (const value of ['replace', ' stacked ', 'STACKED', 'Stacked', '\tstacked\n']) {
    assert.equal(normalizeTranslationLayout(value), value.trim().toLowerCase());
  }
});

test('resolveTranslationLayout only normalizes the stored preference', () => {
  for (const value of ['replace', 'stacked', ' STACKED ', 'unknown', undefined, 42]) {
    assert.equal(resolveTranslationLayout(value), normalizeTranslationLayout(value));
  }
});

test('replace never stacks regardless of the block type', () => {
  for (const tagName of ['p', 'h2', 'li', 'blockquote', 'pre', 'code', 'td', 'th']) {
    assert.equal(layoutForBlock({ layout: 'replace', tagName }), 'replace');
    assert.equal(layoutForBlock({ layout: ' PRETEND ', tagName }), 'replace');
  }
  assert.equal(layoutForBlock(), 'replace');
  assert.equal(layoutForBlock({}), 'replace');
});

test('stacked keeps prose blocks bilingual', () => {
  for (const tagName of ['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'figcaption', 'caption', 'dt', 'dd', 'div', 'section']) {
    assert.equal(layoutForBlock({ layout: 'stacked', tagName }), 'stacked', tagName);
  }
  assert.equal(layoutForBlock({ layout: 'STACKED', tagName: 'P' }), 'stacked');
  assert.equal(layoutForBlock({ layout: ' stacked ', tagName: 'Blockquote' }), 'stacked');
});

test('stacked degrades code blocks and table cells to replace', () => {
  for (const tagName of ['pre', 'code', 'td', 'th', 'PRE', 'Td']) {
    assert.equal(layoutForBlock({ layout: 'stacked', tagName }), 'replace', tagName);
  }
  assert.equal(layoutForBlock({ layout: 'stacked', tagName: 'div', isCode: true }), 'replace');
  assert.equal(layoutForBlock({ layout: 'stacked', tagName: 'div', isTable: true }), 'replace');
  // A table cell passes the same fallback even without a recognizable tag name.
  assert.equal(layoutForBlock({ layout: 'stacked', tagName: '', isTable: true }), 'replace');
});

test('translator-dom uses the shared translation-layout decisions across blocks', async () => {
  assert.match(translatorDomSource, /from\s+['"]\.\.\/\.\.\/translation-layout\.js['"]/u);

  await withDom('<!doctype html><html><body><article><p>Prose</p><pre><code>code()</code></pre><table><tr><td>Cell</td></tr></table></article></body></html>', async ({ document }) => {
    const [translatorDom] = await loadTsModules(['src/content/translator-dom.ts']);
    translatorDom.setReaderTranslationLayoutPreference('stacked');

    const p = document.querySelector('p');
    const pre = document.querySelector('pre');
    const code = document.querySelector('code');
    const td = document.querySelector('td');

    assert.equal(translatorDom.translationLayoutForNode(p), layoutForBlock({ layout: 'stacked', tagName: 'p' }));
    assert.equal(translatorDom.translationLayoutForNode(pre), layoutForBlock({ layout: 'stacked', tagName: 'pre', isCode: true }));
    assert.equal(translatorDom.translationLayoutForNode(code), layoutForBlock({ layout: 'stacked', tagName: 'code', isCode: true }));
    assert.equal(translatorDom.translationLayoutForNode(td), layoutForBlock({ layout: 'stacked', tagName: 'td', isTable: true }));

    translatorDom.setReaderTranslationLayoutPreference('replace');
    assert.equal(translatorDom.translationLayoutForNode(p), 'replace');
  });
});

test('stacked rendering marks both nodes for CSS, keeps source visible, and degrades code/table cells', async () => {
  await withDom('<!doctype html><html><head></head><body><article><p id="p1" data-deep-research-block="b1">Source</p><pre id="c1" data-deep-research-block="b2">const x = 1;</pre></article></body></html>', async ({ document }) => {
    const [translatorDom] = await loadTsModules(['src/content/translator-dom.ts']);
    translatorDom.setReaderTranslationLayoutPreference('stacked');

    const p = document.getElementById('p1');
    const pTranslated = document.createElement('p');
    pTranslated.setAttribute('data-deep-research-translation', 'true');
    pTranslated.setAttribute('data-deep-research-translation-for', 'b1');
    pTranslated.textContent = '译文';
    p.insertAdjacentElement('afterend', pTranslated);

    const pLayout = translatorDom.layoutTranslationPair(p, pTranslated);
    assert.equal(pLayout, 'stacked');
    assert.equal(pTranslated.getAttribute('data-deep-research-layout'), 'stacked');
    assert.equal(p.getAttribute('data-deep-research-bilingual-source'), 'true');
    assert.notEqual(p.style.display, 'none', 'the stacked branch must keep the source visible');
    assert.ok(document.querySelector('style[data-deep-research-translation-layout]'), 'the stacked branch must inject the divider stylesheet');

    const pre = document.getElementById('c1');
    const preTranslated = document.createElement('pre');
    preTranslated.setAttribute('data-deep-research-translation', 'true');
    preTranslated.setAttribute('data-deep-research-translation-for', 'b2');
    pre.insertAdjacentElement('afterend', preTranslated);

    const preLayout = translatorDom.layoutTranslationPair(pre, preTranslated);
    assert.equal(preLayout, 'replace');
    assert.equal(pre.style.display, 'none', 'code blocks in stacked mode degrade to replace');
  });
});

test('restoring translations removes both bilingual marks, removes translation nodes, and shows the source again', async () => {
  await withDom('<!doctype html><html><head></head><body><article><p id="p1" data-deep-research-block="b1">Source</p></article></body></html>', async ({ document }) => {
    const [translatorDom] = await loadTsModules(['src/content/translator-dom.ts']);
    translatorDom.setReaderTranslationLayoutPreference('replace');

    const p = document.getElementById('p1');
    const translated = document.createElement('p');
    translated.setAttribute('data-deep-research-translation', 'true');
    translated.setAttribute('data-deep-research-translation-for', 'b1');
    translated.dataset.deepResearchOriginalDisplay = 'block';
    p.insertAdjacentElement('afterend', translated);
    translatorDom.layoutTranslationPair(p, translated);
    assert.equal(p.style.display, 'none');

    translatorDom.setReaderTranslationLayoutPreference('stacked');
    assert.equal(p.getAttribute('data-deep-research-bilingual-source'), 'true');
    assert.equal(translated.getAttribute('data-deep-research-layout'), 'stacked');

    translatorDom.restoreTranslations({ silent: true });
    assert.equal(p.hasAttribute('data-deep-research-bilingual-source'), false);
    assert.equal(document.querySelectorAll('[data-deep-research-translation]').length, 0);
    assert.notEqual(p.style.display, 'none');
  });
});

test('the divider rule block is mirrored between reader-ui.css and src/content/translator-dom.ts', async () => {
  const css = cssBlock(cssSource, 'reader-ui.css');
  const [translatorDom] = await loadTsModules(['src/content/translator-dom.ts']);
  const mirrored = cssBlock(translatorDom.READER_TRANSLATION_LAYOUT_CSS, 'translator-dom.ts');

  assert.equal(
    normalizeCss(mirrored),
    normalizeCss(css),
    'translator-dom.ts must inject exactly the reader-ui.css bilingual block',
  );
});

test('the bilingual divider uses design tokens and no literal colors', () => {
  const css = cssBlock(cssSource, 'reader-ui.css');
  assert.ok(css.includes('[data-deep-research-bilingual-source="true"]'), 'the source marker must be part of the selector');
  assert.ok(css.includes('[data-deep-research-layout="stacked"]'), 'the translation marker must be part of the selector');
  assert.ok(css.includes('var(--reader-color-outline)'), 'the divider color must come from a token');
  assert.ok(css.includes('var(--reader-color-surface-container)'), 'the wash color must come from a token');
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/iu, 'no literal hex colors');
  assert.doesNotMatch(css, /\brgba?\s*\(/iu, 'no literal rgb colors');
});
