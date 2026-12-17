import {
  layoutForBlock,
  resolveTranslationLayout,
  type TranslationLayout,
} from '../../translation-layout.js';
import {
  MIN_INLINE_IMAGE_CONFIDENCE,
  clean,
  getLastSelectionNode,
  getLastSelectionRange,
  isLikelyAnimatedImage,
  rasterizeSvgDataUrl,
  readImageDataUrl,
  readSvgDataUrl,
  sourceBlockText,
} from './extractor.ts';
import {
  applyReaderDesignTokens,
  cssEscape,
  getComputedDisplay,
  hasConnectedTranslationPalette,
  localizedMarkup,
  paintTranslationPalette,
  readerShadow,
  t,
} from './theme.ts';

export const READER_TRANSLATION_LAYOUT_CSS = `
/* reader-translation-layout:start */
/* Bilingual page translation: the source block stays visible and the
   translation sits directly below it behind a token-colored divider. The
   content script mirrors this block because reader-ui.css ships with the
   side-panel bundle; translation-layout.test.mjs compares the two copies. */
[data-deep-research-bilingual-source="true"] + [data-deep-research-translation][data-deep-research-layout="stacked"] {
  margin-block-start: var(--reader-space-2) !important;
  padding-block-start: var(--reader-space-2) !important;
  border-block-start: 1px solid var(--reader-color-outline) !important;
  border-radius: var(--reader-radius-xs) !important;
  background: color-mix(in srgb, var(--reader-color-surface-container) 55%, transparent) !important;
}
/* reader-translation-layout:end */
`;

export interface TextTranslationItem {
  id: string;
  text: string;
  sourceText?: string;
  targetLanguage?: string;
}

export interface ImageTranslationRegion {
  text?: string;
  translation?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ImageTranslationItem {
  id: string;
  regions: ImageTranslationRegion[];
  confidence?: number;
  fallbackText?: string;
  fallbackRegions?: ImageTranslationRegion[];
}

let readerTranslationLayout: TranslationLayout = 'replace';
let focusedTranslationId: string | null = null;
let contextParagraphId: string | null = null;
let paragraphControl: HTMLElement | null = null;
let paragraphHighlight: HTMLElement | null = null;
let selectedParagraphId: string | null = null;
let paragraphHideTimer = 0;
let lastParagraphPointer = { x: 0, y: 0 };
let paragraphMenuState = '';
let paragraphMenuLocked = false;
let paragraphSendFn: ((payload: Record<string, unknown>) => void) | null = null;

const translatedOriginalDisplays = new WeakMap<Element, string>();
const translatedOriginalAttributes = new WeakMap<
  Element,
  { title: string | null; tabindex: string | null }
>();

export function getReaderTranslationLayout(): TranslationLayout {
  return readerTranslationLayout;
}

export function getFocusedTranslationId(): string | null {
  return focusedTranslationId;
}

export function getContextParagraphId(): string | null {
  return contextParagraphId;
}

export function setParagraphMenuLocked(locked: boolean): void {
  paragraphMenuLocked = locked;
}

export function ensureTranslationLayoutStyles(): void {
  if (document.querySelector('style[data-deep-research-translation-layout]')) return;
  const style = document.createElement('style');
  style.setAttribute('data-deep-research-translation-layout', 'true');
  style.textContent = READER_TRANSLATION_LAYOUT_CSS;
  (document.head || document.documentElement).appendChild(style);
}

export function translationLayoutForNode(node: Element): TranslationLayout {
  return layoutForBlock({
    layout: readerTranslationLayout,
    tagName: node.tagName,
    isTable: node.matches('td,th') || Boolean(node.closest('td,th')),
    isCode: node.matches('pre,code') || Boolean(node.closest('pre,code')),
  });
}

function translationDisplayFor(original: Element, translated: HTMLElement): string {
  if (translated.dataset?.deepResearchDisplay) return translated.dataset.deepResearchDisplay;
  return getComputedDisplay(original);
}

export function sourceDisplayFor(original: Element, translated: HTMLElement): string {
  if (translatedOriginalDisplays.has(original)) {
    return translatedOriginalDisplays.get(original) || '';
  }
  return translated.dataset?.deepResearchOriginalDisplay || '';
}

export function layoutTranslationPair(
  original: HTMLElement,
  translated: HTMLElement,
): TranslationLayout {
  const layout = translationLayoutForNode(original);
  const translationVisible = translated.style.display !== 'none';
  const originalDisplay = sourceDisplayFor(original, translated);
  if (!translatedOriginalDisplays.has(original)) {
    translatedOriginalDisplays.set(original, originalDisplay);
  }
  if (layout === 'stacked') {
    ensureTranslationLayoutStyles();
    if (!hasConnectedTranslationPalette()) paintTranslationPalette();
    translated.setAttribute('data-deep-research-layout', 'stacked');
    original.setAttribute('data-deep-research-bilingual-source', 'true');
    original.style.display = originalDisplay;
    const nested = Boolean(
      original.parentElement?.closest('[data-deep-research-bilingual-source="true"]'),
    );
    translated.style.display =
      nested || !translationVisible ? 'none' : translationDisplayFor(original, translated);
    if (translationVisible) {
      original.querySelectorAll('[data-deep-research-translation]').forEach((node) => {
        (node as HTMLElement).style.display = 'none';
      });
    }
  } else {
    translated.removeAttribute('data-deep-research-layout');
    original.removeAttribute('data-deep-research-bilingual-source');
    const originalStyle = original.getAttribute('style');
    if (originalStyle === null) translated.removeAttribute('style');
    else translated.setAttribute('style', originalStyle);
    translated.style.setProperty(
      'display',
      translationVisible ? translationDisplayFor(original, translated) : 'none',
    );
    translated.style.setProperty('border-inline-start', 'none', 'important');
    translated.style.setProperty('padding-inline-start', '0', 'important');
    original.style.display = translationVisible ? 'none' : originalDisplay;
  }
  return layout;
}

export function relayoutAppliedTranslations(): void {
  document.querySelectorAll('[data-deep-research-translation-for]').forEach((translated) => {
    const id = translated.getAttribute('data-deep-research-translation-for');
    const original =
      id && document.querySelector(`[data-deep-research-block="${cssEscape(id)}"]`);
    if (!original) return;
    layoutTranslationPair(original as HTMLElement, translated as HTMLElement);
  });
  syncParagraphControl(focusedTranslationId);
}

export function setReaderTranslationLayoutPreference(value: unknown): void {
  const next = resolveTranslationLayout(value);
  if (next === readerTranslationLayout) return;
  readerTranslationLayout = next;
  relayoutAppliedTranslations();
}

export function syncParagraphControl(id: string | null, forceMenu = false): void {
  const original =
    id && document.querySelector(`[data-deep-research-block="${cssEscape(id)}"]`);
  const translated =
    id && document.querySelector(`[data-deep-research-translation-for="${cssEscape(id)}"]`);
  const available = Boolean(original && translated && translatedOriginalDisplays.has(original));
  const showingTranslation = available && (translated as HTMLElement).style.display !== 'none';
  const title = showingTranslation ? t('查看这一段原文') : t('查看这一段译文');
  const menuState = `${available ? id : ''}:${showingTranslation}`;
  if ((forceMenu || !paragraphMenuLocked) && (forceMenu || menuState !== paragraphMenuState)) {
    paragraphMenuState = menuState;
    paragraphSendFn?.({ type: 'deep-research:paragraph-menu', available, showingTranslation });
  }
  if (!available) {
    if (paragraphControl) paragraphControl.style.display = 'none';
    if (paragraphHighlight) paragraphHighlight.style.display = 'none';
    return;
  }
  if (!paragraphHighlight) {
    paragraphHighlight = document.createElement('div');
    paragraphHighlight.setAttribute('data-deep-research-paragraph-highlight', 'true');
    paragraphHighlight.style.cssText =
      'all:initial;position:fixed;pointer-events:none;z-index:2147482999;box-sizing:border-box;border-radius:6px;';
    applyReaderDesignTokens(paragraphHighlight);
    document.body.appendChild(paragraphHighlight);
  }
  if (!paragraphControl) {
    paragraphControl = document.createElement('div');
    paragraphControl.setAttribute('data-deep-research-paragraph-control', 'true');
    paragraphControl.style.cssText = 'all:initial;position:fixed;z-index:2147483000;padding-top:4px;';
    applyReaderDesignTokens(paragraphControl);
    const shadow = readerShadow(paragraphControl, { mode: 'open' });
    shadow.innerHTML =
      '<style>:host{all:initial}.controls{display:flex;align-items:center;gap:8px;padding:4px 6px 4px 10px;border:1px solid var(--reader-color-outline-strong);border-radius:var(--reader-radius-small);background:var(--reader-color-surface-raised);box-shadow:var(--reader-elevation-1);font:400 var(--reader-type-caption)/1.5 var(--reader-font-family);color:var(--reader-color-text-secondary)}button{font:500 var(--reader-type-label)/1.4 var(--reader-font-family);min-height:32px;padding:6px 10px;border:0;border-radius:var(--reader-radius-small);background:transparent;color:var(--reader-color-primary);cursor:pointer}button:hover{background:var(--reader-color-primary-container)}button:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}</style><div class="controls"><span class="state"></span><button type="button"></button></div>';
    shadow.querySelector('button')?.addEventListener('click', () => {
      toggleOriginalParagraph(focusedTranslationId);
    });
    document.body.appendChild(paragraphControl);
  }
  const button = paragraphControl.shadowRoot?.querySelector('button');
  const stateNode = paragraphControl.shadowRoot?.querySelector('.state');
  if (button) {
    button.textContent = title;
    button.setAttribute('aria-label', title);
    button.title = t('{0}（Alt+Shift+O）；保留翻译，可随时切回', title);
  }
  if (stateNode) {
    stateNode.textContent = showingTranslation ? t('当前：译文') : t('当前：原文');
  }
  paragraphControl.style.display = '';
  const boxTarget = (showingTranslation ? translated : original) as HTMLElement;
  const box = boxTarget.getBoundingClientRect?.() || {
    left: 0,
    top: 0,
    right: 200,
    bottom: 40,
    width: 200,
    height: 40,
  };
  paragraphHighlight.dataset.paragraphId = id || '';
  paragraphHighlight.dataset.selected = String(selectedParagraphId === id);
  paragraphHighlight.style.display = '';
  paragraphHighlight.style.left = `${box.left - 4}px`;
  paragraphHighlight.style.top = `${box.top - 4}px`;
  paragraphHighlight.style.width = `${box.width + 8}px`;
  paragraphHighlight.style.height = `${box.height + 8}px`;
  paragraphHighlight.style.border = `${selectedParagraphId === id ? 2 : 1}px solid var(--reader-color-primary)`;
  paragraphHighlight.style.background =
    'color-mix(in srgb, var(--reader-color-primary) 7%, transparent)';
  const controlWidth = paragraphControl.getBoundingClientRect?.().width || 160;
  const viewportWidth = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const viewportHeight = typeof window !== 'undefined' ? window.innerHeight : 768;
  paragraphControl.style.left = `${Math.max(8, Math.min(viewportWidth - controlWidth - 8, box.right - controlWidth))}px`;
  paragraphControl.style.top = `${Math.max(8, Math.min(viewportHeight - 44, box.bottom - 4))}px`;
}

function translationIdForTarget(target: EventTarget | null): string | null {
  const elementNodeType = typeof Node !== 'undefined' ? Node.ELEMENT_NODE : 1;
  const element =
    target instanceof Element
      ? target
      : (target as Node | null)?.nodeType === elementNodeType
        ? (target as Element)
        : (target as Node | null)?.parentElement || null;
  const node = element?.closest?.('[data-deep-research-translation-for],[data-deep-research-block]');
  return (
    node?.getAttribute('data-deep-research-translation-for') ||
    node?.getAttribute('data-deep-research-block') ||
    null
  );
}

function contextTranslationId(event: MouseEvent): string | null {
  const direct = event.composedPath?.().map(translationIdForTarget).find(Boolean);
  if (direct) return direct;
  if (event.clientX === 0 && event.clientY === 0) {
    return translationIdForTarget(document.activeElement);
  }
  return null;
}

function scheduleParagraphControlHide(): void {
  window.clearTimeout(paragraphHideTimer);
  paragraphHideTimer = window.setTimeout(() => {
    const target = document.elementFromPoint?.(lastParagraphPointer.x, lastParagraphPointer.y);
    if (target instanceof Element && target.closest('[data-deep-research-paragraph-control]')) return;
    if (translationIdForTarget(target) === focusedTranslationId) return;
    focusedTranslationId = selectedParagraphId;
    syncParagraphControl(selectedParagraphId);
  }, 280);
}

function updateFocusedParagraph(event: Event): void {
  if (event.type === 'pointerover' && 'clientX' in event) {
    const pe = event as PointerEvent;
    lastParagraphPointer = { x: pe.clientX, y: pe.clientY };
  }
  if (
    event.target instanceof Element &&
    event.target.closest('[data-deep-research-paragraph-control]')
  ) {
    window.clearTimeout(paragraphHideTimer);
    return;
  }
  const nextId = translationIdForTarget(event.target);
  if (!nextId && event.type === 'pointerover' && focusedTranslationId) {
    scheduleParagraphControlHide();
    return;
  }
  window.clearTimeout(paragraphHideTimer);
  focusedTranslationId = nextId || selectedParagraphId;
  if (focusedTranslationId && event.type === 'pointerover') paragraphMenuLocked = false;
  syncParagraphControl(focusedTranslationId);
}

export function toggleOriginalParagraph(id: string | null): boolean {
  if (!id) return false;
  const original = document.querySelector(
    `[data-deep-research-block="${cssEscape(id)}"]`,
  ) as HTMLElement | null;
  const translated = document.querySelector(
    `[data-deep-research-translation-for="${cssEscape(id)}"]`,
  ) as HTMLElement | null;
  if (!original || !translated || !translatedOriginalDisplays.has(original)) return false;
  const translationWasVisible = translated.style.display !== 'none';
  if (translationLayoutForNode(original) === 'stacked') {
    original.style.display = sourceDisplayFor(original, translated);
    translated.style.display = translationWasVisible
      ? 'none'
      : translationDisplayFor(original, translated);
  } else {
    original.style.display = translationWasVisible ? sourceDisplayFor(original, translated) : 'none';
    translated.style.display = translationWasVisible
      ? 'none'
      : translationDisplayFor(original, translated);
  }
  if (!translatedOriginalAttributes.has(original)) {
    translatedOriginalAttributes.set(original, {
      title: original.getAttribute('title'),
      tabindex: original.getAttribute('tabindex'),
    });
  }
  original.title = t('右键或段落按钮可切回译文；Alt+Shift+O / Alt+单击也可切换');
  if (document.activeElement === translated && translationWasVisible) {
    original.tabIndex = 0;
    original.focus?.({ preventScroll: true });
  } else if (document.activeElement === original && !translationWasVisible) {
    translated.focus?.({ preventScroll: true });
  }
  focusedTranslationId = id;
  selectedParagraphId = id;
  syncParagraphControl(id);
  return true;
}

export function hydrateExistingTranslations(): void {
  document.querySelectorAll('[data-deep-research-translation-for]').forEach((translated) => {
    const id = translated.getAttribute('data-deep-research-translation-for');
    const original = id && document.querySelector(`[data-deep-research-block="${cssEscape(id)}"]`);
    if (!original) return;
    translatedOriginalDisplays.set(
      original,
      (translated as HTMLElement).dataset?.deepResearchOriginalDisplay || '',
    );
    try {
      const attributes = JSON.parse(
        (translated as HTMLElement).dataset?.deepResearchOriginalAttributes || 'null',
      );
      if (attributes) translatedOriginalAttributes.set(original, attributes);
    } catch {
      // Older translations have no persisted attributes.
    }
  });
}

export function initParagraphHandlers({
  send,
  isTypingTarget,
}: {
  send: (payload: Record<string, unknown>) => void;
  isTypingTarget: (target: EventTarget | null) => boolean;
}): () => void {
  paragraphSendFn = send;
  hydrateExistingTranslations();

  const onPointerOver = (event: Event) => updateFocusedParagraph(event);
  const onFocusIn = (event: Event) => updateFocusedParagraph(event);
  const onPointerDown = (event: Event) => {
    const pe = event as PointerEvent;
    paragraphMenuLocked = false;
    if (
      pe.button === 0 &&
      !translationIdForTarget(pe.target) &&
      (!paragraphControl || !pe.composedPath?.().includes(paragraphControl))
    ) {
      selectedParagraphId = null;
      focusedTranslationId = null;
      syncParagraphControl(null);
    }
    if (pe.button !== 2) return;
    contextParagraphId = contextTranslationId(pe);
    syncParagraphControl(contextParagraphId, true);
  };
  const onContextMenu = (event: Event) => {
    contextParagraphId = contextTranslationId(event as MouseEvent);
    selectedParagraphId = contextParagraphId;
    paragraphMenuLocked = true;
    syncParagraphControl(contextParagraphId, true);
  };
  const onWindowFocus = () => {
    if (!paragraphMenuLocked) {
      syncParagraphControl(translationIdForTarget(document.activeElement) || selectedParagraphId, true);
    }
  };
  const onKeyDown = (event: Event) => {
    if ((event as KeyboardEvent).key === 'Escape') {
      selectedParagraphId = null;
      focusedTranslationId = null;
      syncParagraphControl(null);
    }
  };
  const onScroll = () => {
    if (paragraphControl?.style.display !== 'none') syncParagraphControl(focusedTranslationId);
  };
  const onResize = () => syncParagraphControl(focusedTranslationId);
  const onClick = (event: Event) => {
    const me = event as MouseEvent;
    if (
      me.altKey &&
      !isTypingTarget(me.target) &&
      toggleOriginalParagraph(translationIdForTarget(me.target))
    ) {
      me.preventDefault();
      me.stopPropagation();
    }
  };

  document.addEventListener('pointerover', onPointerOver, true);
  document.addEventListener('focusin', onFocusIn, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  document.addEventListener('contextmenu', onContextMenu, true);
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('keydown', onKeyDown, true);
  window.addEventListener('scroll', onScroll, { passive: true });
  window.addEventListener('resize', onResize);
  document.addEventListener('click', onClick, true);

  return () => {
    document.removeEventListener('pointerover', onPointerOver, true);
    document.removeEventListener('focusin', onFocusIn, true);
    document.removeEventListener('pointerdown', onPointerDown, true);
    document.removeEventListener('contextmenu', onContextMenu, true);
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('keydown', onKeyDown, true);
    window.removeEventListener('scroll', onScroll);
    window.removeEventListener('resize', onResize);
    document.removeEventListener('click', onClick, true);
  };
}

export function removeSelectionTranslation(): void {
  document.querySelectorAll('[data-deep-research-selection-translation]').forEach((node) => node.remove());
}

export function applySelectionTranslation(text: string, sourceText = ''): boolean {
  const translation = clean(text);
  const lastSelectionRange = getLastSelectionRange();
  const lastSelectionNode = getLastSelectionNode();
  if (!translation || !lastSelectionRange || !lastSelectionRange.commonAncestorContainer?.isConnected) {
    return false;
  }
  const selected = clean(lastSelectionRange.toString());
  const expected = clean(sourceText);
  if (!selected || (expected && selected !== expected)) return false;

  const current = document.querySelector('[data-deep-research-selection-translation]') as HTMLElement | null;
  if (
    current &&
    clean(current.shadowRoot?.querySelector('.text')?.textContent || '') === translation &&
    current.dataset.deepResearchSelectionQuote === selected
  ) {
    return true;
  }
  removeSelectionTranslation();
  const rect = lastSelectionRange.getBoundingClientRect();
  const fallbackRect = lastSelectionNode?.getBoundingClientRect?.() || rect;
  if (!fallbackRect || (!rect.width && !rect.height && !fallbackRect.width && !fallbackRect.height)) {
    return false;
  }
  const popup = document.createElement('div');
  popup.dataset.deepResearchSelectionTranslation = 'true';
  popup.dataset.deepResearchTranslation = 'true';
  popup.dataset.deepResearchSelectionQuote = selected;
  popup.setAttribute('role', 'region');
  popup.setAttribute('aria-label', t('选段翻译'));
  applyReaderDesignTokens(popup);
  const shadow = readerShadow(popup, { mode: 'open' });
  shadow.innerHTML = localizedMarkup(`<style>
    :host{all:initial}
    *{box-sizing:border-box}
    .panel{display:flex;flex-direction:column;width:100%;height:100%;overflow:hidden;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-large);background:var(--reader-color-surface-raised);color:var(--reader-color-text);box-shadow:var(--reader-elevation-2);font:var(--reader-type-body)/var(--reader-line-height-body) var(--reader-font-family)}
    header{display:flex;align-items:center;flex:none;gap:var(--reader-space-1);padding:6px 8px;border-bottom:1px solid var(--reader-color-outline);font-size:var(--reader-type-label)}
    strong{margin-right:auto;white-space:nowrap}
    button{min-height:36px;border:0;border-radius:var(--reader-radius-small);padding:6px 10px;background:transparent;color:var(--reader-color-text-secondary);font:inherit;cursor:pointer;white-space:nowrap;transition:background-color var(--reader-motion-fast),color var(--reader-motion-fast)}
    button:hover{background:var(--reader-color-primary-container);color:var(--reader-color-primary)}button:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}
    .text{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;padding:10px 12px;white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;cursor:text}
  </style><div class="panel"><header><strong>选段翻译</strong><button type="button" class="copy">复制</button><button type="button" class="expand" aria-pressed="false">放大</button><button type="button" class="close" aria-label="关闭选段翻译">关闭</button></header><div class="text" tabindex="0" aria-label="译文"></div></div>`);
  const textEl = shadow.querySelector('.text');
  if (textEl) textEl.textContent = text.trim();
  const width = Math.min(440, window.innerWidth - 16);
  const anchor = rect.width || rect.height ? rect : fallbackRect;
  const gap = 8;
  const clampLeft = (value: number) => Math.max(8, Math.min(window.innerWidth - width - 8, value));
  const minimum = Math.min(width, 280);
  const spaceRight = window.innerWidth - anchor.right - gap - 8;
  const spaceLeft = anchor.left - gap - 8;
  let geometry: { top?: number; bottom?: number; left: number; maxHeight: number };
  if (spaceRight >= minimum) {
    const top = Math.max(8, Math.min(anchor.top, window.innerHeight - 160));
    geometry = { top, left: clampLeft(anchor.right + gap), maxHeight: Math.min(340, window.innerHeight - top - 8) };
  } else if (spaceLeft >= minimum) {
    const top = Math.max(8, Math.min(anchor.top, window.innerHeight - 160));
    geometry = { top, left: clampLeft(anchor.left - width - gap), maxHeight: Math.min(340, window.innerHeight - top - 8) };
  } else if (window.innerHeight - anchor.bottom - gap >= 180) {
    const top = anchor.bottom + gap;
    geometry = { top, left: clampLeft(anchor.left), maxHeight: Math.min(340, window.innerHeight - top - 8) };
  } else {
    const available = Math.max(120, anchor.top - gap - 8);
    geometry = { bottom: window.innerHeight - anchor.top + gap, left: clampLeft(anchor.left), maxHeight: Math.min(340, available) };
  }
  const vertical =
    geometry.bottom === undefined ? `top:${geometry.top}px;bottom:auto;` : `top:auto;bottom:${geometry.bottom}px;`;
  popup.style.cssText = `position:fixed;z-index:2147483647;left:${geometry.left}px;${vertical}width:${width}px;height:auto;min-width:min(280px,calc(100vw - 16px));min-height:96px;max-width:calc(100vw - 16px);max-height:${geometry.maxHeight}px;resize:both;overflow:hidden;pointer-events:auto;`;
  applyReaderDesignTokens(popup);
  const initialStyle = popup.style.cssText;
  const expand = shadow.querySelector('.expand') as HTMLButtonElement | null;
  expand?.addEventListener('click', () => {
    const expanded = expand.getAttribute('aria-pressed') !== 'true';
    popup.style.cssText = expanded
      ? 'position:fixed;z-index:2147483647;inset:5vh 5vw;width:90vw;height:90vh;overflow:hidden;pointer-events:auto;'
      : initialStyle;
    applyReaderDesignTokens(popup);
    expand.textContent = expanded ? t('恢复') : t('放大');
    expand.setAttribute('aria-pressed', String(expanded));
  });
  shadow.querySelector('.copy')?.addEventListener('click', async (event) => {
    const button = event.currentTarget as HTMLButtonElement;
    try {
      await navigator.clipboard.writeText(text.trim());
      button.textContent = t('已复制');
    } catch {
      button.textContent = t('请选中复制');
    }
  });
  shadow.querySelector('.close')?.addEventListener('click', () => popup.remove());
  popup.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      popup.remove();
    }
  });
  for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
    popup.addEventListener(type, (event) => event.stopPropagation());
  }
  document.querySelector('[data-deep-research-toolbar]')?.remove();
  document.documentElement.appendChild(popup);
  return true;
}

export function applyTextTranslations(
  translations: TextTranslationItem[],
  callbacks?: { applySelectionTranslation?: (text: string, sourceText?: string) => boolean },
): { ok: boolean; appliedIds: string[]; failedItems: Array<{ id: string; error: string }>; count: number } {
  let appliedCount = 0;
  const appliedIds: string[] = [];
  const failedItems: Array<{ id: string; error: string }> = [];
  const fail = (id: string, reason: string) => failedItems.push({ id, error: reason });

  const sourcesById = new Map<string, HTMLElement>(
    Array.from(document.querySelectorAll('[data-deep-research-block]')).map((node) => [
      (node as HTMLElement).dataset?.deepResearchBlock || node.getAttribute('data-deep-research-block') || '',
      node as HTMLElement,
    ]),
  );
  const translationsById = new Map<string, HTMLElement>(
    Array.from(document.querySelectorAll('[data-deep-research-translation-for]')).map((node) => [
      (node as HTMLElement).dataset?.deepResearchTranslationFor ||
        node.getAttribute('data-deep-research-translation-for') ||
        '',
      node as HTMLElement,
    ]),
  );
  const measured = new Map(
    translations.map(({ id }) => {
      const node = sourcesById.get(id);
      return [
        id,
        node
          ? { node, display: getComputedDisplay(node), source: sourceBlockText(node) }
          : null,
      ] as const;
    }),
  );

  translations.forEach(({ id, text, sourceText, targetLanguage }) => {
    if (id === 'selection') {
      const applied = (callbacks?.applySelectionTranslation || applySelectionTranslation)(
        text,
        sourceText,
      );
      if (applied) {
        appliedCount += 1;
        appliedIds.push(id);
      } else {
        fail(id, t('选段已变化，译文未显示；请重新选择后重试。'));
      }
      return;
    }
    const measure = measured.get(id);
    const node = measure?.node;
    if (!node || !text) {
      fail(id, t('原文节点已变化，译文未显示；请重新开启全文翻译。'));
      return;
    }
    if (node.matches('pre,code') || node.closest('pre,code')) {
      fail(id, t('代码块保留原文，不进行DOM翻译替换。'));
      return;
    }
    if (typeof sourceText === 'string' && measure.source !== clean(sourceText)) {
      fail(id, t('本段原文已变化，旧译文未显示；请重新开启全文翻译。'));
      return;
    }
    const existing = translationsById.get(id);
    if (existing) {
      existing.textContent = text;
      existing.dataset.deepResearchTargetLanguage = targetLanguage || '';
      layoutTranslationPair(node, existing);
      appliedIds.push(id);
      return;
    }
    if (measure.display === 'none' && translatedOriginalDisplays.has(node)) {
      node.style.display = translatedOriginalDisplays.get(node) || '';
    }
    if (measure.display === 'none' && !translatedOriginalDisplays.has(node)) {
      fail(id, t('原文当前不可显示，译文未应用；请展开内容后重试。'));
      return;
    }
    const translated = document.createElement(node.tagName.toLowerCase());
    for (const attribute of ['class', 'dir', 'lang', 'role']) {
      const value = node.getAttribute(attribute);
      if (value !== null) translated.setAttribute(attribute, value);
    }
    if (node.matches('td,th')) {
      for (const attribute of ['colspan', 'rowspan', 'scope', 'headers']) {
        const value = node.getAttribute(attribute);
        if (value !== null) translated.setAttribute(attribute, value);
      }
    }
    translated.dataset.deepResearchTranslation = 'true';
    translated.dataset.deepResearchTargetLanguage = targetLanguage || '';
    translated.dataset.deepResearchTranslationFor = id;
    translated.textContent = text;
    translated.dataset.deepResearchDisplay =
      measure.display === 'none'
        ? translatedOriginalDisplays.get(node) || 'block'
        : measure.display;
    translated.tabIndex = 0;
    translated.title = t('右键或段落按钮可查看原文；Alt+Shift+O / Alt+单击也可切换');
    translated.dataset.deepResearchOriginalDisplay = node.style.display;
    translated.dataset.deepResearchOriginalAttributes = JSON.stringify({
      title: node.getAttribute('title'),
      tabindex: node.getAttribute('tabindex'),
    });
    translatedOriginalDisplays.set(node, node.style.display);
    node.insertAdjacentElement('afterend', translated);
    layoutTranslationPair(node, translated);
    appliedCount += 1;
    appliedIds.push(id);
  });

  return { ok: true, appliedIds, failedItems, count: appliedCount };
}

export function removeTranslationsByIds(ids: string[]): void {
  for (const id of ids) {
    const original = document.querySelector(
      `[data-deep-research-block="${cssEscape(id)}"]`,
    ) as HTMLElement | null;
    const translated = document.querySelector(
      `[data-deep-research-translation-for="${cssEscape(id)}"]`,
    ) as HTMLElement | null;
    if (original && translated) {
      original.style.display = sourceDisplayFor(original, translated);
      original.removeAttribute('data-deep-research-bilingual-source');
      translated.remove();
    }
  }
}

export function closeImageZoom(): void {
  const host = document.querySelector('[data-deep-research-image-zoom]');
  if (host) host.remove();
}

export function showImageZoom(image: Element): void {
  closeImageZoom();
  const host = document.createElement('div');
  host.dataset.deepResearchImageZoom = 'true';
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
  applyReaderDesignTokens(host);
  const shadow = readerShadow(host, { mode: 'open' });
  shadow.innerHTML = localizedMarkup(`
    <style>
      :host{all:initial} .backdrop{position:fixed;inset:0;display:grid;place-items:center;padding:var(--reader-space-6);background:var(--reader-color-scrim);cursor:zoom-out;font:var(--reader-type-body)/var(--reader-line-height-body) var(--reader-font-family)}
      .frame{position:relative;display:flex;max-width:min(94vw,1400px);max-height:92vh;align-items:center;justify-content:center;padding:var(--reader-space-3);border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-medium);background:var(--reader-color-surface-raised);box-shadow:var(--reader-elevation-2);cursor:default}
      .frame img,.frame svg{display:block;max-width:88vw;max-height:86vh;width:auto;height:auto;object-fit:contain}
      .close{position:absolute;right:8px;top:8px;width:40px;height:40px;border:1px solid var(--reader-color-outline-strong);border-radius:var(--reader-radius-small);background:var(--reader-color-surface-raised);color:var(--reader-color-text);font-size:var(--reader-type-title-compact);line-height:1;cursor:pointer}
      .hint{position:absolute;left:12px;bottom:8px;color:var(--reader-color-on-inverse-muted);font-size:var(--reader-type-caption)}
    </style>
    <div class="backdrop" role="dialog" aria-label="放大查看原图"><div class="frame"><button class="close" type="button" aria-label="关闭">×</button><span class="hint">点击背景或按 Esc 关闭</span></div></div>`);
  const frame = shadow.querySelector('.frame');
  const clone = image.cloneNode(true) as HTMLElement;
  clone.removeAttribute('data-deep-research-image');
  clone.style.maxWidth = '88vw';
  clone.style.maxHeight = '86vh';
  clone.style.width = 'auto';
  clone.style.height = 'auto';
  frame?.insertBefore(clone, frame.querySelector('.close'));
  shadow.querySelector('.close')?.addEventListener('click', closeImageZoom);
  shadow.querySelector('.backdrop')?.addEventListener('click', (event) => {
    if (event.target === event.currentTarget) closeImageZoom();
  });
  document.documentElement.appendChild(host);
}

export async function selectReadingImage(
  image: Element,
  send: (payload: Record<string, unknown>) => void,
): Promise<void> {
  window.getSelection?.()?.removeAllRanges();
  const isSvg = image.tagName?.toLowerCase() === 'svg';
  const svgEl = image as SVGSVGElement;
  const imgEl = image as HTMLImageElement;
  const viewBox = svgEl.viewBox?.baseVal;
  const rect = image.getBoundingClientRect?.() || { width: 0, height: 0 };
  const width = Math.round(
    Number(
      imgEl.naturalWidth ||
        (svgEl.width as SVGAnimatedLength | undefined)?.baseVal?.value ||
        imgEl.width ||
        viewBox?.width ||
        rect.width ||
        0,
    ) || 0,
  );
  const height = Math.round(
    Number(
      imgEl.naturalHeight ||
        (svgEl.height as SVGAnimatedLength | undefined)?.baseVal?.value ||
        imgEl.height ||
        viewBox?.height ||
        rect.height ||
        0,
    ) || 0,
  );
  const animated = !isSvg && isLikelyAnimatedImage(imgEl);
  const rawDataUrl = isSvg ? readSvgDataUrl(image) : animated ? null : readImageDataUrl(imgEl);
  const dataUrl = isSvg ? await rasterizeSvgDataUrl(rawDataUrl, width, height) : rawDataUrl;
  const modelScale = width && height ? Math.min(1, 2400 / Math.max(width, height)) : 1;
  send({
    type: 'deep-research:image-action',
    image: {
      id: (image as HTMLElement).dataset?.deepResearchImage || '',
      src: isSvg ? '' : imgEl.currentSrc || imgEl.src || '',
      dataUrl: dataUrl && dataUrl.length <= 600_000 ? dataUrl : null,
      alt: clean(imgEl.alt || image.getAttribute('aria-label') || ''),
      width,
      height,
      modelWidth: dataUrl ? Math.max(1, Math.round(width * modelScale)) : width,
      modelHeight: dataUrl ? Math.max(1, Math.round(height * modelScale)) : height,
      status: animated ? 'animated' : 'ready',
    },
  });
}

function addImageControls(
  wrapper: HTMLElement,
  image: Element,
  layer: HTMLElement | null,
  fallback: HTMLElement | null,
  sideLayer: HTMLElement | null,
  send?: (payload: Record<string, unknown>) => void,
): void {
  const control = document.createElement('span');
  control.dataset.deepResearchImageControl = 'true';
  control.style.cssText = 'position:absolute;top:6px;right:6px;z-index:3;line-height:normal;';
  applyReaderDesignTokens(control);
  const shadow = readerShadow(control, { mode: 'open' });
  const animated = image.tagName?.toLowerCase() !== 'svg' && isLikelyAnimatedImage(image as HTMLImageElement);
  shadow.innerHTML = localizedMarkup(
    t(
      '\n      <style>\n        :host{all:initial} .controls{display:flex;gap:var(--reader-space-1);padding:var(--reader-space-1);border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-small);background:var(--reader-color-surface-raised);box-shadow:var(--reader-elevation-2);font:var(--reader-type-caption) var(--reader-font-family)}\n        button{min-height:36px;border:0;border-radius:var(--reader-radius-small);padding:8px 12px;background:transparent;color:var(--reader-color-primary);cursor:pointer;white-space:nowrap;font:500 var(--reader-type-label)/1.5 var(--reader-font-family);transition:background-color var(--reader-motion-fast)}button:hover{background:var(--reader-color-primary-container)}button:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}\n      </style><span class="controls" role="toolbar" aria-label="图片阅读操作"><button type="button" data-action="toggle">原图</button><button type="button" data-action="zoom">放大</button>{0}<button type="button" data-action="explain">解读</button></span>',
      animated ? '<button type="button" data-action="static-frame">当前帧</button>' : '',
    ),
  );
  const toggle = shadow.querySelector('[data-action="toggle"]') as HTMLButtonElement | null;
  let showingOriginal = false;
  toggle?.addEventListener('click', () => {
    showingOriginal = !showingOriginal;
    if (layer) layer.style.display = showingOriginal ? 'none' : '';
    if (sideLayer) sideLayer.style.display = showingOriginal ? 'none' : '';
    if (fallback) fallback.style.display = showingOriginal ? 'none' : '';
    toggle.textContent = showingOriginal ? t('译文') : t('原图');
    toggle.setAttribute('aria-label', showingOriginal ? t('显示译文') : t('显示原图'));
  });
  shadow.querySelector('[data-action="zoom"]')?.addEventListener('click', () => showImageZoom(image));
  shadow.querySelector('[data-action="static-frame"]')?.addEventListener('click', (event) => {
    image.setAttribute('data-deep-research-static-frame', 'true');
    const btn = event.currentTarget as HTMLElement;
    btn.textContent = t('已标记');
    btn.setAttribute('aria-label', t('已标记当前帧，点击全文翻译后处理'));
    send?.({ type: 'deep-research:request-page' });
  });
  shadow.querySelector('[data-action="explain"]')?.addEventListener('click', () => {
    if (send) void selectReadingImage(image, send);
  });
  control.style.opacity = '0';
  control.style.transition = 'opacity 120ms ease';
  const positionControl = () => {
    const rect = wrapper.getBoundingClientRect();
    const above = rect.top >= 48;
    control.style.top = above ? 'auto' : '6px';
    control.style.bottom = above ? 'calc(100% + 4px)' : 'auto';
  };
  const revealControl = (visible: boolean) => {
    if (!control.isConnected) return;
    if (visible) positionControl();
    control.style.opacity = visible ? '1' : '0';
  };
  wrapper.addEventListener('mouseenter', () => revealControl(true));
  wrapper.addEventListener('mouseleave', () => revealControl(false));
  wrapper.addEventListener('focusin', () => revealControl(true));
  wrapper.addEventListener('focusout', (event) => {
    if (!wrapper.contains(event.relatedTarget as Node | null)) revealControl(false);
  });
  control.addEventListener('focusin', () => revealControl(true));
  control.addEventListener('focusout', () => revealControl(false));
  wrapper.appendChild(control);
}

export function applyImageTranslation(
  imageId: string,
  regions: ImageTranslationRegion[],
  confidence = 0,
  fallbackText = '',
  fallbackRegions: ImageTranslationRegion[] = [],
  callbacks?: { send?: (payload: Record<string, unknown>) => void },
): boolean {
  const image = document.querySelector(
    `[data-deep-research-image="${cssEscape(imageId)}"]`,
  ) as HTMLElement | null;
  if (!image || !Array.isArray(regions)) return false;
  if (image.closest('[data-deep-research-image-wrap]')) return false;
  const isSvg = image.tagName?.toLowerCase() === 'svg';
  const svgEl = image as unknown as SVGSVGElement;
  const imgEl = image as unknown as HTMLImageElement;
  const width = isSvg
    ? Number(svgEl.viewBox?.baseVal?.width) || image.getBoundingClientRect().width
    : imgEl.naturalWidth || imgEl.width;
  const height = isSvg
    ? Number(svgEl.viewBox?.baseVal?.height) || image.getBoundingClientRect().height
    : imgEl.naturalHeight || imgEl.height;
  if (!width || !height) return false;

  const inlineRegions: ImageTranslationRegion[] = [];
  const unsafeRegions: ImageTranslationRegion[] = [];
  const isSafeGeometry = (region: ImageTranslationRegion) => {
    const x = Number(region?.x);
    const y = Number(region?.y);
    const regionWidth = Number(region?.width);
    const regionHeight = Number(region?.height);
    if (
      ![x, y, regionWidth, regionHeight].every(Number.isFinite) ||
      x < 0 ||
      y < 0 ||
      regionWidth <= 0 ||
      regionHeight <= 0 ||
      x + regionWidth > width + 1 ||
      y + regionHeight > height + 1
    ) {
      return false;
    }
    const vertical = regionHeight >= 48 && regionHeight >= regionWidth * 2;
    if (vertical) {
      if (regionWidth > width * 0.14 || regionHeight > height * 0.82) return false;
    } else if (
      regionWidth > width * 0.45 ||
      regionHeight > height * 0.3 ||
      regionWidth * regionHeight > width * height * 0.12
    ) {
      return false;
    }
    const translation = String(region.translation || '').trim().replace(/\s+/gu, '');
    if (!translation || translation.length > 96) return false;
    return true;
  };
  regions.forEach((region) => (isSafeGeometry(region) ? inlineRegions : unsafeRegions).push(region));
  const overlapping = new Set<ImageTranslationRegion>();
  const area = (region: ImageTranslationRegion) =>
    Math.max(1, Number(region.width) * Number(region.height));
  for (let index = 0; index < inlineRegions.length; index += 1) {
    const left = inlineRegions[index];
    if (!left) continue;
    for (let otherIndex = index + 1; otherIndex < inlineRegions.length; otherIndex += 1) {
      const right = inlineRegions[otherIndex];
      if (!right) continue;
      const intersectionWidth = Math.max(
        0,
        Math.min(Number(left.x) + Number(left.width), Number(right.x) + Number(right.width)) -
          Math.max(Number(left.x), Number(right.x)),
      );
      const intersectionHeight = Math.max(
        0,
        Math.min(Number(left.y) + Number(left.height), Number(right.y) + Number(right.height)) -
          Math.max(Number(left.y), Number(right.y)),
      );
      if ((intersectionWidth * intersectionHeight) / Math.min(area(left), area(right)) >= 0.12) {
        overlapping.add(left);
        overlapping.add(right);
      }
    }
  }
  const safeInlineRegions = inlineRegions.filter((region) => !overlapping.has(region));
  unsafeRegions.push(...inlineRegions.filter((region) => overlapping.has(region)));
  const hasReliableRegions =
    safeInlineRegions.length > 0 && confidence >= MIN_INLINE_IMAGE_CONFIDENCE;
  const positionedFallbacks = (
    Array.isArray(fallbackRegions)
      ? fallbackRegions
          .filter(
            (region) =>
              region &&
              region.translation &&
              [region.x, region.y, region.width, region.height].every(Number.isFinite),
          )
          .slice(0, 24)
      : []
  ).concat(unsafeRegions.filter((region) => region && region.translation));
  const uniqueFallbacks: ImageTranslationRegion[] = [];
  const fallbackKeys = new Set<string>();
  positionedFallbacks.forEach((region) => {
    const key = [region.x, region.y, region.width, region.height, region.translation].join('|');
    if (fallbackKeys.has(key)) return;
    fallbackKeys.add(key);
    uniqueFallbacks.push(region);
  });
  uniqueFallbacks.sort(
    (left, right) => Number(left.y) - Number(right.y) || Number(left.x) - Number(right.x),
  );
  const cleanedFallback = String(fallbackText || '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter((line) => !/^(?:原文|译文|翻译|translation)\s*[:：]?\s*$/iu.test(line))
    .join('\n')
    .trim()
    .slice(0, 12_000);
  const safeFallback = uniqueFallbacks.length ? '' : cleanedFallback;
  if (!hasReliableRegions && !safeFallback && !uniqueFallbacks.length) return false;

  const wrapper = document.createElement('span');
  wrapper.dataset.deepResearchImageWrap = imageId;
  wrapper.style.cssText =
    'position:relative;display:inline-block;max-width:100%;line-height:0;vertical-align:middle;overflow:visible;';
  applyReaderDesignTokens(wrapper);
  image.parentElement?.insertBefore(wrapper, image);
  wrapper.appendChild(image);
  image.style.maxWidth = '100%';
  image.style.height = 'auto';
  const renderedWidth = image.getBoundingClientRect().width || width;
  const renderScale = renderedWidth / width;

  let layer: HTMLElement | null = null;
  if (hasReliableRegions) {
    layer = document.createElement('span');
    layer.dataset.deepResearchImageOverlay = imageId;
    layer.style.cssText = 'position:absolute;inset:0;pointer-events:none;overflow:hidden;';
    safeInlineRegions.forEach((region) => {
      const x = Number(region.x);
      const y = Number(region.y);
      const regionWidth = Number(region.width);
      const regionHeight = Number(region.height);
      if (![x, y, regionWidth, regionHeight].every(Number.isFinite) || !region.translation) {
        return;
      }
      const label = document.createElement('span');
      label.textContent = String(region.translation);
      const verticalLabel = regionHeight >= 48 && regionHeight >= regionWidth * 2;
      const fontSize = verticalLabel
        ? Math.max(8, Math.min(18, regionWidth * 0.58 * renderScale))
        : Math.max(8, Math.min(24, regionHeight * 0.5 * renderScale));
      label.style.cssText = `position:absolute;left:${(x / width) * 100}%;top:${(y / height) * 100}%;width:${(regionWidth / width) * 100}%;min-height:${(regionHeight / height) * 100}%;padding:1px 1px;box-sizing:border-box;background:var(--reader-color-surface);color:var(--reader-color-text);font:600 ${fontSize}px/1.12 var(--reader-font-family);white-space:normal;overflow:hidden;word-break:break-word;${verticalLabel ? 'writing-mode:vertical-rl;text-orientation:mixed;' : ''}`;
      layer!.appendChild(label);
    });
    if (!layer.childElementCount) layer = null;
  }

  let sideLayer: HTMLElement | null = null;
  if (uniqueFallbacks.length) {
    sideLayer = document.createElement('span');
    sideLayer.dataset.deepResearchImageSideTranslations = imageId;
    sideLayer.style.cssText =
      'position:absolute;inset:0;z-index:2;pointer-events:none;overflow:visible;';
    const sideWidth = Math.min(280, Math.max(150, renderedWidth * 0.34));
    const renderedHeight = image.getBoundingClientRect().height || height * renderScale;
    const imageRect = image.getBoundingClientRect();
    const viewportRightSpace = Math.max(0, window.innerWidth - imageRect.right);
    const viewportLeftSpace = Math.max(0, imageRect.left);
    const canPlaceRight = viewportRightSpace >= sideWidth + 10;
    const canPlaceLeft = !canPlaceRight && viewportLeftSpace >= sideWidth + 10;
    const sidePlacements: {
      right: Array<{ top: number; bottom: number }>;
      left: Array<{ top: number; bottom: number }>;
    } = { right: [], left: [] };
    let belowImageHeight = 0;
    const estimatedLabelHeight = (text?: string, source = '') => {
      const sourceText = String(source || '').trim().replace(/\s+/gu, ' ');
      const sideText = sourceText
        ? t('原文：{0}\n译文：{1}', sourceText.slice(0, 120), String(text || '').trim())
        : String(text || '').trim();
      return Math.min(180, Math.max(42, 28 + Math.ceil(sideText.length / 24) * 16));
    };
    const nonOverlappingTop = (
      requestedTop: number,
      labelHeight: number,
      placements: Array<{ top: number; bottom: number }>,
    ) => {
      let top = Math.max(0, requestedTop);
      for (const placement of placements) {
        if (top + labelHeight + 6 <= placement.top || top >= placement.bottom + 6) continue;
        top = placement.bottom + 6;
      }
      placements.push({ top, bottom: top + labelHeight });
      return top;
    };
    uniqueFallbacks.forEach((region) => {
      const x = Number(region.x) * renderScale;
      const y = Number(region.y) * renderScale;
      const labelHeight = estimatedLabelHeight(region.translation, region.text);
      let left: number;
      let top = y;
      let placement: 'right' | 'left' | 'below';
      if (canPlaceRight) {
        left = renderedWidth + 8;
        top = nonOverlappingTop(y, labelHeight, sidePlacements.right);
        placement = 'right';
      } else if (canPlaceLeft) {
        left = -sideWidth - 8;
        top = nonOverlappingTop(y, labelHeight, sidePlacements.left);
        placement = 'left';
      } else {
        left = Math.max(0, Math.min(renderedWidth - sideWidth, x));
        top = renderedHeight + 8 + belowImageHeight;
        belowImageHeight += labelHeight + 6;
        placement = 'below';
      }
      const sourceText = String(region.text || '').trim().replace(/\s+/gu, ' ');
      const translatedText = String(region.translation || '').trim();
      if (!translatedText) return;
      const label = document.createElement('span');
      label.dataset.deepResearchImageSideTranslation = 'true';
      label.dataset.deepResearchImageSidePlacement = placement;
      if (sourceText) {
        const sourceLine = document.createElement('span');
        sourceLine.textContent = t('原文  {0}', sourceText.slice(0, 120));
        sourceLine.style.cssText =
          'display:block;margin-bottom:3px;color:var(--reader-color-warning);font:500 var(--reader-type-caption)/1.35 var(--reader-font-family);';
        label.appendChild(sourceLine);
      }
      const translationLine = document.createElement('span');
      translationLine.textContent = translatedText;
      translationLine.style.cssText =
        'display:block;color:var(--reader-color-image-translation);font:600 var(--reader-type-caption)/1.4 var(--reader-font-family);';
      label.appendChild(translationLine);
      const sideText = sourceText
        ? t('原文 {0}\n{1}', sourceText.slice(0, 120), translatedText)
        : translatedText;
      const sideHeight = Math.min(180, Math.max(42, 28 + Math.ceil(sideText.length / 24) * 16));
      label.style.cssText = `position:absolute;left:${left}px;top:${top}px;width:${sideWidth}px;min-height:${sideHeight}px;box-sizing:border-box;padding:6px 8px;border:1px solid var(--reader-color-warning);border-radius:var(--reader-radius-small);background:var(--reader-color-image-translation-container);color:var(--reader-color-image-translation);white-space:normal;overflow-wrap:anywhere;box-shadow:var(--reader-elevation-1);`;
      sideLayer!.appendChild(label);
    });
    if (belowImageHeight) {
      wrapper.style.paddingBottom = `${Math.min(640, belowImageHeight + 8)}px`;
    }
    if (!sideLayer.childElementCount) sideLayer = null;
  }

  if (!layer && !sideLayer && !safeFallback) {
    wrapper.parentElement?.insertBefore(image, wrapper);
    wrapper.remove();
    return false;
  }
  if (layer) wrapper.appendChild(layer);
  if (sideLayer) wrapper.appendChild(sideLayer);
  let fallback: HTMLElement | null = null;
  if (safeFallback) {
    fallback = document.createElement('div');
    fallback.dataset.deepResearchImageFallback = imageId;
    fallback.textContent = t('旁侧译文：{0}', safeFallback);
    fallback.style.cssText =
      'position:relative;z-index:2;margin-top:var(--reader-space-2);padding:7px 9px;border-left:3px solid var(--reader-color-warning);border-radius:var(--reader-radius-xs);background:var(--reader-color-warning-container);color:var(--reader-color-warning);font:var(--reader-type-label)/1.55 var(--reader-font-family);white-space:pre-wrap;';
    wrapper.appendChild(fallback);
  }
  addImageControls(wrapper, image, layer, fallback, sideLayer, callbacks?.send);
  return true;
}

export function restoreImageTranslations(): void {
  closeImageZoom();
  document.querySelectorAll('[data-deep-research-image-wrap]').forEach((wrapper) => {
    const image = wrapper.querySelector('img,svg') as HTMLElement | null;
    if (image) {
      image.style.maxWidth = '';
      image.style.height = '';
      wrapper.parentElement?.insertBefore(image, wrapper);
    }
    wrapper.remove();
  });
  document.querySelectorAll('[data-deep-research-image-overlay]').forEach((node) => node.remove());
}

export function restoreTranslations({
  silent = false,
  onRestored,
}: {
  silent?: boolean;
  onRestored?: () => void;
} = {}): void {
  selectedParagraphId = null;
  focusedTranslationId = null;
  syncParagraphControl(null);
  document.querySelectorAll('[data-deep-research-translation]').forEach((node) => {
    const id = node.getAttribute('data-deep-research-translation-for');
    const original = (id
      ? document.querySelector(`[data-deep-research-block="${cssEscape(id)}"]`)
      : node.previousElementSibling) as HTMLElement | null;
    if (original && !node.hasAttribute('data-deep-research-selection-translation')) {
      original.removeAttribute('data-deep-research-bilingual-source');
      const originalDisplay = translatedOriginalDisplays.has(original)
        ? translatedOriginalDisplays.get(original)
        : (node as HTMLElement).dataset?.deepResearchOriginalDisplay;
      if (originalDisplay !== undefined) original.style.display = originalDisplay || '';
      translatedOriginalDisplays.delete(original);
      const attributes = translatedOriginalAttributes.get(original);
      if (attributes) {
        for (const [name, value] of Object.entries(attributes)) {
          if (value === null) original.removeAttribute(name);
          else original.setAttribute(name, value);
        }
        translatedOriginalAttributes.delete(original);
      }
    }
    node.removeAttribute('data-deep-research-layout');
    node.remove();
  });
  paragraphMenuLocked = false;
  focusedTranslationId = null;
  contextParagraphId = null;
  syncParagraphControl(null, true);
  removeSelectionTranslation();
  restoreImageTranslations();
  if (!silent) onRestored?.();
}
