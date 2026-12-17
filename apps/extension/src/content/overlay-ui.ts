import type { ReadingSelectionAnchor } from './extractor.ts';
import { applyReaderDesignTokens, localizedMarkup, readerShadow, t } from './theme.ts';

export interface OverlaySelectionContext {
  url: string;
  title?: string;
  body?: string;
  contentHash?: string;
  scope?: string;
  selection: ReadingSelectionAnchor;
}

export interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width?: number;
  height?: number;
}

export interface SizeLike {
  width: number;
  height: number;
}

export interface ViewportLike {
  width: number;
  height: number;
  scrollX?: number;
  scrollY?: number;
  margin?: number;
}

export interface PopoverPosition {
  left: number;
  top: number;
  width: number;
  placement: 'below' | 'above';
  maxHeight: number;
}

export type QuickActionType = 'translate' | 'explain';

export interface QuickPopoverResult {
  action: QuickActionType;
  answer: string;
  text?: string;
  evidence?: Array<{ quote: string; claim?: string }>;
  warnings?: string[];
}

export interface QuickActionResponse {
  ok: boolean;
  result?: QuickPopoverResult;
  error?: string;
}

export interface OverlayCallbacks {
  onPageAction?: (action: string) => void;
  onSelectionAction?: (action: string, context: OverlaySelectionContext) => void;
  onQuickAction?: (
    action: QuickActionType,
    context: OverlaySelectionContext,
  ) => Promise<QuickActionResponse>;
  onHighlightSave?: (
    context: OverlaySelectionContext,
    result: QuickPopoverResult | null,
  ) => Promise<boolean | void> | boolean | void;
  onPromote?: (context: OverlaySelectionContext, result: QuickPopoverResult | null) => void;
}

export function clampPopoverPosition(
  anchorRect: RectLike,
  popoverSize: SizeLike,
  viewport: ViewportLike,
): PopoverPosition {
  const margin = Number.isFinite(viewport.margin) ? Math.max(0, Number(viewport.margin)) : 8;
  const gap = 8;
  const vw = Math.max(180, Number(viewport.width) || 1024);
  const vh = Math.max(180, Number(viewport.height) || 768);
  const availableWidth = Math.max(160, vw - margin * 2);
  const effectiveWidth = Math.min(Math.max(160, popoverSize.width), availableWidth);
  const maxLeft = Math.max(margin, vw - effectiveWidth - margin);
  const rawLeft = Number.isFinite(anchorRect.left) ? anchorRect.left : margin;
  const left = Math.max(margin, Math.min(maxLeft, rawLeft));

  const targetHeight = Math.min(Math.max(120, popoverSize.height), vh - margin * 2);
  const spaceBelow = vh - anchorRect.bottom - gap - margin;
  const spaceAbove = anchorRect.top - gap - margin;
  const placement: 'below' | 'above' =
    spaceBelow >= targetHeight || spaceBelow >= spaceAbove ? 'below' : 'above';

  const maxTop = Math.max(margin, vh - targetHeight - margin);
  const rawTop =
    placement === 'below' ? anchorRect.bottom + gap : anchorRect.top - targetHeight - gap;
  const top = Math.max(margin, Math.min(maxTop, rawTop));
  const maxHeight = Math.max(120, Math.min(380, vh - top - margin));

  return {
    left: Math.round(left),
    top: Math.round(top),
    width: Math.round(effectiveWidth),
    placement,
    maxHeight: Math.round(maxHeight),
  };
}

function getViewportRect(): ViewportLike {
  const vw =
    (typeof window !== 'undefined' ? window.innerWidth : 0) ||
    document.documentElement?.clientWidth ||
    1024;
  const vh =
    (typeof window !== 'undefined' ? window.innerHeight : 0) ||
    document.documentElement?.clientHeight ||
    768;
  const scrollY = (typeof window !== 'undefined' ? window.scrollY || window.pageYOffset : 0) || 0;
  return { width: vw, height: vh, scrollY };
}

function getSelectionAnchorRect(): RectLike {
  const selection = typeof window !== 'undefined' ? window.getSelection?.() : null;
  const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
  const rect = range?.getBoundingClientRect?.();
  if (rect && (rect.width || rect.height || rect.left || rect.top)) {
    return rect;
  }
  return { left: 24, top: 80, right: 240, bottom: 104, width: 216, height: 24 };
}

export function createOverlayUI(callbacks: OverlayCallbacks = {}) {
  let toolbarHost: HTMLElement | null = null;
  let readerDockHost: HTMLElement | null = null;
  let readerDockCollapsed = false;
  let readerStatusHost: (HTMLElement & {
    __statusElement?: HTMLElement | null;
    __hideTimer?: number;
    __statusKey?: string;
  }) | null = null;
  let readerStatusRevision = 0;
  let readerStatusDismissedKey = '';

  let quickPopoverHost: HTMLElement | null = null;
  let quickRequestToken = 0;
  let activeQuickContext: OverlaySelectionContext | null = null;
  let activeQuickResult: QuickPopoverResult | null = null;
  let activeQuickAction: QuickActionType = 'explain';

  function removeSelectionToolbar(): void {
    toolbarHost?.remove();
    toolbarHost = null;
  }

  function isToolbarHovered(): boolean {
    if (!toolbarHost) return false;
    try {
      return Boolean(toolbarHost.matches?.(':hover'));
    } catch {
      return false;
    }
  }

  function closeQuickPopover(): void {
    quickRequestToken += 1;
    quickPopoverHost?.remove();
    quickPopoverHost = null;
    activeQuickContext = null;
    activeQuickResult = null;
  }

  function applyDockCollapsed(collapsed: boolean): void {
    readerDockCollapsed = collapsed === true;
    const shadow = readerDockHost?.shadowRoot;
    if (!shadow) return;
    shadow.querySelector('.dock')?.classList.toggle('collapsed', readerDockCollapsed);
    shadow
      .querySelector('[data-action="collapse"]')
      ?.setAttribute('aria-expanded', String(!readerDockCollapsed));
  }

  function setDockCollapsed(collapsed: boolean): void {
    applyDockCollapsed(collapsed);
    try {
      const chromeApi = (globalThis as { chrome?: any }).chrome;
      chromeApi?.storage?.local?.set?.({ readerDockCollapsed })?.catch?.(() => {});
    } catch {
      // No storage in isolated test hosts.
    }
  }

  function setReaderStatus(
    label: string,
    tone: 'loading' | 'ready' | 'error' | 'partial' = 'loading',
    detail = '',
  ): number {
    const revision = ++readerStatusRevision;
    if (!readerStatusHost?.isConnected) {
      readerStatusHost = document.createElement('div') as typeof readerStatusHost;
      if (!readerStatusHost) return revision;
      readerStatusHost.dataset.deepResearchStatus = 'true';
      readerStatusHost.style.cssText =
        'position:fixed;z-index:2147483646;right:64px;top:55%;transform:translateY(-50%);pointer-events:none;';
      applyReaderDesignTokens(readerStatusHost);
      const shadow = readerShadow(readerStatusHost, { mode: 'open' });
      shadow.innerHTML = `
        <style>
          :host{all:initial}
          .status{position:relative;box-sizing:border-box;max-width:min(310px,calc(100vw - 96px));padding:var(--reader-space-2) 10px;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-small);background:var(--reader-color-text);color:var(--reader-color-inverse-text);box-shadow:var(--reader-elevation-2);font:700 var(--reader-type-caption)/1.4 var(--reader-font-family);opacity:0;visibility:hidden;transform:translateX(5px);transition:opacity var(--reader-motion-standard),transform var(--reader-motion-standard);pointer-events:none}
          .status.visible{opacity:1;visibility:visible;transform:translateX(0)}
          .status.ready{background:var(--reader-color-success);border-color:var(--reader-color-success-container)}
          .status.error{background:var(--reader-color-danger);border-color:var(--reader-color-danger-container)}
          .status.partial{background:var(--reader-color-surface-container);border-color:var(--reader-color-primary);color:var(--reader-color-text)}
          .status.dismissible{padding-right:30px}
          .detail{display:block;margin-top:2px;color:var(--reader-color-on-inverse-muted);font-weight:500;font-size:var(--reader-type-caption)}
          .status.partial .detail{color:var(--reader-color-text-secondary)}
          .dismiss{display:none;position:absolute;top:2px;right:2px;width:24px;height:24px;align-items:center;justify-content:center;padding:0;border:0;border-radius:999px;background:transparent;color:inherit;font:600 16px/1 var(--reader-font-family);cursor:pointer;pointer-events:auto;opacity:.75}
          .status.dismissible .dismiss{display:flex}
          .dismiss:hover,.dismiss:focus-visible{opacity:1}
          @media(prefers-reduced-motion:reduce){.status{transition:none}}
        </style>
        <div class="status" role="status"><span class="label"></span><span class="detail"></span><button type="button" class="dismiss">×</button></div>`;
      readerStatusHost.__statusElement = shadow.querySelector('.status') as HTMLElement | null;
      shadow.querySelector('.dismiss')?.addEventListener('click', (event) => {
        event.stopPropagation();
        const status = readerStatusHost?.__statusElement;
        if (!status) return;
        status.classList.remove('visible');
        window.clearTimeout(readerStatusHost?.__hideTimer);
        readerStatusDismissedKey = readerStatusHost?.__statusKey || '';
      });
      document.documentElement.appendChild(readerStatusHost);
    }
    const status = readerStatusHost?.__statusElement;
    if (!status) return revision;
    const key = `${label}\u0000${detail}`;
    if (tone === 'loading') readerStatusDismissedKey = '';
    if (tone !== 'loading' && key === readerStatusDismissedKey) {
      status.classList.remove('visible');
      return revision;
    }
    status.classList.remove('ready', 'error', 'partial');
    if (tone === 'ready' || tone === 'error' || tone === 'partial') status.classList.add(tone);
    status.classList.toggle('dismissible', tone !== 'loading');
    const labelEl = status.querySelector('.label');
    const detailEl = status.querySelector('.detail');
    const dismissEl = status.querySelector('.dismiss');
    if (labelEl) labelEl.textContent = label;
    if (detailEl) detailEl.textContent = detail;
    dismissEl?.setAttribute('aria-label', t('关闭提示'));
    if (readerStatusHost) readerStatusHost.__statusKey = key;
    status.classList.add('visible');
    window.clearTimeout(readerStatusHost?.__hideTimer);
    if (tone !== 'loading' && readerStatusHost) {
      readerStatusHost.__hideTimer = window.setTimeout(
        () => status.classList.remove('visible'),
        tone === 'partial' ? 6000 : 2600,
      );
    }
    return revision;
  }

  function openChatPanel(): void {
    const revision = setReaderStatus(t('正在打开聊天侧栏…'), 'loading');
    let settled = false;
    const finish = (result: { ok?: boolean } | null | undefined) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (readerStatusRevision !== revision) return;
      setReaderStatus(
        result?.ok
          ? t('聊天侧栏已打开')
          : t('未能打开聊天侧栏，请点击浏览器工具栏的 Reader 图标重试。'),
        result?.ok ? 'ready' : 'error',
      );
    };
    const timer = window.setTimeout(() => finish({ ok: false }), 5000);
    try {
      const chromeApi = (globalThis as { chrome?: any }).chrome;
      chromeApi?.runtime
        ?.sendMessage?.({ type: 'deep-research:open-panel' })
        ?.then(finish)
        ?.catch(() => finish({ ok: false }));
    } catch {
      finish({ ok: false });
    }
  }

  function ensureReaderDock(): void {
    if (readerDockHost?.isConnected) return;
    readerDockHost = document.createElement('div');
    readerDockHost.dataset.deepResearchDock = 'true';
    readerDockHost.style.cssText =
      'position:fixed;z-index:2147483645;right:10px;top:55%;transform:translateY(-50%);';
    applyReaderDesignTokens(readerDockHost);
    const shadow = readerShadow(readerDockHost, { mode: 'open' });
    shadow.innerHTML = localizedMarkup(`
      <style>
        :host{all:initial}
        .dock{display:grid;gap:var(--reader-space-1);padding:var(--reader-space-1);border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-large) var(--reader-radius-xs) var(--reader-radius-xs) var(--reader-radius-large);background:var(--reader-color-surface-raised);box-shadow:var(--reader-elevation-2)}
        button{position:relative;display:grid;width:44px;height:38px;place-items:center;border:0;border-radius:var(--reader-radius-small);background:transparent;color:var(--reader-color-primary);cursor:pointer;font:600 var(--reader-type-caption) var(--reader-font-family);transition:background-color var(--reader-motion-fast),color var(--reader-motion-fast)}
        button[data-action="open"]{height:40px;border-top:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-small) var(--reader-radius-xs) var(--reader-radius-xs) var(--reader-radius-small)}
        button:hover{background:var(--reader-color-primary-container)}
        button:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}
        button::after{content:attr(data-tooltip);position:absolute;right:calc(100% + 8px);top:50%;z-index:1;transform:translateY(-50%) translateX(4px);padding:6px 9px;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-small);background:var(--reader-color-text);color:var(--reader-color-inverse-text);box-shadow:var(--reader-elevation-2);font:500 var(--reader-type-caption) var(--reader-font-family);white-space:nowrap;opacity:0;pointer-events:none;transition:opacity var(--reader-motion-fast),transform var(--reader-motion-fast)}
        button:hover::after,button:focus-visible::after{opacity:1;transform:translateY(-50%) translateX(0)}
        .glyph{display:grid;width:24px;height:24px;place-items:center;border-radius:var(--reader-radius-small);background:var(--reader-color-primary);color:var(--reader-color-inverse-text);letter-spacing:0}
        .quick{color:var(--reader-color-primary)}.quick svg{display:block;width:19px;height:19px}
        .collapse{height:22px;color:var(--reader-color-text-muted)}
        .collapse svg{display:block;width:14px;height:14px}
        .collapse:hover{color:var(--reader-color-primary)}
        .dock.collapsed .quick,.dock.collapsed .collapse{display:none}
        .dock.collapsed:hover .quick,.dock.collapsed:hover .collapse,
        .dock.collapsed:focus-within .quick,.dock.collapsed:focus-within .collapse{display:grid}
        @media(prefers-reduced-motion:reduce){button{transition:none}}
      </style>
      <div class="dock" role="toolbar" aria-label="技术文章快捷入口">
        <button type="button" class="collapse" data-action="collapse" data-tooltip="收起快捷入口" aria-label="收起快捷入口" aria-expanded="true" title="收起快捷入口"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 5l-7 7 7 7"/></svg></button>
        <button type="button" class="quick" data-action="summary" data-tooltip="总结本页" aria-label="总结本页" title="总结本页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8"/><path d="M8 17h8"/></svg></button>
        <button type="button" class="quick" data-action="translate" data-tooltip="翻译本页" aria-label="翻译本页" title="翻译本页"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 8 6 11"/><path d="m4 14 6-6 6 6"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/></svg></button>
        <button type="button" data-action="open" data-tooltip="打开聊天" aria-label="打开聊天" title="打开 Deep Research Reader 聊天侧栏"><span class="glyph">R</span></button>
      </div>`);
    shadow.querySelectorAll('button').forEach((button) => {
      button.addEventListener('click', () => {
        const action = button.dataset.action || '';
        if (action === 'open') {
          openChatPanel();
          return;
        }
        if (action === 'collapse') {
          setDockCollapsed(true);
          return;
        }
        if (action === 'summary') setReaderStatus(t('正在读取正文并生成全文总结…'), 'loading');
        if (action === 'translate') setReaderStatus(t('正在读取正文，准备全文翻译…'), 'loading');
        if (callbacks.onPageAction) {
          callbacks.onPageAction(action);
        } else {
          const chromeApi = (globalThis as { chrome?: any }).chrome;
          chromeApi?.runtime
            ?.sendMessage?.({ type: 'deep-research:page-action', action })
            ?.catch?.(() => {});
        }
      });
    });
    document.documentElement.appendChild(readerDockHost);
    applyDockCollapsed(readerDockCollapsed);
    const chromeApi = (globalThis as { chrome?: any }).chrome;
    Promise.resolve(chromeApi?.storage?.local?.get?.('readerDockCollapsed'))
      .then((value: any) => {
        applyDockCollapsed(value?.readerDockCollapsed === true);
      })
      .catch(() => {});
  }

  function updateQuickPopover(state: {
    status: 'loading' | 'ready' | 'error';
    action: QuickActionType;
    result?: QuickPopoverResult | null;
    error?: string;
  }): void {
    const shadow = quickPopoverHost?.shadowRoot;
    if (!shadow) return;
    const panel = shadow.querySelector('.popover') as HTMLElement | null;
    const titleEl = shadow.querySelector('.title');
    const bodyEl = shadow.querySelector('.body') as HTMLElement | null;
    const highlightBtn = shadow.querySelector('[data-quick-action="highlight-save"]') as HTMLButtonElement | null;
    const copyBtn = shadow.querySelector('[data-quick-action="copy"]') as HTMLButtonElement | null;

    if (panel) panel.dataset.quickState = state.status;
    if (titleEl) {
      titleEl.textContent = state.action === 'translate' ? t('翻译结果') : t('速解结果');
    }
    if (!bodyEl) return;

    if (state.status === 'loading') {
      bodyEl.className = 'body loading';
      bodyEl.textContent = state.action === 'translate' ? t('正在翻译…') : t('正在速解…');
      if (copyBtn) copyBtn.disabled = true;
      if (highlightBtn) highlightBtn.disabled = false;
      return;
    }

    if (state.status === 'error') {
      activeQuickResult = null;
      bodyEl.className = 'body error';
      bodyEl.textContent = state.error || t('当前选段无法完成快速操作');
      if (copyBtn) copyBtn.disabled = true;
      return;
    }

    const result = state.result || null;
    activeQuickResult = result;
    bodyEl.className = 'body ready';
    bodyEl.textContent = '';
    const answerText = String(result?.answer || result?.text || '').trim();
    const answerNode = document.createElement('div');
    answerNode.className = 'answer';
    answerNode.textContent = answerText;
    bodyEl.appendChild(answerNode);

    if (Array.isArray(result?.evidence) && result.evidence.length > 0) {
      const evidenceWrap = document.createElement('div');
      evidenceWrap.className = 'evidence-list';
      result.evidence.slice(0, 2).forEach((item) => {
        if (!item?.quote) return;
        const chip = document.createElement('div');
        chip.className = 'evidence-chip';
        chip.textContent = `“${item.quote.slice(0, 140)}”`;
        evidenceWrap.appendChild(chip);
      });
      if (evidenceWrap.childElementCount > 0) bodyEl.appendChild(evidenceWrap);
    }

    if (copyBtn) copyBtn.disabled = !answerText;
  }

  function openQuickPopover(options: {
    action: QuickActionType;
    context: OverlaySelectionContext;
    anchorRect?: RectLike;
  }): void {
    const token = ++quickRequestToken;
    quickPopoverHost?.remove();
    activeQuickContext = options.context;
    activeQuickResult = null;
    activeQuickAction = options.action;

    const anchorRect = options.anchorRect || getSelectionAnchorRect();
    const pos = clampPopoverPosition(anchorRect, { width: 330, height: 240 }, getViewportRect());

    quickPopoverHost = document.createElement('div');
    quickPopoverHost.dataset.deepResearchQuickPopover = 'true';
    quickPopoverHost.style.cssText = `position:fixed;z-index:2147483647;left:${pos.left}px;top:${pos.top}px;width:${pos.width}px;max-height:${pos.maxHeight}px;pointer-events:auto;`;
    applyReaderDesignTokens(quickPopoverHost);

    const shadow = readerShadow(quickPopoverHost, { mode: 'open' });
    shadow.innerHTML = localizedMarkup(`
      <style>
        :host{all:initial}
        *{box-sizing:border-box}
        .popover{display:flex;flex-direction:column;width:100%;max-height:${pos.maxHeight}px;overflow:hidden;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-large);background:var(--reader-color-surface-raised);color:var(--reader-color-text);box-shadow:var(--reader-elevation-2);font:var(--reader-type-body)/var(--reader-line-height-body) var(--reader-font-family)}
        .header{display:flex;align-items:center;gap:var(--reader-space-1);padding:8px 10px;border-bottom:1px solid var(--reader-color-outline);flex:none}
        .title{margin-right:auto;font:600 var(--reader-type-label)/1.4 var(--reader-font-family);color:var(--reader-color-text)}
        .icon-btn{display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:30px;padding:4px 8px;border:0;border-radius:var(--reader-radius-small);background:transparent;color:var(--reader-color-text-secondary);font:500 var(--reader-type-caption)/1.4 var(--reader-font-family);cursor:pointer;white-space:nowrap}
        .icon-btn:hover:not(:disabled){background:var(--reader-color-primary-container);color:var(--reader-color-primary)}
        .icon-btn:disabled{opacity:0.45;cursor:default}
        .icon-btn:focus-visible,.footer-btn:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}
        .body{min-height:56px;max-height:${Math.max(120, pos.maxHeight - 96)}px;overflow:auto;padding:10px 12px;font:400 var(--reader-type-body)/var(--reader-line-height-body) var(--reader-font-family);color:var(--reader-color-text);white-space:pre-wrap;overflow-wrap:anywhere;user-select:text;cursor:text}
        .body.loading{color:var(--reader-color-text-secondary);font-size:var(--reader-type-label)}
        .body.error{color:var(--reader-color-danger);font-size:var(--reader-type-label)}
        .evidence-list{display:grid;gap:6px;margin-top:8px}
        .evidence-chip{padding:6px 8px;border-left:2px solid var(--reader-color-evidence);border-radius:var(--reader-radius-xs);background:var(--reader-color-evidence-container);color:var(--reader-color-text-secondary);font:400 var(--reader-type-caption)/1.45 var(--reader-font-family)}
        .footer{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border-top:1px solid var(--reader-color-outline);background:var(--reader-color-surface-container);flex:none}
        .footer-btn{display:inline-flex;align-items:center;gap:5px;min-height:32px;padding:5px 10px;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-small);background:var(--reader-color-surface-raised);color:var(--reader-color-text);font:500 var(--reader-type-caption)/1.4 var(--reader-font-family);cursor:pointer;white-space:nowrap}
        .footer-btn:hover:not(:disabled){border-color:var(--reader-color-primary);color:var(--reader-color-primary)}
        .footer-btn.primary{border-color:transparent;background:var(--reader-color-primary);color:var(--reader-color-on-primary)}
        .footer-btn.primary:hover:not(:disabled){background:var(--reader-color-primary-hover);color:var(--reader-color-on-primary)}
        .footer-btn:disabled{opacity:0.6;cursor:default}
      </style>
      <div class="popover" role="dialog" aria-label="快速阅读操作" data-quick-state="loading">
        <div class="header">
          <span class="title">${options.action === 'translate' ? '翻译结果' : '速解结果'}</span>
          <button type="button" class="icon-btn" data-quick-action="copy" disabled>复制</button>
          <button type="button" class="icon-btn" data-quick-action="close" aria-label="关闭">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg>
          </button>
        </div>
        <div class="body loading">${options.action === 'translate' ? '正在翻译…' : '正在速解…'}</div>
        <div class="footer">
          <button type="button" class="footer-btn" data-quick-action="highlight-save">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
            <span>一键高亮保存</span>
          </button>
          <button type="button" class="footer-btn primary" data-quick-action="promote">
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
            <span>转入侧栏深聊</span>
          </button>
        </div>
      </div>
    `);

    for (const type of ['pointerdown', 'mousedown', 'mouseup', 'click']) {
      quickPopoverHost.addEventListener(type, (event) => event.stopPropagation());
    }
    quickPopoverHost.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        closeQuickPopover();
      }
    });

    shadow.querySelector('[data-quick-action="close"]')?.addEventListener('click', closeQuickPopover);
    shadow.querySelector('[data-quick-action="copy"]')?.addEventListener('click', async (event) => {
      const btn = event.currentTarget as HTMLButtonElement;
      const text = String(activeQuickResult?.answer || activeQuickResult?.text || '').trim();
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = t('已复制');
      } catch {
        btn.textContent = t('请选中复制');
      }
    });
    shadow
      .querySelector('[data-quick-action="highlight-save"]')
      ?.addEventListener('click', async (event) => {
        const btn = event.currentTarget as HTMLButtonElement;
        if (!activeQuickContext) return;
        btn.disabled = true;
        try {
          const savedOk = await callbacks.onHighlightSave?.(activeQuickContext, activeQuickResult);
          if (savedOk === false) {
            btn.disabled = false;
            return;
          }
          const span = btn.querySelector('span');
          if (span) span.textContent = t('已高亮保存');
        } catch {
          btn.disabled = false;
        }
      });
    shadow.querySelector('[data-quick-action="promote"]')?.addEventListener('click', () => {
      const ctx = activeQuickContext;
      const result = activeQuickResult;
      closeQuickPopover();
      if (ctx) callbacks.onPromote?.(ctx, result);
    });

    document.documentElement.appendChild(quickPopoverHost);

    if (callbacks.onQuickAction) {
      void callbacks
        .onQuickAction(options.action, options.context)
        .then((res) => {
          if (token !== quickRequestToken) return;
          if (res?.ok && res.result) {
            updateQuickPopover({
              status: 'ready',
              action: activeQuickAction,
              result: res.result,
            });
          } else {
            updateQuickPopover({
              status: 'error',
              action: activeQuickAction,
              error: res?.error || t('当前选段无法完成快速操作'),
            });
          }
        })
        .catch((err) => {
          if (token !== quickRequestToken) return;
          updateQuickPopover({
            status: 'error',
            action: activeQuickAction,
            error: err instanceof Error ? err.message : t('当前选段无法完成快速操作'),
          });
        });
    }
  }

  function showSelectionToolbar(context: OverlaySelectionContext, anchorRect?: RectLike): void {
    removeSelectionToolbar();
    const rect = anchorRect || getSelectionAnchorRect();
    const viewport = getViewportRect();
    const clampedLeft = Math.max(8, Math.min(viewport.width - 330, rect.left));
    const clampedTop = Math.max(8, rect.top - 46);

    toolbarHost = document.createElement('div');
    toolbarHost.dataset.deepResearchToolbar = 'true';
    toolbarHost.style.cssText = `position:fixed;z-index:2147483647;left:${clampedLeft}px;top:${clampedTop}px;`;
    applyReaderDesignTokens(toolbarHost);
    const shadow = readerShadow(toolbarHost, { mode: 'open' });
    shadow.innerHTML = localizedMarkup(`
      <style>:host{all:initial}div{display:flex;gap:var(--reader-space-1);max-width:min(520px,calc(100vw - 16px));overflow-x:auto;padding:6px;border:1px solid var(--reader-color-outline);border-radius:var(--reader-radius-medium);background:var(--reader-color-surface-raised);box-shadow:var(--reader-elevation-2);font:var(--reader-type-label)/1.4 var(--reader-font-family)}button{display:inline-flex;align-items:center;gap:5px;min-height:36px;border:0;border-radius:var(--reader-radius-small);background:transparent;color:var(--reader-color-text-secondary);padding:6px 10px;font:inherit;cursor:pointer;white-space:nowrap;transition:background-color var(--reader-motion-fast),color var(--reader-motion-fast)}button:hover{background:var(--reader-color-primary-container);color:var(--reader-color-primary)}button:focus-visible{outline:2px solid var(--reader-color-primary);outline-offset:2px}</style>
      <div role="toolbar" aria-label="Deep Research 阅读操作">
        <button data-action="translate" aria-keyshortcuts="Alt+Shift+T" title="Alt+Shift+T">翻译</button>
        <button data-action="explain" aria-keyshortcuts="Alt+Shift+E" title="Alt+Shift+E">速解</button>
        <button data-action="ask" aria-keyshortcuts="Alt+Shift+Q" title="Alt+Shift+Q">问这段</button>
        <button data-action="save" aria-keyshortcuts="Alt+Shift+K" title="Alt+Shift+K">高亮保存</button>
      </div>`);

    shadow.querySelectorAll('button').forEach((button) => {
      button.addEventListener('pointerdown', (event) => {
        event.preventDefault();
        event.stopPropagation();
      });
      button.addEventListener('click', () => {
        const action = button.getAttribute('data-action') || '';
        removeSelectionToolbar();
        if (action === 'translate' || action === 'explain') {
          openQuickPopover({ action, context, anchorRect: rect });
          return;
        }
        callbacks.onSelectionAction?.(action, context);
      });
    });

    document.documentElement.appendChild(toolbarHost);
  }

  function cleanup(): void {
    removeSelectionToolbar();
    closeQuickPopover();
    readerDockHost?.remove();
    readerDockHost = null;
    readerStatusHost?.remove();
    readerStatusHost = null;
  }

  return {
    ensureReaderDock,
    applyDockCollapsed,
    setDockCollapsed,
    setReaderStatus,
    openChatPanel,
    showSelectionToolbar,
    removeSelectionToolbar,
    isToolbarHovered,
    openQuickPopover,
    updateQuickPopover,
    closeQuickPopover,
    cleanup,
  };
}
