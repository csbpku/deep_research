import { cssEscape, t } from './theme.ts';

export const MIN_INLINE_IMAGE_CONFIDENCE = 0.75;
export const READING_BLOCK_SELECTOR =
  'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,td,th,dt,dd,figcaption,caption,.sd-k,.sd-kv';
export const READER_OWN_NODE_SELECTOR =
  '[data-deep-research-translation],[data-deep-research-image-wrap],[data-deep-research-image-fallback],[data-deep-research-image-side-translation],[data-deep-research-status]';
export const IGNORED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'BUTTON',
  'INPUT',
  'TEXTAREA',
  'NAV',
  'HEADER',
  'FOOTER',
  'ASIDE',
]);

export interface ExtractedBlock {
  id: string;
  text: string;
  tag: string;
  kind: 'code' | 'text';
}

export interface ExtractedImage {
  id: string;
  isSvg: boolean;
  svgText: string;
  src: string;
  dataUrl: string | null;
  alt: string;
  width: number;
  height: number;
  modelWidth: number;
  modelHeight: number;
  status: 'animated' | 'unreadable' | 'pending' | 'ready' | 'unsupported';
  inputWarning: string;
}

export interface ReadingSelectionAnchor {
  quote: string;
  prefix: string;
  suffix: string;
  startOffset?: number;
  endOffset?: number;
  contentHash?: string;
  selectorPath?: string;
}

export interface PageContextPayload {
  url: string;
  title: string;
  language: string;
  body: string;
  bodyCharCount: number;
  bodyTruncated: boolean;
  blockCount: number;
  blocks: ExtractedBlock[];
  visibleBlockIds: string[];
  scopeWarnings: string[];
  scopeMode: string;
  scopeCoverage: number | null;
  scopePartial: boolean;
  images: Array<Partial<ExtractedImage> & { id: string }>;
  scrollY: number;
  scrollHeight: number;
  translatedBlockIds: string[];
  displayedTranslationLanguage: string | null;
  translatedImageIds: string[];
  translationDetected: boolean;
  entrySource: 'radar' | null;
  entrySummaryId: string | null;
  entryPlatformUrl: string | null;
  contentHash?: string;
  full?: boolean;
  blocksTruncated?: boolean;
  imageCandidateCount?: number;
  imageTruncated?: boolean;
}

export interface SelectionContextPayload extends PageContextPayload {
  section: string;
  sectionTitle: string;
  scope: 'selection';
  selection: ReadingSelectionAnchor;
}

export interface ReadingScopeState {
  roots: Element[];
  scope: any;
}

let readingScope: ReadingScopeState | null = null;
let lastSelectionContext: SelectionContextPayload | null = null;
let lastSelectionNode: Element | null = null;
let lastSelectionRange: Range | null = null;

const blockIds = new WeakMap<Element, string>();
const imageIds = new WeakMap<Element, string>();
let nextBlockId = 0;
let nextImageId = 0;

export function clean(text: string): string {
  return String(text || '').replace(/\s+/gu, ' ').trim();
}

function stableNodeId(
  node: Element,
  kind: 'block' | 'image',
  cache: WeakMap<Element, string>,
  sequence: () => number,
): string {
  const existing = node.getAttribute(`data-deep-research-${kind}`) || cache.get(node);
  if (existing) {
    cache.set(node, existing);
    return existing;
  }
  const id = `${kind}-${sequence()}`;
  cache.set(node, id);
  node.setAttribute(`data-deep-research-${kind}`, id);
  return id;
}

export function findRoot(doc: Document = document): Element {
  const hostname = (typeof location !== 'undefined' ? location.hostname : '').toLowerCase();
  if (hostname === 'github.com' || hostname.endsWith('.github.com') || hostname === 'github.localhost') {
    return (
      doc.querySelector('#readme') ||
      doc.querySelector('[data-testid="readme-container"]') ||
      doc.querySelector('.markdown-body') ||
      doc.querySelector('article') ||
      doc.querySelector('main') ||
      doc.body ||
      doc.documentElement
    );
  }
  if (hostname === 'zread.ai' || hostname.endsWith('.zread.ai') || hostname === 'zread.localhost') {
    return (
      doc.querySelector('article') ||
      doc.querySelector('[role="main"]') ||
      doc.querySelector('main') ||
      doc.body ||
      doc.documentElement
    );
  }
  return (
    doc.querySelector('article') ||
    doc.querySelector('main') ||
    doc.querySelector('[role="main"]') ||
    doc.body ||
    doc.documentElement
  );
}

export function findRoots(doc: Document = document): ReadingScopeState {
  const hostname = (typeof location !== 'undefined' ? location.hostname : '').toLowerCase();
  const siteSpecific =
    hostname === 'github.com' ||
    hostname.endsWith('.github.com') ||
    hostname === 'github.localhost' ||
    hostname === 'zread.ai' ||
    hostname.endsWith('.zread.ai') ||
    hostname === 'zread.localhost';
  const scopeApi = (globalThis as { __deepResearchReadingScope?: any }).__deepResearchReadingScope;
  if (siteSpecific || !scopeApi) {
    return { roots: [findRoot(doc)].filter(Boolean), scope: null };
  }
  const scope = scopeApi.selectReadingRoots(doc);
  return { roots: scope.roots?.length ? scope.roots : [findRoot(doc)].filter(Boolean), scope };
}

export function refreshReadingRoots(doc: Document = document): ReadingScopeState {
  readingScope = findRoots(doc);
  return readingScope;
}

export function getReadingScope(): ReadingScopeState {
  if (!readingScope || readingScope.roots.some((r) => !r.isConnected)) {
    readingScope = findRoots(document);
  }
  return readingScope;
}

export function getReadingRoots(): Element[] {
  return getReadingScope().roots;
}

export function getReadingRoot(): Element {
  return getReadingRoots()[0] || findRoot(document);
}

export function normalizedTextWithMap(value: string): { text: string; offsets: number[] } {
  const normalizedChars: string[] = [];
  const offsets: number[] = [];
  let whitespace = false;
  for (let index = 0; index < value.length; index += 1) {
    const char = value.charAt(index);
    if (/\s/u.test(char)) {
      if (normalizedChars.length > 0 && !whitespace) {
        normalizedChars.push(' ');
        offsets.push(index);
      }
      whitespace = true;
      continue;
    }
    normalizedChars.push(char);
    offsets.push(index);
    whitespace = false;
  }
  while (normalizedChars[0] === ' ') {
    normalizedChars.shift();
    offsets.shift();
  }
  while (normalizedChars[normalizedChars.length - 1] === ' ') {
    normalizedChars.pop();
    offsets.pop();
  }
  return { text: normalizedChars.join(''), offsets };
}

export function findQuoteRange(body: string, quote: string): { start: number; end: number } | null {
  const directStart = body.indexOf(quote);
  if (directStart >= 0) return { start: directStart, end: directStart + quote.length };
  const normalized = normalizedTextWithMap(body);
  const cleanedQuote = clean(quote);
  if (!cleanedQuote) return null;
  const normalizedStart = normalized.text.indexOf(cleanedQuote);
  if (normalizedStart < 0) return null;
  const normalizedEnd = normalizedStart + cleanedQuote.length - 1;
  const start = normalized.offsets[normalizedStart];
  const endOffset = normalized.offsets[normalizedEnd];
  if (start === undefined || endOffset === undefined) return null;
  return {
    start,
    end: endOffset + 1,
  };
}

export function sourceUrl(href: string = typeof location !== 'undefined' ? location.href : ''): string {
  try {
    const url = new URL(href);
    url.searchParams.delete('deep-research-anchor');
    url.searchParams.delete('deep-research-source');
    url.searchParams.delete('deep-research-summary');
    url.searchParams.delete('deep-research-platform');
    if (url.hash.startsWith('#deep-research-anchor=')) url.hash = '';
    return url.toString();
  } catch {
    return href;
  }
}

export function entryContext(href: string = typeof location !== 'undefined' ? location.href : ''): {
  source: 'radar' | null;
  summaryId: string | null;
  platformUrl: string | null;
} {
  try {
    const params = new URL(href).searchParams;
    const source = params.get('deep-research-source') === 'radar' ? 'radar' : null;
    const summaryId = source ? params.get('deep-research-summary')?.slice(0, 160) || null : null;
    let platformUrl: string | null = null;
    if (source) {
      try {
        const candidate = new URL(params.get('deep-research-platform') || '');
        if (candidate.protocol === 'http:' || candidate.protocol === 'https:') {
          platformUrl = candidate.origin;
        }
      } catch {
        platformUrl = null;
      }
    }
    return { source, summaryId, platformUrl };
  } catch {
    return { source: null, summaryId: null, platformUrl: null };
  }
}

export function hasExternalTranslation(doc: Document = document): boolean {
  return Boolean(
    doc.querySelector(
      '[data-immersive-translate], immersive-translate, [class^="immersive-translate"], [class*=" immersive-translate"], [id^="immersive-translate"]',
    ),
  );
}

export function pendingAnchor(
  href: string = typeof location !== 'undefined' ? location.href : '',
  hash: string = typeof location !== 'undefined' ? location.hash : '',
): Record<string, unknown> | null {
  try {
    const queryValue = href ? new URL(href).searchParams.get('deep-research-anchor') : null;
    const fromHash = hash.startsWith('#deep-research-anchor=')
      ? hash.slice('#deep-research-anchor='.length)
      : '';
    const value = queryValue || fromHash;
    if (!value) return null;
    const parsed = JSON.parse(queryValue ? value : decodeURIComponent(value));
    return parsed && typeof parsed.quote === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function isReaderOwnNode(node: Element | null): boolean {
  return Boolean(node?.closest?.(READER_OWN_NODE_SELECTOR));
}

export function sourceBlockText(node: Element): string {
  const clone = node.cloneNode(true) as Element;
  clone.querySelectorAll?.(READER_OWN_NODE_SELECTOR).forEach((item) => item.remove());
  return clean(clone.textContent || '');
}

export function readingBlockNodes(scopeRoots: Element[] = getReadingRoots()): Element[] {
  const collect = (selector: string): Element[] =>
    scopeRoots.flatMap((scopeRoot) => [
      ...(scopeRoot.matches?.(selector) ? [scopeRoot] : []),
      ...Array.from(scopeRoot.querySelectorAll(selector)),
    ]);

  const leafContainers = collect('div,section')
    .filter((node) => !isReaderOwnNode(node))
    .filter((node) => !node.closest(READING_BLOCK_SELECTOR))
    .filter(
      (node) =>
        !node.querySelector(
          `${READING_BLOCK_SELECTOR},div,section,script,style,form,button,input,textarea,select`,
        ),
    )
    .filter((node) => /[\p{L}]{2}/u.test(sourceBlockText(node)));

  const followingFlag = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
  return [...new Set([...collect(READING_BLOCK_SELECTOR), ...leafContainers])]
    .sort((a, b) =>
      a === b ? 0 : a.compareDocumentPosition(b) & followingFlag ? -1 : 1,
    )
    .filter((node) => !isReaderOwnNode(node))
    .filter(
      (node) =>
        !node.closest(
          'form, [contenteditable="true"],button,nav,[role="navigation"],script,style,[aria-hidden="true"]',
        ),
    )
    .filter((node) => !IGNORED_TAGS.has(node.tagName))
    .filter(
      (node) =>
        !node.matches('td,th,dt,dd') ||
        !node.querySelector('h1,h2,h3,h4,p,li,blockquote,pre'),
    );
}

export function extractBlocks(scopeRoots: Element[] = getReadingRoots()): ExtractedBlock[] {
  const nodes = readingBlockNodes(scopeRoots);
  const blocks: ExtractedBlock[] = [];
  nodes.forEach((node) => {
    const text = sourceBlockText(node);
    if (!text) return;
    const id = stableNodeId(node, 'block', blockIds, () => nextBlockId++);
    (node as HTMLElement).dataset.deepResearchBlock = id;
    blocks.push({
      id,
      text,
      tag: node.tagName.toLowerCase(),
      kind: node.matches('pre,code') ? 'code' : 'text',
    });
  });
  return blocks;
}

export function readImageDataUrl(image: HTMLImageElement): string | null {
  if (!image.complete || !image.naturalWidth || !image.naturalHeight) return null;
  try {
    const canvas = document.createElement('canvas');
    canvas.width = Math.min(image.naturalWidth, 2400);
    canvas.height = Math.round(image.naturalHeight * (canvas.width / image.naturalWidth));
    const context = canvas.getContext('2d');
    if (!context) return null;
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', 0.88);
  } catch {
    return null;
  }
}

export function hasExplicitStaticFrame(node: Element | null): boolean {
  return (
    node?.getAttribute?.('data-deep-research-static-frame') === 'true' ||
    (node as HTMLElement | null)?.dataset?.deepResearchStaticFrame === 'true'
  );
}

export function isLikelyAnimatedImage(node: HTMLImageElement | null): boolean {
  if (!node || hasExplicitStaticFrame(node)) return false;
  const source = node.currentSrc || node.src || '';
  return (
    /^data:image\/(?:gif|apng)(?:;|,)/iu.test(source) ||
    /\.(?:gif|apng)(?:[?#]|$)/iu.test(source)
  );
}

export function readSvgDataUrl(svg: Element): string | null {
  try {
    if (typeof XMLSerializer === 'undefined') return null;
    const markup = new XMLSerializer().serializeToString(svg);
    if (!markup || markup.length > 600_000) return null;
    return `data:image/svg+xml;base64,${btoa(unescape(encodeURIComponent(markup)))}`;
  } catch {
    return null;
  }
}

export function rasterizeSvgDataUrl(
  dataUrl: string | null,
  width?: number,
  height?: number,
): Promise<string | null> {
  if (!dataUrl || !/^data:image\/svg(?:\+xml)?(?:;|,)/iu.test(dataUrl)) {
    return Promise.resolve(dataUrl);
  }
  if (typeof Image === 'undefined') return Promise.resolve(dataUrl);
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => {
      try {
        const sourceWidth = Math.max(
          1,
          Math.round(Number(width) || image.naturalWidth || image.width || 1),
        );
        const sourceHeight = Math.max(
          1,
          Math.round(Number(height) || image.naturalHeight || image.height || 1),
        );
        const scale = Math.min(1, 2400 / Math.max(sourceWidth, sourceHeight));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(sourceWidth * scale));
        canvas.height = Math.max(1, Math.round(sourceHeight * scale));
        const context = canvas.getContext('2d');
        if (!context) return resolve(dataUrl);
        context.drawImage(image, 0, 0, canvas.width, canvas.height);
        resolve(canvas.toDataURL('image/png'));
      } catch {
        resolve(dataUrl);
      }
    };
    image.onerror = () => resolve(dataUrl);
    image.src = dataUrl;
  });
}

export function extractImages(scopeRoots: Element[] = getReadingRoots()): {
  items: ExtractedImage[];
  candidates: number;
  truncated: boolean;
} {
  const imageNodes = [
    ...scopeRoots.flatMap((scopeRoot) => Array.from(scopeRoot.querySelectorAll('img'))),
    ...scopeRoots
      .flatMap((scopeRoot) => Array.from(scopeRoot.querySelectorAll('svg')))
      .filter((node) => {
        const rect = node.getBoundingClientRect?.() || { width: 0, height: 0 };
        const viewBoxWidth = (node as SVGSVGElement).viewBox?.baseVal?.width || rect.width;
        return rect.width >= 80 && rect.height >= 40 && viewBoxWidth >= 80;
      }),
  ].filter(
    (node) =>
      !node.closest('nav,header,footer,aside,[role="navigation"],[role="contentinfo"],.article-footer'),
  );
  const candidates = imageNodes.length;
  const images = imageNodes
    .slice(0, 40)
    .filter((node) => !node.closest('[data-deep-research-image-wrap],[data-deep-research-translation]'))
    .filter((node) => !node.closest('form, [contenteditable="true"]'))
    .filter((node) => node.getAttribute('aria-hidden') !== 'true')
    .slice(0, 40)
    .map((node): ExtractedImage => {
      const id = stableNodeId(node, 'image', imageIds, () => nextImageId++);
      const isSvg = node.tagName.toLowerCase() === 'svg';
      const imgNode = node as HTMLImageElement;
      const animated = !isSvg && isLikelyAnimatedImage(imgNode);
      const svgText = isSvg
        ? Array.from(node.querySelectorAll('text, title, desc'))
            .map((item) => clean(item.textContent || ''))
            .filter(Boolean)
            .join('\n')
            .slice(0, 12_000)
        : '';
      const dataUrl = isSvg ? readSvgDataUrl(node) : animated ? null : readImageDataUrl(imgNode);
      const rect = node.getBoundingClientRect?.() || { width: 0, height: 0 };
      const width = isSvg
        ? Number((node as SVGSVGElement).viewBox?.baseVal?.width) || Math.round(rect.width)
        : imgNode.naturalWidth || imgNode.width || 0;
      const height = isSvg
        ? Number((node as SVGSVGElement).viewBox?.baseVal?.height) || Math.round(rect.height)
        : imgNode.naturalHeight || imgNode.height || 0;
      const modelScale = width && height ? Math.min(1, 2400 / Math.max(width, height)) : 1;
      const modelWidth = Math.max(1, Math.round(width * modelScale)) || 0;
      const modelHeight = Math.max(1, Math.round(height * modelScale)) || 0;
      const loaded =
        isSvg ||
        (imgNode.complete && Number(imgNode.naturalWidth) > 0 && Number(imgNode.naturalHeight) > 0);
      const src = isSvg ? '' : imgNode.currentSrc || imgNode.src || '';
      const sourceAvailable = Boolean(src || dataUrl);
      (node as HTMLElement).dataset.deepResearchImage = id;
      const status: ExtractedImage['status'] = animated
        ? 'animated'
        : !sourceAvailable
          ? 'unreadable'
          : width === 0 || height === 0 || !loaded
            ? 'pending'
            : width > 20 && height > 20
              ? 'ready'
              : 'unsupported';
      return {
        id,
        isSvg,
        svgText,
        src,
        dataUrl: dataUrl && dataUrl.length <= 600_000 ? dataUrl : null,
        alt: clean(imgNode.alt || node.getAttribute('aria-label') || ''),
        width,
        height,
        modelWidth: dataUrl ? modelWidth : width,
        modelHeight: dataUrl ? modelHeight : height,
        status,
        inputWarning: animated
          ? t('动画图片只处理明确标记的静态帧；当前图片未自动覆盖。')
          : sourceAvailable
            ? ''
            : t('图片没有可读取的数据或公开 URL；请允许图片访问后重试。'),
      };
    })
    .filter((image) => image.status !== 'unsupported');
  return { items: images, candidates, truncated: candidates > images.length };
}

export async function extractImagesForModel(scopeRoots: Element[] = getReadingRoots()): Promise<{
  items: ExtractedImage[];
  candidates: number;
  truncated: boolean;
}> {
  const imageData = extractImages(scopeRoots);
  const items = await Promise.all(
    imageData.items.map(async (image) => {
      if (!image.dataUrl?.startsWith('data:image/svg+xml')) return image;
      const dataUrl = await rasterizeSvgDataUrl(image.dataUrl, image.width, image.height);
      const modelScale =
        image.width && image.height ? Math.min(1, 2400 / Math.max(image.width, image.height)) : 1;
      return {
        ...image,
        dataUrl,
        modelWidth: Math.max(1, Math.round(image.width * modelScale)),
        modelHeight: Math.max(1, Math.round(image.height * modelScale)),
      };
    }),
  );
  return { ...imageData, items };
}

export function visibleBlocks(blocks: ExtractedBlock[] = extractBlocks()): ExtractedBlock[] {
  const viewportHeight =
    (typeof window !== 'undefined' ? window.innerHeight : 0) ||
    document.documentElement?.clientHeight ||
    800;
  const nearby = blocks
    .flatMap((block, index) => {
      const node = document.querySelector(`[data-deep-research-block="${cssEscape(block.id)}"]`);
      if (!node || typeof node.getBoundingClientRect !== 'function') return [];
      const rect = node.getBoundingClientRect();
      if (rect.bottom < -viewportHeight || rect.top > viewportHeight * 2) return [];
      const distance =
        rect.bottom <= 0
          ? 1 - rect.bottom
          : rect.top >= viewportHeight
            ? rect.top - viewportHeight + 1
            : 0;
      return [{ block, index, distance }];
    })
    .sort((a, b) => a.distance - b.distance || a.index - b.index)
    .map((item) => item.block);
  return (nearby.length > 0 ? nearby : blocks.slice(0, 8)).slice(0, 24);
}

export function scopeWarningsFor(
  blocks: ExtractedBlock[],
  body: string,
  scope: ReadingScopeState = getReadingScope(),
  doc: Document = document,
): string[] {
  const warnings: string[] = [];
  const readingRoot = doc.querySelector('article, main, [role="main"]');
  if (!readingRoot && blocks.length < 2) {
    warnings.push(
      t('当前页面没有识别到稳定的正文容器；全文范围可能不完整，建议直接选择原文段落操作。'),
    );
  }
  if (!blocks.length && String(body || '').trim()) {
    warnings.push(t('当前页面正文尚未形成可处理的文本块；请等待页面加载或改用选段操作。'));
  }
  if (scope.scope?.partial) {
    warnings.push(
      t(
        '正文可能不完整：页面的大部分文字不在已识别的正文区域内。全文问答、翻译和总结可能缺少内容，可以选择原文段落后操作。',
      ),
    );
  }
  const crossOriginFrames = Array.from(doc.querySelectorAll('iframe')).filter((frame) => {
    try {
      const base = typeof location !== 'undefined' ? location.href : 'https://localhost/';
      const source = new URL(frame.getAttribute('src') || frame.src || '', base);
      const origin = typeof location !== 'undefined' ? location.origin : '';
      return /^https?:$/u.test(source.protocol) && source.origin !== origin;
    } catch {
      return false;
    }
  });
  if (crossOriginFrames.length > 0) {
    warnings.push(
      t(
        '当前页面包含 {0} 个跨域 iframe；扩展只处理当前页面 DOM，iframe 内容需在其页面单独启用。',
        crossOriginFrames.length,
      ),
    );
  }
  return warnings;
}

export function extractPageContext({
  full = false,
  includeImages = true,
  scopeRoots,
  doc = document,
}: {
  full?: boolean;
  includeImages?: boolean;
  scopeRoots?: Element[];
  doc?: Document;
} = {}): PageContextPayload {
  const currentScope = scopeRoots ? { roots: scopeRoots, scope: null } : refreshReadingRoots(doc);
  const activeRoots = currentScope.roots;
  const blocks = extractBlocks(activeRoots);
  const fullBody = blocks.map((block) => block.text).join('\n\n');
  const body = fullBody;
  const translatedBlockIds = blocks
    .filter((block) => {
      const node = doc.querySelector(`[data-deep-research-block="${cssEscape(block.id)}"]`);
      return Boolean(node?.nextElementSibling?.hasAttribute('data-deep-research-translation'));
    })
    .map((block) => block.id);
  const translatedImageIds = Array.from(doc.querySelectorAll('[data-deep-research-image]'))
    .filter((node) => node.closest('[data-deep-research-image-wrap]'))
    .map((node) => node.getAttribute('data-deep-research-image') || '')
    .filter(Boolean);
  let fallback = '';
  if (!body) {
    const clone = doc.createElement('div');
    activeRoots.forEach((scopeRoot) => clone.appendChild(scopeRoot.cloneNode(true)));
    clone
      .querySelectorAll(
        'script,style,noscript,form,[contenteditable="true"],nav,header,footer,aside,[data-deep-research-translation],[data-deep-research-paragraph-control],[data-deep-research-paragraph-highlight],[data-deep-research-toolbar],[data-deep-research-dock],[data-deep-research-status],[data-deep-research-quick-popover]',
      )
      .forEach((node) => node.remove());
    fallback = clean((clone as HTMLElement).innerText || clone.textContent || '');
  }
  const entry = entryContext();
  const displayedLangs = new Set(
    Array.from(doc.querySelectorAll('[data-deep-research-translation]')).map(
      (node) => (node as HTMLElement).dataset?.deepResearchTargetLanguage || '',
    ),
  );
  return {
    url: sourceUrl(),
    title: doc.title || (typeof location !== 'undefined' ? location.hostname : ''),
    language: 'zh-CN',
    body: body || fallback,
    bodyCharCount: fullBody.length || fallback.length,
    bodyTruncated: false,
    blockCount: blocks.length,
    blocks: full ? blocks : blocks.slice(0, 24),
    visibleBlockIds: visibleBlocks(blocks).map((block) => block.id),
    scopeWarnings: scopeWarningsFor(blocks, body || fallback, currentScope, doc),
    scopeMode: currentScope.scope?.mode || 'site',
    scopeCoverage: currentScope.scope?.coverage ?? null,
    scopePartial: Boolean(currentScope.scope?.partial),
    images: (includeImages ? extractImages(activeRoots).items : []).map(
      ({ id, src, dataUrl, alt, width, height, modelWidth, modelHeight, status, inputWarning, isSvg, svgText }) => ({
        id,
        src,
        ...(dataUrl?.startsWith('data:image/svg+xml') ? { dataUrl } : {}),
        alt,
        width,
        height,
        modelWidth,
        modelHeight,
        status,
        inputWarning,
        isSvg,
        svgText,
      }),
    ),
    scrollY: Math.round((typeof window !== 'undefined' ? window.scrollY || window.pageYOffset : 0) || 0),
    scrollHeight: Math.round(doc.documentElement?.scrollHeight || 0),
    translatedBlockIds,
    displayedTranslationLanguage:
      displayedLangs.size === 1 ? ([...displayedLangs][0] ?? null) : null,
    translatedImageIds,
    translationDetected: hasExternalTranslation(doc),
    entrySource: entry.source,
    entrySummaryId: entry.summaryId,
    entryPlatformUrl: entry.platformUrl,
  };
}

function fallbackHexDigest(text: string): string {
  const seeds = [
    0x811c9dc5, 0x9e3779b9, 0x85ebca6b, 0xc2b2ae35,
    0x27d4eb2f, 0x165667b1, 0x94d049bb, 0xbf58476d,
  ];
  const state = seeds.slice();
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    for (let lane = 0; lane < state.length; lane += 1) {
      let h = (state[lane] ?? 0) ^ (code + lane * 31 + i);
      h = Math.imul(h, 0x01000193);
      h ^= h >>> 13;
      state[lane] = h >>> 0;
    }
  }
  return state.map((n) => n.toString(16).padStart(8, '0')).join('');
}

export async function contentHash(text: string): Promise<string | undefined> {
  try {
    if (!globalThis.crypto?.subtle) return fallbackHexDigest(text);
    const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
  } catch {
    return fallbackHexDigest(text);
  }
}

export async function contextWithHash<T extends { body?: string }>(
  context: T,
): Promise<T & { contentHash?: string }> {
  const digest = await contentHash(String(context.body || ''));
  return digest ? { ...context, contentHash: digest } : context;
}

export async function extractFullDocument() {
  const context = extractPageContext({ full: true, includeImages: false });
  const imageData = await extractImagesForModel();
  return contextWithHash({
    ...context,
    blocksTruncated: false as const,
    images: imageData.items,
    imageCandidateCount: imageData.candidates,
    imageTruncated: imageData.truncated,
    full: true as const,
  });
}

function selectionAnchorElement(selection: Selection | null): Element | null {
  const anchorNode = selection?.anchorNode;
  if (!anchorNode) return null;
  const elementNodeType = typeof Node !== 'undefined' ? Node.ELEMENT_NODE : 1;
  return anchorNode.nodeType === elementNodeType
    ? (anchorNode as Element)
    : anchorNode.parentElement || null;
}

export function sectionForSelection(selection: Selection | null): string {
  const anchorElement = selectionAnchorElement(selection);
  const container = anchorElement?.closest?.('article, main, [role="main"]') || getReadingRoot();
  if (!anchorElement || !container) return '';
  const headings = Array.from(container.querySelectorAll('h1,h2,h3,h4'));
  const followingFlag = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
  let current: Element | null = null;
  for (const heading of headings) {
    if (heading === anchorElement || heading.contains(anchorElement)) {
      current = heading;
      break;
    }
    const relation = heading.compareDocumentPosition(anchorElement);
    if (relation & followingFlag) current = heading;
  }
  if (!current) {
    return clean((anchorElement as HTMLElement).innerText || anchorElement.textContent || '').slice(0, 80000);
  }
  const level = Number(current.tagName.slice(1)) || 4;
  const parts: string[] = [];
  const showElement = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_ELEMENT : 1;
  const walker = document.createTreeWalker(container, showElement);
  walker.currentNode = current;
  let node: Node | null = current;
  const elementNodeType = typeof Node !== 'undefined' ? Node.ELEMENT_NODE : 1;
  while (node && parts.join('\n\n').length < 80000) {
    if (node.nodeType === elementNodeType) {
      const el = node as HTMLElement;
      if (!el.closest?.('[data-deep-research-translation]')) {
        const tag = el.tagName?.toLowerCase();
        if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4') {
          const nextLevel = Number(tag.slice(1)) || 4;
          if (el !== current && nextLevel <= level) break;
        }
        if (['h1', 'h2', 'h3', 'h4', 'p', 'li', 'blockquote', 'pre'].includes(tag)) {
          const text = clean(el.innerText || el.textContent || '');
          if (text.length >= 2) parts.push(text);
        }
      }
    }
    node = walker.nextNode();
  }
  return parts.join('\n\n').slice(0, 80000);
}

export function sectionTitleForSelection(selection: Selection | null): string {
  const anchorElement = selectionAnchorElement(selection);
  const container = anchorElement?.closest?.('article, main, [role="main"]') || getReadingRoot();
  if (!anchorElement || !container) return '';
  const headings = Array.from(container.querySelectorAll('h1,h2,h3,h4'));
  const followingFlag = typeof Node !== 'undefined' ? Node.DOCUMENT_POSITION_FOLLOWING : 4;
  let current: Element | null = null;
  for (const heading of headings) {
    if (heading === anchorElement || heading.contains(anchorElement)) {
      current = heading;
      break;
    }
    const relation = heading.compareDocumentPosition(anchorElement);
    if (relation & followingFlag) current = heading;
  }
  return current ? clean((current as HTMLElement).innerText || current.textContent || '').slice(0, 120) : '';
}

export function selectorPathForSelection(selection: Selection | null): string {
  let element = selectionAnchorElement(selection);
  const parts: string[] = [];
  while (element && element !== document.body && parts.length < 8) {
    const tag = element.tagName?.toLowerCase();
    if (!tag) break;
    if (element.id && /^[A-Za-z][\w:-]{0,80}$/u.test(element.id)) {
      parts.unshift(`${tag}#${cssEscape(element.id)}`);
      break;
    }
    const siblings = element.parentElement
      ? Array.from(element.parentElement.children).filter((item) => item.tagName === element!.tagName)
      : [];
    const position = siblings.indexOf(element) + 1;
    parts.unshift(`${tag}${position > 0 ? `:nth-of-type(${position})` : ''}`);
    element = element.parentElement;
  }
  return parts.join(' > ').slice(0, 1000);
}

const READER_OVERLAY_HOST_SELECTOR =
  '[data-deep-research-selection-translation],[data-deep-research-quick-popover],[data-deep-research-toolbar],[data-deep-research-dock],[data-deep-research-status]';

export function isTranslationNode(node: Node | EventTarget | null | undefined): boolean {
  if (!node || typeof node !== 'object') return false;
  const rawNode = node as Node;
  const elementNodeType = typeof Node !== 'undefined' ? Node.ELEMENT_NODE : 1;
  const element = rawNode.nodeType === elementNodeType ? (rawNode as Element) : rawNode.parentElement;
  const host = (rawNode as any).getRootNode?.()?.host as Element | undefined;
  return Boolean(
    element?.closest?.(READER_OVERLAY_HOST_SELECTOR) || host?.matches?.(READER_OVERLAY_HOST_SELECTOR),
  );
}

export async function extractSelectionContext(options: {
  selection?: Selection | null;
  removeSelectionTranslation?: () => void;
} = {}): Promise<SelectionContextPayload | null> {
  const selection = options.selection ?? window.getSelection?.();
  let quote = clean(selection?.toString() || '');
  if (
    !quote ||
    isTranslationNode(selection?.anchorNode) ||
    isTranslationNode(selection?.focusNode)
  ) {
    return null;
  }
  options.removeSelectionTranslation?.();
  const selectedElement = selectionAnchorElement(selection || null);
  if (selectedElement?.closest?.('form, [contenteditable="true"]')) return null;

  const page = extractPageContext();
  const quoteRange = findQuoteRange(page.body, quote);
  const startOffset = quoteRange?.start;
  const endOffset = quoteRange?.end;
  if (quoteRange && startOffset !== undefined && endOffset !== undefined) {
    quote = page.body.slice(startOffset, endOffset);
  }
  const prefix =
    startOffset !== undefined && startOffset > 0
      ? page.body.slice(Math.max(0, startOffset - 120), startOffset)
      : '';
  const suffix = endOffset !== undefined ? page.body.slice(endOffset, endOffset + 120) : '';
  const hash = await contentHash(page.body);
  if (hash) page.contentHash = hash;
  const selectorPath = selectorPathForSelection(selection || null);
  lastSelectionNode = selectedElement?.closest?.(READING_BLOCK_SELECTOR) || null;
  lastSelectionRange = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
  const anchor: ReadingSelectionAnchor = {
    quote,
    prefix,
    suffix,
    ...(startOffset !== undefined && startOffset >= 0 ? { startOffset, endOffset } : {}),
    ...(hash ? { contentHash: hash } : {}),
    ...(selectorPath ? { selectorPath } : {}),
  };
  return {
    ...page,
    section: sectionForSelection(selection || null),
    sectionTitle: sectionTitleForSelection(selection || null),
    scope: 'selection',
    selection: anchor,
  };
}

export function getLastSelectionContext(): SelectionContextPayload | null {
  return lastSelectionContext;
}

export function setLastSelectionContext(ctx: SelectionContextPayload | null): void {
  lastSelectionContext = ctx;
}

export function getLastSelectionRange(): Range | null {
  return lastSelectionRange;
}

export function setLastSelectionRange(range: Range | null): void {
  lastSelectionRange = range;
}

export function getLastSelectionNode(): Element | null {
  return lastSelectionNode;
}

export function setLastSelectionNode(node: Element | null): void {
  lastSelectionNode = node;
}
