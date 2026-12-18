import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { renderMarkdown } from '../../lib/markdown-renderer.js';
import { answerCitationText, readingAnswerText } from '../../lib/reader-core.js';
import type { ReadingTurn, SourceAnchor } from '../../backend/types.ts';
import { useReader } from '../state/ReaderContext.tsx';
import { EvidenceDrawer } from './EvidenceDrawer.tsx';

export interface ChatTurnProps {
  turn: ReadingTurn;
  userQuestion?: string;
  evidenceOpen: boolean;
  onToggleEvidence: () => void;
}

export function ChatTurn({
  turn,
  userQuestion,
  evidenceOpen,
  onToggleEvidence,
}: ChatTurnProps) {
  const {
    pageContext,
    pageBrief,
    notes,
    capabilities,
    account,
    syncPrefs,
    locateEvidence,
    saveTurnKnowledge,
    updateKnowledgeNote,
    openDeepResearch,
    showToast,
  } = useReader();

  const answerRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLTextAreaElement | null>(null);
  const tagsInputRef = useRef<HTMLInputElement | null>(null);
  const prevEditorOpenRef = useRef(false);

  const [noteEditorOpen, setNoteEditorOpen] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [tagsDraft, setTagsDraft] = useState('');
  const [savingNote, setSavingNote] = useState(false);

  const displayText = useMemo(
    () => readingAnswerText(turn.structured?.answer || turn.content),
    [turn.structured?.answer, turn.content],
  );

  const evidence = useMemo(
    () => (Array.isArray(turn.structured?.evidence) ? turn.structured.evidence : []),
    [turn.structured?.evidence],
  );

  const savedRecord = useMemo(
    () => (turn.savedInsightId ? notes.find((item) => item.id === turn.savedInsightId) ?? null : null),
    [notes, turn.savedInsightId],
  );

  const isSaved = Boolean(turn.savedInsightId);

  useEffect(() => {
    if (turn.role !== 'assistant' || !answerRef.current) return;
    renderMarkdown(answerRef.current, displayText);
    const fallbackUrl = pageContext?.url || '';
    answerRef.current.querySelectorAll('[data-reader-citation]').forEach((refEl) => {
      const index = Number(refEl.getAttribute('data-reader-citation')) - 1;
      const item = Number.isInteger(index) && index >= 0 ? evidence[index] : undefined;
      const resolvedHref = item?.url || fallbackUrl;
      if (resolvedHref && /^https?:\/\//iu.test(resolvedHref)) {
        (refEl as HTMLAnchorElement).href = resolvedHref;
      }
    });
  }, [turn.role, displayText, evidence, pageContext?.url]);

  useEffect(() => {
    const wasOpen = prevEditorOpenRef.current;
    prevEditorOpenRef.current = noteEditorOpen;
    if (!wasOpen && noteEditorOpen) {
      setNoteDraft(savedRecord?.note ?? '');
      setTagsDraft(Array.isArray(savedRecord?.tags) ? savedRecord.tags.join(', ') : '');
    }
  }, [noteEditorOpen, savedRecord?.note, savedRecord?.tags]);

  if (turn.role === 'user') {
    return (
      <article className="r-turn r-turn-user" data-turn-id={turn.id} data-role="user">
        <div className="r-user-bubble">
          {turn.scopeLabel && (
            <div className="r-turn-scope">
              {t('基于：')}
              {turn.scopeLabel}
            </div>
          )}
          <div className="r-user-text">{turn.content}</div>
        </div>
      </article>
    );
  }

  const handleAnswerClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const citation = target?.closest?.('[data-reader-citation]') as HTMLElement | null;
    if (!citation) return;
    event.preventDefault();
    const index = Number(citation.getAttribute('data-reader-citation')) - 1;
    const item = Number.isInteger(index) && index >= 0 ? evidence[index] : undefined;
    if (!item) return;
    const anchor: SourceAnchor | undefined = item.anchor?.quote
      ? item.anchor
      : item.quote
        ? { quote: item.quote }
        : undefined;
    if (anchor) {
      void locateEvidence(anchor);
    }
  };

  const copyText = async (text: string, okMessage: string) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      showToast(okMessage, 'success');
    } catch {
      showToast(t('浏览器没有开放剪贴板权限，请手动选择回答复制。'), 'warning');
    }
  };

  const handleCopyAnswer = () => {
    const lines = [
      answerCitationText(
        {
          answer: displayText,
          evidence,
        },
        { url: pageContext?.url || '', translate: t },
      ),
    ];
    if (turn.searchStatus === 'unavailable') {
      lines.push('', t('联网搜索暂不可用，本次依据原文回答，未核实最新网络信息。'));
    }
    if (turn.webSources?.length) {
      lines.push(
        '',
        t('网络来源 · 搜索摘要'),
        ...turn.webSources.map((src, idx) => `[W${idx + 1}] ${src.title} ${src.url}`),
      );
    }
    if (turn.structured?.inference) {
      lines.push('', t('AI 推断：{0}', turn.structured.inference));
    }
    void copyText(lines.join('\n').trim(), t('已复制回答与引文出处'));
  };

  const handleSaveOrToggleNote = () => {
    if (!isSaved) {
      setNoteEditorOpen(true);
      void saveTurnKnowledge(turn.id);
      return;
    }
    setNoteEditorOpen((open) => !open);
  };

  const handleCommitNote = async () => {
    const rawNote = noteInputRef.current?.value ?? noteDraft;
    const rawTags = tagsInputRef.current?.value ?? tagsDraft;
    const parsedTags = rawTags
      .split(/[,，]/u)
      .map((tag) => tag.trim())
      .filter(Boolean);
    const targetId = turn.savedInsightId;
    if (!targetId) return;

    setSavingNote(true);
    try {
      await updateKnowledgeNote(targetId, rawNote, parsedTags);
      setNoteEditorOpen(false);
    } finally {
      setSavingNote(false);
    }
  };

  const webSources = Array.isArray(turn.webSources) ? turn.webSources : [];

  return (
    <article className="r-turn r-turn-assistant" data-turn-id={turn.id} data-role="assistant">
      <div
        ref={answerRef}
        data-testid={`turn-answer-${turn.id}`}
        className="r-markdown-body"
        onClick={handleAnswerClick}
      />

      <EvidenceDrawer
        turnId={turn.id}
        structured={turn.structured}
        open={evidenceOpen}
        onToggle={onToggleEvidence}
        onLocateEvidence={(anchor) => void locateEvidence(anchor)}
        onCopyQuote={(quote) => void copyText(quote, t('已复制原文摘录'))}
      />

      {turn.searchStatus === 'unavailable' && (
        <p className="r-search-status" data-tone="warning">
          {t('联网搜索暂不可用，本次依据原文回答，未核实最新网络信息。')}
        </p>
      )}

      {turn.searchStatus === 'skipped' && (
        <p className="r-search-status" data-tone="muted">
          {t('当前问题可直接由原文回答，未触发联网搜索。')}
        </p>
      )}

      {webSources.length > 0 && (
        <div className="r-web-sources" data-testid={`web-sources-${turn.id}`}>
          <div className="r-web-sources-title">{t('网络来源')}</div>
          <div className="r-web-sources-list">
            {webSources.map((src, index) => (
              <a
                key={`${turn.id}-ws-${index}`}
                href={src.url}
                target="_blank"
                rel="noreferrer noopener"
                className="r-web-source-link"
              >
                <span className="r-mono">[W{index + 1}]</span>
                <span className="r-web-source-name">{src.title || src.url}</span>
              </a>
            ))}
          </div>
        </div>
      )}

      <div className="r-turn-actions">
        <button
          type="button"
          data-testid={`copy-turn-${turn.id}`}
          className="r-turn-action-btn"
          onClick={handleCopyAnswer}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <rect x="9" y="9" width="13" height="13" rx="2" />
            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
          </svg>
          <span>{t('复制')}</span>
        </button>

        <button
          type="button"
          data-testid={`save-turn-${turn.id}`}
          className="r-turn-action-btn"
          data-saved={isSaved ? 'true' : 'false'}
          aria-expanded={isSaved ? noteEditorOpen : undefined}
          onClick={handleSaveOrToggleNote}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
            <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z" />
          </svg>
          <span>{isSaved ? t('已存 · 补充笔记') : t('存为知识卡')}</span>
        </button>

        {capabilities.launchDeepResearch && (
          <button
            type="button"
            data-testid={`deep-research-turn-${turn.id}`}
            className="r-turn-action-btn"
            onClick={() =>
              void openDeepResearch({
                prompt: userQuestion || pageContext?.title || '',
                quote: evidence[0]?.quote,
                radarSummaryId: pageBrief?.radar?.summaryId,
              })
            }
          >
            <span>{t('深入调研')}</span>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="M7 17L17 7M7 7h10v10" />
            </svg>
          </button>
        )}

        {isSaved && capabilities.remoteKnowledgeSync && (
          <span className="r-turn-sync-badge">
            {savedRecord?.source === 'synced' ||
            (!savedRecord && capabilities.remoteKnowledgeSync && account.connected && syncPrefs.remoteKnowledgeSync)
              ? t('已同步研究库')
              : t('已存本地')}
          </span>
        )}
      </div>

      {noteEditorOpen && (
        <div className="r-inline-note-editor" data-testid={`inline-note-editor-${turn.id}`}>
          <div className="r-inline-note-title">{t('补充笔记与标签')}</div>
          <textarea
            ref={noteInputRef}
            data-testid={`inline-note-input-${turn.id}`}
            className="r-inline-note-textarea"
            rows={2}
            placeholder={t('记下你自己的判断或待验证点…')}
            value={noteDraft}
            onChange={(event) => setNoteDraft(event.target.value)}
          />
          <input
            ref={tagsInputRef}
            type="text"
            data-testid={`inline-tags-input-${turn.id}`}
            className="r-input r-inline-tags-input"
            placeholder={t('标签（逗号分隔）')}
            value={tagsDraft}
            onChange={(event) => setTagsDraft(event.target.value)}
          />
          <div className="r-inline-note-actions">
            <button
              type="button"
              data-testid={`cancel-note-${turn.id}`}
              className="r-btn r-btn-ghost r-btn-sm"
              onClick={() => setNoteEditorOpen(false)}
            >
              {t('收起')}
            </button>
            <button
              type="button"
              data-testid={`commit-note-${turn.id}`}
              className="r-btn r-btn-primary r-btn-sm"
              disabled={savingNote}
              onClick={() => void handleCommitNote()}
            >
              {savingNote ? t('更新中…') : t('更新卡片')}
            </button>
          </div>
        </div>
      )}
    </article>
  );
}
