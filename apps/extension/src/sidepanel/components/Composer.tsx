import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { providerReasoningCapability } from '../../lib/model-policy.js';
import { useReader } from '../state/ReaderContext.tsx';

export function Composer() {
  const {
    pageContext,
    selectionContext,
    clearSelectionContext,
    imageContext,
    clearImageContext,
    activeAnswerTask,
    capabilities,
    account,
    readingMode,
    setReadingMode,
    provider,
    localModelFindings,
    discoverProviderModels,
    setProviderModel,
    webSearch,
    setWebSearch,
    useKb,
    setUseKb,
    reasoningMode,
    setReasoningMode,
    sendQuestion,
    stopAnswer,
    setActiveTab,
    showToast,
  } = useReader();

  const [draft, setDraft] = useState('');
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const [discoveredNames, setDiscoveredNames] = useState<string[]>([]);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const menuAnchorRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setDiscoveredNames([]);
    if (!modelMenuOpen || readingMode !== 'local' || !provider?.baseUrl) return;
    const controller = new AbortController();
    void discoverProviderModels(provider, { requestPermission: false, signal: controller.signal })
      .then((list) => {
        if (controller.signal.aborted) return;
        setDiscoveredNames(list.map((item) => item.id).filter(Boolean));
      })
      .catch(() => {});
    return () => controller.abort();
  }, [modelMenuOpen, readingMode, provider?.providerKind, provider?.baseUrl, provider?.apiKey, discoverProviderModels]);

  useEffect(() => {
    if (!modelMenuOpen || typeof document === 'undefined') return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setModelMenuOpen(false);
    };
    const onPointerDown = (event: Event) => {
      const target = event.target as Node | null;
      if (menuAnchorRef.current && target && !menuAnchorRef.current.contains(target)) {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKeyDown);
    document.addEventListener('mousedown', onPointerDown);
    return () => {
      document.removeEventListener('keydown', onKeyDown);
      document.removeEventListener('mousedown', onPointerDown);
    };
  }, [modelMenuOpen]);

  const resizeTextarea = () => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(140, Math.max(44, el.scrollHeight))}px`;
  };

  const handleSend = () => {
    const text = (textareaRef.current?.value ?? draft).trim();
    if (!text || activeAnswerTask) return;
    if (!pageContext?.url) {
      showToast(t('请先打开一篇网页后再提问。'), 'warning');
      return;
    }
    setDraft('');
    if (textareaRef.current) {
      textareaRef.current.value = '';
      textareaRef.current.style.height = '44px';
    }
    void sendQuestion(text);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Enter' && (!event.shiftKey || event.metaKey || event.ctrlKey)) {
      event.preventDefault();
      handleSend();
    }
  };

  const localModels = useMemo(() => {
    const names = new Set<string>();
    if (provider?.model) names.add(provider.model);
    for (const m of discoveredNames) {
      if (m) names.add(m);
    }
    for (const finding of localModelFindings || []) {
      for (const m of finding.models || []) {
        if (m) names.add(m);
      }
      if (finding.model) names.add(finding.model);
    }
    return [...names];
  }, [provider?.model, discoveredNames, localModelFindings]);

  const reasoningDisabled =
    readingMode === 'local' && !providerReasoningCapability(provider);

  const activeModelLabel =
    readingMode === 'platform' && capabilities.canConnectPlatform && account.connected
      ? t('平台 AI')
      : provider?.model || t('未配置模型');

  const selectionQuote = selectionContext?.selection?.quote || '';
  const hasSelection = Boolean(selectionQuote);
  const hasImage = !hasSelection && Boolean(imageContext?.image);

  return (
    <div className="r-composer-wrap" data-testid="composer">
      <div className="r-composer-box">
        <div className="r-composer-scope-row" data-testid="composer-scope-row">
          {hasSelection ? (
            <span className="r-scope-pill" data-testid="composer-scope-pill">
              <span className="r-scope-pill-text r-tnum">
                {t('选段 · {0} 字', selectionQuote.length)}
              </span>
              <button
                type="button"
                data-testid="clear-scope-btn"
                className="r-scope-clear-btn"
                aria-label={t('清除选段')}
                onClick={clearSelectionContext}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </span>
          ) : hasImage ? (
            <span className="r-scope-pill" data-testid="composer-scope-pill">
              <span className="r-scope-pill-text">
                {t('图示 · {0}', imageContext?.image?.alt || t('已选图片'))}
              </span>
              <button
                type="button"
                data-testid="clear-scope-btn"
                className="r-scope-clear-btn"
                aria-label={t('清除图示')}
                onClick={clearImageContext}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M18 6L6 18M6 6l12 12" />
                </svg>
              </button>
            </span>
          ) : (
            <span className="r-muted-text" style={{ fontWeight: 500 }}>
              {t('依据：整篇正文')}
            </span>
          )}

          {hasImage && !activeAnswerTask && (
            <button
              type="button"
              data-testid="explain-image-btn"
              className="r-btn r-btn-ghost r-btn-sm"
              onClick={() => void sendQuestion('', { scope: 'image', intent: 'explain' })}
            >
              {t('解读图示')}
            </button>
          )}

          {activeAnswerTask && (
            <span className="r-muted-text">{t('生成中…')}</span>
          )}
        </div>

        <textarea
          ref={textareaRef}
          id="composer-input"
          data-testid="composer-input"
          className="r-composer-textarea"
          rows={2}
          placeholder={t('围绕当前文章提问…')}
          value={draft}
          onChange={(event) => {
            setDraft(event.target.value);
            resizeTextarea();
          }}
          onKeyDown={handleKeyDown}
        />

        <div className="r-composer-footer" data-testid="composer-footer">
          <div className="r-composer-toggles">
            <button
              type="button"
              data-testid="composer-web-btn"
              className="r-composer-toggle"
              aria-pressed={webSearch}
              data-tone="primary"
              title={t('联网补充')}
              onClick={() => setWebSearch(!webSearch)}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                <circle cx="12" cy="12" r="9" />
                <ellipse cx="12" cy="12" rx="4" ry="9" />
                <path d="M3 12h18" />
              </svg>
              <span>{t('联网')}</span>
            </button>

            {capabilities.knowledgeAugmentedAsk && (
              <button
                type="button"
                data-testid="composer-kb-btn"
                className="r-composer-toggle"
                aria-pressed={useKb}
                data-tone="evidence"
                title={t('结合个人知识库')}
                onClick={() => setUseKb(!useKb)}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20" />
                  <path d="M6.5 2H20v20H6.5A2.5 2.5 0 0 1 4 19.5v-15A2.5 2.5 0 0 1 6.5 2z" />
                </svg>
                <span>{t('知识库')}</span>
              </button>
            )}
          </div>

          <div className="r-composer-right">
            <div className="r-pill-anchor" ref={menuAnchorRef}>
              <button
                type="button"
                data-testid="composer-model-btn"
                className="r-model-menu-btn"
                aria-expanded={modelMenuOpen}
                onClick={() => setModelMenuOpen((open) => !open)}
              >
                <span className="r-model-menu-label r-mono">{activeModelLabel}</span>
                <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M6 9l6 6 6-6" />
                </svg>
              </button>

              {modelMenuOpen && (
                <div
                  data-testid="composer-model-popover"
                  className="r-popover r-popover-up"
                  role="dialog"
                  aria-label={t('模型与思考设置')}
                >
                  <div className="r-popover-title">{t('选择模型')}</div>
                  <div className="r-popover-stack">
                    {capabilities.canConnectPlatform && account.connected && (
                      <button
                        type="button"
                        className="r-popover-opt"
                        aria-pressed={readingMode === 'platform'}
                        onClick={() => {
                          void setReadingMode('platform');
                          setModelMenuOpen(false);
                        }}
                      >
                        <span>{t('平台 AI')}</span>
                        <span className="r-popover-opt-sub">{t('连接器')}</span>
                      </button>
                    )}

                    {localModels.map((modelName) => {
                      const isActive =
                        readingMode === 'local' && provider?.model === modelName;
                      return (
                        <button
                          key={modelName}
                          type="button"
                          data-model-id={modelName}
                          className="r-popover-opt r-mono"
                          aria-pressed={isActive}
                          onClick={() => {
                            void setReadingMode('local');
                            void setProviderModel(modelName);
                            setModelMenuOpen(false);
                          }}
                        >
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                            {modelName}
                          </span>
                          {isActive && (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                              <path d="M20 6L9 17l-5-5" />
                            </svg>
                          )}
                        </button>
                      );
                    })}

                    <button
                      type="button"
                      className="r-link-btn"
                      style={{ paddingLeft: 10, paddingTop: 6 }}
                      onClick={() => {
                        setModelMenuOpen(false);
                        setActiveTab('settings');
                      }}
                    >
                      {capabilities.canConnectPlatform ? t('管理模型与连接器') : t('管理模型')}
                    </button>
                  </div>

                  <div className="r-popover-section">
                    <label className="r-popover-row" htmlFor="composer-reasoning-select">
                      <span className="r-muted-text">{t('思考强度')}</span>
                      <select
                        id="composer-reasoning-select"
                        data-testid="composer-reasoning-select"
                        className="r-select"
                        disabled={reasoningDisabled}
                        title={reasoningDisabled ? t('当前模型的思考强度由服务商决定。') : undefined}
                        value={reasoningMode}
                        onChange={(event) => void setReasoningMode(event.target.value)}
                      >
                        <option value="auto">{t('自动')}</option>
                        <option value="low">{t('低')}</option>
                        <option value="medium">{t('中')}</option>
                        <option value="high">{t('高')}</option>
                      </select>
                    </label>
                  </div>
                </div>
              )}
            </div>

            {activeAnswerTask ? (
              <button
                type="button"
                data-testid="composer-stop-btn"
                className="r-send-btn is-stop"
                title={t('停止回答')}
                aria-label={t('停止回答')}
                onClick={stopAnswer}
              >
                <svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                  <rect x="6" y="6" width="12" height="12" rx="2" />
                </svg>
              </button>
            ) : (
              <button
                type="button"
                data-testid="composer-send-btn"
                className="r-send-btn"
                title={t('发送问题')}
                aria-label={t('发送问题')}
                disabled={!draft.trim() || !pageContext?.url}
                onClick={handleSend}
              >
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                  <path d="M12 19V5M5 12l7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
