'use client';

import type React from 'react';
import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Alert, Box, Checkbox, Typography } from '@mui/material';
import {
  Activity,
  Check,
  CheckCircle2,
  CircleAlert,
  ExternalLink,
  Eye,
  EyeOff,
  FileWarning,
  ListFilter,
  MoreHorizontal,
  Search as SearchIcon,
  Timer,
} from 'lucide-react';
import { usePageVisible } from '@/lib/use-page-visible';
import { EmptyState } from '@/components/EmptyState';
import { PageHeader } from '@/components/domain/PageHeader';
import { Pagination } from '@/components/domain/Pagination';
import { RadarSourcePresets } from '@/components/admin/RadarSourcePresets';
import { AppButton } from '@/components/material/AppButton';
import { AppDialog } from '@/components/material/AppDialog';
import { cleanResearchText } from '@/lib/research/markdown-cleanup';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  Input,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../AdminMaterial';
import { summarizeAdminBulkResults } from '../admin-bulk-results';
import { QueueSkeleton, readingTierLabel, shanghaiDateValue } from './shared';
import type { RadarDiagnosticListResponse } from './types';

export function RadarGovernanceTab() {
  const visible = usePageVisible();
  const queryClient = useQueryClient();
  const [kind, setKind] = useState<'filtered' | 'failed'>('filtered');
  const [status, setStatus] = useState<'pending' | 'promoted' | 'dismissed' | 'all'>('pending');
  const [query, setQuery] = useState('');
  const [sourceType, setSourceType] = useState('all');
  const [reasonCode, setReasonCode] = useState('all');
  const [sort, setSort] = useState('newest');
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState<'20' | '50' | '100' | 'all'>('50');
  const [date, setDate] = useState(() => shanghaiDateValue());
  const [actionMessage, setActionMessage] = useState('');
  const [actionTone, setActionTone] = useState<'success' | 'warning' | 'error'>('success');
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [confirmingBulkDismiss, setConfirmingBulkDismiss] = useState(false);

  const q = useQuery<RadarDiagnosticListResponse>({
    queryKey: ['admin-radar-diagnostics', kind, status, date, query, sourceType, reasonCode, sort, page, perPage],
    queryFn: async () => {
      const params = new URLSearchParams({
        kind,
        status,
        date,
        per_page: perPage === 'all' ? 'all' : perPage,
        page: String(page),
        sort,
      });
      if (query.trim()) params.set('q', query.trim());
      if (sourceType !== 'all') params.set('sourceType', sourceType);
      if (reasonCode !== 'all') params.set('reasonCode', reasonCode);
      const r = await fetch(`/api/admin/radar/diagnostics?${params.toString()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载雷达诊断失败');
      return r.json();
    },
  });
  const countsQ = useQuery({
    queryKey: ['admin-radar-diagnostic-counts', date],
    queryFn: async () => {
      const response = await fetch(`/api/admin/radar/diagnostics/counts?date=${date}`, { cache: 'no-store' });
      if (!response.ok) throw new Error('加载队列统计失败');
      return response.json() as Promise<{
        filteredPending: number; filteredPromoted: number; filteredDismissed: number;
        failedPending: number; failedTotal: number;
      }>;
    },
    refetchInterval: visible ? 15_000 : false,
  });
  const actionMut = useMutation({
    mutationFn: async (input: { id: string; action: 'promote' | 'dismiss' }) => {
      const r = await fetch(`/api/admin/radar/diagnostics/${input.id}/${input.action}`, { method: 'POST' });
      if (!r.ok) {
        const body = await r.json().catch(() => ({ message: '操作失败' }));
        throw new Error((body as { message?: string }).message ?? '操作失败');
      }
      return r.json();
    },
    onSuccess: () => {
      setActionMessage('操作已完成');
      setActionTone('success');
      queryClient.invalidateQueries({ queryKey: ['admin-radar-diagnostics'] });
      queryClient.invalidateQueries({ queryKey: ['admin-radar-diagnostic-counts'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
    onError: (error) => {
      setActionMessage((error as Error).message);
      setActionTone('error');
    },
  });
  const bulkActionMut = useMutation({
    mutationFn: async (action: 'promote' | 'dismiss') => {
      const results: Array<{ id: string; ok: boolean; message?: string }> = [];
      for (const id of selectedIds) {
        try {
          const response = await fetch(`/api/admin/radar/diagnostics/${id}/${action}`, { method: 'POST' });
          if (response.ok) {
            results.push({ id, ok: true });
          } else {
            const body = await response.json().catch(() => ({ message: '请求失败' }));
            results.push({ id, ok: false, message: (body as { message?: string }).message ?? `HTTP ${response.status}` });
          }
        } catch (error) {
          results.push({ id, ok: false, message: error instanceof Error ? error.message : '网络请求失败' });
        }
      }
      return results;
    },
    onSuccess: (results, action) => {
      const summary = summarizeAdminBulkResults(results, action === 'promote' ? '提升到雷达' : '忽略');
      setSelectedIds(summary.failedIds);
      setActionMessage(summary.message);
      setActionTone(summary.failedIds.length ? 'warning' : 'success');
      queryClient.invalidateQueries({ queryKey: ['admin-radar-diagnostics'] });
      queryClient.invalidateQueries({ queryKey: ['admin-radar-diagnostic-counts'] });
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
    },
    onError: (error) => {
      setActionMessage((error as Error).message);
      setActionTone('error');
    },
  });

  useEffect(() => {
    setSelectedIds([]);
  }, [date, kind, page, perPage, query, reasonCode, sort, sourceType, status]);

  const counts = countsQ.data;
  const visiblePendingItems = (q.data?.items ?? []).filter(
    (item) => kind === 'filtered' && item.status === 'pending',
  );
  const visiblePendingIds = visiblePendingItems.map((item) => item.id);
  const allVisibleSelected = visiblePendingIds.length > 0
    && visiblePendingIds.every((id) => selectedIds.includes(id));

  function toggleSelected(id: string, checked: boolean) {
    setSelectedIds((current) => checked
      ? (current.includes(id) ? current : [...current, id])
      : current.filter((itemId) => itemId !== id));
  }

  function setPriorityQueue(next: 'priority' | 'failed' | 'score') {
    setPage(1);
    if (next === 'failed') {
      setKind('failed');
      setStatus('pending');
      setSort('priority');
      return;
    }
    setKind('filtered');
    setStatus('pending');
    setReasonCode('all');
    setSort(next === 'score' ? 'score' : 'priority');
  }

  return (
    <Box component="div" sx={{ '& > :not(style) ~ :not(style)': { marginTop: 2 } }}>
      <PageHeader
        title="雷达治理"
        description="查看不推荐、待评分和其他未进入雷达展示的内容，定位来源级失败，并把有价值的内容提升回雷达。"
      />
      <RadarSourcePresets />

      <Box component="div" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1, '@media (min-width:1024px)': { gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' } }}>
        <GovernanceMetric
          label="待治理 canonical"
          value={counts?.filteredPending ?? '—'}
          tone="warning"
          icon={<ListFilter />}
        />
        <GovernanceMetric
          label="待处理失败"
          value={counts?.failedPending ?? '—'}
          tone="danger"
          icon={<CircleAlert />}
        />
        <GovernanceMetric
          label="已 promote"
          value={counts?.filteredPromoted ?? '—'}
          tone="success"
          icon={<CheckCircle2 />}
        />
        <GovernanceMetric
          label="已忽略"
          value={counts?.filteredDismissed ?? '—'}
          tone="muted"
          icon={<Eye />}
        />
        <GovernanceMetric
          label="未恢复失败率"
          value={q.data ? `${q.data.failureRate.percent}%` : '—'}
          tone={q.data?.failureRate.withinTarget ? 'success' : 'danger'}
          icon={<Activity />}
        />
      </Box>
      {q.data ? (
        <Box component="p" sx={{ mt: -1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
          去重口径：{q.data.failureRate.failed} 个未恢复失败 / {q.data.failureRate.attempted} 个唯一尝试，目标 &lt; 1%
        </Box>
      ) : null}

      <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'color-mix(in srgb, var(--dr-color-primary) 20%, var(--dr-color-outline))', backgroundColor: 'color-mix(in srgb, var(--dr-color-primary) 4%, var(--dr-color-surface))', px: 1.5, py: 1.5 }}>
        <Box component="span" sx={{ mr: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-semibold)' }}>优先队列</Box>
        <Button
          type="button"
          size="xs"
          variant={kind === 'filtered' && sort === 'priority' ? 'default' : 'outline'}
          onClick={() => setPriorityQueue('priority')}
        >
          <Timer />
          优先处理
        </Button>
        <Button
          type="button"
          size="xs"
          variant={kind === 'failed' ? 'destructive' : 'outline'}
          onClick={() => setPriorityQueue('failed')}
        >
          <CircleAlert />
          失败 / 不可用
        </Button>
        <Button
          type="button"
          size="xs"
          variant={kind === 'filtered' && sort === 'score' ? 'default' : 'outline'}
          onClick={() => setPriorityQueue('score')}
        >
          <Activity />
          低置信度
        </Button>
        <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
          先处理失败、待评分和不可评估内容，再看普通噪声。
        </Box>
      </Box>

      <Box component="section" sx={{ overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
        <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
          <Box component="div" sx={{ display: 'inline-flex', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 30%, var(--dr-color-surface))', p: 0.5 }}>
            {([
              ['filtered', '待治理内容', counts?.filteredPending ?? 0],
              ['failed', '失败条目', counts?.failedPending ?? 0],
            ] as const).map(([nextKind, label, count]) => (
              <Button
                key={nextKind}
                type="button"
                aria-pressed={kind === nextKind}
                variant={kind === nextKind ? 'secondary' : 'ghost'}
                size="xs"
                onClick={() => {
                  setKind(nextKind);
                  setStatus('pending');
                  setPage(1);
                  setActionMessage('');
                  setActionTone('success');
                }}
              >
                {label}
                <Box component="span" sx={[{ borderRadius: 'var(--dr-radius-pill)', px: 1, py: 0.5, fontFamily: 'monospace', fontSize: 'var(--dr-type-caption)' }, kind === nextKind ? { backgroundColor: 'var(--dr-color-primary-container)', color: 'primary.main' } : { backgroundColor: 'action.hover', color: 'text.secondary' }]}>
                  {count}
                </Box>
              </Button>
            ))}
          </Box>
          <Box component="div" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box component="label" sx={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }} htmlFor="radar-governance-date">诊断日期</Box>
            <Input
              id="radar-governance-date"
              type="date"
              value={date === 'all' ? '' : date}
              onChange={(event) => { setDate(event.target.value || 'all'); setPage(1); }}
              sx={{ height: 32, width: 144, fontSize: 'var(--dr-type-caption)' }}
            />
            <Button
              type="button"
              variant={date === 'all' ? 'secondary' : 'ghost'}
              size="xs"
              onClick={() => { setDate('all'); setPage(1); }}
            >
              全部日期
            </Button>
            <Box component="label" sx={{ position: 'absolute', width: 1, height: 1, padding: 0, margin: -1, overflow: 'hidden', clip: 'rect(0, 0, 0, 0)', whiteSpace: 'nowrap', border: 0 }} htmlFor="radar-governance-status">记录状态</Box>
            <Select value={status} onValueChange={(value) => { setStatus(value as typeof status); setPage(1); }}>
              <SelectTrigger id="radar-governance-status" sx={{ height: 32, width: 128, fontSize: 'var(--dr-type-caption)' }}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="pending">{kind === 'filtered' ? '待处理' : '未解决'}</SelectItem>
                {kind === 'filtered' ? <SelectItem value="promoted">已 promote</SelectItem> : null}
                {kind === 'filtered' ? <SelectItem value="dismissed">已忽略</SelectItem> : null}
                <SelectItem value="all">全部状态</SelectItem>
              </SelectContent>
            </Select>
            <Select value={sourceType} onValueChange={(value) => { setSourceType(value); setPage(1); }}>
              <SelectTrigger sx={{ height: 32, width: 144, fontSize: 'var(--dr-type-caption)' }} aria-label="来源筛选">
                <SelectValue placeholder="全部来源" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部来源</SelectItem>
                <SelectItem value="github_topic_search">GitHub 话题搜索</SelectItem>
                <SelectItem value="github_trending">GitHub 趋势</SelectItem>
                <SelectItem value="arxiv">arXiv</SelectItem>
                <SelectItem value="rss">RSS / 博客</SelectItem>
                <SelectItem value="devto">Dev.to</SelectItem>
                <SelectItem value="hackernews">Hacker News</SelectItem>
                <SelectItem value="huggingface_models">Hugging Face</SelectItem>
              </SelectContent>
            </Select>
            <Select value={reasonCode} onValueChange={(value) => { setReasonCode(value); setPage(1); }}>
              <SelectTrigger sx={{ height: 32, width: 144, fontSize: 'var(--dr-type-caption)' }} aria-label="原因筛选">
                <SelectValue placeholder="全部原因" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">全部原因</SelectItem>
                <SelectItem value="DISTILLED_NOISE">评分噪声</SelectItem>
                <SelectItem value="DISTILLED_UNASSESSABLE">不可评估</SelectItem>
                <SelectItem value="DISTILLED_HARD_VETO">硬否决</SelectItem>
                <SelectItem value="RULE_NOISE">规则噪声</SelectItem>
                <SelectItem value="LOW_QUALITY">内容不足</SelectItem>
                <SelectItem value="CONTENT_FETCH_FAILED">抓取失败</SelectItem>
                <SelectItem value="PENDING_SCORE">待评分</SelectItem>
                <SelectItem value="AI_ENGINE_UNAVAILABLE">AI 不可用</SelectItem>
                <SelectItem value="MODEL_QUOTA_STOPPED">模型额度暂停</SelectItem>
              </SelectContent>
            </Select>
            <Select value={sort} onValueChange={(value) => { setSort(value); setPage(1); }}>
              <SelectTrigger sx={{ height: 32, width: 128, fontSize: 'var(--dr-type-caption)' }} aria-label="排序方式">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="newest">最新优先</SelectItem>
                <SelectItem value="oldest">最早优先</SelectItem>
                <SelectItem value="source">按来源</SelectItem>
                <SelectItem value="reason">按原因</SelectItem>
                <SelectItem value="score">按评分</SelectItem>
                <SelectItem value="priority">优先处理</SelectItem>
              </SelectContent>
            </Select>
            <Select value={perPage} onValueChange={(value) => { setPerPage(value as typeof perPage); setPage(1); }}>
              <SelectTrigger sx={{ height: 32, width: 96, fontSize: 'var(--dr-type-caption)' }} aria-label="每页条数">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="20">20 条</SelectItem>
                <SelectItem value="50">50 条</SelectItem>
                <SelectItem value="100">100 条</SelectItem>
                <SelectItem value="all">全部</SelectItem>
              </SelectContent>
            </Select>
            <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
              {q.isLoading ? '加载中…' : `${q.data?.items.length ?? 0} / ${q.data?.total ?? 0} 条`}
            </Box>
          </Box>
        </Box>
        <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 10%, var(--dr-color-surface))', px: 2, py: 1 }}>
          <Box component={SearchIcon} sx={{ width: 16, height: 16, color: 'text.secondary' }} aria-hidden="true" />
          <Input
            value={query}
            onChange={(event) => { setQuery(event.target.value); setPage(1); }}
            placeholder="搜索标题、URL 或失败信息"
            aria-label="搜索治理条目"
            sx={{ height: 32, minWidth: 224, maxWidth: 448, fontSize: 'var(--dr-type-caption)' }}
          />
          <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>筛选结果按 canonicalUrl 去重</Box>
        </Box>
        {actionMessage ? (
          <Alert severity={actionTone} role={actionTone === 'error' ? 'alert' : 'status'} sx={{ borderRadius: 0 }}>
            {actionMessage}
          </Alert>
        ) : null}
        {kind === 'filtered' && status === 'pending' && visiblePendingIds.length > 0 ? (
          <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 10%, var(--dr-color-surface))', px: 2, py: 1, fontSize: 'var(--dr-type-caption)' }}>
            <Box component="label" sx={{ display: 'inline-flex', cursor: 'pointer', alignItems: 'center', gap: 1, fontWeight: 'var(--dr-weight-medium)' }}>
              <Checkbox
                size="small"
                checked={allVisibleSelected}
                onChange={(event) => setSelectedIds(event.target.checked ? visiblePendingIds : [])}
                aria-label="全选当前页待治理内容"
              />
              全选当前页
            </Box>
            {selectedIds.length > 0 ? (
              <>
                <Box component="span" sx={{ color: 'text.secondary' }}>已选 {selectedIds.length} 条</Box>
                <Button
                  type="button"
                  size="xs"
                  disabled={bulkActionMut.isPending}
                  onClick={() => bulkActionMut.mutate('promote')}
                >
                  <Check />
                  批量提升
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={bulkActionMut.isPending}
                  onClick={() => setConfirmingBulkDismiss(true)}
                >
                  <EyeOff />
                  批量忽略
                </Button>
              </>
            ) : (
              <Box component="span" sx={{ color: 'text.secondary' }}>批量提升或忽略当前页内容</Box>
            )}
          </Box>
        ) : null}
        {q.isLoading ? <QueueSkeleton /> : null}
        {q.isError ? <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error).message}</Box> : null}
        <Box component="div" sx={{ '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' } }}>
          {(q.data?.items ?? []).map((item) => (
            <Box data-admin-hover-group="true" component="div" key={item.id} sx={{ px: 2, py: 2, transition: 'color, background-color, border-color var(--dr-motion-fast)', '&:hover': { backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 20%, var(--dr-color-surface))' } }}>
              <Box component="div" sx={{ display: 'flex', alignItems: 'flex-start', gap: 1.5 }}>
                {kind === 'filtered' && item.status === 'pending' ? (
                  <Checkbox
                    size="small"
                    checked={selectedIds.includes(item.id)}
                    onChange={(event) => toggleSelected(item.id, event.target.checked)}
                    aria-label={`选择治理条目：${item.title}`}
                    sx={{ mt: -0.5 }}
                  />
                ) : null}
                <Box
                  component="span"
                  sx={[{ mt: 1, width: 8, height: 8, flexShrink: 0, borderRadius: 'var(--dr-radius-pill)' }, item.kind === 'failed' ? { backgroundColor: 'error.main' } : { backgroundColor: 'var(--dr-color-tier-noise)' }]}
                  aria-hidden="true"
                />
                <Box component="div" sx={{ minWidth: 0, flex: '1 1 0%' }}>
                  <Box component="div" sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5 }}>
                    <Box component="div" sx={{ minWidth: 0 }}>
                      <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                        <Box component="h3" sx={{ fontWeight: 'var(--dr-weight-medium)', lineHeight: 'var(--dr-line-height-heading)' }}>{item.title}</Box>
                        <Badge variant="outline">{item.source.name}</Badge>
                        {item.distilledTier ? <Badge variant="secondary">{readingTierLabel(item.distilledTier)}</Badge> : null}
                        {item.resolved ? <Badge variant="secondary">已恢复</Badge> : null}
                      </Box>
                      <Box component="div" sx={{ mt: 1, display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1, rowGap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                        <Box component="code" sx={item.kind === 'failed' ? { color: 'error.main' } : undefined}>{item.reasonCode}</Box>
                        <span aria-hidden="true">·</span>
                        <span>{new Date(item.createdAt).toLocaleString('zh-CN')}</span>
                      </Box>
                    </Box>
                    <Box component="div" sx={{ display: 'flex', flexShrink: 0, alignItems: 'center', gap: 0.5 }}>
                      <Box component="a" href={item.url} target="_blank" rel="noreferrer" title="打开原文" aria-label="打开原文" sx={{ borderRadius: 'var(--dr-radius-xs)', p: 1, color: 'text.secondary', opacity: 0.7, '&:hover': { backgroundColor: 'action.hover', color: 'text.primary' }, '[data-admin-hover-group]:hover &': { opacity: 1 } }}>
                        <Box component={ExternalLink} sx={{ width: 16, height: 16 }} />
                      </Box>
                      {kind === 'filtered' && item.status === 'pending' ? (
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon-sm"
                              disabled={actionMut.isPending}
                              aria-label={`打开治理操作：${item.title}`}
                              title="更多治理操作"
                              sx={{ color: 'text.secondary', '&:hover': { color: 'text.primary' } }}
                            >
                              <MoreHorizontal />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              disabled={actionMut.isPending}
                              onSelect={() => actionMut.mutate({ id: item.id, action: 'promote' })}
                            >
                              <Check />
                              提升到雷达
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              disabled={actionMut.isPending}
                              sx={{ color: 'text.secondary' }}
                              onSelect={() => actionMut.mutate({ id: item.id, action: 'dismiss' })}
                            >
                              <EyeOff />
                              忽略
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      ) : null}
                    </Box>
                  </Box>
                  {item.reasonMessage ? (
                    <Box component="p" sx={[{ mt: 1, fontSize: 'var(--dr-type-caption)' }, item.kind === 'failed' ? { color: 'error.main' } : { color: 'text.secondary' }]}>
                      {item.reasonMessage}
                    </Box>
                  ) : null}
                  {item.body ? (
                    <Box component="p" sx={{ mt: 1, display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: 2, overflow: 'hidden', fontSize: 'var(--dr-type-body)', lineHeight: 'var(--dr-line-height-body)', color: 'text.secondary' }}>
                      {governancePreview(item.body)}
                    </Box>
                  ) : null}
                  {item.kind === 'failed' && item.errorType ? (
                    <Box component="p" sx={{ mt: 1, display: 'inline-flex', alignItems: 'center', gap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>
                      <Box component={FileWarning} sx={{ width: 14, height: 14 }} />
                      {item.errorType} · {item.errorDomain ?? 'unknown'}
                    </Box>
                  ) : null}
                </Box>
              </Box>
            </Box>
          ))}
        </Box>
        {!q.isLoading && !q.isError && (q.data?.items.length ?? 0) === 0 ? (
          <EmptyState
            title={kind === 'filtered' ? '暂无待治理内容' : '暂无失败条目'}
            description={kind === 'filtered'
              ? '不推荐、待评分、规则噪声和低质量内容会出现在这里。当前没有待处理记录。'
              : '新的同步失败会在这里留下逐条记录。当前没有未解决失败。'}
            action={kind === 'filtered' && (counts?.failedPending ?? 0) > 0 ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setKind('failed');
                  setStatus('pending');
                }}
              >
                <FileWarning />
                查看失败条目（{counts?.failedPending}）
              </Button>
            ) : undefined}
          />
        ) : null}
        {q.data && q.data.totalPages > 1 ? (
          <Pagination page={q.data.page} totalPages={q.data.totalPages} onPageChange={setPage} disabled={q.isFetching} />
        ) : null}
      </Box>
      <AppDialog
        open={confirmingBulkDismiss}
        onClose={() => setConfirmingBulkDismiss(false)}
        title="忽略选中内容？"
        description={`确定忽略选中的 ${selectedIds.length} 条内容吗？`}
        actions={(
          <>
            <AppButton type="button" variant="outlined" onClick={() => setConfirmingBulkDismiss(false)}>
              取消
            </AppButton>
            <AppButton
              type="button"
              variant="contained"
              color="error"
              onClick={() => {
                setConfirmingBulkDismiss(false);
                bulkActionMut.mutate('dismiss');
              }}
            >
              确认忽略
            </AppButton>
          </>
        )}
      />
    </Box>
  );
}

function governancePreview(value: string): string {
  return cleanResearchText(value)
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1')
    .replace(/<[^>]+>/gu, ' ')
    .replace(/`{1,3}/gu, '')
    .replace(/[#>*_~|]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function GovernanceMetric({
  label,
  value,
  tone,
  icon,
}: {
  label: string;
  value: number | string;
  tone: 'warning' | 'danger' | 'success' | 'muted';
  icon: React.ReactNode;
}) {
  const toneSx = {
    warning: { color: 'warning.main', backgroundColor: 'var(--dr-color-warning-container)' },
    danger: { color: 'error.main', backgroundColor: 'var(--dr-color-danger-container)' },
    success: { color: 'success.main', backgroundColor: 'var(--dr-color-success-container)' },
    muted: { color: 'text.secondary', backgroundColor: 'action.hover' },
  }[tone];
  return (
    <Box component="div" sx={{ borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper', p: 1.5 }}>
      <Box component="div" sx={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
        <span>{label}</span>
        <Box component="span" sx={[{ display: 'inline-flex', width: 24, height: 24, alignItems: 'center', justifyContent: 'center', borderRadius: 'var(--dr-radius-xs)' }, toneSx]}>{icon}</Box>
      </Box>
      <Typography
        component="div"
        variant="h2"
        sx={{ mt: 1, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}
      >
        {value}
      </Typography>
    </Box>
  );
}
