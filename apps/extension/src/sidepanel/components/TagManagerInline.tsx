import React, { useMemo, useState } from 'react';
import { t } from '../../lib/i18n.js';
import { libraryFacets, libraryItem } from '../../lib/reader-library.js';
import { useReader } from '../state/ReaderContext.tsx';

export interface TagManagerInlineProps {
  onClose: () => void;
  onTagRemoved?: (removedTag: string) => void;
  onTagRenamed?: (fromTag: string, toTag: string) => void;
}

export function TagManagerInline({
  onClose,
  onTagRemoved,
  onTagRenamed,
}: TagManagerInlineProps) {
  const { notes, updateLibraryTags, showToast } = useReader();
  const [editingTag, setEditingTag] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [confirmDeleteTag, setConfirmDeleteTag] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const tagFacets = useMemo(
    () => libraryFacets(notes.map((item) => libraryItem('insight', item))).tags,
    [notes],
  );

  const startRename = (tag: string) => {
    setConfirmDeleteTag(null);
    setEditingTag(tag);
    setRenameValue(tag);
  };

  const handleRenameSubmit = async (event: React.FormEvent, originalTag: string) => {
    event.preventDefault();
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed === originalTag || busy) {
      setEditingTag(null);
      return;
    }
    setBusy(true);
    try {
      await updateLibraryTags({ renameFrom: originalTag, renameTo: trimmed });
      onTagRenamed?.(originalTag, trimmed);
      showToast(t('标签已更新为“{0}”。', trimmed), 'success');
      setEditingTag(null);
    } finally {
      setBusy(false);
    }
  };

  const handleConfirmDelete = async (tag: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await updateLibraryTags({ remove: tag });
      onTagRemoved?.(tag);
      showToast(t('已移除标签“{0}”。', tag), 'info');
      setConfirmDeleteTag(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="r-tag-manager"
      data-testid="tag-manager-inline"
      role="region"
      aria-label={t('管理标签')}
    >
      <div className="r-tag-manager-head">
        <span className="r-card-title">{t('管理标签')}</span>
        <button
          type="button"
          className="r-icon-btn"
          style={{ width: 24, height: 24, borderColor: 'transparent' }}
          aria-label={t('收起标签管理')}
          onClick={onClose}
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            aria-hidden="true"
          >
            <path d="M18 6L6 18M6 6l12 12" />
          </svg>
        </button>
      </div>

      {tagFacets.length === 0 ? (
        <p className="r-muted-text" style={{ margin: '6px 0 0' }}>
          {t('暂无标签，编辑笔记或摘录时添加标签即可在此统一整理。')}
        </p>
      ) : (
        <div className="r-tag-manager-list">
          {tagFacets.map((facet) => {
            const isEditing = editingTag === facet.value;
            const isConfirming = confirmDeleteTag === facet.value;
            return (
              <div
                key={facet.value}
                className="r-tag-manager-row"
                data-tag-row={facet.value}
              >
                {isEditing ? (
                  <form
                    className="r-tag-rename-form"
                    onSubmit={(e) => void handleRenameSubmit(e, facet.value)}
                  >
                    <input
                      type="text"
                      className="r-input r-tag-rename-input"
                      data-testid={`tag-rename-input-${facet.value}`}
                      value={renameValue}
                      onChange={(e) => setRenameValue(e.target.value)}
                      aria-label={t('新标签名')}
                    />
                    <button
                      type="button"
                      className="r-btn r-btn-primary r-btn-sm"
                      data-testid={`tag-rename-save-${facet.value}`}
                      disabled={busy || !renameValue.trim() || renameValue.trim() === facet.value}
                      onClick={(e) => void handleRenameSubmit(e, facet.value)}
                    >
                      {t('保存')}
                    </button>
                    <button
                      type="button"
                      className="r-btn r-btn-ghost r-btn-sm"
                      onClick={() => setEditingTag(null)}
                    >
                      {t('取消')}
                    </button>
                  </form>
                ) : (
                  <>
                    <div className="r-tag-manager-meta">
                      <span className="r-tag-chip">{facet.value}</span>
                      <span className="r-muted-text r-tnum">{facet.count}</span>
                    </div>
                    <div className="r-tag-manager-actions">
                      <button
                        type="button"
                        className="r-btn r-btn-ghost r-btn-sm"
                        data-testid={`tag-rename-btn-${facet.value}`}
                        disabled={busy}
                        onClick={() => startRename(facet.value)}
                      >
                        {t('重命名')}
                      </button>
                      {isConfirming ? (
                        <>
                          <button
                            type="button"
                            className="r-btn r-btn-danger r-btn-sm"
                            data-testid={`tag-confirm-delete-${facet.value}`}
                            disabled={busy}
                            onClick={() => void handleConfirmDelete(facet.value)}
                          >
                            {t('确认删除')}
                          </button>
                          <button
                            type="button"
                            className="r-btn r-btn-ghost r-btn-sm"
                            onClick={() => setConfirmDeleteTag(null)}
                          >
                            {t('取消')}
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="r-btn r-btn-ghost r-btn-sm"
                          data-testid={`tag-delete-btn-${facet.value}`}
                          disabled={busy}
                          onClick={() => {
                            setEditingTag(null);
                            setConfirmDeleteTag(facet.value);
                          }}
                        >
                          {t('删除')}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
