import type { DraftFields } from './types';

export const OUTLINE_WIDTH_KEY = 'research-editor-outline-width';
export const TOOLS_WIDTH_KEY = 'research-editor-tools-width';
export const OUTLINE_COLLAPSED_KEY = 'research-editor-outline-collapsed';
export const TOOLS_COLLAPSED_KEY = 'research-editor-tools-collapsed';

export const visuallyHiddenSx = {
  position: 'absolute',
  width: '1px',
  height: '1px',
  padding: 0,
  margin: '-1px',
  overflow: 'hidden',
  clip: 'rect(0, 0, 0, 0)',
  clipPath: 'inset(50%)',
  whiteSpace: 'nowrap',
  border: 0,
} as const;

export function clampOutlineWidth(value: number): number {
  return Math.min(320, Math.max(150, value));
}

export function clampToolsWidth(value: number): number {
  return Math.min(460, Math.max(240, value));
}

export function storedNumber(key: string, fallback: number, clamp: (value: number) => number): number {
  if (typeof window === 'undefined') return fallback;
  const value = Number(window.localStorage.getItem(key));
  return Number.isFinite(value) ? clamp(value) : fallback;
}

export function draftSnapshot(fields: DraftFields): string {
  return JSON.stringify(fields);
}

export function parseDraftSnapshot(snapshot: string): DraftFields {
  const parsed = JSON.parse(snapshot) as Partial<DraftFields>;
  return {
    title: typeof parsed.title === 'string' ? parsed.title : '',
    body: typeof parsed.body === 'string' ? parsed.body : '',
    background: typeof parsed.background === 'string' ? parsed.background : '',
    conclusion: typeof parsed.conclusion === 'string' ? parsed.conclusion : '',
    risks: typeof parsed.risks === 'string' ? parsed.risks : '',
    tagsInput: typeof parsed.tagsInput === 'string' ? parsed.tagsInput : '',
  };
}

export function autoSaveLabel(status: 'idle' | 'pending' | 'saving' | 'saved' | 'error') {
  switch (status) {
    case 'pending':
      return '编辑中…';
    case 'saving':
      return '自动保存中…';
    case 'saved':
      return '已自动保存';
    case 'error':
      return '自动保存失败（按 ⌘/Ctrl + S 重试）';
    default:
      return '';
  }
}

export function auditActionLabel(action: string): string {
  return (
    ({
      edit: '编辑保存',
      publish: '发布',
      revert: '恢复版本',
      create: '创建草稿',
    } as Record<string, string>)[action] ?? action
  );
}

export function sourceTypeLabel(type: string | undefined): string {
  switch (type) {
    case 'github':
      return 'GitHub';
    case 'arxiv':
      return 'arXiv';
    case 'confluence':
      return 'Confluence';
    case 'web':
    case 'url':
      return '网页';
    case 'file':
      return '文件';
    default:
      return type || '来源';
  }
}

export function formatDiffValue(value: unknown): string {
  if (typeof value === 'string') return value || '（空）';
  if (Array.isArray(value)) return value.join('、') || '（空）';
  if (value == null) return '（空）';
  return JSON.stringify(value);
}

export function auditDiffEntries(diff: unknown): Array<{ field: string; from: string; to: string }> {
  if (!diff || typeof diff !== 'object') return [];
  return Object.entries(diff as Record<string, { from?: unknown; to?: unknown }>).map(([field, value]) => ({
    field:
      field === 'body'
        ? '正文（按前后文本）'
        : ({ title: '标题', background: '背景', conclusion: '结论', risks: '风险', tags: '标签' } as Record<
            string,
            string
          >)[field] ?? field,
    from: formatDiffValue(value?.from),
    to: formatDiffValue(value?.to),
  }));
}
