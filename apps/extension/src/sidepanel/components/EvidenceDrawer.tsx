import React from 'react';
import { t } from '../../lib/i18n.js';
import type { SourceAnchor, TurnStructuredMeta } from '../../backend/types.ts';

export interface EvidenceDrawerProps {
  turnId: string;
  structured?: TurnStructuredMeta | null;
  open: boolean;
  onToggle: () => void;
  onLocateEvidence: (anchor?: SourceAnchor) => void;
  onCopyQuote: (quote: string) => void;
}

export function EvidenceDrawer({
  turnId,
  structured,
  open,
  onToggle,
  onLocateEvidence,
  onCopyQuote,
}: EvidenceDrawerProps) {
  if (!structured) return null;

  const evidence = Array.isArray(structured.evidence) ? structured.evidence : [];
  const limitations = Array.isArray(structured.limitations) ? structured.limitations.filter(Boolean) : [];
  const warnings = Array.isArray(structured.warnings) ? structured.warnings.filter(Boolean) : [];
  const background = typeof structured.background === 'string' ? structured.background.trim() : '';
  const inference = typeof structured.inference === 'string' ? structured.inference.trim() : '';

  const hasContent =
    evidence.length > 0 ||
    limitations.length > 0 ||
    warnings.length > 0 ||
    Boolean(background) ||
    Boolean(inference);

  if (!hasContent) return null;

  return (
    <div className="r-evidence-wrap">
      <button
        type="button"
        data-testid={`evidence-toggle-${turnId}`}
        className="r-evidence-pill"
        data-open={open ? 'true' : 'false'}
        aria-expanded={open}
        onClick={onToggle}
      >
        <span className="r-tnum">
          {t('{0} 条原文证据 · {1} 项边界', evidence.length, limitations.length)}
        </span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.6"
          className={`r-chevron ${open ? 'is-open' : ''}`}
          aria-hidden="true"
        >
          <path d="M6 9l6 6 6-6" />
        </svg>
      </button>

      {open && (
        <div
          data-testid={`evidence-drawer-${turnId}`}
          className="r-evidence-drawer"
        >
          {evidence.length > 0 && (
            <div className="r-evidence-section">
              <div className="r-evidence-label" data-tone="evidence">
                {t('原文证据（点击段落跳转定位）')}
              </div>
              <div className="r-evidence-list">
                {evidence.map((ev, index) => {
                  const anchor: SourceAnchor | undefined = ev.anchor?.quote
                    ? ev.anchor
                    : ev.quote
                      ? { quote: ev.quote }
                      : undefined;
                  return (
                    <div
                      key={`${turnId}-ev-${index}`}
                      data-testid={`evidence-item-${turnId}-${index + 1}`}
                      className="r-evidence-card"
                    >
                      <div className="r-evidence-card-head">
                        <button
                          type="button"
                          data-testid={`evidence-locate-${turnId}-${index + 1}`}
                          className="r-evidence-locate-btn"
                          onClick={() => onLocateEvidence(anchor)}
                        >
                          <span className="r-evidence-claim">
                            [{index + 1}] {ev.claim || t('原文摘录')}
                          </span>
                          <span className="r-evidence-jump">
                            {t('原文')}
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                              <path d="M7 17L17 7M7 7h10v10" />
                            </svg>
                          </span>
                        </button>
                        <button
                          type="button"
                          data-testid={`evidence-copy-${turnId}-${index + 1}`}
                          className="r-icon-btn"
                          style={{ width: 24, height: 24 }}
                          title={t('复制摘录')}
                          aria-label={t('复制摘录')}
                          onClick={() => onCopyQuote(ev.quote)}
                        >
                          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
                            <rect x="9" y="9" width="13" height="13" rx="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                        </button>
                      </div>
                      <p className="r-evidence-quote">“{ev.quote}”</p>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {background && (
            <div className="r-evidence-section r-evidence-divider">
              <div className="r-evidence-label" data-tone="secondary">
                {t('必要背景')}
              </div>
              <p className="r-evidence-text">{background}</p>
            </div>
          )}

          {inference && (
            <div className="r-evidence-section r-evidence-divider">
              <div className="r-evidence-label" data-tone="inference">
                {t('AI 推断')}
              </div>
              <p className="r-evidence-text">{inference}</p>
            </div>
          )}

          {limitations.length > 0 && (
            <div className="r-evidence-section r-evidence-divider">
              <div className="r-evidence-label" data-tone="limit">
                {t('适用条件与未知项')}
              </div>
              <ul className="r-evidence-bullets">
                {limitations.map((item, idx) => (
                  <li key={`${turnId}-lim-${idx}`}>{item}</li>
                ))}
              </ul>
            </div>
          )}

          {warnings.length > 0 && (
            <div className="r-evidence-section r-evidence-divider">
              <div className="r-evidence-label" data-tone="danger">
                {t('警告')}
              </div>
              <ul className="r-evidence-bullets r-evidence-warnings">
                {warnings.map((item, idx) => (
                  <li key={`${turnId}-warn-${idx}`}>{t(item)}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
