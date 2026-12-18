import {
  clean,
  contentHash,
  extractBlocks,
  getReadingRoots,
  normalizedTextWithMap,
  readingBlockNodes,
  refreshReadingRoots,
  sourceBlockText,
} from './extractor.ts';
import { applyReaderDesignTokens, getComputedDisplay, readerToken, t } from './theme.ts';

export interface AnchorPayload {
  quote: string;
  prefix?: string;
  suffix?: string;
  startOffset?: number;
  endOffset?: number;
  contentHash?: string;
  selectorPath?: string;
}

export interface ResolvedAnchor {
  target?: HTMLElement;
  range?: Range;
  error?: string;
  stale?: boolean;
}

export interface FocusResult {
  ok: true;
  anchored: boolean;
  reason?: string;
}

export interface AnnotationItem {
  id: string;
  anchor: AnchorPayload;
}

interface HighlightEntry {
  host: HTMLElement;
  update: () => void;
}

const annotationHighlights = new Map<string, HighlightEntry>();
const pendingAnnotationApplies = new Map<string, number>();
let annotationApplySeq = 0;

const BLOCK_BOUNDARY_SELECTOR =
  'h1,h2,h3,h4,h5,h6,p,li,blockquote,pre,td,th,dt,dd,figcaption,caption,div,section,article,aside,header,footer';

function rangeForQuoteInElements(
  elements: Element[],
  quote: string,
  anchor?: Pick<AnchorPayload, 'prefix' | 'suffix'> | null,
): Range | null {
  const textNodes: Array<{ node: Text; start: number; end: number }> = [];
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  let body = '';
  let prevBlock: Element | null = null;
  for (const element of elements) {
    const walker = document.createTreeWalker(element, showText);
    let node: Node | null;
    while ((node = walker.nextNode())) {
      if (
        node.parentElement?.closest?.(
          '[data-deep-research-translation],[data-deep-research-annotation-highlight]',
        )
      ) {
        continue;
      }
      const value = node.nodeValue || '';
      if (!value) continue;
      const block = node.parentElement?.closest?.(BLOCK_BOUNDARY_SELECTOR) ?? element;
      if (prevBlock && prevBlock !== block && body && !/\s$/u.test(body) && !/^\s/u.test(value)) {
        body += ' ';
      }
      prevBlock = block;
      const startOffset = body.length;
      body += value;
      textNodes.push({ node: node as Text, start: startOffset, end: body.length });
    }
  }
  const occurrences: Array<{ start: number; end: number }> = [];
  let searchFrom = 0;
  while (searchFrom <= body.length - quote.length) {
    const pos = body.indexOf(quote, searchFrom);
    if (pos < 0) break;
    occurrences.push({ start: pos, end: pos + quote.length });
    searchFrom = pos + 1;
  }
  if (occurrences.length === 0) {
    const normalized = normalizedTextWithMap(body);
    const normalizedQuote = clean(quote);
    let normSearch = 0;
    while (normSearch <= normalized.text.length - normalizedQuote.length) {
      const normalizedStart = normalized.text.indexOf(normalizedQuote, normSearch);
      if (normalizedStart < 0) break;
      const normalizedEnd = normalizedStart + normalizedQuote.length - 1;
      const mappedStart = normalized.offsets[normalizedStart];
      const mappedEnd = normalized.offsets[normalizedEnd];
      if (mappedStart !== undefined && mappedEnd !== undefined) {
        occurrences.push({ start: mappedStart, end: mappedEnd + 1 });
      }
      normSearch = normalizedStart + 1;
    }
  }
  if (occurrences.length === 0) return null;
  let chosen = occurrences[0]!;
  if (occurrences.length > 1 && (anchor?.prefix || anchor?.suffix)) {
    const prefix = clean(anchor.prefix || '');
    const suffix = clean(anchor.suffix || '');
    const narrowed = occurrences.filter((occ) => {
      const before = clean(body.slice(Math.max(0, occ.start - 120), occ.start));
      const after = clean(body.slice(occ.end, occ.end + 120));
      return (
        (!prefix || before.includes(prefix.slice(-40))) &&
        (!suffix || after.includes(suffix.slice(0, 40)))
      );
    });
    if (narrowed.length !== 1) return null;
    chosen = narrowed[0]!;
  }
  const { start, end } = chosen;
  if (start < 0 || end <= start) return null;
  const locate = (offset: number, isEnd: boolean) => {
    for (const item of textNodes) {
      if (isEnd ? offset > item.start && offset <= item.end : offset >= item.start && offset < item.end) {
        const length = item.node.nodeValue?.length || 0;
        return { node: item.node, offset: Math.max(0, Math.min(length, offset - item.start)) };
      }
    }
    const last = textNodes.at(-1);
    return last ? { node: last.node, offset: last.node.nodeValue?.length || 0 } : null;
  };
  const startPoint = locate(start, false);
  const endPoint = locate(end, true);
  if (!startPoint || !endPoint) return null;
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  return range;
}

function resolveMultiBlockAnchorRange(
  nodes: Element[],
  quote: string,
  anchor: AnchorPayload | null | undefined,
): ResolvedAnchor {
  const leafNodes = nodes.filter((node) => !nodes.some((other) => other !== node && node.contains(other)));
  const entries: Array<{ node: Element; text: string; start: number; end: number }> = [];
  let flatText = '';
  for (const node of leafNodes) {
    const text = sourceBlockText(node) || clean((node as HTMLElement).innerText || node.textContent || '');
    if (!text) continue;
    if (flatText) flatText += ' ';
    const start = flatText.length;
    flatText += text;
    entries.push({ node, text, start, end: flatText.length });
  }
  if (!flatText) return { error: t('原文已变化，无法准确定位') };

  const matches: Array<{
    start: number;
    end: number;
    startIdx: number;
    endIdx: number;
    prefixSlice: string;
    suffixSlice: string;
  }> = [];
  let searchFrom = 0;
  while (searchFrom <= flatText.length - quote.length) {
    const pos = flatText.indexOf(quote, searchFrom);
    if (pos < 0) break;
    const matchEnd = pos + quote.length;
    const startIdx = entries.findIndex((entry) => pos >= entry.start && pos < entry.end);
    const endIdx = entries.findIndex((entry) => matchEnd > entry.start && matchEnd <= entry.end);
    if (startIdx >= 0 && endIdx >= startIdx) {
      matches.push({
        start: pos,
        end: matchEnd,
        startIdx,
        endIdx,
        prefixSlice: flatText.slice(Math.max(0, pos - 120), pos),
        suffixSlice: flatText.slice(matchEnd, matchEnd + 120),
      });
    }
    searchFrom = pos + 1;
  }

  let narrowed = matches;
  if (narrowed.length > 1 && anchor?.selectorPath) {
    try {
      const selected = document.querySelector(anchor.selectorPath);
      if (selected) {
        const bySelector = narrowed.filter((m) =>
          entries.slice(m.startIdx, m.endIdx + 1).some((entry) => entry.node === selected),
        );
        if (bySelector.length > 0) narrowed = bySelector;
      }
    } catch {
      // A selector captured on a previous page version is only a hint.
    }
  }
  if (narrowed.length > 1 && (anchor?.prefix || anchor?.suffix)) {
    const prefix = clean(anchor.prefix || '');
    const suffix = clean(anchor.suffix || '');
    const byContext = narrowed.filter(
      (m) =>
        (!prefix || m.prefixSlice.includes(prefix.slice(-40))) &&
        (!suffix || m.suffixSlice.includes(suffix.slice(0, 40))),
    );
    if (byContext.length > 0) narrowed = byContext;
  }

  if (narrowed.length !== 1) {
    return {
      error:
        narrowed.length === 0
          ? t('原文已变化，无法准确定位')
          : t('原文存在多个可能位置，无法安全定位'),
    };
  }

  const chosen = narrowed[0];
  if (!chosen) return { error: t('原文已变化，无法准确定位') };
  const spanNodes = entries.slice(chosen.startIdx, chosen.endIdx + 1).map((entry) => entry.node);
  const range = rangeForQuoteInElements(spanNodes, quote, anchor);
  if (!range) return { error: t('原文存在多个可能位置，无法安全定位') };
  return { target: spanNodes[0] as HTMLElement, range };
}

export async function resolveAnchorRange(
  anchor: AnchorPayload | null | undefined,
  root?: Element | Element[] | null,
  currentHash?: string,
): Promise<ResolvedAnchor> {
  if (!root) {
    refreshReadingRoots();
  }
  const scopeRoots = root ? (Array.isArray(root) ? root : [root]) : getReadingRoots();
  const quote = clean(anchor?.quote || '');
  if (!quote) return { error: t('原文摘录为空，无法定位') };

  const blocks = extractBlocks(scopeRoots);
  const currentBody = blocks.map((block) => block.text).join('\n\n');

  if (anchor?.contentHash) {
    const resolvedHash = currentHash ?? (await contentHash(currentBody));
    if (!resolvedHash || resolvedHash !== anchor.contentHash) {
      return { error: t('原文已变化，无法准确定位'), stale: true };
    }
  }

  if (
    typeof anchor?.startOffset === 'number' &&
    typeof anchor?.endOffset === 'number' &&
    Number.isInteger(anchor.startOffset) &&
    Number.isInteger(anchor.endOffset) &&
    anchor.startOffset >= 0 &&
    anchor.endOffset > anchor.startOffset &&
    currentBody
  ) {
    const slice = clean(currentBody.slice(anchor.startOffset, anchor.endOffset));
    if (slice !== quote) {
      return { error: t('原文已变化，无法准确定位'), stale: true };
    }
  }

  const nodes = readingBlockNodes(scopeRoots);
  let candidates = nodes.filter((node) => {
    const text = sourceBlockText(node) || clean((node as HTMLElement).innerText || node.textContent || '');
    return text.includes(quote);
  });

  if (candidates.length === 0) {
    return resolveMultiBlockAnchorRange(nodes, quote, anchor);
  }

  if (anchor?.selectorPath) {
    try {
      const selected = document.querySelector(anchor.selectorPath);
      if (selected && candidates.includes(selected)) candidates = [selected];
    } catch {
      // A selector captured on a previous page version is only a hint.
    }
  }
  if (candidates.length > 1 && (anchor?.prefix || anchor?.suffix)) {
    const prefix = clean(anchor.prefix || '');
    const suffix = clean(anchor.suffix || '');
    const narrowed = candidates.filter((node) => {
      const text = sourceBlockText(node) || clean((node as HTMLElement).innerText || node.textContent || '');
      return (!prefix || text.includes(prefix.slice(-40))) && (!suffix || text.includes(suffix.slice(0, 40)));
    });
    if (narrowed.length > 0) candidates = narrowed;
  }
  if (candidates.length !== 1) {
    return {
      error:
        candidates.length === 0
          ? t('原文已变化，无法准确定位')
          : t('原文存在多个可能位置，无法安全定位'),
    };
  }
  const target = candidates[0] as HTMLElement;
  const range = rangeForQuoteInElements([target], quote, anchor);
  if (!range) return { error: t('原文存在多个可能位置，无法安全定位') };
  return { target, range };
}

export async function focusAnchor(
  anchor: AnchorPayload,
  options: {
    silent?: boolean;
    root?: Element | Element[] | null;
    currentHash?: string;
    send?: (payload: Record<string, unknown>) => void;
    toggleOriginal?: (id: string | null) => boolean;
  } = {},
): Promise<FocusResult> {
  const resolved = await resolveAnchorRange(anchor, options.root, options.currentHash);
  if (resolved.error || !resolved.target) {
    const reason = resolved.error || t('原文已变化，无法准确定位');
    if (!options.silent) {
      options.send?.({ type: 'deep-research:anchor-unresolved', reason });
    }
    return { ok: true, anchored: false, reason };
  }

  const target = resolved.target;
  const translated = target.nextElementSibling;
  if (
    getComputedDisplay(target) === 'none' &&
    translated?.hasAttribute('data-deep-research-translation')
  ) {
    options.toggleOriginal?.(translated.getAttribute('data-deep-research-translation-for'));
  }

  target.scrollIntoView?.({ behavior: 'smooth', block: 'center' });
  const previousOutline = target.style.outline;
  const previousOffset = target.style.outlineOffset;
  target.style.outline = `2px solid ${readerToken('color-primary')}`;
  target.style.outlineOffset = '3px';
  setTimeout(() => {
    target.style.outline = previousOutline;
    target.style.outlineOffset = previousOffset;
  }, 1800);

  if (!options.silent) {
    options.send?.({ type: 'deep-research:anchor-resolved' });
  }
  return { ok: true, anchored: true };
}

export async function locateEvidenceInPage(
  payload: { type?: string; anchor?: AnchorPayload; silent?: boolean } | AnchorPayload,
  options: {
    root?: Element | Element[] | null;
    currentHash?: string;
    send?: (payload: Record<string, unknown>) => void;
    toggleOriginal?: (id: string | null) => boolean;
  } = {},
): Promise<FocusResult> {
  const anchor =
    payload && 'anchor' in payload && payload.anchor
      ? payload.anchor
      : (payload as AnchorPayload);
  if (!anchor?.quote) {
    const reason = t('原文摘录为空，无法定位');
    return { ok: true, anchored: false, reason };
  }
  const silent = payload && 'silent' in payload ? Boolean(payload.silent) : false;
  return focusAnchor(anchor, { ...options, silent });
}

export function removeAnnotationHighlight(id: string): void {
  const existing = annotationHighlights.get(id);
  if (!existing) return;
  if (typeof window !== 'undefined') {
    window.removeEventListener('scroll', existing.update, true);
    window.removeEventListener('resize', existing.update, true);
  }
  existing.host.remove();
  annotationHighlights.delete(id);
}

export function clearAnnotations(): void {
  pendingAnnotationApplies.clear();
  Array.from(annotationHighlights.keys()).forEach(removeAnnotationHighlight);
}

export async function applyAnnotationHighlight(
  annotation: AnnotationItem,
  options: {
    root?: Element | Element[] | null;
    currentHash?: string;
    send?: (payload: Record<string, unknown>) => void;
  } = {},
): Promise<boolean> {
  if (!annotation?.id || !annotation.anchor?.quote) return false;
  removeAnnotationHighlight(annotation.id);
  const token = ++annotationApplySeq;
  pendingAnnotationApplies.set(annotation.id, token);
  const resolved = await resolveAnchorRange(annotation.anchor, options.root, options.currentHash);
  if (pendingAnnotationApplies.get(annotation.id) !== token) return false;
  pendingAnnotationApplies.delete(annotation.id);
  removeAnnotationHighlight(annotation.id);
  if (resolved.error || !resolved.range) {
    options.send?.({
      type: 'deep-research:annotation-unresolved',
      id: annotation.id,
      reason: resolved.error || t('原文已变化，无法准确定位'),
    });
    return false;
  }
  const host = document.createElement('span');
  host.dataset.deepResearchAnnotationHighlight = annotation.id;
  host.style.cssText = 'position:fixed;inset:0;z-index:2147483645;pointer-events:none;';
  applyReaderDesignTokens(host);
  const range = resolved.range;
  const update = () => {
    host.textContent = '';
    const rects = typeof range.getClientRects === 'function' ? Array.from(range.getClientRects()) : [];
    rects.forEach((rect) => {
      if (!rect.width || !rect.height) return;
      const mark = document.createElement('span');
      mark.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${rect.height}px;background:var(--reader-color-highlight);border-bottom:2px solid var(--reader-color-highlight-border);border-radius:2px;`;
      host.appendChild(mark);
    });
  };
  document.documentElement.appendChild(host);
  annotationHighlights.set(annotation.id, { host, update });
  if (typeof window !== 'undefined') {
    window.addEventListener('scroll', update, true);
    window.addEventListener('resize', update, true);
  }
  update();
  options.send?.({ type: 'deep-research:annotation-resolved', id: annotation.id });
  return true;
}

export function highlightAnnotations(
  annotations: AnnotationItem[],
  options: {
    root?: Element | Element[] | null;
    currentHash?: string;
    send?: (payload: Record<string, unknown>) => void;
  } = {},
): void {
  clearAnnotations();
  annotations.forEach((annotation) => {
    void applyAnnotationHighlight(annotation, options);
  });
}
