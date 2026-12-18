import React, { useEffect, useMemo, useRef, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { renderMarkdown } from '../../lib/markdown-renderer.js';
import { exportSingleRecord } from '../../lib/export-formats.js';
import { libraryFacets, libraryItem } from '../../lib/reader-library.js';
import { readerStore } from '../../lib/reader-store.js';
import type { KnowledgeRecord, SessionSummary } from '../../backend/types.ts';
import {
  useReader,
  type LibraryAnswerResult,
  type LibraryExportFormat,
} from '../state/ReaderContext.tsx';
import { TagManagerInline } from './TagManagerInline.tsx';

type LibrarySubTab = 'notes' | 'sessions';

function hostnameOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
}

function formatShortDate(value: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return '';
  const d = new Date(time);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function scopeLabelForSession(scope: SessionSummary['discussionScope']): string {
  if (scope === 'page') return t('整篇');
  if (scope === 'image') return t('图示');
  return t('选段');
}

function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const tags: string[] = [];
  for (const part of raw.split(/[,，]/u)) {
    const clean = part.trim();
    if (!clean) continue;
    const key = clean.normalize('NFKC').toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    tags.push(clean);
    if (tags.length >= 10) break;
  }
  return tags;
}

export function LibraryView() {
  const {
    notes,
    sessions,
    capabilities,
    account,
    syncPrefs,
    readingMode,
    pageContext,
    deletedUndoCount,
    deleteKnowledge,
    undoDeleteKnowledge,
    updateKnowledgeNote,
    locateEvidence,
    openPlatformUrl,
    resumeSession,
    askLibrary,
    exportLibraryNotes,
    showToast,
  } = useReader();

  const [subTab, setSubTab] = useState<LibrarySubTab>('notes');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedTag, setSelectedTag] = useState('');
  const [tagManagerOpen, setTagManagerOpen] = useState(false);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [editNoteDraft, setEditNoteDraft] = useState('');
  const [editTagsDraft, setEditTagsDraft] = useState('');
  const [savingNoteId, setSavingNoteId] = useState<string | null>(null);
  const [confirmDeleteNoteId, setConfirmDeleteNoteId] = useState<string | null>(null);

  const [askQuestion, setAskQuestion] = useState('');
  const [askingLibrary, setAskingLibrary] = useState(false);
  const [askResult, setAskResult] = useState<LibraryAnswerResult | null>(null);
  const askAnswerRef = useRef<HTMLDivElement | null>(null);

  const [exportingFormat, setExportingFormat] = useState<LibraryExportFormat | null>(null);

  const isConnectedMode = Boolean(
    capabilities.canConnectPlatform && account.connected && readingMode === 'platform',
  );
  const currentPageKey = pageContext?.url ? readerStore.knowledgePageKey(pageContext.url) : '';

  const topTags = useMemo(() => {
    const facets = libraryFacets(notes.map((item) => libraryItem('insight', item)));
    return facets.tags.slice(0, 8);
  }, [notes]);

  const filteredNotes = useMemo(() => {
    const q = searchQuery.trim().normalize('NFKC').toLowerCase();
    const tagKey = selectedTag.trim().normalize('NFKC').toLowerCase();
    return notes
      .filter((item) => {
        if (tagKey) {
          const hasTag = item.tags.some(
            (tag) => tag.normalize('NFKC').toLowerCase() === tagKey,
          );
          if (!hasTag) return false;
        }
        if (!q) return true;
        const haystack = [
          item.title,
          item.quote,
          item.note,
          item.aiAnswer || '',
          item.url,
          item.tags.join(' '),
        ]
          .join('\n')
          .normalize('NFKC')
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }, [notes, searchQuery, selectedTag]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().normalize('NFKC').toLowerCase();
    return [...sessions]
      .filter((session) => {
        if (!q) return true;
        const haystack = [
          session.title,
          session.url,
          session.deviceLabel || '',
          ...session.turns.map((turn) => turn.content),
        ]
          .join('\n')
          .normalize('NFKC')
          .toLowerCase();
        return haystack.includes(q);
      })
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
  }, [sessions, searchQuery]);

  useEffect(() => {
    if (!askAnswerRef.current) return;
    if (askResult?.ok && askResult.answer) {
      renderMarkdown(askAnswerRef.current, askResult.answer);
    } else {
      askAnswerRef.current.replaceChildren();
    }
  }, [askResult]);

  const handleAskLibrary = async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (askingLibrary) return;
    const question = askQuestion.trim() || searchQuery.trim();
    setAskingLibrary(true);
    try {
      const result = await askLibrary(question);
      setAskResult(result);
    } finally {
      setAskingLibrary(false);
    }
  };

  const handleLocateNote = (item: KnowledgeRecord) => {
    const itemKey = item.url ? readerStore.knowledgePageKey(item.url) : '';
    if (currentPageKey && itemKey && currentPageKey === itemKey && item.anchor?.quote) {
      void locateEvidence(item.anchor);
      return;
    }
    if (item.url) {
      void openPlatformUrl(item.url);
    }
  };

  const openInlineEdit = (item: KnowledgeRecord) => {
    setConfirmDeleteNoteId(null);
    if (editingNoteId === item.id) {
      setEditingNoteId(null);
      return;
    }
    setEditingNoteId(item.id);
    setEditNoteDraft(item.note || '');
    setEditTagsDraft(item.tags.join(', '));
  };

  const handleSaveInlineEdit = async (event: React.FormEvent, item: KnowledgeRecord) => {
    event.preventDefault();
    if (savingNoteId) return;
    setSavingNoteId(item.id);
    try {
      const saved = await updateKnowledgeNote(
        item.id,
        editNoteDraft,
        parseTagsInput(editTagsDraft),
      );
      if (saved) {
        setEditingNoteId(null);
      }
    } finally {
      setSavingNoteId(null);
    }
  };

  const handleCopySingle = async (item: KnowledgeRecord) => {
    const text = exportSingleRecord(libraryItem('insight', item), { includeTitle: true });
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        showToast(t('已复制这一条收藏。'), 'success');
        return;
      }
    } catch {
      // Fallback handled below
    }
    showToast(t('浏览器没有开放剪贴板权限，请手动选择内容复制。'), 'warning');
  };

  const handleExport = async (format: LibraryExportFormat) => {
    if (exportingFormat) return;
    const hasFilter = Boolean(searchQuery.trim() || selectedTag);
    if (hasFilter && filteredNotes.length === 0) {
      showToast(t('当前筛选条件下没有可导出的笔记。'), 'warning');
      return;
    }
    setExportingFormat(format);
    try {
      const list = hasFilter ? filteredNotes : notes;
      await exportLibraryNotes(format, list);
    } finally {
      setExportingFormat(null);
    }
  };

  const handleCitationClick = (url: string, id: unknown) => {
    const matched = notes.find((item) => item.id === id);
    if (matched) {
      handleLocateNote(matched);
      return;
    }
    if (url) {
      void openPlatformUrl(url);
    }
  };

  const handleAskMarkdownClick = (event: React.MouseEvent<HTMLDivElement>) => {
    const target = event.target as HTMLElement | null;
    const refEl = target?.closest?.('[data-reader-citation]') as HTMLElement | null;
    if (!refEl || !askResult?.citations.length) return;
    event.preventDefault();
    const num = Number(refEl.getAttribute('data-reader-citation'));
    const citation = askResult.citations.find((c) => c.number === num);
    if (citation) {
      handleCitationClick(citation.url, citation.id);
    }
  };

  return (
    <section
      id="tab-library"
      data-testid="library-view"
      className="r-library-view"
      aria-label={t('知识库')}
    >
      <div className="r-library-header">
        <div className="r-segmented-tabs r-library-subtabs" role="tablist" aria-label={t('知识库视图切换')}>
          <button
            type="button"
            role="tab"
            data-library-subtab="notes"
            className="r-tab-btn"
            aria-selected={subTab === 'notes'}
            onClick={() => setSubTab('notes')}
          >
            {t('笔记与摘录')} ({notes.length})
          </button>
          <button
            type="button"
            role="tab"
            data-library-subtab="sessions"
            className="r-tab-btn"
            aria-selected={subTab === 'sessions'}
            onClick={() => setSubTab('sessions')}
          >
            {t('阅读会话')} ({sessions.length})
          </button>
        </div>

        <div className="r-library-search-row">
          <div className="r-search-input-wrap">
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.6"
              className="r-search-icon"
              aria-hidden="true"
            >
              <circle cx="11" cy="11" r="7" />
              <path d="m20 20-3.5-3.5" />
            </svg>
            <input
              type="search"
              data-testid="library-search-input"
              className="r-input r-library-search-input"
              value={searchQuery}
              onChange={(event) => setSearchQuery(event.target.value)}
              placeholder={
                subTab === 'notes'
                  ? t('搜索摘录、笔记或标签…')
                  : t('搜索会话标题、站点或对话…')
              }
              aria-label={t('搜索知识库')}
            />
          </div>

          {subTab === 'notes' && (
            <button
              type="button"
              data-testid="library-manage-tags-btn"
              className="r-btn r-btn-ghost r-btn-sm"
              aria-expanded={tagManagerOpen}
              onClick={() => setTagManagerOpen((open) => !open)}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
                aria-hidden="true"
              >
                <path d="M20.59 13.41 13.42 20.58a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z" />
                <circle cx="7" cy="7" r="1.5" />
              </svg>
              <span>{t('管理标签')}</span>
            </button>
          )}
        </div>

        {subTab === 'notes' && (topTags.length > 0 || selectedTag) && (
          <div className="r-library-tag-pills" role="group" aria-label={t('按标签筛选')}>
            <button
              type="button"
              data-library-tag=""
              className="r-pill-choice"
              aria-pressed={selectedTag === ''}
              onClick={() => setSelectedTag('')}
            >
              {t('全部')}
            </button>
            {topTags.map((facet) => {
              const active =
                selectedTag.normalize('NFKC').toLowerCase() ===
                facet.value.normalize('NFKC').toLowerCase();
              return (
                <button
                  key={facet.value}
                  type="button"
                  data-library-tag={facet.value}
                  className="r-pill-choice"
                  aria-pressed={active}
                  onClick={() => setSelectedTag(active ? '' : facet.value)}
                >
                  {facet.value}
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="r-library-body r-scroll">
        {subTab === 'notes' ? (
          <>
            {tagManagerOpen && (
              <TagManagerInline
                onClose={() => setTagManagerOpen(false)}
                onTagRemoved={(removed) => {
                  if (
                    selectedTag &&
                    selectedTag.normalize('NFKC').toLowerCase() ===
                      removed.normalize('NFKC').toLowerCase()
                  ) {
                    setSelectedTag('');
                  }
                }}
                onTagRenamed={(from, to) => {
                  if (
                    selectedTag &&
                    selectedTag.normalize('NFKC').toLowerCase() ===
                      from.normalize('NFKC').toLowerCase()
                  ) {
                    setSelectedTag(to);
                  }
                }}
              />
            )}

            <form
              className="r-library-ask-box"
              data-testid="library-ask-box"
              onSubmit={(e) => void handleAskLibrary(e)}
            >
              <div className="r-library-ask-head">
                <span className="r-card-title">{t('问我的知识库')}</span>
                <span className="r-library-mode-badge" data-mode={isConnectedMode ? 'platform' : 'local'}>
                  {isConnectedMode ? t('平台语义知识库') : t('本地关键词检索')}
                </span>
              </div>
              <div className="r-row" style={{ marginTop: 8 }}>
                <input
                  type="text"
                  data-testid="library-ask-input"
                  className="r-input"
                  value={askQuestion}
                  onChange={(event) => setAskQuestion(event.target.value)}
                  placeholder={t('例如：我之前记过哪些关于背压的结论？')}
                  aria-label={t('向知识库提问')}
                />
                <button
                  type="button"
                  data-testid="library-ask-btn"
                  className="r-btn r-btn-primary"
                  disabled={askingLibrary}
                  onClick={() => void handleAskLibrary()}
                >
                  {askingLibrary ? t('检索中…') : t('提问')}
                </button>
              </div>

              {askResult && (
                <div className="r-library-ask-result" data-testid="library-ask-result">
                  {askResult.error && <p className="r-error-text">{askResult.error}</p>}
                  {askResult.ok && (
                    <>
                      <div
                        ref={askAnswerRef}
                        data-testid="library-ask-answer"
                        className="r-markdown-body"
                        onClick={handleAskMarkdownClick}
                      />
                      {askResult.citations.length > 0 && (
                        <div className="r-library-citations" data-testid="library-ask-citations">
                          {askResult.citations.map((citation) => (
                            <button
                              key={citation.number}
                              type="button"
                              className="r-citation-pill"
                              title={citation.quote.slice(0, 180)}
                              onClick={() => handleCitationClick(citation.url, citation.id)}
                            >
                              <span className="r-mono">[{citation.number}]</span>
                              <span className="r-citation-pill-title">
                                {citation.title || hostnameOf(citation.url) || t('来源')}
                              </span>
                            </button>
                          ))}
                        </div>
                      )}
                      {(askResult.evidenceCount > 0 || askResult.warnings.length > 0) && (
                        <p className="r-muted-text" data-testid="library-ask-status" style={{ margin: '6px 0 0' }}>
                          {askResult.evidenceCount > 0 ? t('来自 {0} 条收藏证据。', askResult.evidenceCount) : ''}
                          {askResult.warnings.length > 0 ? ` ${askResult.warnings.join(' ')}` : ''}
                        </p>
                      )}
                    </>
                  )}
                </div>
              )}
            </form>

            {deletedUndoCount > 0 && (
              <div className="r-library-undo-bar" data-testid="library-undo-bar" role="status">
                <span className="r-muted-text">{t('已从本地知识库移除条目')}</span>
                <button
                  type="button"
                  data-testid="library-undo-delete-btn"
                  className="r-link-btn"
                  onClick={() => void undoDeleteKnowledge()}
                >
                  {t('撤销删除')}
                </button>
              </div>
            )}

            <div className="r-library-list" data-testid="library-notes-list">
              {filteredNotes.length === 0 ? (
                <div className="r-library-empty">
                  <p className="r-card-title" style={{ margin: 0 }}>
                    {notes.length === 0 ? t('还没有保存的笔记或摘录') : t('没有匹配的笔记或摘录')}
                  </p>
                  <p className="r-muted-text" style={{ margin: '4px 0 0' }}>
                    {notes.length === 0
                      ? t('在研读工作台划词或点击回答旁的“存为知识卡”，沉淀的内容会出现在这里。')
                      : t('尝试清空搜索词或切换标签筛选。')}
                  </p>
                </div>
              ) : (
                filteredNotes.map((item) => {
                  const host = hostnameOf(item.url);
                  const dateLabel = formatShortDate(item.updatedAt || item.createdAt);
                  const isEditing = editingNoteId === item.id;
                  const isConfirmingDelete = confirmDeleteNoteId === item.id;
                  const researchPath =
                    capabilities.remoteKnowledgeSync && item.platformResearchId
                      ? `${item.platformOrigin || account.origin}/researches/${encodeURIComponent(item.platformResearchId)}`
                      : '';
                  const showSyncBadge =
                    capabilities.remoteKnowledgeSync &&
                    (item.source === 'synced' || item.source === 'platform');

                  return (
                    <article
                      key={item.id}
                      className="r-library-card"
                      data-testid={`library-note-${item.id}`}
                    >
                      <div className="r-library-card-head">
                        <h3 className="r-library-card-title" title={item.title || item.url}>
                          {item.title || host || t('未命名摘录')}
                        </h3>
                        <div className="r-library-card-badges">
                          {showSyncBadge && (
                            <span
                              className="r-sync-badge"
                              data-source={item.source}
                            >
                              {item.source === 'synced' ? t('已同步') : t('平台')}
                            </span>
                          )}
                          {researchPath && (
                            <button
                              type="button"
                              data-testid={`library-open-platform-${item.id}`}
                              className="r-link-btn r-library-platform-link"
                              onClick={() => void openPlatformUrl(researchPath)}
                            >
                              <span>{t('研究库')}</span>
                              <svg
                                width="12"
                                height="12"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="1.6"
                                aria-hidden="true"
                              >
                                <path d="M7 17L17 7M7 7h10v10" />
                              </svg>
                            </button>
                          )}
                        </div>
                      </div>

                      {item.quote && (
                        <blockquote className="r-library-quote">{item.quote}</blockquote>
                      )}

                      {item.note && <p className="r-library-note-text">{item.note}</p>}

                      {!item.note && item.aiAnswer && (
                        <p className="r-library-note-text r-muted-text">{item.aiAnswer}</p>
                      )}

                      <div className="r-library-meta-row">
                        <span className="r-muted-text r-library-meta-source">
                          {[host, dateLabel].filter(Boolean).join(' · ')}
                        </span>
                        {item.tags.length > 0 && (
                          <div className="r-library-card-tags">
                            {item.tags.map((tag) => (
                              <button
                                key={tag}
                                type="button"
                                className="r-tag-chip r-tag-chip-btn"
                                onClick={() => setSelectedTag(tag)}
                              >
                                {tag}
                              </button>
                            ))}
                          </div>
                        )}
                      </div>

                      {isEditing ? (
                        <form
                          className="r-inline-note-editor"
                          data-testid={`library-edit-form-${item.id}`}
                          onSubmit={(e) => void handleSaveInlineEdit(e, item)}
                        >
                          <textarea
                            className="r-inline-note-textarea"
                            data-testid={`library-edit-note-${item.id}`}
                            rows={2}
                            value={editNoteDraft}
                            onChange={(e) => setEditNoteDraft(e.target.value)}
                            placeholder={t('补充你的判断或笔记…')}
                            aria-label={t('笔记内容')}
                          />
                          <input
                            type="text"
                            className="r-input r-inline-tags-input"
                            data-testid={`library-edit-tags-${item.id}`}
                            value={editTagsDraft}
                            onChange={(e) => setEditTagsDraft(e.target.value)}
                            placeholder={t('标签（逗号分隔，最多 10 个）')}
                            aria-label={t('标签')}
                          />
                          <div className="r-inline-note-actions">
                            <button
                              type="button"
                              className="r-btn r-btn-ghost r-btn-sm"
                              onClick={() => setEditingNoteId(null)}
                            >
                              {t('取消')}
                            </button>
                            <button
                              type="button"
                              className="r-btn r-btn-primary r-btn-sm"
                              data-testid={`library-save-edit-${item.id}`}
                              disabled={savingNoteId === item.id}
                              onClick={(e) => void handleSaveInlineEdit(e, item)}
                            >
                              {savingNoteId === item.id ? t('保存中…') : t('保存')}
                            </button>
                          </div>
                        </form>
                      ) : (
                        <div className="r-library-card-actions">
                          <button
                            type="button"
                            data-testid={`library-locate-${item.id}`}
                            className="r-turn-action-btn"
                            onClick={() => handleLocateNote(item)}
                          >
                            {t('定位原文')}
                          </button>
                          {capabilities.remoteKnowledgeSync && account.connected && syncPrefs.remoteKnowledgeSync && item.source === 'local' && (
                            <button
                              type="button"
                              data-testid={`library-retry-sync-${item.id}`}
                              className="r-turn-action-btn"
                              onClick={() => void updateKnowledgeNote(item.id, item.note, item.tags)}
                            >
                              {t('重试同步')}
                            </button>
                          )}
                          {item.source !== 'platform' && (
                            <button
                              type="button"
                              data-testid={`library-edit-${item.id}`}
                              className="r-turn-action-btn"
                              onClick={() => openInlineEdit(item)}
                            >
                              {t('编辑')}
                            </button>
                          )}
                          <button
                            type="button"
                            data-testid={`library-copy-${item.id}`}
                            className="r-turn-action-btn"
                            onClick={() => void handleCopySingle(item)}
                          >
                            {t('复制')}
                          </button>
                          {item.source !== 'platform' && (
                            isConfirmingDelete ? (
                              <>
                                <button
                                  type="button"
                                  data-testid={`library-confirm-delete-${item.id}`}
                                  className="r-btn r-btn-danger r-btn-sm"
                                  onClick={() => {
                                    setConfirmDeleteNoteId(null);
                                    void deleteKnowledge(item);
                                  }}
                                >
                                  {t('确认删除')}
                                </button>
                                <button
                                  type="button"
                                  className="r-btn r-btn-ghost r-btn-sm"
                                  onClick={() => setConfirmDeleteNoteId(null)}
                                >
                                  {t('取消')}
                                </button>
                              </>
                            ) : (
                              <button
                                type="button"
                                data-testid={`library-delete-${item.id}`}
                                className="r-turn-action-btn"
                                onClick={() => setConfirmDeleteNoteId(item.id)}
                              >
                                {t('删除')}
                              </button>
                            )
                          )}
                        </div>
                      )}
                    </article>
                  );
                })
              )}
            </div>
          </>
        ) : (
          <div className="r-library-list" data-testid="library-sessions-list">
            {filteredSessions.length === 0 ? (
              <div className="r-library-empty">
                <p className="r-card-title" style={{ margin: 0 }}>
                  {sessions.length === 0 ? t('还没有历史阅读会话') : t('没有匹配的阅读会话')}
                </p>
                <p className="r-muted-text" style={{ margin: '4px 0 0' }}>
                  {t('在研读工作台提问后，讨论记录会自动保存以便后续接续。')}
                </p>
              </div>
            ) : (
              filteredSessions.map((session) => {
                const host = hostnameOf(session.url);
                const dateLabel = formatShortDate(session.updatedAt);
                const turnCount = session.turns.length;
                const deviceOrLocalLabel =
                  capabilities.crossDeviceSession && account.connected && syncPrefs.crossDeviceSession
                    ? t('跨设备 · {0}', session.deviceLabel || t('当前设备'))
                    : t('本地 · {0}', dateLabel || t('最近'));

                return (
                  <article
                    key={session.id}
                    className="r-library-card"
                    data-testid={`library-session-${session.id}`}
                  >
                    <div className="r-library-card-head">
                      <h3 className="r-library-card-title" title={session.title || session.url}>
                        {session.title || host || session.url}
                      </h3>
                      {session.stale && (
                        <span className="r-stale-pill">{t('原文已更新')}</span>
                      )}
                    </div>

                    <div className="r-library-meta-row">
                      <span className="r-muted-text r-tnum">
                        {[
                          host,
                          t('{0} 条消息', turnCount),
                          scopeLabelForSession(session.discussionScope),
                          deviceOrLocalLabel,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </span>
                    </div>

                    <div className="r-library-card-actions">
                      <button
                        type="button"
                        data-testid={`library-resume-${session.id}`}
                        className="r-btn r-btn-secondary r-btn-sm"
                        onClick={() => resumeSession(session)}
                      >
                        {t('继续研读')}
                      </button>
                      {session.url && (
                        <button
                          type="button"
                          className="r-turn-action-btn"
                          onClick={() => void openPlatformUrl(session.url)}
                        >
                          <span>{t('打开原网页')}</span>
                          <svg
                            width="12"
                            height="12"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="1.6"
                            aria-hidden="true"
                          >
                            <path d="M7 17L17 7M7 7h10v10" />
                          </svg>
                        </button>
                      )}
                    </div>
                  </article>
                );
              })
            )}
          </div>
        )}
      </div>

      {subTab === 'notes' && (
        <footer className="r-library-footer" data-testid="library-export-bar">
          <span className="r-muted-text">{t('导出')}</span>
          <div className="r-library-export-actions">
            <button
              type="button"
              data-testid="library-export-markdown"
              className="r-btn r-btn-ghost r-btn-sm"
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('markdown')}
            >
              {t('导出 Markdown')}
            </button>
            <button
              type="button"
              data-testid="library-export-obsidian"
              className="r-btn r-btn-ghost r-btn-sm"
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('obsidian')}
            >
              Obsidian
            </button>
            <button
              type="button"
              data-testid="library-export-notion"
              className="r-btn r-btn-ghost r-btn-sm"
              disabled={exportingFormat !== null}
              onClick={() => void handleExport('notion')}
            >
              Notion
            </button>
          </div>
        </footer>
      )}
    </section>
  );
}
