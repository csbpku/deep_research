import {
  applyAnnotationHighlight,
  clearAnnotations,
  focusAnchor,
  highlightAnnotations,
  locateEvidenceInPage,
} from './annotations.ts';
import {
  contextWithHash,
  extractFullDocument,
  extractPageContext,
  extractSelectionContext,
  getLastSelectionContext,
  getReadingRoot,
  getReadingRoots,
  getReadingScope,
  isTranslationNode,
  pendingAnchor,
  refreshReadingRoots,
  setLastSelectionContext,
  setLastSelectionNode,
  setLastSelectionRange,
  sourceUrl,
} from './extractor.ts';
import { createOverlayUI, type QuickActionResponse } from './overlay-ui.ts';
import { cssEscape, initThemeAndStorageListeners, sendToBackground, t } from './theme.ts';
import {
  applyImageTranslation,
  applyTextTranslations,
  closeImageZoom,
  getContextParagraphId,
  getFocusedTranslationId,
  initParagraphHandlers,
  removeSelectionTranslation,
  removeTranslationsByIds,
  restoreTranslations,
  selectReadingImage,
  setParagraphMenuLocked,
  setReaderTranslationLayoutPreference,
  syncParagraphControl,
  toggleOriginalParagraph,
} from './translator-dom.ts';

declare global {
  interface Window {
    __deepResearchReaderLoaded?: boolean;
    __deepResearchReaderRefresh?: () => void;
    __deepResearchReaderCleanup?: () => void;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.matches('input, textarea, select, [contenteditable="true"]') ||
      Boolean(target.closest('input, textarea, select, [contenteditable="true"]')))
  );
}

const READER_MUTATION_IGNORE_SELECTOR =
  '[data-deep-research-translation],[data-deep-research-selection-translation],[data-deep-research-paragraph-control],[data-deep-research-paragraph-highlight],[data-deep-research-toolbar],[data-deep-research-dock],[data-deep-research-status],[data-deep-research-quick-popover],[data-deep-research-image-control],[data-deep-research-image-zoom],[data-deep-research-annotation-highlight]';

function changeAffectsReadingScope(target: Element | null, record: MutationRecord): boolean {
  const roots = getReadingRoots();
  if (
    target &&
    roots.some(
      (scopeRoot) => !scopeRoot.isConnected || scopeRoot.contains(target) || target.contains(scopeRoot),
    )
  ) {
    return true;
  }
  if (!getReadingScope().scope) return false;
  const scopeApi = (globalThis as { __deepResearchReadingScope?: any }).__deepResearchReadingScope;
  const candidateSelector = scopeApi?.CANDIDATE_SELECTOR;
  if (!candidateSelector) return false;
  if (target?.closest(candidateSelector)) return true;
  return (
    record.type === 'childList' &&
    Array.from(record.addedNodes).some((node) => {
      if (!(node instanceof Element)) return false;
      const candidates = [
        ...(node.matches(candidateSelector) ? [node] : []),
        ...Array.from(node.querySelectorAll(candidateSelector)),
      ];
      return candidates.some((candidate) => !candidate.closest(scopeApi.EXCLUDED_SELECTOR));
    })
  );
}

async function sendPageContext(): Promise<void> {
  const snapshot = extractPageContext({ full: true });
  const byId = new Map(snapshot.blocks.map((block) => [block.id, block]));
  const blocks = snapshot.visibleBlockIds
    .map((id) => byId.get(id))
    .filter((block): block is NonNullable<typeof block> => Boolean(block));
  const context = await contextWithHash({ ...snapshot, blocks: snapshot.blocks.slice(0, 24) });
  sendToBackground({ type: 'deep-research:page-context', context, blocks });
}

async function sendFullDocument(): Promise<void> {
  sendToBackground({
    type: 'deep-research:full-document',
    context: await extractFullDocument(),
  });
}

export function initContentScript(): void {
  document
    .querySelectorAll(
      '[data-deep-research-paragraph-control],[data-deep-research-paragraph-highlight],[data-deep-research-toolbar],[data-deep-research-dock],[data-deep-research-status],[data-deep-research-quick-popover]',
    )
    .forEach((node) => node.remove());

  refreshReadingRoots();
  window.__deepResearchReaderRefresh = () => {
    refreshReadingRoots();
  };

  let refreshTimer = 0;
  let viewportTimer = 0;

  const chromeApi = (globalThis as { chrome?: any }).chrome;

  const overlay = createOverlayUI({
    onPageAction: (action) => {
      chromeApi?.runtime
        ?.sendMessage?.({ type: 'deep-research:page-action', action })
        ?.catch?.(() => {});
    },
    onSelectionAction: (action, context) => {
      if (action === 'save' && context.selection?.quote) {
        void applyAnnotationHighlight(
          { id: `quick-${Date.now()}`, anchor: context.selection },
          { send: sendToBackground },
        );
      }
      sendToBackground({ type: 'deep-research:selection', context });
      sendToBackground({ type: 'deep-research:selection-action', action, context });
    },
    onQuickAction: async (action, context): Promise<QuickActionResponse> => {
      if (!chromeApi?.runtime?.sendMessage) {
        return { ok: false, error: t('当前选段无法完成快速操作') };
      }
      return chromeApi.runtime.sendMessage({
        type: 'deep-research:quick-selection-action',
        action,
        context,
      });
    },
    onHighlightSave: async (context, result) => {
      try {
        if (!chromeApi?.runtime?.sendMessage) {
          overlay.setReaderStatus(t('保存失败，请重试。'), 'error');
          return false;
        }
        const response = await chromeApi.runtime.sendMessage({
          type: 'deep-research:quick-saved',
          context,
          quickResult: result,
        });
        if (!response || response.ok === false) {
          overlay.setReaderStatus(response?.error || t('保存失败，请重试。'), 'error');
          return false;
        }
        if (context.selection?.quote) {
          void applyAnnotationHighlight(
            { id: response.saved?.id || `quick-${Date.now()}`, anchor: context.selection },
            { send: sendToBackground },
          );
        }
        overlay.setReaderStatus(t('已高亮并保存到知识库'), 'ready');
        return true;
      } catch (error) {
        overlay.setReaderStatus(
          error instanceof Error ? error.message : t('保存失败，请重试。'),
          'error',
        );
        return false;
      }
    },
    onPromote: (context, result) => {
      sendToBackground({ type: 'deep-research:selection', context });
      sendToBackground({
        type: 'deep-research:selection-action',
        action: 'ask',
        context,
        quickResult: result,
      });
    },
  });

  const cleanupTheme = initThemeAndStorageListeners({
    onLocaleChange: () => syncParagraphControl(getFocusedTranslationId()),
    onLayoutChange: (layout) => setReaderTranslationLayoutPreference(layout),
    onDockCollapseChange: (collapsed) => overlay.applyDockCollapsed(collapsed),
  });

  const cleanupParagraphs = initParagraphHandlers({
    send: sendToBackground,
    isTypingTarget,
  });

  const onKeyDown = (event: KeyboardEvent) => {
    setParagraphMenuLocked(false);
    if (event.key === 'Escape') {
      removeSelectionTranslation();
      if (document.querySelector('[data-deep-research-image-zoom]')) closeImageZoom();
      overlay.closeQuickPopover();
      overlay.removeSelectionToolbar();
      return;
    }
    if (
      isTypingTarget(event.target) ||
      !event.altKey ||
      !event.shiftKey ||
      event.ctrlKey ||
      event.metaKey
    ) {
      return;
    }
    const shortcuts: Record<string, string> = {
      t: 'translate',
      e: 'explain',
      q: 'ask',
      s: 'summary',
      k: 'save',
      m: 'annotate',
    };
    const letter = /^Key[A-Z]$/u.test(event.code || '')
      ? event.code.slice(3).toLowerCase()
      : event.key.toLowerCase();
    if (letter === 'o' && toggleOriginalParagraph(getFocusedTranslationId())) {
      event.preventDefault();
      return;
    }
    const action = shortcuts[letter];
    if (!action) return;
    const cached = getLastSelectionContext();
    if (!cached) {
      if (!window.getSelection?.()?.toString().trim()) return;
      event.preventDefault();
      void extractSelectionContext({ removeSelectionTranslation }).then((context) => {
        if (!context) return;
        setLastSelectionContext(context);
        sendToBackground({ type: 'deep-research:selection', context });
        sendToBackground({ type: 'deep-research:selection-action', action, surface: 'page', context });
        overlay.removeSelectionToolbar();
      });
      return;
    }
    event.preventDefault();
    sendToBackground({ type: 'deep-research:selection', context: cached });
    sendToBackground({ type: 'deep-research:selection-action', action, surface: 'page', context: cached });
    overlay.removeSelectionToolbar();
  };

  const onMouseUp = (event: MouseEvent) => {
    if (event.composedPath?.().some((node) => isTranslationNode(node))) return;
    window.setTimeout(async () => {
      const context = await extractSelectionContext({ removeSelectionTranslation });
      if (context) {
        setLastSelectionContext(context);
        sendToBackground({ type: 'deep-research:selection', context });
        overlay.showSelectionToolbar(context);
      }
    }, 0);
  };

  const onSelectionChange = () => {
    const selection = window.getSelection?.();
    if (isTranslationNode(selection?.anchorNode) || isTranslationNode(selection?.focusNode)) return;
    if (!selection?.toString().trim()) {
      setLastSelectionContext(null);
      setLastSelectionRange(null);
      if (!overlay.isToolbarHovered()) overlay.removeSelectionToolbar();
    }
  };

  const onScroll = () => {
    if (viewportTimer) return;
    viewportTimer = window.setTimeout(() => {
      viewportTimer = 0;
      sendToBackground({
        type: 'deep-research:reading-progress',
        progress: {
          url: sourceUrl(),
          scrollY: Math.round(window.scrollY || 0),
          scrollHeight: Math.round(document.documentElement.scrollHeight || 0),
        },
      });
    }, 1000);
  };

  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('mouseup', onMouseUp, true);
  document.addEventListener('selectionchange', onSelectionChange, true);
  window.addEventListener('scroll', onScroll, { passive: true });

  const observer = new MutationObserver((records) => {
    const pageChanged = records.some((record) => {
      const target =
        record.target instanceof Element ? record.target : record.target.parentElement;
      if (target && !changeAffectsReadingScope(target, record)) return false;
      if (target?.closest(READER_MUTATION_IGNORE_SELECTOR)) return false;
      if (
        record.type === 'childList' &&
        record.removedNodes.length > 0 &&
        Array.from(record.removedNodes).every(
          (node) => node instanceof Element && node.matches(READER_MUTATION_IGNORE_SELECTOR),
        )
      ) {
        return false;
      }
      return (
        (record.type === 'childList' &&
          (Array.from(record.addedNodes).some(
            (node) => !(node instanceof Element && node.closest(READER_MUTATION_IGNORE_SELECTOR)),
          ) ||
            record.removedNodes.length > 0)) ||
        record.type === 'characterData'
      );
    });
    if (!pageChanged) return;
    if (refreshTimer) return;
    refreshTimer = window.setTimeout(() => {
      refreshTimer = 0;
      window.__deepResearchReaderRefresh?.();
      clearAnnotations();
      removeSelectionTranslation();
      setLastSelectionContext(null);
      setLastSelectionNode(null);
      void sendPageContext();
    }, 400);
  });
  observer.observe(document.documentElement, {
    subtree: true,
    childList: true,
    characterData: true,
  });

  const onNavChange = () => {
    setLastSelectionContext(null);
    setLastSelectionNode(null);
    window.__deepResearchReaderRefresh?.();
    void sendPageContext();
  };
  for (const eventName of ['popstate', 'hashchange']) {
    window.addEventListener(eventName, onNavChange);
  }
  const origPushState = history.pushState;
  const origReplaceState = history.replaceState;
  history.pushState = function (...args: Parameters<History['pushState']>) {
    const result = origPushState.apply(this, args);
    window.setTimeout(onNavChange, 0);
    return result;
  };
  history.replaceState = function (...args: Parameters<History['replaceState']>) {
    const result = origReplaceState.apply(this, args);
    window.setTimeout(onNavChange, 0);
    return result;
  };

  const onRuntimeMessage = (
    message: any,
    _sender: unknown,
    sendResponse: (response?: any) => void,
  ) => {
    if (message?.type === 'deep-research:clear-native-selection') {
      window.getSelection?.()?.removeAllRanges();
      setLastSelectionContext(null);
      setLastSelectionRange(null);
      overlay.removeSelectionToolbar();
      return;
    }
    if (message?.type === 'deep-research:reader-status') {
      const tone =
        message.state === 'ready' || message.state === 'error' || message.state === 'partial'
          ? message.state
          : 'loading';
      overlay.setReaderStatus(
        String(message.label || t('正在读取正文')),
        tone,
        String(message.detail || ''),
      );
      return;
    }
    if (message?.type === 'deep-research:focus-page') {
      getReadingRoot().scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (message?.type === 'deep-research:toggle-paragraph') {
      setParagraphMenuLocked(false);
      toggleOriginalParagraph(getContextParagraphId());
      return;
    }
    if (message?.type === 'deep-research:context-action') {
      void (async () => {
        const context = await extractSelectionContext({ removeSelectionTranslation });
        if (context) {
          setLastSelectionContext(context);
          sendToBackground({ type: 'deep-research:selection', context });
          sendToBackground({
            type: 'deep-research:selection-action',
            action: message.action,
            context,
          });
        } else {
          sendToBackground({ type: 'deep-research:page-action', action: message.action });
        }
      })();
      return;
    }
    if (message?.type === 'deep-research:request-page') {
      void sendPageContext();
      return;
    }
    if (message?.type === 'deep-research:mark-static-frame' && message.imageId) {
      const image = document.querySelector(
        `[data-deep-research-image="${cssEscape(String(message.imageId))}"]`,
      );
      if (image) {
        image.setAttribute('data-deep-research-static-frame', 'true');
        void sendPageContext();
      }
      return;
    }
    if (message?.type === 'deep-research:select-image' && typeof message.src === 'string') {
      const image = getReadingRoots()
        .flatMap((scopeRoot) => Array.from(scopeRoot.querySelectorAll('img')))
        .find((node) => (node.currentSrc || node.src) === message.src);
      if (image && !image.closest('form,[contenteditable="true"]')) {
        void selectReadingImage(image, sendToBackground);
      }
      return;
    }
    if (message?.type === 'deep-research:request-full-document') {
      void sendFullDocument();
      return;
    }
    if (
      (message?.type === 'deep-research:focus-anchor' ||
        message?.type === 'deep-research:locate-evidence') &&
      message.anchor?.quote
    ) {
      void locateEvidenceInPage(message, {
        send: sendToBackground,
        toggleOriginal: toggleOriginalParagraph,
      }).then((result) => {
        sendResponse?.(result);
      });
      return true;
    }
    if (message?.type === 'deep-research:apply-annotation' && message.annotation) {
      void applyAnnotationHighlight(message.annotation, { send: sendToBackground });
      return;
    }
    if (
      message?.type === 'deep-research:apply-annotations' &&
      Array.isArray(message.annotations)
    ) {
      highlightAnnotations(message.annotations, { send: sendToBackground });
      return;
    }
    if (message?.type === 'deep-research:clear-annotations') {
      clearAnnotations();
      return;
    }
    if (message?.type === 'deep-research:restore-progress') {
      const scrollY = Number(message.scrollY);
      if (Number.isFinite(scrollY) && scrollY > 0) {
        window.scrollTo({ top: Math.max(0, scrollY), behavior: 'auto' });
      }
      if (message.anchor?.quote) {
        window.setTimeout(
          () =>
            void focusAnchor(message.anchor, {
              silent: true,
              send: sendToBackground,
              toggleOriginal: toggleOriginalParagraph,
            }),
          180,
        );
      }
      return;
    }
    if (message?.type === 'deep-research:remove-translations' && Array.isArray(message.ids)) {
      if (message.documentUrl && message.documentUrl !== sourceUrl()) return;
      removeTranslationsByIds(message.ids);
      sendResponse?.({ ok: true });
      return;
    }
    if (message?.type === 'deep-research:apply-translations') {
      const translations = Array.isArray(message.translations) ? message.translations : [];
      if (message.documentUrl && message.documentUrl !== sourceUrl()) {
        sendResponse?.({ ok: false, appliedIds: [] });
        return;
      }
      const schedule =
        typeof requestAnimationFrame === 'function' && !document.hidden
          ? requestAnimationFrame
          : (cb: () => void) => setTimeout(cb, 0);
      schedule(() => {
        const result = applyTextTranslations(translations);
        sendResponse?.(result);
        sendToBackground({ type: 'deep-research:translations-applied', ...result });
      });
      return true;
    }
    if (message?.type === 'deep-research:apply-image-translations') {
      const translations = Array.isArray(message.translations) ? message.translations : [];
      let appliedCount = 0;
      const appliedIds: string[] = [];
      translations.forEach((translation: any) => {
        if (
          applyImageTranslation(
            translation.id,
            translation.regions,
            translation.confidence,
            translation.fallbackText,
            translation.fallbackRegions,
            { send: sendToBackground },
          )
        ) {
          appliedCount += 1;
          appliedIds.push(translation.id);
        }
      });
      sendToBackground({
        type: 'deep-research:image-translations-applied',
        count: appliedCount,
        appliedIds,
      });
      return;
    }
    if (message?.type === 'deep-research:restore-translations') {
      restoreTranslations({
        silent: message.silent === true,
        onRestored: () => sendToBackground({ type: 'deep-research:translations-restored' }),
      });
      return;
    }
  };
  chromeApi?.runtime?.onMessage?.addListener?.(onRuntimeMessage);

  const initialAnchor = pendingAnchor();
  if (initialAnchor && typeof initialAnchor.quote === 'string') {
    let attempts = 0;
    const retryInitialAnchor = () => {
      attempts += 1;
      void focusAnchor(initialAnchor as { quote: string }, {
        send: sendToBackground,
        toggleOriginal: toggleOriginalParagraph,
      });
      if (attempts < 4) window.setTimeout(retryInitialAnchor, attempts * 700);
    };
    window.setTimeout(retryInitialAnchor, 250);
  }

  overlay.ensureReaderDock();

  window.__deepResearchReaderCleanup = () => {
    window.clearTimeout(refreshTimer);
    window.clearTimeout(viewportTimer);
    observer.disconnect();
    cleanupTheme();
    cleanupParagraphs();
    document.removeEventListener('keydown', onKeyDown, true);
    document.removeEventListener('mouseup', onMouseUp, true);
    document.removeEventListener('selectionchange', onSelectionChange, true);
    window.removeEventListener('scroll', onScroll);
    for (const eventName of ['popstate', 'hashchange']) {
      window.removeEventListener(eventName, onNavChange);
    }
    history.pushState = origPushState;
    history.replaceState = origReplaceState;
    chromeApi?.runtime?.onMessage?.removeListener?.(onRuntimeMessage);
    overlay.cleanup();
    window.__deepResearchReaderLoaded = false;
  };
}

if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  if (window.__deepResearchReaderLoaded) {
    window.__deepResearchReaderRefresh?.();
  } else {
    window.__deepResearchReaderLoaded = true;
    initContentScript();
  }
}
