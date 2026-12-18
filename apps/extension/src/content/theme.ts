import { READER_COLOR_SCHEME_KEY, resolveColorScheme } from '../lib/color-scheme.js';
import { TRANSLATION_LAYOUT_KEY } from '../lib/translation-layout.js';

declare const __READER_DESIGN_TOKENS__: Record<string, Record<string, string>> | undefined;
declare const __READER_EN_MESSAGES__: Record<string, string> | undefined;

export const READER_DESIGN_TOKENS: Record<string, Record<string, string>> =
  typeof __READER_DESIGN_TOKENS__ !== 'undefined' ? __READER_DESIGN_TOKENS__ : {};
export const READER_EN_MESSAGES: Record<string, string> =
  typeof __READER_EN_MESSAGES__ !== 'undefined' ? __READER_EN_MESSAGES__ : {};

export { READER_COLOR_SCHEME_KEY, TRANSLATION_LAYOUT_KEY };

const readerUiRoots = new Set<ShadowRoot>();
const readerDesignHosts = new Set<HTMLElement>();
const readerUiMessages = new WeakMap<Node, string>();

const readerDarkQuery =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

let readerColorSchemePreference = 'system';
let readerColorScheme: 'light' | 'dark' = resolveColorScheme(
  readerColorSchemePreference,
  readerDarkQuery?.matches === true,
);
let readerLocale: 'zh-CN' | 'en' = /^zh(?:-|$)/iu.test(
  typeof navigator !== 'undefined' ? navigator.language || '' : '',
)
  ? 'zh-CN'
  : 'en';
let translationPaletteStyle: HTMLStyleElement | null = null;

export function cssEscape(value: string): string {
  if (typeof globalThis.CSS?.escape === 'function') {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/([^\w-])/gu, '\\$1');
}

export function getComputedDisplay(element: Element): string {
  if (typeof globalThis.getComputedStyle === 'function') {
    try {
      return globalThis.getComputedStyle(element).display || '';
    } catch {
      // Fall through to inline style in minimal test DOMs.
    }
  }
  return (element as HTMLElement).style?.display || '';
}

export function t(message: string, ...values: unknown[]): string {
  const template = readerLocale === 'en' ? READER_EN_MESSAGES[message] || message : message;
  return template.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)] ?? ''));
}

export function localizedMarkup(markup: string): string {
  return markup
    .replace(/>([^<>]*[\u3400-\u9fff][^<>]*)</gu, (_, text) => `>${t(text)}<`)
    .replace(/(aria-label|title|placeholder|data-tooltip)="([^"]*)"/gu, (_, attribute, text) => (
      `${attribute}="${t(text)}" data-reader-label-${attribute}="${encodeURIComponent(text)}"`
    ));
}

function readerUiRememberedKey(element: Element, attribute: string): string | null {
  const marker = element.getAttribute(`data-reader-label-${attribute}`);
  if (!marker) return null;
  try {
    return decodeURIComponent(marker);
  } catch {
    return null;
  }
}

export function updateReaderLocale(value: unknown): void {
  const navLang = typeof navigator !== 'undefined' ? navigator.language || '' : '';
  const language = value === 'system' || !value ? navLang : String(value);
  readerLocale = /^zh(?:-|$)/iu.test(language) ? 'zh-CN' : 'en';

  const sourceKey = (text: string): string =>
    Object.prototype.hasOwnProperty.call(READER_EN_MESSAGES, text)
      ? text
      : Object.keys(READER_EN_MESSAGES).find((key) => READER_EN_MESSAGES[key] === text) || text;

  for (const shadow of readerUiRoots) {
    if (!shadow.host?.isConnected) {
      readerUiRoots.delete(shadow);
      continue;
    }
    const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
    const walker = document.createTreeWalker(shadow, showText);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (!node.parentElement?.closest('button,.state')) continue;
      const current = node.textContent || '';
      const remembered = readerUiMessages.get(node);
      const key =
        remembered && (current === remembered || current === READER_EN_MESSAGES[remembered])
          ? remembered
          : sourceKey(current);
      readerUiMessages.set(node, key);
      node.textContent = t(key);
    }
    shadow.querySelectorAll('[title],[aria-label],[data-tooltip]').forEach((element) => {
      for (const attribute of ['title', 'aria-label', 'data-tooltip']) {
        if (!element.hasAttribute(attribute)) continue;
        const remembered = readerUiRememberedKey(element, attribute);
        const current = element.getAttribute(attribute) || '';
        const key =
          remembered && (current === remembered || current === READER_EN_MESSAGES[remembered])
            ? remembered
            : sourceKey(current);
        element.setAttribute(attribute, t(key));
      }
    });
  }
}

export function readerShadow(host: HTMLElement, options: ShadowRootInit = { mode: 'open' }): ShadowRoot {
  const shadow = host.attachShadow(options);
  readerUiRoots.add(shadow);
  return shadow;
}

export function readerDesignTokensFor(scheme: 'light' | 'dark'): Record<string, string> {
  return READER_DESIGN_TOKENS[scheme] || READER_DESIGN_TOKENS.light || {};
}

export function paintTranslationPalette(): void {
  if (!translationPaletteStyle?.isConnected) {
    translationPaletteStyle = document.createElement('style');
    translationPaletteStyle.dataset.deepResearchTranslationPalette = 'true';
    (document.head || document.documentElement).appendChild(translationPaletteStyle);
  }
  const vars = Object.entries(readerDesignTokensFor(readerColorScheme))
    .map(([name, value]) => `--reader-${name}:${value};`)
    .join('');
  translationPaletteStyle.textContent = `[data-deep-research-translation] { color-scheme: ${readerColorScheme}; ${vars} }`;
}

export function hasConnectedTranslationPalette(): boolean {
  return Boolean(translationPaletteStyle?.isConnected);
}

function paintReaderDesignHost(element: HTMLElement): void {
  element.dataset.deepResearchDesignHost = 'true';
  element.dataset.readerScheme = readerColorScheme;
  element.style.colorScheme = readerColorScheme;
  Object.entries(readerDesignTokensFor(readerColorScheme)).forEach(([name, value]) => {
    element.style.setProperty(`--reader-${name}`, value);
  });
}

export function applyReaderDesignTokens(element: HTMLElement): void {
  readerDesignHosts.add(element);
  paintReaderDesignHost(element);
}

export function getReaderColorScheme(): 'light' | 'dark' {
  return readerColorScheme;
}

export function refreshReaderDesignScheme(): void {
  const resolved = resolveColorScheme(
    readerColorSchemePreference,
    readerDarkQuery?.matches === true,
  ) as 'light' | 'dark';
  if (resolved === readerColorScheme) return;
  readerColorScheme = resolved;
  if (translationPaletteStyle) paintTranslationPalette();
  for (const host of readerDesignHosts) {
    if (!host.isConnected) {
      readerDesignHosts.delete(host);
      continue;
    }
    paintReaderDesignHost(host);
  }
}

export function setReaderColorSchemePreference(value: unknown): void {
  readerColorSchemePreference = typeof value === 'string' ? value : 'system';
  refreshReaderDesignScheme();
}

export function readerToken(name: string): string {
  return readerDesignTokensFor(readerColorScheme)[name] || 'currentColor';
}

export function sendToBackground(payload: Record<string, unknown>): void {
  try {
    const chromeApi = (globalThis as { chrome?: any }).chrome;
    chromeApi?.runtime?.sendMessage?.({ type: 'deep-research:from-page', payload })?.catch?.(() => {});
  } catch {
    // Extension reloads invalidate page contexts before their DOM is replaced.
  }
}

export function initThemeAndStorageListeners(callbacks: {
  onLocaleChange?: () => void;
  onLayoutChange?: (layout: unknown) => void;
  onDockCollapseChange?: (collapsed: boolean) => void;
}): () => void {
  const chromeApi = (globalThis as { chrome?: any }).chrome;
  Promise.resolve(chromeApi?.storage?.local?.get?.('readerUiLanguage'))
    .then((stored: any) => {
      updateReaderLocale(stored?.readerUiLanguage);
    })
    .catch(() => {});
  Promise.resolve(chromeApi?.storage?.local?.get?.(READER_COLOR_SCHEME_KEY))
    .then((stored: any) => {
      setReaderColorSchemePreference(stored?.[READER_COLOR_SCHEME_KEY]);
    })
    .catch(() => {});
  Promise.resolve(chromeApi?.storage?.local?.get?.(TRANSLATION_LAYOUT_KEY))
    .then((stored: any) => {
      callbacks.onLayoutChange?.(stored?.[TRANSLATION_LAYOUT_KEY]);
    })
    .catch(() => {});

  const onDarkChange = () => refreshReaderDesignScheme();
  readerDarkQuery?.addEventListener?.('change', onDarkChange);

  const onStorageChanged = (changes: Record<string, { newValue?: unknown }>, area: string) => {
    if (area !== 'local') return;
    if (changes.readerUiLanguage) {
      updateReaderLocale(changes.readerUiLanguage.newValue);
      callbacks.onLocaleChange?.();
    }
    if (changes[READER_COLOR_SCHEME_KEY]) {
      setReaderColorSchemePreference(changes[READER_COLOR_SCHEME_KEY].newValue);
    }
    if (changes[TRANSLATION_LAYOUT_KEY]) {
      callbacks.onLayoutChange?.(changes[TRANSLATION_LAYOUT_KEY].newValue);
    }
    if (changes.readerDockCollapsed) {
      callbacks.onDockCollapseChange?.(changes.readerDockCollapsed.newValue === true);
    }
  };
  chromeApi?.storage?.onChanged?.addListener?.(onStorageChanged);

  return () => {
    readerDarkQuery?.removeEventListener?.('change', onDarkChange);
    chromeApi?.storage?.onChanged?.removeListener?.(onStorageChanged);
  };
}
