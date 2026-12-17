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

function rangeForQuoteInElement(element: Element, quote: string): Range | null {
  const textNodes: Array<{ node: Text; start: number }> = [];
  const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
  const walker = document.createTreeWalker(element, showText);
  let body = '';
  let node: Node | null;
  while ((node = walker.nextNode())) {
    if (
      node.parentElement?.closest?.(
        '[data-deep-research-translation],[data-deep-research-annotation-highlight]',
      )
    ) {
      continue;
    }
    textNodes.push({ node: node as Text, start: body.length });
    body += node.nodeValue || '';
  }
  let start = body.indexOf(quote);
  let end = start >= 0 ? start + quote.length : -1;
  if (start < 0) {
    const normalized = normalizedTextWithMap(body);
    const normalizedQuote = clean(quote);
    const normalizedStart = normalized.text.indexOf(normalizedQuote);
    if (normalizedStart < 0) return null;
    const normalizedEnd = normalizedStart + normalizedQuote.length - 1;
    const mappedStart = normalized.offsets[normalizedStart];
    const mappedEnd = normalized.offsets[normalizedEnd];
    if (mappedStart === undefined || mappedEnd === undefined) return null;
    start = mappedStart;
    end = mappedEnd + 1;
  }
  if (start < 0 || end <= start) return null;
  const locate = (offset: number) => {
    for (const item of textNodes) {
      const length = item.node.nodeValue?.length || 0;
      const itemEnd = item.start + length;
      if (offset <= itemEnd) {
        return { node: item.node, offset: Math.max(0, Math.min(length, offset - item.start)) };
      }
    }
    const last = textNodes.at(-1);
    return last ? { node: last.node, offset: last.node.nodeValue?.length || 0 } : null;
  };
  const startPoint = locate(start);
  const endPoint = locate(end);
  if (!startPoint || !endPoint) return null;
  const range = document.createRange();
  range.setStart(startPoint.node, startPoint.offset);
  range.setEnd(endPoint.node, endPoint.offset);
  return range;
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
  const range = rangeForQuoteInElement(target, quote);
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
