import React, { useMemo, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { readerStore } from '../../lib/reader-store.js';
import { useReader } from '../state/ReaderContext.tsx';

function formatWordCount(wordCount?: number, bodyLength?: number): string {
  const count = Number(wordCount) > 0 ? Number(wordCount) : Number(bodyLength) > 0 ? Number(bodyLength) : 0;
  if (!count) return '';
  if (count >= 1000) {
    return t('{0}k 字', (count / 1000).toFixed(1));
  }
  return t('{0} 字', count);
}

function radarTierLabel(tier: 'deep_read' | 'skim' | 'noise' | null): string {
  if (tier === 'deep_read') return t('精读');
  if (tier === 'skim') return t('速读');
  if (tier === 'noise') return t('噪声');
  return t('已收录');
}

export function ContextRibbon() {
  const {
    pageContext,
    activationNeeded,
    capabilities,
    pageBrief,
    notes,
    setActiveTab,
    locateEvidence,
    submitCurrentPageToRadar,
    openDeepResearch,
    openPlatformUrl,
  } = useReader();

  const [drawerOpen, setDrawerOpen] = useState(false);
  const [submittingRadar, setSubmittingRadar] = useState(false);

  const pageNotes = useMemo(() => {
    const currentUrl = pageContext?.url;
    if (!currentUrl) return [];
    const currentKey = readerStore.knowledgePageKey(currentUrl);
    const matching = notes.filter((item) => {
      if (!item.url) return false;
      const itemKey = readerStore.knowledgePageKey(item.url);
      return Boolean(currentKey && itemKey && currentKey === itemKey);
    });
    if (matching.length > 0) return matching;
    return (pageBrief?.relatedNotes || []).filter((item) => item.matchReason === '同一来源');
  }, [notes, pageBrief?.relatedNotes, pageContext?.url]);

  const countLabel = formatWordCount(pageContext?.wordCount, pageContext?.body?.length);
  const statusTone = pageContext?.url
    ? 'ready'
    : activationNeeded
      ? 'warning'
      : 'idle';

  const relatedNotes = pageBrief?.relatedNotes ?? [];
  const radar = pageBrief?.radar ?? null;

  let pillLabel = '';
  if (!capabilities.radarBrief) {
    pillLabel = t('本页笔记 {0}', pageNotes.length);
  } else if (radar) {
    pillLabel = t('雷达 · {0} · 关联 {1}', radarTierLabel(radar.tier), relatedNotes.length);
  } else if (capabilities.submitRadar) {
    pillLabel = t('未收录 · 提交雷达');
  } else {
    pillLabel = t('关联 {0}', relatedNotes.length);
  }

  const handleSubmitRadar = async () => {
    if (submittingRadar) return;
    setSubmittingRadar(true);
    try {
      await submitCurrentPageToRadar();
    } finally {
      setSubmittingRadar(false);
    }
  };

  return (
    <section
      className="r-context-ribbon"
      data-testid="context-ribbon"
      aria-label={t('当前网页上下文')}
    >
      <div className="r-context-ribbon-row">
        <div className="r-context-page-meta">
          <span className="r-status-dot" data-tone={statusTone} aria-hidden="true" />
          <span className="r-context-page-title" title={pageContext?.title || pageContext?.url || ''}>
            {pageContext?.title || pageContext?.url || t('未打开网页')}
          </span>
          {countLabel && <span className="r-context-word-count r-tnum">{countLabel}</span>}
        </div>

        <button
          id="context-ribbon-btn"
          type="button"
          data-testid="context-ribbon-btn"
          className="r-ribbon-pill"
          data-tone={
            capabilities.radarBrief
              ? radar
                ? 'primary'
                : 'muted'
              : pageNotes.length > 0
                ? 'evidence'
                : 'muted'
          }
          aria-expanded={drawerOpen}
          onClick={() => setDrawerOpen((open) => !open)}
        >
          <span>{pillLabel}</span>
          <svg
            width="12"
            height="12"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            className={`r-chevron ${drawerOpen ? 'is-open' : ''}`}
            aria-hidden="true"
          >
            <path d="M6 9l6 6 6-6" />
          </svg>
        </button>
      </div>

      {drawerOpen && (
        <div id="context-drawer" data-testid="context-drawer" className="r-context-drawer">
          {!capabilities.radarBrief ? (
            <>
              <div className="r-drawer-head">
                <span className="r-drawer-title">{t('本页已保存笔记（本地）')}</span>
                <button
                  type="button"
                  data-testid="drawer-to-library-btn"
                  className="r-link-btn"
                  onClick={() => setActiveTab('library')}
                >
                  {t('在知识库查看')}
                </button>
              </div>
              {pageNotes.length > 0 ? (
                <div className="r-drawer-list">
                  {pageNotes.map((item) => {
                    const anchor = 'anchor' in item ? item.anchor : undefined;
                    const docVersion =
                      ('documentVersion' in item ? item.documentVersion : undefined) ??
                      ('document' in item ? (item as any).document?.version : undefined) ??
                      null;
                    const isOlderVersion = Boolean(
                      docVersion && pageContext?.contentHash && docVersion !== pageContext.contentHash,
                    );
                    return (
                      <button
                        key={item.id}
                        type="button"
                        className="r-drawer-note-item"
                        onClick={() => {
                          if (anchor?.quote) {
                            void locateEvidence(anchor);
                          } else {
                            setActiveTab('library');
                          }
                        }}
                      >
                        <span className="r-drawer-note-title">
                          {item.title || t('未命名摘录')}
                          {isOlderVersion && (
                            <span className="r-drawer-match-badge" style={{ marginLeft: 6 }}>
                              {t('旧版本')}
                            </span>
                          )}
                        </span>
                        <span className="r-drawer-note-action">
                          {anchor?.quote ? t('定位') : t('查看')}
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <path d="M7 17L17 7M7 7h10v10" />
                          </svg>
                        </span>
                      </button>
                    );
                  })}
                </div>
              ) : (
                <p className="r-muted-text" style={{ margin: 0 }}>
                  {t('暂无本页笔记，划词或点击回答旁的“存为知识卡”即可沉淀到本地。')}
                </p>
              )}
            </>
          ) : (
            <>
              <div className="r-drawer-card">
                {radar ? (
                  <>
                    <div className="r-drawer-head">
                      <div className="r-drawer-badges">
                        <span className="r-badge-primary">{radarTierLabel(radar.tier)}</span>
                        {radar.topics.slice(0, 3).map((topic) => (
                          <span key={topic.id} className="r-topic-chip">
                            {topic.name}
                          </span>
                        ))}
                      </div>
                      <span className="r-muted-text">{t('雷达收录')}</span>
                    </div>
                    {radar.interpretation && (
                      <p className="r-drawer-interp">
                        {t('雷达判断：')}
                        {radar.interpretation}
                      </p>
                    )}
                    <div className="r-drawer-actions">
                      <button
                        type="button"
                        data-testid="open-radar-detail-btn"
                        className="r-link-btn"
                        onClick={() => void openPlatformUrl(radar.detailUrl)}
                      >
                        {t('打开雷达详情')}
                        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                          <path d="M7 17L17 7M7 7h10v10" />
                        </svg>
                      </button>
                      {capabilities.launchDeepResearch && (
                        <button
                          type="button"
                          data-testid="ribbon-deep-research-btn"
                          className="r-link-btn r-link-btn-evidence"
                          onClick={() =>
                            void openDeepResearch({
                              radarSummaryId: radar.summaryId,
                              prompt: pageContext?.title || '',
                            })
                          }
                        >
                          {t('发起深入调研')}
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <path d="M7 17L17 7M7 7h10v10" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </>
                ) : (
                  <div className="r-drawer-unindexed">
                    <p className="r-muted-text" style={{ margin: 0 }}>
                      {pageContext?.url ? t('当前网页尚未收录到技术雷达。') : t('打开公开网页后可提交至技术雷达。')}
                    </p>
                    <div className="r-drawer-actions">
                      {capabilities.submitRadar && (
                        <button
                          type="button"
                          data-testid="submit-radar-btn"
                          className="r-btn r-btn-secondary r-btn-sm"
                          disabled={!pageContext?.url || submittingRadar}
                          onClick={() => void handleSubmitRadar()}
                        >
                          {submittingRadar ? t('提交中…') : t('提交到雷达')}
                        </button>
                      )}
                      {capabilities.launchDeepResearch && pageContext?.url && (
                        <button
                          type="button"
                          data-testid="ribbon-deep-research-btn"
                          className="r-link-btn r-link-btn-evidence"
                          onClick={() => void openDeepResearch({ prompt: pageContext?.title || '' })}
                        >
                          {t('发起深入调研')}
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <path d="M7 17L17 7M7 7h10v10" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {relatedNotes.length > 0 && (
                <div className="r-drawer-list">
                  <div className="r-drawer-title">{t('关联的历史知识卡（同来源 / 同专题）')}</div>
                  {relatedNotes.map((note) => (
                    <div key={note.id} className="r-drawer-related-item">
                      <div className="r-drawer-note-title">{note.title}</div>
                      <span className="r-drawer-match-badge">{t(note.matchReason)}</span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
      )}
    </section>
  );
}
