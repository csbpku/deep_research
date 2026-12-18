import React, { useEffect, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { useReader } from '../state/ReaderContext.tsx';
import { TranslationPopover } from './TranslationPopover.tsx';

export function TopChrome() {
  const {
    activeTab,
    setActiveTab,
    translationMode,
    translationProgress,
    requestSummary,
    activeAnswerTask,
    capabilities,
  } = useReader();
  const [popoverOpen, setPopoverOpen] = useState(false);
  const popoverAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!popoverOpen || typeof document === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPopoverOpen(false);
    };
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (popoverAnchorRef.current && target && !popoverAnchorRef.current.contains(target)) {
        setPopoverOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [popoverOpen]);

  const translationActive =
    translationMode !== 'off' ||
    translationProgress?.status === 'running' ||
    translationProgress?.status === 'queued';

  const translateLabel =
    translationMode === 'stacked'
      ? t('双语')
      : translationMode === 'replace'
        ? t('译文')
        : t('翻译');

  return (
    <header className="r-top-chrome" data-testid="top-chrome">
      <div className="r-segmented-tabs" role="tablist" aria-label={t('主视图切换')}>
        <button
          type="button"
          role="tab"
          data-nav-tab="study"
          className="r-tab-btn"
          aria-selected={activeTab === 'study'}
          onClick={() => setActiveTab('study')}
        >
          {t('研读')}
        </button>
        <button
          type="button"
          role="tab"
          data-nav-tab="library"
          className="r-tab-btn"
          aria-selected={activeTab === 'library'}
          onClick={() => setActiveTab('library')}
        >
          {t('知识库')}
        </button>
      </div>

      <div className="r-chrome-actions">
        <div className="r-pill-anchor" ref={popoverAnchorRef}>
          <button
            id="header-translate-btn"
            type="button"
            data-testid="topchrome-translate-btn"
            className="r-pill-btn"
            aria-expanded={popoverOpen}
            aria-pressed={translationActive}
            data-active={translationActive ? 'true' : 'false'}
            onClick={() => setPopoverOpen((open) => !open)}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m5 8 6 11M4 14l6-6 6 6M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6" />
            </svg>
            <span>{translateLabel}</span>
          </button>

          <TranslationPopover open={popoverOpen} onClose={() => setPopoverOpen(false)} />
        </div>

        <button
          id="header-summary-btn"
          type="button"
          data-testid="topchrome-summary-btn"
          className="r-icon-btn"
          title={t('生成全文总结')}
          aria-label={t('生成全文总结')}
          disabled={Boolean(activeAnswerTask)}
          onClick={() => void requestSummary()}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M4 6h16M4 12h16M4 18h10" />
          </svg>
        </button>

        <button
          id="header-settings-btn"
          type="button"
          data-testid="topchrome-settings-btn"
          className="r-icon-btn"
          title={capabilities.canConnectPlatform ? t('设置与连接器') : t('设置')}
          aria-label={capabilities.canConnectPlatform ? t('设置与连接器') : t('设置')}
          aria-pressed={activeTab === 'settings'}
          data-active={activeTab === 'settings' ? 'true' : 'false'}
          onClick={() => setActiveTab(activeTab === 'settings' ? 'study' : 'settings')}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <circle cx="12" cy="12" r="3" />
            <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
          </svg>
        </button>
      </div>
    </header>
  );
}
