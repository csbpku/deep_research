import React from 'react';
import { TRANSLATION_LANGUAGES } from '../../lib/translation-language.js';
import { t } from '../../lib/i18n.js';
import { useReader, type TranslationMode } from '../state/ReaderContext.tsx';

export interface TranslationPopoverProps {
  open: boolean;
  onClose: () => void;
}

const MODE_OPTIONS: ReadonlyArray<{ mode: TranslationMode; label: string; hint: string }> = [
  { mode: 'stacked', label: '双语对照', hint: '保留原文' },
  { mode: 'replace', label: '替换原文', hint: '纯译文' },
  { mode: 'off', label: '恢复原文', hint: '关闭翻译' },
];

export function TranslationPopover({ open, onClose }: TranslationPopoverProps) {
  const {
    translationMode,
    setTranslationMode,
    targetLanguage,
    setTargetLanguage,
    translationProgress,
    pauseTranslation,
    cancelTranslation,
    retryTranslationItem,
  } = useReader();

  if (!open) return null;

  const isActive = Boolean(
    translationProgress &&
      ['queued', 'running', 'paused', 'completed', 'completed_with_errors', 'failed'].includes(
        translationProgress.status,
      ),
  );
  const isRunning =
    translationProgress?.status === 'running' || translationProgress?.status === 'queued';
  const totalCount =
    (translationProgress?.textTotal || 0) + (translationProgress?.imageTotal || 0);
  const doneCount =
    (translationProgress?.textDone || 0) + (translationProgress?.imageDone || 0);
  const percent = totalCount > 0 ? Math.min(100, Math.round((doneCount / totalCount) * 100)) : 0;
  const failedItems = translationProgress?.failedItems || [];

  const handleModeSelect = (mode: TranslationMode) => {
    void setTranslationMode(mode);
    if (mode === 'off') {
      onClose();
    }
  };

  return (
    <div
      id="translate-popover"
      data-testid="translation-popover"
      className="r-popover"
      role="dialog"
      aria-label={t('网页翻译')}
    >
      <div className="r-popover-row" style={{ marginBottom: 8 }}>
        <span className="r-popover-title" style={{ margin: 0 }}>
          {t('网页翻译')}
        </span>
        <button
          type="button"
          className="r-icon-btn"
          style={{ width: 24, height: 24, borderColor: 'transparent' }}
          aria-label={t('关闭')}
          onClick={onClose}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      <div className="r-popover-stack" role="group" aria-label={t('翻译显示模式')}>
        {MODE_OPTIONS.map((option) => (
          <button
            key={option.mode}
            type="button"
            data-trans-mode={option.mode}
            className="r-popover-opt"
            aria-pressed={translationMode === option.mode}
            onClick={() => handleModeSelect(option.mode)}
          >
            <span>{t(option.label)}</span>
            <span className="r-popover-opt-sub">{t(option.hint)}</span>
          </button>
        ))}
      </div>

      <div className="r-popover-section">
        <label className="r-popover-row" htmlFor="trans-lang-select">
          <span className="r-muted-text">{t('目标语言')}</span>
          <select
            id="trans-lang-select"
            data-testid="translation-lang-select"
            className="r-select"
            value={targetLanguage}
            onChange={(event) => void setTargetLanguage(event.target.value)}
          >
            <option value="interface">{t('跟随界面')}</option>
            {TRANSLATION_LANGUAGES.map((lang) => (
              <option key={lang.value} value={lang.value}>
                {lang.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      {isActive && translationProgress && (
        <div className="r-popover-section" data-testid="translation-progress-panel">
          <div className="r-popover-row">
            <span className="r-muted-text">
              {translationProgress.status === 'paused'
                ? t('已暂停')
                : translationProgress.status === 'failed'
                  ? t('翻译失败')
                  : translationProgress.status === 'completed_with_errors'
                    ? t('部分完成')
                    : translationProgress.status === 'completed'
                      ? t('全文翻译完成。')
                      : t('正在翻译')}
            </span>
            <span className="r-tnum r-muted-text">
              {translationProgress.textDone}/{translationProgress.textTotal}
              {translationProgress.imageTotal > 0
                ? ` · ${t('图')} ${translationProgress.imageDone}/${translationProgress.imageTotal}`
                : ''}
            </span>
          </div>

          <div className="r-progress-track" aria-hidden="true">
            <div className="r-progress-bar" style={{ width: `${percent}%` }} />
          </div>

          {translationProgress.status !== 'completed' && (
            <div className="r-row" style={{ marginTop: 8, justifyContent: 'flex-end' }}>
              {isRunning ? (
                <button
                  type="button"
                  data-testid="translation-pause-btn"
                  className="r-btn r-btn-ghost r-btn-sm"
                  onClick={() => void pauseTranslation()}
                >
                  {t('暂停')}
                </button>
              ) : (
                <button
                  type="button"
                  data-testid="translation-resume-btn"
                  className="r-btn r-btn-ghost r-btn-sm"
                  onClick={() =>
                    void setTranslationMode(translationMode === 'off' ? 'stacked' : translationMode)
                  }
                >
                  {t('继续')}
                </button>
              )}
              <button
                type="button"
                data-testid="translation-cancel-btn"
                className="r-btn r-btn-ghost r-btn-sm"
                onClick={() => void cancelTranslation()}
              >
                {t('取消')}
              </button>
            </div>
          )}

          {translationProgress.error && (
            <p className="r-error-text">{translationProgress.error}</p>
          )}

          {failedItems.length > 0 && (
            <div style={{ marginTop: 8 }} data-testid="translation-failures">
              <div className="r-muted-text" style={{ marginBottom: 4 }}>
                {t('以下 {0} 项可重试', failedItems.length)}
              </div>
              <div className="r-popover-stack">
                {failedItems.slice(0, 3).map((item) => (
                  <div key={item.id} className="r-popover-row">
                    <span
                      className="r-muted-text"
                      style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
                    >
                      {item.label || item.error || item.id}
                    </span>
                    <button
                      type="button"
                      data-testid={`translation-retry-${item.id}`}
                      className="r-btn r-btn-secondary r-btn-sm"
                      onClick={() => void retryTranslationItem(item)}
                    >
                      {t('重试')}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
