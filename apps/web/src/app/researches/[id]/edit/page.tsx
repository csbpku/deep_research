'use client';

// 调研库编辑器页面 —— 新建 + 编辑。
//
// 路由：
//   /researches/new  → 空白编辑器（创建新草稿）
//   /researches/[id]/edit → 编辑已有草稿或已发布内容
//
// 功能：
//   - Markdown 正文（textarea）
//   - 结构化字段：标题、背景、结论、风险
//   - 标签
//   - 保存草稿 / 发布
//   - creationMethod 徽标

import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { publicationSummaryRequirement } from '@/lib/research/publish-requirements';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import { alpha } from '@mui/material/styles';
import { space } from '@deep-research/design-system';
import {
  ArrowLeft,
  Bold,
  Braces,
  Columns2,
  Eye,
  GitBranch,
  Heading2,
  Italic,
  Keyboard,
  List,
  ListChecks,
  PanelLeft,
  PanelLeftClose,
  PanelLeftOpen,
  PanelRight,
  PenLine,
  Quote,
  Save,
  Send,
  Table2,
  X,
} from 'lucide-react';

import MarkdownContent from '@/components/MarkdownContent';
import { type CommentAnchor } from '@/components/CommentSection';
import { StatusBadge } from '@/components/domain/StatusBadge';
import { AppTextField as Input } from '@/components/material/AppTextField';
import { useUnsavedGuard } from '@/lib/editor/use-unsaved-guard';
import { useAutoSave } from '@/lib/editor/use-auto-save';
import { sha256Hex } from '@/lib/text-anchor';
import { hasDisclosableIntentCoverage, parseIntCoverage } from '@/lib/research/intent-coverage';
import { commandQuery, matchingCommands, type MarkdownCommand } from '@/lib/editor/markdown-commands';
import { activeOutlineItem, parseOutline } from '@/lib/editor/outline';
import { cleanResearchMarkdown } from '@/lib/research/markdown-cleanup';

import { EditorDialogs } from './EditorDialogs';
import { Button, Textarea } from './EditorPrimitives';
import { EditorToolsSidebar } from './EditorToolsSidebar';
import {
  autoSaveLabel,
  clampOutlineWidth,
  clampToolsWidth,
  draftSnapshot,
  OUTLINE_COLLAPSED_KEY,
  OUTLINE_WIDTH_KEY,
  parseDraftSnapshot,
  storedNumber,
  TOOLS_COLLAPSED_KEY,
  TOOLS_WIDTH_KEY,
  visuallyHiddenSx,
} from './editor-helpers';
import type {
  AssistantSuggestionResult,
  AuditEntry,
  CitationItem,
  ResearchDetail,
  ResearchSourceItem,
  SidePanelTab,
} from './types';

export default function EditorPage() {
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const queryClient = useQueryClient();
  const isNew = !params?.id || params.id === 'new';

  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [view, setView] = useState<'write' | 'split' | 'preview'>('write');
  const [background, setBackground] = useState('');
  const [conclusion, setConclusion] = useState('');
  const [risks, setRisks] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [publishConfirmOpen, setPublishConfirmOpen] = useState(false);
  const [disclosureAcked, setDisclosureAcked] = useState(false);
  const [restoreConfirmAudit, setRestoreConfirmAudit] = useState<AuditEntry | null>(null);
  const [savedSnapshot, setSavedSnapshot] = useState(() =>
    draftSnapshot({ title: '', body: '', background: '', conclusion: '', risks: '', tagsInput: '' }),
  );
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  const [manualSaveRequired, setManualSaveRequired] = useState(false);
  const [outlineTarget, setOutlineTarget] = useState<string | null>(null);
  const [sidePanel, setSidePanel] = useState<SidePanelTab>('sources');
  const [outlineOpen, setOutlineOpen] = useState(false);
  const [outlineCollapsed, setOutlineCollapsed] = useState(false);
  const [outlineWidth, setOutlineWidth] = useState(210);
  const [toolsCollapsed, setToolsCollapsed] = useState(false);
  const [toolsWidth, setToolsWidth] = useState(320);
  const [mobilePanelOpen, setMobilePanelOpen] = useState(false);
  const [selectedText, setSelectedText] = useState('');
  const [selectedAnchor, setSelectedAnchor] = useState<CommentAnchor | null>(null);
  const [commandState, setCommandState] = useState<{ query: string; start: number } | null>(null);
  const [commandIndex, setCommandIndex] = useState(0);
  const [, setSelectionMessage] = useState('');
  /* flashMessage:与 selectedText 解耦的瞬时反馈(2s 自动消失),
     避免复制 toast 在选区仍然存在时被立刻隐藏 */
  const [flashMessage, setFlashMessage] = useState('');
  useEffect(() => {
    if (!flashMessage) return;
    const t = setTimeout(() => setFlashMessage(''), 2000);
    return () => clearTimeout(t);
  }, [flashMessage]);
  const [, setBodyHash] = useState('');
  const [assistantResult, setAssistantResult] = useState<AssistantSuggestionResult | null>(null);
  const [assistantBusy, setAssistantBusy] = useState(false);
  const [assistantError, setAssistantError] = useState('');
  const [assistantOperation, setAssistantOperation] = useState<string | null>(null);
  const assistantAbortRef = useRef<AbortController | null>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const workbenchRef = useRef<HTMLDivElement>(null);
  const resizeRef = useRef<'outline' | 'tools' | null>(null);
  const skipExistingSyncRef = useRef(false);
  const hydratedRecordIdRef = useRef<string | null>(null);
  const formDirtyRef = useRef(false);
  const reviewClaimHandledRef = useRef<string | null>(null);

  useEffect(() => {
    setOutlineWidth(storedNumber(OUTLINE_WIDTH_KEY, 210, clampOutlineWidth));
    setToolsWidth(storedNumber(TOOLS_WIDTH_KEY, 320, clampToolsWidth));
    setOutlineCollapsed(window.localStorage.getItem(OUTLINE_COLLAPSED_KEY) === 'true');
    setToolsCollapsed(window.localStorage.getItem(TOOLS_COLLAPSED_KEY) === 'true');
  }, []);

  useEffect(() => { window.localStorage.setItem(OUTLINE_WIDTH_KEY, String(outlineWidth)); }, [outlineWidth]);
  useEffect(() => { window.localStorage.setItem(TOOLS_WIDTH_KEY, String(toolsWidth)); }, [toolsWidth]);
  useEffect(() => { window.localStorage.setItem(OUTLINE_COLLAPSED_KEY, String(outlineCollapsed)); }, [outlineCollapsed]);
  useEffect(() => { window.localStorage.setItem(TOOLS_COLLAPSED_KEY, String(toolsCollapsed)); }, [toolsCollapsed]);

  const startResize = useCallback((kind: 'outline' | 'tools', event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    resizeRef.current = kind;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
  }, []);

  useEffect(() => {
    const onPointerMove = (event: PointerEvent) => {
      const kind = resizeRef.current;
      const rect = workbenchRef.current?.getBoundingClientRect();
      if (!kind || !rect) return;
      if (kind === 'outline') {
        setOutlineWidth(clampOutlineWidth(event.clientX - rect.left));
      } else {
        setToolsWidth(clampToolsWidth(rect.right - event.clientX));
      }
    };
    const onPointerUp = () => {
      resizeRef.current = null;
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('pointermove', onPointerMove);
    window.addEventListener('pointerup', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
    };
  }, []);

  const adjustResize = useCallback((kind: 'outline' | 'tools', delta: number) => {
    if (kind === 'outline') setOutlineWidth((value) => clampOutlineWidth(value + delta));
    else setToolsWidth((value) => clampToolsWidth(value + delta));
  }, []);

  // 加载已有数据
  const { data: existing, isLoading: loadingExisting, isError: existingError } = useQuery<ResearchDetail>({
    queryKey: ['research', params?.id],
    queryFn: async () => {
      const res = await fetch(`/api/researches/${params!.id}`);
      if (!res.ok) throw new Error('Failed to fetch');
      return res.json();
    },
    enabled: !isNew && !!params?.id,
  });
  const auditsQuery = useQuery<{ audits: AuditEntry[] }>({
    queryKey: ['research-audits', params?.id, existing?.updatedAt],
    enabled: Boolean(existing && !isNew && sidePanel === 'versions') && existing?.audits === undefined,
    queryFn: async () => {
      const response = await fetch(`/api/researches/${params!.id}?include=audits`);
      if (!response.ok) throw new Error('版本历史加载失败');
      return response.json();
    },
  });
  const audits = auditsQuery.data?.audits ?? existing?.audits ?? [];
  const isPublishedAi = existing?.status === 'published' && existing.creationMethod === 'ai_research';

  const citationsQuery = useQuery<{ items: CitationItem[] }>({
    queryKey: ['research-citations', params?.id],
    queryFn: async () => (await fetch(`/api/researches/${params!.id}/citations`, { cache: 'no-store' })).json(),
    enabled: Boolean(existing && !isNew),
  });

  useEffect(() => { void sha256Hex(body).then(setBodyHash); }, [body]);
  useEffect(() => {
    if (existing) {
      if (skipExistingSyncRef.current) {
        skipExistingSyncRef.current = false;
        hydratedRecordIdRef.current = existing.id;
        return;
      }
      // Refetches (e.g. after a manual save or review) must not overwrite text
      // typed meanwhile: only hydrate on first load of a record or when clean.
      const firstLoad = hydratedRecordIdRef.current !== existing.id;
      if (!firstLoad && formDirtyRef.current) return;
      hydratedRecordIdRef.current = existing.id;
      setTitle(existing.title);
      setBody(cleanResearchMarkdown(existing.body));
      setBackground(existing.background ?? '');
      setConclusion(existing.conclusion ?? '');
      setRisks(existing.risks ?? '');
      setTagsInput(existing.tags.join(', '));
      setSavedSnapshot(
        draftSnapshot({
          title: existing.title,
          body: cleanResearchMarkdown(existing.body),
          background: existing.background ?? '',
          conclusion: existing.conclusion ?? '',
          risks: existing.risks ?? '',
          tagsInput: existing.tags.join(', '),
        }),
      );
    }
  }, [existing]);

  // Claim-level review links land in the editor with the exact declaration
  // that needs a decision. Select it when the report is loaded so the user
  // edits the reviewed sentence, not an arbitrary place in a long document.
  useEffect(() => {
    if (isNew || !existing || !body || typeof window === 'undefined') return;
    const searchParams = new URLSearchParams(window.location.search);
    const claim = searchParams.get('reviewClaim')?.trim();
    if (!claim || reviewClaimHandledRef.current === claim) return;
    const directOffset = body.indexOf(claim);
    const normalizedClaim = claim.replace(/\s+/gu, ' ').trim();
    const requestedStart = Number(searchParams.get('reviewStart'));
    const requestedEnd = Number(searchParams.get('reviewEnd'));
    let start = directOffset;
    let end = directOffset >= 0 ? directOffset + claim.length : -1;
    // Prefer the exact source-run offset only when the report text has not
    // been normalized between the worker and editor. The claim text match
    // below remains the safer fallback for cleaned Markdown.
    if (start < 0 && Number.isInteger(requestedStart) && requestedStart >= 0 && requestedStart < body.length) {
      start = requestedStart;
      end = Number.isInteger(requestedEnd) && requestedEnd > start
        ? Math.min(requestedEnd, body.length)
        : Math.min(start + claim.length, body.length);
    }
    if (start < 0 && normalizedClaim) {
      let cursor = 0;
      for (const line of body.split(/\r?\n/u)) {
        const normalizedLine = line.replace(/[*_`]/gu, '').replace(/\s+/gu, ' ').trim();
        if (normalizedLine.includes(normalizedClaim) || normalizedClaim.includes(normalizedLine.slice(0, 120))) {
          start = cursor;
          end = cursor + line.length;
          break;
        }
        cursor += line.length + 1;
      }
    }
    reviewClaimHandledRef.current = claim;
    setSidePanel('assistant');
    if (start >= 0 && end > start) {
      setSelectionMessage('已定位这条需要确认的结论；修改后保存，系统会更新资料检查。');
      requestAnimationFrame(() => {
        const textarea = bodyRef.current;
        if (!textarea) return;
        textarea.focus();
        textarea.setSelectionRange(start, end);
      });
    } else {
      setSelectionMessage('没有在正文中找到完全匹配的声明，请在当前段落中人工定位后修改。');
    }
  }, [body, existing, isNew]);

  const tags = tagsInput
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);

  const currentSnapshot = useMemo(
    () => draftSnapshot({ title, body, background, conclusion, risks, tagsInput }),
    [title, body, background, conclusion, risks, tagsInput],
  );
  const isDirty = currentSnapshot !== savedSnapshot;
  formDirtyRef.current = isDirty;
  // 编辑器离开保护：dirty 时拦截同窗口导航与浏览器关闭，并弹确认。
  const { guardedRouter, allowNext, confirmDialog } = useUnsavedGuard(isDirty, '尚未保存的修改会在离开后丢失。');

  const wordCount = body.replace(/\s/gu, '').length;

  // 解析 H1~H3 标题作为大纲；空文档返回空数组。
  const outline = useMemo(() => parseOutline(body), [body]);

  const jumpToOutline = useCallback((item: { id: string; offset: number }) => {
    const textarea = bodyRef.current;
    if (!textarea) return;
    textarea.focus();
    textarea.setSelectionRange(item.offset, item.offset);
    setOutlineTarget(item.id);
  }, []);

  const updateOutlineTarget = useCallback((offset: number) => {
    const current = activeOutlineItem(outline, offset);
    setOutlineTarget(current?.id ?? null);
  }, [outline]);

  const handleTextSelection = useCallback(() => {
    const textarea = bodyRef.current;
    if (!textarea || textarea.selectionStart === textarea.selectionEnd) {
      setSelectedText(''); setSelectedAnchor(null);
      return;
    }
    const quote = body.slice(textarea.selectionStart, textarea.selectionEnd).trim();
    setSelectedText(quote);
    updateOutlineTarget(textarea.selectionStart);
    // 节流:长正文每次 mouseup 即算 sha256 会卡;200ms debounce 已足够文本选区停留时间
    let cancelled = false;
    setTimeout(() => {
      if (cancelled) return;
      void sha256Hex(body).then((contentHash) => setSelectedAnchor({ quote, startOffset: textarea.selectionStart, endOffset: textarea.selectionEnd, contentHash }));
    }, 200);
    setSelectionMessage('');
    return () => { cancelled = true; };
  }, [body, updateOutlineTarget]);

  const handleBodyChange = useCallback((value: string, caret: number) => {
    setBody(value);
    updateOutlineTarget(caret);
    const query = commandQuery(value, caret);
    if (query !== null) { setCommandState({ query, start: value.lastIndexOf('\n', caret - 1) + 1 }); setCommandIndex(0); }
    else setCommandState(null);
  }, [updateOutlineTarget]);

  const insertCommand = useCallback((command: MarkdownCommand) => {
    const textarea = bodyRef.current; if (!textarea || !commandState) return;
    const caret = textarea.selectionStart;
    const lineStart = commandState.start;
    const next = `${body.slice(0, lineStart)}${command.insert}${body.slice(caret)}`;
    setBody(next); setCommandState(null);
    requestAnimationFrame(() => { textarea.focus(); const pos = lineStart + command.insert.length; textarea.setSelectionRange(pos, pos); });
  }, [body, commandState]);

  const copySelectedQuote = useCallback(async () => {
    if (!selectedText) return;
    await navigator.clipboard.writeText(`> ${selectedText.replace(/\n/g, '\n> ')}`);
    setFlashMessage('已复制为引用格式');
  }, [selectedText]);

  const citeSelection = useCallback(async (source: ResearchSourceItem) => {
    const textarea = bodyRef.current;
    if (!textarea || !selectedAnchor || !params?.id) return;
    const marker = `[^source-${(citationsQuery.data?.items.length ?? 0) + 1}]`;
    const res = await fetch(`/api/researches/${params.id}/citations`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ sourceId: source.id, marker, ...selectedAnchor }) });
    if (!res.ok) { setSelectionMessage('引用保存失败'); return; }
    const caret = textarea.selectionEnd;
    setBody(`${body.slice(0, caret)} ${marker}${body.slice(caret)}`);
    setSelectionMessage(`已插入引用 ${marker}`);
    await queryClient.invalidateQueries({ queryKey: ['research-citations', params.id] });
  }, [body, citationsQuery.data?.items.length, params?.id, queryClient, selectedAnchor]);

  const jumpToCitation = useCallback((citation: CitationItem) => {
    const textarea = bodyRef.current;
    if (!textarea) return;
    const offset = body.indexOf(citation.marker);
    if (offset < 0) { setSelectionMessage('正文中暂未找到该引用标记'); return; }
    textarea.focus(); textarea.setSelectionRange(offset, offset + citation.marker.length);
  }, [body]);

  const runAssistant = useCallback(async (operation: string) => {
    if (!params?.id || !['rewrite', 'summarize', 'counterpoint', 'fact_check', 'conclusion_check'].includes(operation)) return;
    assistantAbortRef.current?.abort();
    const controller = new AbortController();
    assistantAbortRef.current = controller;
    setAssistantBusy(true); setAssistantOperation(operation); setAssistantError(''); setError('');
    try {
      const res = await fetch(`/api/researches/${params.id}/assistant`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
        operation,
        selection: selectedAnchor ? {
          quote: selectedAnchor.quote,
          startOffset: selectedAnchor.startOffset,
          endOffset: selectedAnchor.endOffset,
          contentHash: selectedAnchor.contentHash,
        } : undefined,
      }), signal: controller.signal });
      const payload = await res.json().catch(() => ({})) as typeof assistantResult & { message?: string; requestId?: string };
      if (!res.ok) {
        const requestHint = payload.requestId ? `（请求 ID：${payload.requestId}）` : '';
        throw new Error(`${payload.message ?? 'AI 助手暂时不可用'}${requestHint}`);
      }
      setAssistantResult(payload);
    } catch (error) {
      if (controller.signal.aborted) {
        setAssistantError('已取消本次 AI 助手请求；没有生成结果，可以重新执行。');
      } else if (error instanceof TypeError) {
        setAssistantError('AI 助手连接失败；本次没有生成结果，可以重试。');
      } else {
        setAssistantError(error instanceof Error ? error.message : 'AI 助手暂时不可用；可以重试。');
      }
    } finally {
      if (assistantAbortRef.current === controller) assistantAbortRef.current = null;
      setAssistantBusy(false);
    }
  }, [params?.id, selectedAnchor]);

  const cancelAssistant = useCallback(() => {
    assistantAbortRef.current?.abort();
  }, []);

  useEffect(() => () => assistantAbortRef.current?.abort(), []);

  const acceptAssistant = useCallback(() => {
    if (isPublishedAi || !assistantResult?.suggestion || !selectedAnchor) return;
    const start = body.indexOf(assistantResult.original);
    if (start < 0) { setError('正文已变化，建议无法安全应用'); return; }
    setBody(`${body.slice(0, start)}${assistantResult.suggestion}${body.slice(start + assistantResult.original.length)}`);
    setAssistantResult(null);
  }, [assistantResult, body, isPublishedAi, selectedAnchor]);

  const insertBlock = useCallback((block: string) => {
    const textarea = bodyRef.current;
    if (!textarea) return;
    const start = textarea.selectionStart;
    const next = `${body.slice(0, start)}${body && !body.slice(0, start).endsWith('\n') ? '\n\n' : ''}${block}\n\n${body.slice(start)}`;
    setBody(next);
    requestAnimationFrame(() => {
      textarea.focus();
      const cursor = start + next.slice(start).indexOf(block) + block.length;
      textarea.setSelectionRange(cursor, cursor);
    });
  }, [body]);

  const restoreAudit = useCallback(async (audit: AuditEntry) => {
    if (!params?.id || !audit.prevSnapshot) return;
    setError('');
    try {
      const res = await fetch(`/api/researches/${params.id}/versions/${audit.id}/restore`, { method: 'POST' });
      if (!res.ok) {
        const payload = await res.json().catch(() => ({})) as { message?: string };
        throw new Error(payload.message ?? '恢复版本失败');
      }
      const payload = await res.json() as { research: { title: string; body: string; background: string | null; conclusion: string | null; risks: string | null; tags: string[] } };
      setTitle(payload.research.title);
      setBody(payload.research.body);
      setBackground(payload.research.background ?? '');
      setConclusion(payload.research.conclusion ?? '');
      setRisks(payload.research.risks ?? '');
      setTagsInput(payload.research.tags.join(', '));
      // The server has atomically restored the record and emitted a `revert`
      // audit, but the editor must still surface the result as a pending
      // change so the user explicitly confirms the restored content.
      setManualSaveRequired(true);
      setSelectionMessage('已恢复该版本');
      skipExistingSyncRef.current = true;
      await queryClient.invalidateQueries({ queryKey: ['research', params.id] });
    } catch (restoreError) {
      setError(restoreError instanceof Error ? restoreError.message : '恢复版本失败');
    }
  }, [params?.id, queryClient]);

  // 保存草稿
  const saveMutation = useMutation({
    mutationFn: async ({ mode = 'manual', snapshot, signal }: { mode?: 'manual' | 'auto'; snapshot?: string; signal?: AbortSignal } = {}) => {
      const fields = snapshot ? parseDraftSnapshot(snapshot) : { title, body, background, conclusion, risks, tagsInput };
      const snapshotTags = fields.tagsInput.split(',').map((tag) => tag.trim()).filter(Boolean);
      const payload = { title: fields.title, body: fields.body, background: fields.background || null, conclusion: fields.conclusion || null, risks: fields.risks || null, tags: snapshotTags };
      let res: Response;
      if (isNew) {
        res = await fetch('/api/researches', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-save-mode': mode },
          signal,
          body: JSON.stringify({
            ...payload,
            title: fields.title || '未命名调研库',
            body: fields.body || '# 开始编写...',
          }),
        });
      } else {
        res = await fetch(`/api/researches/${params!.id}`, {
          method: 'PUT',
          headers: { 'content-type': 'application/json', 'x-save-mode': mode },
          signal,
          body: JSON.stringify(payload),
        });
      }
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? '保存失败');
      }
      // Remember exactly what this request persisted. onSuccess runs later
      // and must not read the live form (the user may have kept typing).
      const saved = await res.json();
      return { ...saved, persistedSnapshot: draftSnapshot(fields) } as typeof saved & { persistedSnapshot: string };
    },
    onSuccess: (data, variables) => {
      // Mark clean only when the response belongs to the editor's current
      // snapshot. A late auto-save must not make newer local edits appear
      // saved, even if the server accepted the older request.
      const persistedSnapshot = data.persistedSnapshot ?? variables?.snapshot ?? currentSnapshot;
      // The saved baseline is always what was actually persisted; newer local
      // edits therefore stay dirty instead of being replaced by a refetch.
      setSavedSnapshot(persistedSnapshot);
      if (persistedSnapshot === currentSnapshot) setLastSavedAt(new Date());
      queryClient.invalidateQueries({ queryKey: ['researches'] });
      if (!isNew && params?.id && variables?.mode === 'manual') {
        // Keep the right rail (audits, review status, citations) in sync with
        // the version just persisted without replacing the user's local form.
        queryClient.invalidateQueries({ queryKey: ['research', params.id] });
      }
      if (isNew) {
        // 保存成功 + isDirty 即将变 false，但 React 重渲染之前
        // history 仍处于拦截态。allowNext 给本次 replace 开一道门。
        allowNext();
        router.replace(`/researches/${data.id}/edit`);
      }
    },
    onError: (e: Error, variables) => {
      if (variables?.signal?.aborted) return;
      setError(e.message);
    },
  });

  const handleSave = useCallback(async () => {
    setError('');
    setSaving(true);
    try {
      await saveMutation.mutateAsync({ mode: 'manual' });
      setManualSaveRequired(false);
    } finally {
      setSaving(false);
    }
  }, [saveMutation]);

  // 自动保存（draft 状态启用，发布后停止）；失败容错由 useAutoSave 内部 state 标识。
  const autoSave = useAutoSave(JSON.stringify({ title, body, background, conclusion, risks, tagsInput }), {
    delayMs: 1500,
    enabled: Boolean(existing && existing.status === 'draft' && !manualSaveRequired),
    onSave: async (snapshot, signal) => {
      if (!isDirty) return;
      if (snapshot === savedSnapshot) return;
      await saveMutation.mutateAsync({ mode: 'auto', snapshot, signal });
    },
  });
  const showAutoStatus = Boolean(existing && existing.status === 'draft' && !manualSaveRequired && autoSave.status !== 'idle');

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave]);

  const applyMarkdown = useCallback(
    (before: string, after = before, placeholder = '文本', linePrefix = false) => {
      const textarea = bodyRef.current;
      if (!textarea) return;
      const start = textarea.selectionStart;
      const end = textarea.selectionEnd;
      const selected = body.slice(start, end) || placeholder;
      const insertion = linePrefix
        ? selected
            .split('\n')
            .map((line) => `${before}${line}`)
            .join('\n')
        : `${before}${selected}${after}`;
      const next = `${body.slice(0, start)}${insertion}${body.slice(end)}`;
      setBody(next);
      requestAnimationFrame(() => {
        textarea.focus();
        const selectionStart = start + before.length;
        textarea.setSelectionRange(selectionStart, selectionStart + selected.length);
      });
    },
    [body],
  );

  useEffect(() => {
    const onEditorKeyDown = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || !['b', 'i'].includes(event.key.toLowerCase())) return;
      if (document.activeElement !== bodyRef.current) return;
      event.preventDefault();
      applyMarkdown(event.key.toLowerCase() === 'b' ? '**' : '*', event.key.toLowerCase() === 'b' ? '**' : '*', event.key.toLowerCase() === 'b' ? '重点' : '强调');
    };
    window.addEventListener('keydown', onEditorKeyDown);
    return () => window.removeEventListener('keydown', onEditorKeyDown);
  }, [applyMarkdown]);

  // 发布
  const publishMutation = useMutation({
    mutationFn: async ({ acknowledgeDisclosure, publicationVersion }: { acknowledgeDisclosure: boolean; publicationVersion?: string }) => {
      const res = await fetch(`/api/researches/${existing?.id}/publish`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ acknowledgeDisclosure, publicationVersion }),
      });
      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.message ?? '发布失败');
      }
      return res.json();
    },
    onSuccess: async () => {
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ['researches'] }),
        queryClient.invalidateQueries({ queryKey: ['research', existing?.id] }),
      ]);
      allowNext();
      router.push(`/researches/${existing?.id}`);
      router.refresh();
    },
    onError: (e: Error) => {
      setError(e.message);
    },
  });

  const forkMutation = useMutation({
    mutationFn: async () => {
      if (!existing?.id) throw new Error('找不到要修订的研究');
      const res = await fetch(`/api/researches/${existing.id}/fork`, { method: 'POST' });
      const payload = await res.json().catch(() => ({})) as { id?: string; message?: string };
      if (!res.ok || !payload.id) throw new Error(payload.message ?? '创建修订草稿失败');
      return payload;
    },
    onSuccess: async (data) => {
      await queryClient.invalidateQueries({ queryKey: ['researches'] });
      allowNext();
      router.push(`/researches/${data.id}/edit`);
    },
    onError: (e: Error) => setError(e.message),
  });

  const reviewMutation = useMutation({
    mutationFn: async () => {
      if (!existing?.id) throw new Error('草稿尚未创建');
      const res = await fetch(`/api/researches/${existing.id}/review`, { method: 'POST' });
      const payload = await res.json().catch(() => ({})) as { message?: string };
      if (!res.ok) throw new Error(payload.message ?? '资料检查失败');
      return payload;
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ['research', existing?.id] });
      setSidePanel('details');
    },
    onError: (e: Error) => setError(e.message),
  });

  const handleReview = useCallback(async () => {
    if (!existing) return;
    setError('');
    if (isDirty) await saveMutation.mutateAsync({ mode: 'manual' });
    await reviewMutation.mutateAsync(undefined);
  }, [existing, isDirty, reviewMutation, saveMutation]);

  const handlePublish = useCallback(async (acknowledgeDisclosure: boolean) => {
    if (!existing) return;
    setError('');
    if (isDirty) {
      await saveMutation.mutateAsync({ mode: 'manual' });
      if (existing.creationMethod === 'ai_research') {
        setDisclosureAcked(false);
        setError('已保存修改，请根据当前版本的核验与披露重新确认发布。');
        return;
      }
    }
    await publishMutation.mutateAsync({ acknowledgeDisclosure, publicationVersion: existing.publicationVersion });
  }, [existing, isDirty, publishMutation, saveMutation]);

  useEffect(() => { setDisclosureAcked(false); }, [existing?.publicationVersion]);

  const handleFork = useCallback(async () => {
    setError('');
    await forkMutation.mutateAsync();
  }, [forkMutation]);

  const isKnowledgeCard = existing?.type === 'knowledge';
  // A knowledge card is source + note, so it publishes without the research
  // report's background/risk sections; only the body is required.
  const summaryRequirement = publicationSummaryRequirement({
    type: existing?.type,
    creationMethod: existing?.creationMethod,
    reportType: existing?.researchReportType,
    body,
    background,
    conclusion,
    risks,
  });
  const summaryComplete = summaryRequirement.complete;
  const missingSummaryFields = summaryRequirement.missingLabels;
  const reviewRequired = existing?.creationMethod === 'ai_research';
  // The API marks the run that covers the exact current snapshot. Historical
  // runs remain useful in the audit trail, but must never drive the publish
  // button or the current-state label after an edit.
  const latestReviewRun = existing?.reviewRuns?.find((run) => run.isCurrentRevision) ?? null;
  const publicationGate = existing?.currentReview?.publicationGate ?? null;
  const researchCoverageLabel = publicationGate?.researchSufficiencyStatus === 'sufficient'
    ? '已满足'
    : publicationGate?.researchSufficiencyStatus === 'insufficient'
      ? '不足'
      : '未评估';
  const reviewPassed = existing?.currentReview
    ? existing.currentReview.status === 'passed'
    : latestReviewRun
      ? latestReviewRun.executionStatus === 'completed' && latestReviewRun.outcome === 'clear'
      : existing?.reviewStatus === 'passed';
  const publishHardBlocked = existing?.publicationHardBlocked === true || publicationGate?.status === 'blocked';
  const gateClean = publicationGate?.status === 'clear'
    || publicationGate?.status === 'publish_with_disclosure'
    || (!publicationGate && Boolean(reviewPassed));
  const reviewPublishable = gateClean;
  // A team publish with residual uncertainty is allowed, but never silently:
  // the author ticks the same disclosure the reader will see.
  const intentCoverage = parseIntCoverage(body);
  const requiresIntentCoverageAck = reviewRequired && hasDisclosableIntentCoverage(intentCoverage);
  const requiresDisclosureAck = (reviewRequired && !gateClean && !publishHardBlocked) || requiresIntentCoverageAck;
  const currentReviewIsCurrent = existing?.currentReview?.isCurrentRevision === true;
  const reviewInstruction = publishHardBlocked
    ? '同版本仍有高风险来源冲突；必须修订相关结论，或完成新一轮核验后再发布。'
    : !currentReviewIsCurrent
    ? '当前稿还没有最新的资料检查结果。保存后可以更新检查。'
    : existing?.currentReview?.status === 'queued' || existing?.currentReview?.status === 'reviewing'
      ? '资料正在后台整理；完成后会告诉你哪些内容需要处理。'
      : publicationGate?.status === 'needs_action'
      ? `有 ${publicationGate.openCount} 条结论缺少直接依据；可以带披露发布，或补充资料后再发。`
      : publicationGate?.status === 'blocked'
        ? '来源之间存在高风险冲突；必须修改相关结论并重新审核。'
      : publicationGate?.status === 'coverage_insufficient'
          ? '本轮机器核验没有完整覆盖全文；可以带披露发布，或重新检查。'
        : publicationGate?.status === 'research_insufficient'
          ? '资料覆盖还有缺口；可以带披露发布，但读者会看到这一点。'
        : publicationGate?.status === 'unavailable'
          ? '资料检查尚未完成；可以带披露先发，或稍后重试。'
          : '当前内容还需要处理后才能发布。';
  const publishDisabled = publishMutation.isPending || !summaryComplete || publishHardBlocked;
  const disclosureAckSatisfied = !requiresDisclosureAck || disclosureAcked;
  const reviewInProgress = existing?.currentReview?.status === 'queued' || existing?.currentReview?.status === 'reviewing';
  const reviewDisabled = saving || reviewMutation.isPending || reviewInProgress;

  const editorTools = [
    { label: '加粗', icon: Bold, action: () => applyMarkdown('**', '**', '重点') },
    { label: '斜体', icon: Italic, action: () => applyMarkdown('*', '*', '强调') },
    { label: '二级标题', icon: Heading2, action: () => applyMarkdown('## ', '', '小节标题', true) },
    { label: '列表', icon: List, action: () => applyMarkdown('- ', '', '列表项', true) },
    { label: '行内代码', icon: Braces, action: () => applyMarkdown('`', '`', 'code') },
  ] as const;

  const sources = existing?.researchSources ?? [];
  const publicationStatus = !summaryComplete
    ? {
        label: '需要补充内容',
        detail: `还缺少：${missingSummaryFields.join('、')}。`,
        tone: 'warning' as const,
      }
    : reviewRequired && !reviewPublishable
      ? {
          label: publishHardBlocked
            ? '需要处理'
            : currentReviewIsCurrent && (existing?.currentReview?.status === 'queued' || existing?.currentReview?.status === 'reviewing')
            ? '可先带披露发布'
            : publicationGate?.status === 'blocked'
              ? '需要处理'
              : '可带披露发布',
          detail: publicationGate ? reviewInstruction : '这份 AI 调研还没有核验结果；发布时会标注“尚未完成自动核验”。',
          tone: 'warning' as const,
        }
      : {
          label: '可以发布',
          detail: researchCoverageLabel === '未评估'
            ? '关键内容已有资料；发布前请确认它确实回答了原问题。'
            : publicationGate?.status === 'publish_with_disclosure'
              ? `可以发布，但会保留 ${publicationGate.disclosedCount} 条不确定性提示。`
              : '内容结构完整，关键内容已有可对照资料。',
          tone: 'success' as const,
        };

  if (!isNew && loadingExisting) {
    return <Paper variant="outlined" aria-busy="true" sx={{ mx: 'auto', maxWidth: 'var(--dr-width-shell)', p: 3, color: 'text.secondary' }}>正在加载编辑器…</Paper>;
  }
  if (!isNew && (existingError || !existing)) {
    return <Alert severity="error" role="alert" sx={{ mx: 'auto', maxWidth: 'var(--dr-width-shell)' }}>无法加载这份调研，请返回列表后重试。</Alert>;
  }

  return (
    <Box sx={{ mx: 'auto', width: '100%', maxWidth: 'var(--dr-width-shell)' }}>
      <Box component="header" sx={{ mb: 2, pb: 1.5, display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, borderBottom: 1, borderColor: 'divider' }}>
        <Box sx={{ display: 'flex', minWidth: 0, alignItems: 'center', gap: 1.5 }}>
          <Button type="button" variant="ghost" size="icon-sm" onClick={guardedRouter.back} aria-label="返回">
            <ArrowLeft />
          </Button>
          <Box sx={{ minWidth: 0 }}>
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
              <Typography variant="panelTitle" component="h1" sx={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {isNew ? '新建调研' : isPublishedAi ? '查看已发布 AI 研究' : existing?.status === 'published' ? '编辑已发布文章' : '编辑草稿'}
              </Typography>
              {existing?.status && <StatusBadge kind="research" value={existing.status} />}
              {existing?.creationMethod && (
                <StatusBadge kind="method" value={existing.creationMethod} />
              )}
            </Box>
            <Typography variant="metadata" color="text.secondary" component="p" sx={{ mt: 0.5 }}>
              {manualSaveRequired ? '已恢复，待手动保存' : isDirty ? '有未保存修改' : lastSavedAt ? '刚刚保存' : '已加载最新版本'}
              <Box component="span" sx={{ mx: 0.75 }}>·</Box>
              {wordCount.toLocaleString('zh-CN')} 字
              <Box component="span" sx={{ mx: 0.75 }}>·</Box>
              {Math.max(1, Math.ceil(wordCount / 450))} 分钟阅读
              {showAutoStatus ? <><Box component="span" sx={{ mx: 0.75 }}>·</Box>{autoSaveLabel(autoSave.status)}</> : null}
            </Typography>
          </Box>
        </Box>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
          {isPublishedAi ? (
            <Button type="button" size="sm" onClick={() => void handleFork()} disabled={forkMutation.isPending}>
              <GitBranch />
              {forkMutation.isPending ? '创建中…' : '创建修订草稿'}
            </Button>
          ) : (isNew || manualSaveRequired || existing?.status === 'published' || (existing?.status === 'draft' && isDirty)) && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleSave}
              disabled={saving || !isDirty}
            >
              <Save />
              {saving ? '保存中…' : isNew ? '创建草稿' : existing?.status === 'published' ? '保存修改' : '保存修改'}
            </Button>
          )}
          {existing && existing.status === 'draft' && (
            <Button type="button" size="sm" onClick={() => { setDisclosureAcked(false); setPublishConfirmOpen(true); }} disabled={publishDisabled} title={!summaryComplete ? '发布前必须填写正文' : '发布调研'}>
              <Send />
              {publishMutation.isPending ? '发布中…' : '发布调研'}
            </Button>
          )}
        </Box>
      </Box>

      {flashMessage ? (
        <Alert
          severity="success"
          role="status"
          aria-live="polite"
          sx={{ position: 'fixed', zIndex: 'tooltip', bottom: 2, left: '50%', transform: 'translateX(-50%)', width: 'max-content', maxWidth: 'calc(100vw - 32px)', boxShadow: 'var(--dr-elevation-1)' }}
        >
          {flashMessage}
        </Alert>
      ) : null}

      {isPublishedAi ? (
        <Alert severity="info" role="status" sx={{ mb: 1.5 }}>
          <Typography variant="control" component="p" sx={{ fontWeight: 600 }}>这是已发布版本，内容保持不变。</Typography>
          <Typography variant="body2" component="p">如需修改，请创建修订草稿。新草稿会复制当前资料和引用，并更新资料检查后才能发布。</Typography>
        </Alert>
      ) : null}

      {existing?.status === 'draft' && (missingSummaryFields.length > 0 || (reviewRequired && !reviewPublishable)) ? (
        <Alert severity="warning" role="status" sx={{ mb: 1.5 }}>
          <Typography variant="control" component="p" sx={{ fontWeight: 600 }}>暂不能发布</Typography>
          <Typography variant="body2" component="p">{missingSummaryFields.length > 0 ? `还缺少：${missingSummaryFields.join('、')}。` : reviewInstruction}</Typography>
          <Typography variant="metadata" component="p" color="text.secondary">保存草稿不受影响。</Typography>
        </Alert>
      ) : null}

      {error && (
        <Alert severity="error" role="alert" sx={{ mb: 1.5 }}>
          {error}
        </Alert>
      )}
      <Box sx={{ display: { xs: 'flex', xl: 'none' }, alignItems: 'center', gap: 1, mb: 1.5 }}>
        <Button type="button" variant="outline" size="sm" onClick={() => setOutlineOpen(true)}>
          <PanelLeft />文章大纲 <Typography component="span" variant="metadata" color="text.secondary">{outline.length}</Typography>
        </Button>
        <Button type="button" variant="outline" size="sm" sx={{ display: { lg: 'none' } }} onClick={() => setMobilePanelOpen(true)}>
          <PanelRight />研究工具
        </Button>
      </Box>

      {mobilePanelOpen ? <Box component="button" type="button" aria-label="关闭研究辅助遮罩" sx={{ display: { lg: 'none' }, position: 'fixed', inset: 0, zIndex: 40, border: 0, p: 0, bgcolor: (theme) => alpha(theme.palette.text.primary, 0.2) }} onClick={() => setMobilePanelOpen(false)} /> : null}

      <Box ref={workbenchRef} style={{ '--outline-width': `${outlineCollapsed ? 52 : outlineWidth}px`, '--tools-width': `${toolsCollapsed ? 52 : toolsWidth}px` } as React.CSSProperties} sx={{ display: 'grid', gap: 2, gridTemplateColumns: { xs: 'minmax(0, 1fr)', lg: 'minmax(0, 1fr) 280px', xl: 'var(--outline-width) minmax(0, 1fr) var(--tools-width)' } }}>
        <Box component="aside" sx={{
          position: { xs: outlineOpen ? 'fixed' : 'relative', xl: 'relative' },
          top: { xs: outlineOpen ? 0 : 'auto', xl: 'auto' },
          bottom: { xs: outlineOpen ? 0 : 'auto', xl: 'auto' },
          left: { xs: outlineOpen ? 0 : 'auto', xl: 'auto' },
          zIndex: { xs: outlineOpen ? 50 : 'auto', xl: 'auto' },
          display: { xs: outlineOpen ? 'block' : 'none', xl: 'block' },
          width: { xs: outlineOpen ? 'min(86vw, 280px)' : 'auto', xl: 'auto' },
          overflowY: { xs: outlineOpen ? 'auto' : 'visible', xl: 'visible' },
          bgcolor: { xs: outlineOpen ? 'background.paper' : 'transparent', xl: 'transparent' },
          p: { xs: outlineOpen ? 1.5 : 0, xl: 0 },
          boxShadow: { xs: outlineOpen ? 'var(--dr-elevation-1)' : 'none', xl: 'none' },
        }}>
          <Paper variant="outlined" sx={{ position: 'sticky', top: 2, p: outlineCollapsed ? 0.75 : 1.5, bgcolor: 'background.paper', borderColor: 'divider' }}>
            <Box sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', mb: 1 }}>
              {!outlineCollapsed ? <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><Typography variant="control" component="p" sx={{ fontWeight: 600 }}>文章结构</Typography><Typography variant="metadata" color="text.secondary">{outline.length} 节</Typography></Box> : <Box component="span" sx={visuallyHiddenSx}>文章结构已收起</Box>}
              <Button type="button" variant="ghost" size="icon-sm" sx={{ display: { xs: 'none', xl: 'inline-flex' } }} onClick={() => setOutlineCollapsed((collapsed) => !collapsed)} aria-label={outlineCollapsed ? '展开文章结构' : '收起文章结构'} title={outlineCollapsed ? '展开文章结构' : '收起文章结构'}>{outlineCollapsed ? <PanelLeftOpen /> : <PanelLeftClose />}</Button>
              {outlineOpen ? <Button type="button" variant="ghost" size="icon-sm" sx={{ display: { xl: 'none' } }} onClick={() => setOutlineOpen(false)} aria-label="关闭文章大纲"><X /></Button> : null}
            </Box>
            {outline.length > 0 ? (
              <Box component="nav" sx={{ maxHeight: 'calc(100vh - 9rem)', display: outlineCollapsed ? 'grid' : 'flex', flexDirection: 'column', alignItems: outlineCollapsed ? 'center' : 'stretch', gap: 0.5, overflowY: 'auto' }} aria-label="文章大纲">
                {outline.map((item) => (
                  <Button
                    key={item.id}
                    type="button"
                    variant={item.id === outlineTarget ? 'secondary' : 'ghost'}
                    size={outlineCollapsed ? 'icon-sm' : 'xs'}
                    onClick={() => jumpToOutline(item)}
                    title={outlineCollapsed ? item.text : undefined}
                    aria-label={item.text}
                    sx={{
                      display: 'flex',
                      justifyContent: outlineCollapsed ? 'center' : 'flex-start',
                      width: outlineCollapsed ? 'var(--dr-control-height)' : '100%',
                      minWidth: 0,
                      px: outlineCollapsed ? 0 : item.level === 2 ? 2 : item.level === 3 ? 3 : 1,
                      textAlign: 'left',
                      whiteSpace: 'normal',
                    }}
                  >
                    <Box component="span" aria-hidden="true" sx={{ display: 'inline-block', flex: '0 0 auto', width: outlineCollapsed ? 8 : 6, height: outlineCollapsed ? 8 : 6, mr: outlineCollapsed ? 0 : 1, borderRadius: '50%', bgcolor: item.id === outlineTarget ? 'text.primary' : 'text.disabled' }} />
                    {!outlineCollapsed ? item.text : <Box component="span" sx={visuallyHiddenSx}>{item.text}</Box>}
                  </Button>
                ))}
              </Box>
            ) : <Typography variant="metadata" color="text.secondary">用 Markdown 标题建立结构，导航会自动出现。</Typography>}
          </Paper>
          {!outlineCollapsed ? <Box component="button"
            type="button"
            role="separator"
            aria-orientation="vertical"
            aria-label="调整文章结构栏宽度"
            aria-valuemin={150}
            aria-valuemax={320}
            aria-valuenow={outlineWidth}
            title="拖动调整文章结构栏宽度；方向键微调"
            tabIndex={0}
            onKeyDown={(event) => {
              if (event.key === 'ArrowLeft') { event.preventDefault(); adjustResize('outline', -16); }
              if (event.key === 'ArrowRight') { event.preventDefault(); adjustResize('outline', 16); }
              if (event.key === 'Home') { event.preventDefault(); setOutlineWidth(150); }
              if (event.key === 'End') { event.preventDefault(); setOutlineWidth(320); }
            }}
            onPointerDown={(event) => startResize('outline', event)}
            sx={{ position: 'absolute', top: 0, right: -8, display: { xs: 'none', xl: 'block' }, width: 16, height: '100%', cursor: 'col-resize', border: 0, p: 0, bgcolor: 'transparent', '&:focus-visible': { outline: '2px solid', outlineColor: 'primary.main', outlineOffset: -2 }, '&:hover > span': { bgcolor: 'divider' } }}
          ><Box component="span" sx={{ display: 'block', width: 1, height: '100%', mx: 'auto', bgcolor: 'transparent', transition: 'background-color var(--dr-motion-fast)' }} /></Box> : null}
        </Box>
        <Paper component="section" variant="outlined" sx={{ minWidth: 0, overflow: 'hidden', borderColor: 'divider', bgcolor: 'background.paper', boxShadow: 'var(--dr-elevation-1)' }}>
          <Box sx={{ borderBottom: 1, borderColor: 'divider', px: 2.5, py: 1.5 }}>
            <Box component="label" htmlFor="edit-title" sx={visuallyHiddenSx}>标题</Box>
            <Input
              id="edit-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              readOnly={isPublishedAi}
              placeholder="给这份调研起一个明确的标题…"
              sx={{ bgcolor: 'transparent', '& .MuiOutlinedInput-notchedOutline': { border: 0 }, '& .MuiOutlinedInput-input': { px: 0, py: 0.5, fontSize: 'var(--dr-type-title-medium)', fontWeight: 600 } }}
            />
          </Box>

          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.5, px: 1.5, py: 1, borderBottom: 1, borderColor: 'divider', bgcolor: 'background.default' }}>
            {/* 全屏编辑按钮: 当前未挂载 Fullscreen API,留待后续接入 CSS 占满视口 + ESC 退出 */}
            {editorTools.map((tool) => {
              const Icon = tool.icon;
              return (
                  <Button key={tool.label} type="button" variant="ghost" size="icon-sm" onClick={tool.action} title={tool.label} aria-label={tool.label} disabled={view === 'preview' || isPublishedAi}>
                  <Icon />
                </Button>
              );
            })}
            <Box aria-hidden="true" sx={{ mx: 0.5, width: '1px', height: 20, bgcolor: 'divider' }} />
            <Button type="button" variant="ghost" size="icon-sm" onClick={() => insertBlock('> 需要核对的事实或判断')} title="插入引用块" aria-label="插入引用块" disabled={view === 'preview' || isPublishedAi}><Quote /></Button>
            <Button type="button" variant="ghost" size="icon-sm" onClick={() => insertBlock('- [ ] 待办事项')} title="插入待办事项" aria-label="插入待办事项" disabled={view === 'preview' || isPublishedAi}><ListChecks /></Button>
            <Button type="button" variant="ghost" size="icon-sm" onClick={() => insertBlock('| 维度 | 结论 | 证据 |\n| --- | --- | --- |\n| 示例 | 待填写 | 待补充 |')} title="插入对比表" aria-label="插入对比表" disabled={view === 'preview' || isPublishedAi}><Table2 /></Button>
            <Box aria-hidden="true" sx={{ mx: 0.5, width: '1px', height: 20, bgcolor: 'divider' }} />
            <Typography variant="metadata" color="text.secondary" sx={{ display: { xs: 'none', sm: 'inline' } }}>Markdown</Typography>
            <Box component="details" sx={{ position: 'relative', ml: 0.5 }}>
              <Box component="summary" aria-label="快捷键说明" sx={{ display: 'inline-flex', width: 'var(--dr-control-height)', height: 'var(--dr-control-height)', alignItems: 'center', justifyContent: 'center', cursor: 'pointer', listStyle: 'none', borderRadius: 'var(--dr-radius-small)', color: 'text.secondary', '&:hover': { bgcolor: 'action.hover', color: 'text.primary' }, '&::-webkit-details-marker': { display: 'none' } }}><Keyboard size={14} /></Box>
              <Paper variant="outlined" sx={{ position: 'absolute', top: 'calc(100% + 8px)', right: 0, zIndex: 'tooltip', width: 224, p: 1.5, bgcolor: 'background.paper', boxShadow: 'var(--dr-elevation-1)' }}>
                <Typography variant="control" component="p" sx={{ mb: 1, fontWeight: 600 }}>键盘快捷键</Typography>
                <Box component="ul" sx={{ display: 'flex', flexDirection: 'column', gap: 0.75, m: 0, pl: 2, color: 'text.secondary', typography: 'metadata' }}>
                  <li><Box component="kbd" sx={{ fontFamily: 'monospace' }}>⌘/Ctrl + S</Box> 保存草稿</li>
                  <li><Box component="kbd" sx={{ fontFamily: 'monospace' }}>⌘/Ctrl + B</Box> 加粗（选中文字）</li>
                  <li><Box component="kbd" sx={{ fontFamily: 'monospace' }}>⌘/Ctrl + I</Box> 斜体</li>
                  <li>工具栏：加粗 / 斜体 / 标题 / 列表 / 行内代码</li>
                </Box>
              </Paper>
            </Box>
            <Paper variant="outlined" sx={{ ml: 'auto', display: 'inline-flex', p: 0.5, borderColor: 'divider' }} role="group" aria-label="编辑器视图">
              {([
                { key: 'write', label: '编辑', icon: PenLine },
                { key: 'split', label: '分栏', icon: Columns2 },
                { key: 'preview', label: '预览', icon: Eye },
              ] as const).map((item) => {
                const Icon = item.icon;
                return (
                  <Button
                    key={item.key}
                    type="button"
                    variant={view === item.key ? 'secondary' : 'ghost'}
                    size="xs"
                    aria-pressed={view === item.key}
                    aria-controls="editor-preview-pane"
                    onClick={() => setView(item.key)}
                    sx={{ gap: 0.75 }}
                  >
                    <Icon />
                    <Box component="span" sx={{ display: { xs: 'none', sm: 'inline' } }}>{item.label}</Box>
                  </Button>
                );
              })}
            </Paper>
          </Box>

          <Box sx={view === 'split' ? { display: 'grid', gridTemplateColumns: { xl: 'repeat(2, minmax(0, 1fr))' } } : undefined}>
            {view !== 'preview' && (
              <div>
                <Box component="label" htmlFor="edit-body" sx={visuallyHiddenSx}>正文 Markdown</Box>
                <Textarea
                  ref={bodyRef}
                  id="edit-body"
                  value={body}
                  onChange={(e) => handleBodyChange(e.target.value, e.target.selectionStart)}
                  readOnly={isPublishedAi}
                  onKeyDown={(e) => {
                    if (!commandState) return;
                    const matches = matchingCommands(commandState.query);
                    if (e.key === 'ArrowDown') { e.preventDefault(); setCommandIndex((i) => Math.min(i + 1, Math.max(0, matches.length - 1))); }
                    else if (e.key === 'ArrowUp') { e.preventDefault(); setCommandIndex((i) => Math.max(0, i - 1)); }
                    else if (e.key === 'Escape') { e.preventDefault(); setCommandState(null); }
                    else if (e.key === 'Enter' && matches[commandIndex]) { e.preventDefault(); insertCommand(matches[commandIndex]); }
                  }}
                  onSelect={handleTextSelection}
                  placeholder={'# 从问题背景开始\n\n写下事实、判断和仍需验证的风险…'}
                  spellCheck={false}
                  sx={{ minHeight: 560, resize: 'vertical', border: 0, borderRadius: 0, px: 2.5, py: 2.5, bgcolor: 'transparent', '&:hover': { borderColor: 'transparent' }, '&:focus-visible': { outlineOffset: -2 } }}
                />
                {commandState && matchingCommands(commandState.query).length > 0 && (
                  <Box className="material-surface" sx={{ position: 'relative', zIndex: 10, mx: 2.5, mt: -1, p: 0.5, border: 1, borderColor: 'divider', borderRadius: 'var(--dr-radius-small)', bgcolor: 'background.paper', boxShadow: 'var(--dr-elevation-1)' }} role="listbox" aria-label="Markdown 命令">
                    {matchingCommands(commandState.query).map((command, index) => (
                      <Box
                        key={command.key}
                        component="button"
                        type="button"
                        role="option"
                        aria-selected={index === commandIndex}
                        onMouseDown={(e) => { e.preventDefault(); insertCommand(command); }}
                        sx={{
                          display: 'flex', width: '100%', alignItems: 'center', justifyContent: 'space-between',
                          gap: 1, px: 1, py: 0.75, border: 0, borderRadius: 'var(--dr-radius-xs)',
                          appearance: 'none', bgcolor: index === commandIndex ? 'action.selected' : 'transparent',
                          color: 'text.primary', font: 'inherit', typography: 'metadata', textAlign: 'left',
                          cursor: 'pointer', '&:hover': { bgcolor: 'action.hover' },
                        }}
                      >
                        <Box component="span" sx={{ fontWeight: 600 }}>/{command.key}</Box>
                        <Box component="span" sx={{ color: 'text.secondary' }}>{command.hint}</Box>
                      </Box>
                    ))}
                  </Box>
                )}
              </div>
            )}
            {view !== 'write' && (
              <Box
                id="editor-preview-pane"
                role="region"
                aria-label="预览"
                sx={view === 'split' ? {
                  minHeight: 560, borderTop: { xs: 1, xl: 0 }, borderLeft: { xs: 0, xl: 1 },
                  borderColor: 'divider', px: space.section, py: space.xl,
                } : { minHeight: 560, px: space.wide, py: space.section }}
              >
                <MarkdownContent content={body || '# 开始编写...'} compact />
              </Box>
            )}
          </Box>

          <Box component="footer" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, borderTop: 1, borderColor: 'divider', bgcolor: 'background.default', px: 2, py: 1, color: 'text.secondary', typography: 'metadata' }}>
            <span>{manualSaveRequired ? '待手动保存' : isDirty ? '未保存' : '已保存'}</span>
            <span aria-hidden>·</span>
            <span>⌘/Ctrl + S 保存</span>
            {showAutoStatus ? <Box component="span" sx={{ ml: 'auto' }}>{autoSaveLabel(autoSave.status)}</Box> : null}
            {existing?.aiAssisted ? <Box component="span" sx={{ ml: 'auto' }}>AI 协助产物，请在发布前核对来源</Box> : null}
          </Box>
        </Paper>

        <EditorToolsSidebar
          toolsCollapsed={toolsCollapsed}
          setToolsCollapsed={setToolsCollapsed}
          toolsWidth={toolsWidth}
          setToolsWidth={setToolsWidth}
          mobilePanelOpen={mobilePanelOpen}
          setMobilePanelOpen={setMobilePanelOpen}
          sidePanel={sidePanel}
          setSidePanel={setSidePanel}
          outlineCount={outline.length}
          startToolsResize={(event) => startResize('tools', event)}
          adjustToolsResize={(delta) => adjustResize('tools', delta)}
          view={view}
          isPublishedAi={isPublishedAi}
          selectedText={selectedText}
          selectedAnchor={selectedAnchor}
          flashMessage={flashMessage}
          body={body}
          tags={tags}
          sources={sources}
          citations={citationsQuery.data?.items ?? []}
          copySelectedQuote={copySelectedQuote}
          insertSelectedQuote={() => insertBlock(`> ${selectedText.replace(/\n/g, '\n> ')}`)}
          jumpToCitation={jumpToCitation}
          citeSelection={citeSelection}
          assistantResult={assistantResult}
          setAssistantResult={setAssistantResult}
          assistantBusy={assistantBusy}
          assistantError={assistantError}
          assistantOperation={assistantOperation}
          runAssistant={runAssistant}
          cancelAssistant={cancelAssistant}
          acceptAssistant={acceptAssistant}
          audits={audits}
          auditsFetching={auditsQuery.isFetching}
          auditsError={auditsQuery.isError}
          refetchAudits={() => auditsQuery.refetch()}
          onRequestRestore={setRestoreConfirmAudit}
          background={background}
          setBackground={setBackground}
          conclusion={conclusion}
          setConclusion={setConclusion}
          risks={risks}
          setRisks={setRisks}
          tagsInput={tagsInput}
          setTagsInput={setTagsInput}
          publicationStatus={publicationStatus}
          existingStatus={existing?.status}
          reviewRequired={reviewRequired}
          reviewPublishable={reviewPublishable}
          summaryComplete={summaryComplete}
          handleReview={handleReview}
          reviewDisabled={reviewDisabled}
          reviewPendingOrInProgress={reviewMutation.isPending || reviewInProgress}
          currentReviewIsCurrent={currentReviewIsCurrent}
          researchCoverageLabel={researchCoverageLabel}
          publicationGate={publicationGate}
        />
      </Box>
      <EditorDialogs
        existing={existing}
        publishConfirmOpen={publishConfirmOpen}
        setPublishConfirmOpen={setPublishConfirmOpen}
        publicationGate={publicationGate}
        researchCoverageLabel={researchCoverageLabel}
        requiresDisclosureAck={requiresDisclosureAck}
        requiresIntentCoverageAck={requiresIntentCoverageAck}
        intentCoverage={intentCoverage}
        disclosureAcked={disclosureAcked}
        setDisclosureAcked={setDisclosureAcked}
        disclosureAckSatisfied={disclosureAckSatisfied}
        publishPending={publishMutation.isPending}
        onConfirmPublish={handlePublish}
        restoreConfirmAudit={restoreConfirmAudit}
        setRestoreConfirmAudit={setRestoreConfirmAudit}
        onConfirmRestore={restoreAudit}
      />
      {confirmDialog}
    </Box>
  );
}
