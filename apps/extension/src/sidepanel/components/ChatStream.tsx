import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { renderMarkdown, streamingAnswerText } from '../../lib/markdown-renderer.js';
import { useReader } from '../state/ReaderContext.tsx';
import { ChatTurn } from './ChatTurn.tsx';

const STARTER_PROMPTS = [
  '文章讲了什么？',
  '核心取舍是什么？',
];

const FOLLOWUP_PROMPTS = [
  '用一个具体例子说明刚才的结论。',
  '这篇文章有哪些隐含前提？',
  '请把回答压缩成实现检查清单。',
];

export function ChatStream() {
  const {
    pageContext,
    activationNeeded,
    sessionStale,
    turns,
    activeAnswerTask,
    sendQuestion,
    activateCurrentPage,
    openDemoArticle,
  } = useReader();

  const [openEvidenceIds, setOpenEvidenceIds] = useState<Set<string>>(() => new Set());
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const pendingMarkdownRef = useRef<HTMLDivElement | null>(null);

  const toggleEvidence = (turnId: string) => {
    setOpenEvidenceIds((prev) => {
      const next = new Set(prev);
      if (next.has(turnId)) next.delete(turnId);
      else next.add(turnId);
      return next;
    });
  };

  const streamedPreview = useMemo(
    () => (activeAnswerTask?.streamedText ? streamingAnswerText(activeAnswerTask.streamedText) : ''),
    [activeAnswerTask?.streamedText],
  );

  useEffect(() => {
    if (!pendingMarkdownRef.current) return;
    renderMarkdown(pendingMarkdownRef.current, streamedPreview, { streaming: true });
  }, [streamedPreview]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns.length, activeAnswerTask?.id, streamedPreview]);

  const pairedQuestions = useMemo(() => {
    const map = new Map<string, string>();
    let lastUser = '';
    for (const turn of turns) {
      if (turn.role === 'user') {
        lastUser = turn.content;
      } else if (turn.role === 'assistant') {
        map.set(turn.id, lastUser);
      }
    }
    return map;
  }, [turns]);

  return (
    <div
      id="chat-scroll"
      ref={scrollRef}
      data-testid="chat-stream"
      className="r-chat-stream r-scroll"
    >
      {sessionStale && (
        <div
          className="r-stale-banner"
          data-testid="stale-session-banner"
          role="status"
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
            <path d="M12 9v4M12 17h.01" />
          </svg>
          <span>{t('页面内容已变化，旧讨论和锚点可能已失效')}</span>
        </div>
      )}

      {!pageContext?.url && (
        <div className="r-card r-activation-card" data-testid="activation-prompt">
          <div className="r-card-head">
            <span className="r-card-title">
              {activationNeeded?.reason === 'unsupported'
                ? t('当前页面不支持阅读')
                : activationNeeded
                  ? t('需要启用当前站点')
                  : t('打开一个网页后开始阅读')}
            </span>
          </div>
          <p className="r-card-desc">
            {activationNeeded?.reason === 'unsupported'
              ? t('当前页面不支持阅读，请切换到公开文章、文档或 GitHub 页面。')
              : activationNeeded
                ? t('点击启用此站点以读取正文、划词解释或进行全文翻译。')
                : t('点击上方“翻译”或“总结”，或在文章中划词提问。')}
          </p>
          <div className="r-row" style={{ marginTop: 12, flexWrap: 'wrap' }}>
            {activationNeeded?.reason !== 'unsupported' && (
              <button
                type="button"
                data-testid="activate-site-btn"
                className="r-btn r-btn-primary"
                onClick={() => void activateCurrentPage()}
              >
                {activationNeeded ? t('点击启用此站点') : t('读取当前页面')}
              </button>
            )}
            <button
              type="button"
              data-testid="open-demo-btn"
              className="r-btn r-btn-ghost"
              onClick={() => void openDemoArticle()}
            >
              {t('打开示例文章')}
            </button>
          </div>
        </div>
      )}

      {pageContext?.url && turns.length === 0 && !activeAnswerTask && (
        <div className="r-card r-starter-card" data-testid="study-empty-starter">
          <div className="r-card-title">{t('一起读懂这篇文章')}</div>
          <p className="r-card-desc">
            {t('直接提问，或先总结、翻译。选中原文后，可以只聊那一段。')}
          </p>
          <div className="r-chip-row">
            {STARTER_PROMPTS.map((prompt) => (
              <button
                key={prompt}
                type="button"
                className="r-followup-chip"
                onClick={() => void sendQuestion(t(prompt))}
              >
                {t(prompt)}
              </button>
            ))}
          </div>
        </div>
      )}

      {turns.length > 0 && (
        <div className="r-chat-messages">
          {turns.map((turn) => (
            <ChatTurn
              key={turn.id}
              turn={turn}
              userQuestion={pairedQuestions.get(turn.id)}
              evidenceOpen={openEvidenceIds.has(turn.id)}
              onToggleEvidence={() => toggleEvidence(turn.id)}
            />
          ))}
        </div>
      )}

      {activeAnswerTask && (
        <div className="r-pending-turn" data-testid="pending-answer">
          <article className="r-turn r-turn-user">
            <div className="r-user-bubble">
              <div className="r-user-text">{activeAnswerTask.userMessage}</div>
            </div>
          </article>
          <div className="r-pending-assistant">
            <div className="r-pending-status" role="status" aria-live="polite">
              <span className="r-pending-dot" aria-hidden="true" />
              <span>{activeAnswerTask.statusText}</span>
            </div>
            {streamedPreview && (
              <div ref={pendingMarkdownRef} className="r-markdown-body" />
            )}
          </div>
        </div>
      )}

      {pageContext?.url && turns.length > 0 && !activeAnswerTask && (
        <div className="r-followup-row" data-testid="followup-chips">
          {FOLLOWUP_PROMPTS.map((prompt) => (
            <button
              key={prompt}
              type="button"
              className="r-followup-chip"
              onClick={() => void sendQuestion(t(prompt))}
            >
              {t(prompt)}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
