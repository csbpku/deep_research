'use client';

import type React from 'react';
import { Fragment, useMemo, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Skeleton } from '@mui/material';
import {
  Activity,
  CalendarDays,
  ChevronDown,
  CircleAlert,
  DollarSign,
  ExternalLink,
  FileWarning,
  LoaderCircle,
  Play,
  Radar as RadarIcon,
  RefreshCw,
  Sparkles,
  Timer,
} from 'lucide-react';
import { usePageVisible } from '@/lib/use-page-visible';
import { StatCard } from '@/components/domain/StatCard';
import { formatSourceType } from '@/lib/radar/source-labels';
import { Badge, Button, Input } from '../AdminMaterial';
import { consecutiveEmptyRuns } from '../radar-run-health';
import {
  PipelineMetric,
  RadarHealthBadge,
  RadarMetric,
  SyncStatusBadge,
  formatElapsed,
  formatRunTime,
  shanghaiDateValue,
  stageCount,
} from './shared';
import type {
  DashboardData,
  DisplayRadarRun,
  RadarDiagnosticListResponse,
  RadarRunStatus,
} from './types';

export function DashboardTab() {
  const visible = usePageVisible();
  const queryClient = useQueryClient();
  const [radarActionMessage, setRadarActionMessage] = useState('');
  const [radarDate, setRadarDate] = useState(() => shanghaiDateValue());
  const [runFilter, setRunFilter] = useState<'all' | 'attention' | 'new'>('all');
  const [failureRunId, setFailureRunId] = useState<string | null>(null);
  const q = useQuery<DashboardData>({
    queryKey: ['admin-dashboard'],
    queryFn: async () => {
      const r = await fetch('/api/admin/dashboard', { cache: 'no-store' });
      if (!r.ok) throw new Error('加载失败');
      return r.json();
    },
    refetchInterval: visible ? 15_000 : false,
  });
  const runsQ = useQuery<RadarRunStatus[]>({
    queryKey: ['admin-radar-runs', radarDate],
    queryFn: async () => {
      const params = new URLSearchParams({ limit: '1000', date: radarDate });
      const r = await fetch(`/api/admin/radar/runs?${params.toString()}`, { cache: 'no-store' });
      if (!r.ok) throw new Error('加载逐源同步状态失败');
      return r.json();
    },
    refetchInterval: visible ? 30_000 : false,
  });
  const syncMut = useMutation({
    mutationFn: async () => {
      const response = await fetch('/api/admin/radar/sync', { method: 'POST' });
      if (response.status === 409) {
        throw new Error('已有同步任务进行中，请等待完成后再试');
      }
      if (!response.ok) throw new Error('同步任务提交失败');
      return response.json();
    },
    onSuccess: () => {
      setRadarActionMessage('雷达同步已提交，完成后会刷新候选和主题状态');
      queryClient.invalidateQueries({ queryKey: ['admin-dashboard'] });
      queryClient.invalidateQueries({ queryKey: ['admin-radar-runs'] });
    },
    onError: (error) => {
      setRadarActionMessage((error as Error).message);
    },
  });
  const retrySourceMut = useMutation({
    mutationFn: async (runId: string) => {
      const response = await fetch(`/api/admin/radar/runs/${runId}/retry`, { method: 'POST' });
      if (!response.ok) {
        const body = await response.json().catch(() => ({ message: '来源重跑失败' }));
        throw new Error((body as { message?: string }).message ?? '来源重跑失败');
      }
      return response.json();
    },
    onSuccess: () => {
      setRadarActionMessage('来源级重跑已提交');
      queryClient.invalidateQueries({ queryKey: ['admin-radar-runs'] });
    },
    onError: (error) => setRadarActionMessage((error as Error).message),
  });

  const syncInFlight = q.data?.radar.lastSync?.status === 'running';
  const latestRuns = useMemo(() => {
    const latest = new Map<string, RadarRunStatus>();
    for (const run of runsQ.data ?? []) {
      if (!latest.has(run.sourceId)) latest.set(run.sourceId, run);
    }
    return [...latest.values()];
  }, [runsQ.data]);
  const runSummary = useMemo(() => ({
    completed: latestRuns.filter((run) => run.status === 'completed').length,
    partial: latestRuns.filter((run) => run.status === 'partial').length,
    failed: latestRuns.filter((run) => run.status === 'failed').length,
    running: latestRuns.filter((run) => run.status === 'running').length,
    totalNew: latestRuns.reduce((sum, run) => sum + run.totalNew, 0),
    pendingScore: latestRuns.reduce((sum, run) => sum + (run.sourcePendingScoreCount ?? run.pendingScoreCount), 0),
    pendingEnrichment: latestRuns.reduce(
      (sum, run) => sum + run.pendingEnrichmentCount,
      0,
    ),
  }), [latestRuns]);
  const dailyNewBySource = useMemo(() => {
    const totals = new Map<string, number>();
    for (const run of runsQ.data ?? []) {
      totals.set(run.sourceId, (totals.get(run.sourceId) ?? 0) + run.totalNew);
    }
    return totals;
  }, [runsQ.data]);
  const emptyStreaks = useMemo(() => consecutiveEmptyRuns(runsQ.data ?? []), [runsQ.data]);
  const displayRuns = useMemo<DisplayRadarRun[]>(() => {
    const history = new Map<string, { attempts: number; failures: number }>();
    for (const run of runsQ.data ?? []) {
      const current = history.get(run.sourceId) ?? { attempts: 0, failures: 0 };
      current.attempts += 1;
      if (run.status === 'failed' || run.status === 'partial') current.failures += 1;
      history.set(run.sourceId, current);
    }
    return latestRuns.map((run) => {
      const sourceHistory = history.get(run.sourceId) ?? { attempts: 1, failures: 0 };
      return {
        ...run,
        // The row represents the source's latest status, but its +N is the
        // full selected-day total so the visible rows add up to dailyNew.
        totalNew: dailyNewBySource.get(run.sourceId) ?? 0,
        attemptCount: sourceHistory.attempts,
        historicalFailureCount: sourceHistory.failures,
        recovered: run.status === 'completed' && run.totalFetched > 0 && sourceHistory.failures > 0,
        emptyStreak: emptyStreaks.get(run.sourceId) ?? 0,
      };
    });
  }, [dailyNewBySource, emptyStreaks, latestRuns, runsQ.data]);
  const dailyNew = useMemo(
    () => (runsQ.data ?? []).reduce((sum, run) => sum + run.totalNew, 0),
    [runsQ.data],
  );
  const sortedRuns = useMemo(() => {
    const statusRank: Record<string, number> = {
      running: 0,
      failed: 1,
      partial: 2,
      completed: 3,
    };
    return [...displayRuns].sort((a, b) => {
      const statusDelta = (statusRank[a.status] ?? 4) - (statusRank[b.status] ?? 4);
      if (statusDelta !== 0) return statusDelta;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });
  }, [displayRuns]);
  const visibleRuns = useMemo(() => sortedRuns.filter((run) => {
    if (runFilter === 'attention') {
      return run.status === 'running' || run.status === 'partial' || run.status === 'failed' || run.emptyStreak >= 3;
    }
    if (runFilter === 'new') return run.totalNew > 0;
    return true;
  }), [runFilter, sortedRuns]);
  const attentionCount = displayRuns.filter((run) =>
    run.status === 'running' || run.status === 'partial' || run.status === 'failed' || run.emptyStreak >= 3,
  ).length;
  const recoveredCount = displayRuns.filter((run) => run.recovered).length;

  if (q.isLoading) {
    return (
      <Box component="div" sx={{ display: 'grid', gap: 1.5, '@media (min-width:640px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))' }, '@media (min-width:1280px)': { gridTemplateColumns: 'repeat(4, minmax(0, 1fr))' } }}>
        {[0, 1, 2, 3].map((i) => (
          <Skeleton key={i} sx={{ height: 80, width: '100%' }} />
        ))}
      </Box>
    );
  }
  if (q.isError || !q.data) {
    return <Box component="p" sx={{ fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(q.error as Error)?.message ?? '加载失败'}</Box>;
  }

  const d = q.data;

  return (
    <div>
      <Box component="section" sx={{ mb: 2, overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
        <Box component="div" sx={{ borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
          <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1 }}>
            <div>
              <Box component="h2" sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-title-small)', fontWeight: 'var(--dr-weight-semibold)' }}>
                <Box component={CircleAlert} sx={{ width: 16, height: 16, color: 'primary.main' }} />
                异常优先
              </Box>
              <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>先处理会阻塞内容质量和研究交付的事项。</Box>
            </div>
            <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
              仪表板每 5 秒刷新
            </Box>
          </Box>
        </Box>
        <Box component="div" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 0.125, backgroundColor: 'divider', '@media (min-width:640px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }, '@media (min-width:1280px)': { gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' } }}>
          <StatCard
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                <Box component={CircleAlert} sx={{ width: 12, height: 12 }} />
                今日异常
              </Box>
            }
            value={
              d.pendingReviews.total
              + d.jobs.failedLast24h
              + d.jobs.failedImportJobs
              + d.radar.monitor.latest.failed
              + d.radar.monitor.latest.partial
            }
            hint={`雷达失败 ${d.radar.monitor.latest.failed + d.radar.monitor.latest.partial} · AI 失败 ${d.jobs.failedLast24h}`}
            tone="primary"
            variant="grid" density="compact"
          />
          <StatCard
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                <Box component={Timer} sx={{ width: 12, height: 12 }} />
                待处理
              </Box>
            }
            value={d.pendingReviews.total}
            hint={
              <span>
                分享 {d.pendingReviews.shares} · 待提炼 {d.pendingReviews.commentNominations}
              </span>
            }
            tone={d.pendingReviews.total > 0 ? 'primary' : 'default'}
            variant="grid" density="compact"
          />
          <StatCard
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                <Box component={RadarIcon} sx={{ width: 12, height: 12 }} />
                雷达待治理
              </Box>
            }
            value={d.radar.monitor.failedUniqueItems}
            hint={`待评分 ${d.radar.monitor.readingLevels.pending} · 待补全 ${d.radar.monitor.pendingEnrichment}`}
            tone={d.radar.monitor.failedUniqueItems > 0 ? 'primary' : 'default'}
            variant="grid" density="compact"
          />
          <StatCard
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                <Box component={Sparkles} sx={{ width: 12, height: 12 }} />
                AI 调研失败
              </Box>
            }
            value={d.jobs.failedLast24h + d.jobs.failedImportJobs}
            hint={`过去 24h 提交 ${d.jobs.submittedLast24h}`}
            tone={d.jobs.failedLast24h + d.jobs.failedImportJobs > 0 ? 'primary' : 'default'}
            variant="grid" density="compact"
          />
          <StatCard
            label={
              <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                <Box component={DollarSign} sx={{ width: 12, height: 12 }} />
                本月调研已记录费用
              </Box>
            }
            value={`$${d.cost.monthUsd}`}
            hint="仅含调研任务已记录费用，不代表全部 AI 账单"
            variant="grid" density="compact" sx={{ gridColumn: 'span 2 / span 2', '@media (min-width:1280px)': { gridColumn: 'span 1 / span 1' } }}
          />
        </Box>
      </Box>

      <Box data-admin-hover-group="true" component="details" sx={{ mb: 2, borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface) 50%, var(--dr-color-surface-container))' }}>
        <Box component="summary" sx={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, px: 2, py: 1.5, fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-semibold)', '&::-webkit-details-marker': { display: 'none' } }}>
          <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><Box component={Sparkles} sx={{ width: 16, height: 16, color: 'primary.main' }} />认知闭环 V2 · 近 7 天</Box>
          <Box component={ChevronDown} sx={{ width: 16, height: 16, color: 'text.secondary', transition: 'transform var(--dr-motion-fast)', 'details[open] &': { transform: 'rotate(180deg)' } }} aria-hidden />
        </Box>
        <Box component="div" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', p: 1.5 }}>
          <Box component="div" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 1, '@media (min-width:640px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }, '@media (min-width:1024px)': { gridTemplateColumns: 'repeat(5, minmax(0, 1fr))' } }}>
            <StatCard
              label={<span>专题被关注</span>}
              value={d.cognitionLoop.topicFollowed}
              hint={`取消 ${d.cognitionLoop.topicUnfollowed}`}
              tone="primary"
              density="dense"
            />
            <StatCard
              label={<span>专题深度查看</span>}
              value={d.cognitionLoop.topicViewedWithUnread}
              hint="含未读议题时"
              tone={d.cognitionLoop.topicViewedWithUnread > 0 ? 'primary' : 'default'}
              density="dense"
            />
            <StatCard
              label={<span>专题发起调研</span>}
              value={d.cognitionLoop.topicResearchStarted}
              tone="primary"
              density="dense"
            />
            <StatCard
              label={<span>确认研究计划</span>}
              value={d.cognitionLoop.researchPlanConfirmed}
              hint={
                d.cognitionLoop.topicResearchStarted > 0
                  ? `${Math.round(
                      (d.cognitionLoop.researchPlanConfirmed /
                        Math.max(1, d.cognitionLoop.topicResearchStarted)) *
                        100,
                    )}% 转化`
                  : '尚无样本'
              }
              density="dense"
            />
            <StatCard
              label={<span>复用上下文</span>}
              value={d.cognitionLoop.researchContextReused}
              hint="研究复用了历史上下文的次数"
              tone={d.cognitionLoop.researchContextReused > 0 ? 'primary' : 'default'}
              density="dense"
            />
          </Box>
        </Box>
      </Box>

      <Box data-admin-hover-group="true" component="details" sx={{ mb: 2, overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
        <Box component="summary" sx={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, px: 2, py: 1.5, fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-semibold)', '&::-webkit-details-marker': { display: 'none' } }}>
          <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}><Box component={RadarIcon} sx={{ width: 16, height: 16, color: 'text.secondary' }} />雷达运行明细</Box>
          <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-regular)', color: 'text.secondary' }}>
            异常 {attentionCount} · 进入后查看逐源状态
            <Box component={ChevronDown} sx={{ width: 16, height: 16, transition: 'transform var(--dr-motion-fast)', 'details[open] &': { transform: 'rotate(180deg)' } }} aria-hidden />
          </Box>
        </Box>
        <Box component="div" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', p: 1.5 }}>
          <RadarMonitorPanel monitor={d.radar.monitor} generatedAt={d.generatedAt} />
          <RadarScoringRules />

          <Box component="section" sx={{ overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
            <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
              <div>
                <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
                  <Box component="h2" sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-title-small)', fontWeight: 'var(--dr-weight-semibold)' }}>
                    <Box component={RadarIcon} sx={{ width: 16, height: 16, color: 'text.secondary' }} />
                    雷达同步
                  </Box>
                  <RadarHealthBadge
                    running={runSummary.running}
                    failed={runSummary.failed}
                    partial={runSummary.partial}
                    pending={runSummary.pendingScore + runSummary.pendingEnrichment}
                  />
                </Box>
                <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                  同步、评分与内容补全的逐源运行状态
                </Box>
              </div>
              <Box component="div" sx={{ display: 'grid', width: '100%', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', alignItems: 'flex-end', gap: 1, '@media (min-width:640px)': { display: 'flex', width: 'auto', flexWrap: 'wrap', justifyContent: 'flex-end' } }}>
                <Box component="label" sx={{ gridColumn: 'span 2 / span 2', display: 'grid', gap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary', '@media (min-width:640px)': { gridColumn: 'span 1 / span 1' } }}>
                  <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', gap: 0.5 }}>
                    <Box component={CalendarDays} sx={{ width: 14, height: 14 }} />
                    查看日期
                  </Box>
                  <Input
                    type="date"
                    value={radarDate}
                    max={shanghaiDateValue()}
                    sx={{ height: 32, width: '100%', fontSize: 'var(--dr-type-caption)', '@media (min-width:640px)': { width: 148 } }}
                    onChange={(event) => {
                      setRadarDate(event.target.value || shanghaiDateValue());
                      setRunFilter('all');
                    }}
                  />
                </Box>
                <Button
                  type="button"
                  size="sm"
                  sx={{ width: '100%', '@media (min-width:640px)': { width: 'auto' } }}
                  disabled={syncMut.isPending || syncInFlight}
                  onClick={() => syncMut.mutate()}
                >
                  <Box component={RefreshCw} sx={[{ width: 16, height: 16 }, syncMut.isPending && { animation: 'adminSpin 1s linear infinite' }]} />
                  启动今日同步
                </Button>
              </Box>
            </Box>
            {radarActionMessage ? (
              <Box component="p" sx={{ borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }} aria-live="polite">
                {radarActionMessage}
              </Box>
            ) : null}
            {syncInFlight ? (
              <Box
                component="div"
                sx={{ display: 'flex', alignItems: 'center', gap: 1, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'color-mix(in srgb, var(--dr-color-primary) 20%, var(--dr-color-outline))', backgroundColor: 'color-mix(in srgb, var(--dr-color-primary-container) 50%, var(--dr-color-surface))', px: 2, py: 1, fontSize: 'var(--dr-type-caption)', color: 'primary.main' }}
                aria-live="polite"
              >
                <Box component={LoaderCircle} sx={{ width: 14, height: 14, animation: 'adminSpin 1s linear infinite' }} />
                当前同步正在运行，完成后会自动刷新候选和主题状态。
              </Box>
            ) : null}
            {runsQ.isLoading ? (
              <Box component="div" sx={{ display: 'grid', gap: 1, p: 2 }}>
                {[0, 1, 2].map((i) => <Skeleton key={i} sx={{ height: 48, width: '100%' }} />)}
              </Box>
            ) : runsQ.isError ? (
              <Box component="p" sx={{ p: 2, fontSize: 'var(--dr-type-body)', color: 'error.main' }}>{(runsQ.error as Error).message}</Box>
            ) : latestRuns.length === 0 ? (
              <Box component="p" sx={{ p: 2, fontSize: 'var(--dr-type-body)', color: 'text.secondary' }}>该日期暂无同步记录</Box>
            ) : (
              <>
                <Box component="div" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 20%, var(--dr-color-surface))', '@media (min-width:640px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }, '@media (min-width:1280px)': { gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' } }}>
                  <RadarMetric label="信息源" value={latestRuns.length} />
                  <RadarMetric label="完成" value={runSummary.completed} tone="success" />
                  <RadarMetric label="当前异常" value={attentionCount} tone={attentionCount > 0 ? 'danger' : 'default'} />
                  <RadarMetric label="今日新增" value={`+${dailyNew}`} tone="success" />
                  <RadarMetric label="当前待评分" value={runSummary.pendingScore} tone={runSummary.pendingScore > 0 ? 'warning' : 'default'} />
                  <RadarMetric label="待补全" value={runSummary.pendingEnrichment} tone={runSummary.pendingEnrichment > 0 ? 'warning' : 'default'} />
                </Box>

                <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1 }}>
                  <Box component="div" sx={{ display: 'inline-flex', overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
                    {([
                      ['all', `全部 ${latestRuns.length}`],
                      ['attention', `异常 ${attentionCount}`],
                      ['new', `有新增 ${displayRuns.filter((run) => run.totalNew > 0).length}`],
                    ] as const).map(([key, label]) => (
                      <Box
                        component="button"
                        key={key}
                        type="button"
                        aria-pressed={runFilter === key}
                        sx={[{ height: 28, borderRight: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 1.5, fontSize: 'var(--dr-type-caption)', transition: 'color, background-color, border-color var(--dr-motion-fast)', '&:last-of-type': { borderRightWidth: 0 } }, runFilter === key ? { backgroundColor: 'text.primary', fontWeight: 'var(--dr-weight-medium)', color: 'background.paper' } : { color: 'text.secondary', '&:hover': { backgroundColor: 'action.hover', color: 'text.primary' } }]}
                        onClick={() => setRunFilter(key)}
                      >
                        {label}
                      </Box>
                    ))}
                  </Box>
                  <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                    {visibleRuns.length} 个结果 · 每个来源显示最近一次运行
                    {recoveredCount > 0 ? ` · ${recoveredCount} 个来源已恢复` : ''}
                  </Box>
                </Box>

                <Box component="div" sx={{ display: 'none', overflowX: 'auto', '@media (min-width:768px)': { display: 'block' } }}>
                  <Box component="table" sx={{ width: '100%', minWidth: 980, textAlign: 'left', fontSize: 'var(--dr-type-caption)' }}>
                    <Box component="thead" sx={{ borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 10%, var(--dr-color-surface))', color: 'text.secondary' }}>
                      <tr>
                        <Box component="th" sx={{ px: 2, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>信息源</Box>
                        <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>状态</Box>
                        <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>同步结果</Box>
                        <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>后处理</Box>
                        <Box component="th" sx={{ px: 2, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>耗时 / 问题</Box>
                        <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>操作</Box>
                      </tr>
                    </Box>
                    <Box component="tbody" sx={{ '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' } }}>
                      {visibleRuns.map((run) => (
                        <Fragment key={run.sourceId}>
                          <Box
                            component="tr"
                            sx={[{ verticalAlign: 'middle', transition: 'color, background-color, border-color var(--dr-motion-fast)', '&:hover': { backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 20%, var(--dr-color-surface))' } }, run.status === 'failed' && { backgroundColor: 'color-mix(in srgb, var(--dr-color-danger) 4%, var(--dr-color-surface))' }, run.status === 'partial' && { backgroundColor: 'var(--dr-color-warning-container)' }]}
                          >
                            <Box component="td" sx={{ px: 2, py: 1.5 }}>
                              <Box component="div" sx={{ fontWeight: 'var(--dr-weight-medium)', color: 'text.primary' }}>{run.sourceName}</Box>
                              <Box component="div" sx={{ mt: 0.5, display: 'flex', alignItems: 'center', gap: 1, color: 'text.secondary' }}>
                                <span>{formatSourceType(run.sourceType).short}</span>
                                <span aria-hidden="true">·</span>
                                <span>{run.triggeredBy === 'cron' ? '定时' : '手动'}</span>
                              </Box>
                            </Box>
                            <Box component="td" sx={{ px: 1.5, py: 1.5 }}>
                              <SyncStatusBadge status={run.status} />
                              {run.emptyStreak >= 3 ? (
                                <Box component="div" sx={{ mt: 0.5, color: 'warning.main' }}>
                                  当日连续空结果 {run.emptyStreak} 次
                                </Box>
                              ) : null}
                              {run.recovered ? (
                                <Box component="div" sx={[{ mt: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)' }, { color: 'success.main' }]}>
                                  已恢复 · 历史失败 {run.historicalFailureCount} 次
                                </Box>
                              ) : run.attemptCount > 1 ? (
                                <Box component="div" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                                  第 {run.attemptCount} 次运行
                                </Box>
                              ) : null}
                              <Box component="div" sx={{ mt: 0.5, fontFamily: 'monospace', fontSize: 'var(--dr-type-caption)', fontVariantNumeric: 'tabular-nums', color: 'text.secondary' }}>
                                {formatRunTime(run.completedAt ?? run.createdAt)}
                              </Box>
                            </Box>
                            <Box component="td" sx={{ px: 1.5, py: 1.5 }}>
                              <Box component="div" sx={{ fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums', color: 'text.primary' }}>
                                {run.totalFetched}
                                <Box component="span" sx={{ ml: 0.5, fontFamily: 'var(--dr-font-family)', color: 'text.secondary' }}>抓取</Box>
                                <Box component="span" sx={[{ ml: 1 }, { color: 'success.main' }]}>+{run.totalNew}</Box>
                              </Box>
                              {run.totalFailed > 0 ? (
                                <Box component="div" sx={{ mt: 0.5, color: 'error.main' }}>失败 {run.totalFailed}</Box>
                              ) : (
                                <Box component="div" sx={{ mt: 0.5, color: 'text.secondary' }}>跳过 {run.totalSkipped}</Box>
                              )}
                            </Box>
                            <Box component="td" sx={{ width: 210, px: 1.5, py: 1.5 }}>
                              <PipelineMetric
                                label="评分"
                                completed={run.scoredCount}
                                total={run.candidateCount}
                                pending={run.pendingScoreCount}
                              />
                              {(run.sourcePendingScoreCount ?? 0) > 0 ? (
                                <Box component="div" sx={{ color: 'warning.main' }}>当前待评分 {run.sourcePendingScoreCount}</Box>
                              ) : null}
                              {(run.fallbackCount ?? 0) > 0 ? (
                                <Box component="div" sx={{ color: 'warning.main' }}>本次降级 {run.fallbackCount}</Box>
                              ) : null}
                              <PipelineMetric
                                label="补全"
                                completed={run.enrichedCount}
                                total={run.candidateCount}
                                pending={run.pendingEnrichmentCount}
                              />
                            </Box>
                            <Box component="td" sx={{ maxWidth: 240, px: 2, py: 1.5, color: 'text.secondary' }}>
                              <Box component="div" sx={{ fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{formatElapsed(run.elapsedMs)}</Box>
                              {run.costStatus === 'unavailable' ? <Box component="div">本次费用未记录</Box> : null}
                              {run.costStatus === 'reported' ? <Box component="div">摘要已记录 ${run.costUsd?.toFixed(4)}</Box> : null}
                              {run.errorCode ? (
                                <Box component="div" sx={{ mt: 0.5, whiteSpace: 'normal', overflowWrap: 'anywhere', fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>
                                  <code>{run.errorCode}</code>
                                  {run.errorMessage ? <Box component="div" sx={{ mt: 0.5, fontFamily: 'var(--dr-font-family)' }}>{run.errorMessage}</Box> : null}
                                </Box>
                              ) : null}
                            </Box>
                            <Box component="td" sx={{ px: 1.5, py: 1.5 }}>
                              <Box component="div" sx={{ display: 'flex', alignItems: 'center', gap: 0.5 }}>
                                <Button
                                  type="button"
                                  variant="outline"
                                  size="xs"
                                  title="重跑此来源"
                                  aria-label={`重跑${run.sourceName}`}
                                  disabled={retrySourceMut.isPending || syncMut.isPending || syncInFlight}
                                  onClick={() => retrySourceMut.mutate(run.id)}
                                >
                                  <Box component={Play} sx={{ width: 14, height: 14 }} />
                                  重跑
                                </Button>
                                {run.totalFailed > 0 ? (
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon-sm"
                                    title="查看失败条目"
                                    aria-label={`查看${run.sourceName}失败条目`}
                                    onClick={() => setFailureRunId(failureRunId === run.id ? null : run.id)}
                                  >
                                    <Box component={FileWarning} sx={{ width: 14, height: 14 }} />
                                  </Button>
                                ) : null}
                              </Box>
                            </Box>
                          </Box>
                          {failureRunId === run.id ? (
                            <tr>
                              <Box component="td" colSpan={6} sx={{ p: 0 }}>
                                <RunFailureDetails runId={run.id} sourceName={run.sourceName} />
                              </Box>
                            </tr>
                          ) : null}
                        </Fragment>
                      ))}
                    </Box>
                  </Box>
                </Box>

                <Box component="div" sx={{ '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' }, '@media (min-width:768px)': { display: 'none' } }}>
                  {visibleRuns.map((run) => (
                    <Box
                      component="div"
                      key={run.sourceId}
                      sx={[{ px: 2, py: 1.5 }, run.status === 'failed' && { backgroundColor: 'color-mix(in srgb, var(--dr-color-danger) 4%, var(--dr-color-surface))' }, run.status === 'partial' && { backgroundColor: 'var(--dr-color-warning-container)' }]}
                    >
                      <Box component="div" sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5 }}>
                        <Box component="div" sx={{ minWidth: 0 }}>
                          <Box component="div" sx={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-medium)', color: 'text.primary' }}>{run.sourceName}</Box>
                          <Box component="div" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                            {formatSourceType(run.sourceType).short} · {run.triggeredBy === 'cron' ? '定时' : '手动'} · {formatRunTime(run.completedAt ?? run.createdAt)}
                          </Box>
                        </Box>
                        <Box component="div" sx={{ textAlign: 'right' }}>
                          <SyncStatusBadge status={run.status} />
                          {run.emptyStreak >= 3 ? (
                            <Box component="div" sx={{ mt: 0.5, color: 'warning.main' }}>当日连续空结果 {run.emptyStreak} 次</Box>
                          ) : null}
                          {run.recovered ? (
                            <Box component="div" sx={[{ mt: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)' }, { color: 'success.main' }]}>
                              已恢复 · 失败 {run.historicalFailureCount} 次
                            </Box>
                          ) : null}
                        </Box>
                      </Box>
                      {(run.sourcePendingScoreCount ?? 0) > 0 || (run.fallbackCount ?? 0) > 0 ? (
                        <Box component="div" sx={{ mt: 1, color: 'warning.main', fontSize: 'var(--dr-type-caption)' }}>
                          当前待评分 {run.sourcePendingScoreCount ?? 0} · 本次降级 {run.fallbackCount ?? 0}
                        </Box>
                      ) : null}
                      {run.costStatus === 'unavailable' ? (
                        <Box component="div" sx={{ mt: 0.5, color: 'text.secondary', fontSize: 'var(--dr-type-caption)' }}>本次费用未记录</Box>
                      ) : null}
                      <Box component="div" sx={{ mt: 1.5, display: 'grid', gridTemplateColumns: 'repeat(3, minmax(0, 1fr))', gap: 1.5, fontSize: 'var(--dr-type-caption)' }}>
                        <div>
                          <Box component="div" sx={{ color: 'text.secondary' }}>同步</Box>
                          <Box component="div" sx={{ mt: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>
                            {run.totalFetched} / <Box component="span" sx={{ color: 'success.main' }}>+{run.totalNew}</Box>
                          </Box>
                        </div>
                        <div>
                          <Box component="div" sx={{ color: 'text.secondary' }}>评分</Box>
                          <Box component="div" sx={{ mt: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{stageCount(run.scoredCount, run.candidateCount)}</Box>
                        </div>
                        <div>
                          <Box component="div" sx={{ color: 'text.secondary' }}>补全</Box>
                          <Box component="div" sx={{ mt: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{stageCount(run.enrichedCount, run.candidateCount)}</Box>
                        </div>
                      </Box>
                      {run.errorCode ? (
                        <Box component="div" sx={{ mt: 1, overflowWrap: 'anywhere', fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>
                          <code>{run.errorCode}</code>
                          {run.errorMessage ? <Box component="div" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)' }}>{run.errorMessage}</Box> : null}
                        </Box>
                      ) : null}
                      <Box component="div" sx={{ mt: 1, display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                        <Button
                          type="button"
                          variant="outline"
                          size="xs"
                          disabled={retrySourceMut.isPending || syncMut.isPending || syncInFlight}
                          onClick={() => retrySourceMut.mutate(run.id)}
                        >
                          <Play />
                          重跑
                        </Button>
                        {run.totalFailed > 0 ? (
                          <Button
                            type="button"
                            variant="ghost"
                            size="xs"
                            onClick={() => setFailureRunId(failureRunId === run.id ? null : run.id)}
                          >
                            <FileWarning />
                            查看失败条目
                          </Button>
                        ) : null}
                      </Box>
                      {failureRunId === run.id ? <RunFailureDetails runId={run.id} sourceName={run.sourceName} /> : null}
                    </Box>
                  ))}
                </Box>
              </>
            )}
          </Box>
        </Box>
      </Box>

      <Box component="p" sx={{ mt: 2, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
        数据生成时间：{new Date(d.generatedAt).toLocaleString('zh-CN')} · 仪表板每 5 秒、逐源明细每 30 秒自动刷新
      </Box>
    </div>
  );
}

function RadarMonitorPanel({
  monitor,
  generatedAt,
}: {
  monitor: DashboardData['radar']['monitor'];
  generatedAt: string;
}) {
  const levelTotal = Object.values(monitor.readingLevels).reduce((sum, count) => sum + count, 0);
  const scoreTotal = monitor.scoreDistribution.reduce((sum, bucket) => sum + bucket.count, 0);
  const completedRuns = monitor.latest.completed + monitor.latest.partial + monitor.latest.failed;
  const runProgress = monitor.latest.total > 0
    ? Math.round((completedRuns / monitor.latest.total) * 100)
    : 0;
  const maxLevel = Math.max(1, ...Object.values(monitor.readingLevels));
  const maxScore = Math.max(1, ...monitor.scoreDistribution.map((bucket) => bucket.count));

  return (
    <Box component="section" sx={{ mb: 2, overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
      <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
        <div>
          <Box component="div" sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            <Box component="h2" sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-title-small)', fontWeight: 'var(--dr-weight-semibold)' }}>
              <Box component={Activity} sx={{ width: 16, height: 16, color: 'text.secondary' }} />
              雷达实时监控
            </Box>
            <Box
              component="span"
              sx={[{ display: 'inline-flex', alignItems: 'center', gap: 0.5, borderRadius: 'var(--dr-radius-pill)', px: 1, py: 0.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-medium)' }, monitor.active ? { backgroundColor: 'var(--dr-color-primary-container)', color: 'primary.main' } : { backgroundColor: 'var(--dr-color-success-container)', color: 'success.main' }]}
            >
              <Box component="span" sx={[{ width: 6, height: 6, borderRadius: 'var(--dr-radius-pill)', backgroundColor: 'currentColor' }, monitor.active && { animation: 'adminPulse 1.5s ease-in-out infinite' }]} />
              {monitor.active ? '同步进行中' : '当前无运行任务'}
            </Box>
          </Box>
          <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
            今日 {monitor.date} · 数据更新时间 {new Date(generatedAt).toLocaleTimeString('zh-CN', { hour12: false })}
          </Box>
        </div>
        {monitor.activeSources.length > 0 ? (
          <Box component="div" sx={{ display: 'flex', maxWidth: '100%', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'flex-end', gap: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
            <span>正在处理：</span>
            {monitor.activeSources.slice(0, 4).map((source) => (
              <Badge key={`${source.name}-${source.startedAt}`} variant="secondary">{source.name}</Badge>
            ))}
            {monitor.activeSources.length > 4 ? <span>+{monitor.activeSources.length - 4}</span> : null}
          </Box>
        ) : null}
      </Box>

      <Box component="div" sx={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 20%, var(--dr-color-surface))', '@media (min-width:640px)': { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }, '@media (min-width:1280px)': { gridTemplateColumns: 'repeat(6, minmax(0, 1fr))' } }}>
        <RadarMetric label="来源数" value={monitor.latest.total} />
        <RadarMetric label="完成" value={monitor.latest.completed} tone="success" />
        <RadarMetric
          label="异常来源"
          value={monitor.latest.partial + monitor.latest.failed}
          tone={monitor.latest.partial + monitor.latest.failed > 0 ? 'warning' : 'default'}
        />
        <RadarMetric label="今日写入" value={`+${monitor.runs.new}`} tone="success" />
        <RadarMetric label="今日可见" value={monitor.visibleToday} />
        <RadarMetric label="失败候选" value={monitor.failedUniqueItems} tone={monitor.failedUniqueItems > 0 ? 'danger' : 'default'} />
      </Box>

      <Box component="div" sx={{ borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
        <Box component="div" sx={{ mb: 1, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, fontSize: 'var(--dr-type-caption)' }}>
          <Box component="span" sx={{ fontWeight: 'var(--dr-weight-semibold)' }}>今日同步进度</Box>
          <Box component="span" sx={{ color: 'text.secondary' }}>
            {completedRuns}/{monitor.latest.total} 个来源已结束 · {monitor.runs.total} 次运行
          </Box>
        </Box>
        <Box component="div" sx={{ height: 8, overflow: 'hidden', borderRadius: 'var(--dr-radius-xs)', backgroundColor: 'action.hover' }}>
          <Box
            component="div"
            sx={[{ height: '100%', width: `${runProgress}%`, backgroundColor: 'success.main', transition: 'all var(--dr-motion-fast)' }, monitor.active && { backgroundColor: 'primary.main' }]}
          />
        </Box>
        <Box component="p" sx={{ mt: 1, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
          {monitor.latest.completed} 个完成
          {monitor.latest.partial > 0 ? ` · ${monitor.latest.partial} 个部分完成` : ''}
          {monitor.latest.failed > 0 ? ` · ${monitor.latest.failed} 个失败` : ''}
          {monitor.runs.fetched > 0 ? ` · 最近一轮抓取 ${monitor.runs.fetched} 条，跳过 ${monitor.runs.skipped} 条` : ''}
        </Box>
      </Box>

      <Box data-admin-hover-group="true" component="details" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider' }}>
        <Box component="summary" sx={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, px: 2, py: 1.5, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-semibold)', '&::-webkit-details-marker': { display: 'none' } }}>
          <span>查看详细分布与异常原因</span>
          <Box component="span" sx={{ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-regular)', color: 'text.secondary' }}>
            {levelTotal} 条内容 · {monitor.runs.failures.length} 类失败
            <Box component={ChevronDown} sx={{ width: 16, height: 16, transition: 'transform var(--dr-motion-fast)', 'details[open] &': { transform: 'rotate(180deg)' } }} aria-hidden />
          </Box>
        </Box>
        <div>
          <Box component="div" sx={{ display: 'grid', gap: 0, '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' }, borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', '@media (min-width:1024px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', '& > :not(:last-child)': { borderBottomWidth: 0 } } }}>
            <RadarMonitorSection title="阅读等级分布" hint={`${levelTotal} 条今日写入内容`}>
              <Box component="div" sx={{ '& > :not(style) ~ :not(style)': { marginTop: 1 } }}>
                {([
                  ['精读', monitor.readingLevels.collection + monitor.readingLevels.deep_read, 'var(--dr-color-tier-deep-read)'],
                  ['速读', monitor.readingLevels.skim, 'var(--dr-color-tier-skim)'],
                  ['不推荐', monitor.readingLevels.noise, 'var(--dr-color-tier-noise)'],
                  ['待评分', monitor.readingLevels.pending, 'var(--dr-color-text-secondary)'],
                ] as const).map(([label, count, color]) => (
                  <Box component="div" key={label} sx={{ display: 'grid', gridTemplateColumns: '68px 1fr 30px', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-caption)' }}>
                    <Box component="span" sx={{ color: 'text.secondary' }}>{label}</Box>
                    <Box component="div" sx={{ height: 6, overflow: 'hidden', borderRadius: 'var(--dr-radius-xs)', backgroundColor: 'action.hover' }}>
                      <Box component="div" sx={{ height: '100%', backgroundColor: color, width: `${(count / maxLevel) * 100}%` }} />
                    </Box>
                    <Box component="span" sx={{ textAlign: 'right', fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{count}</Box>
                  </Box>
                ))}
              </Box>
            </RadarMonitorSection>

            <RadarMonitorSection title="评分分布" hint={`${scoreTotal} 条今日写入内容`}>
              <Box component="div" sx={{ '& > :not(style) ~ :not(style)': { marginTop: 1 } }}>
                {monitor.scoreDistribution.map((bucket) => (
                  <Box component="div" key={bucket.label} sx={{ display: 'grid', gridTemplateColumns: '52px 1fr 30px', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-caption)' }}>
                    <Box component="span" sx={{ color: 'text.secondary' }}>{bucket.label}</Box>
                    <Box component="div" sx={{ height: 6, overflow: 'hidden', borderRadius: 'var(--dr-radius-xs)', backgroundColor: 'action.hover' }}>
                      <Box component="div" sx={{ height: '100%', width: `${(bucket.count / maxScore) * 100}%`, backgroundColor: 'var(--dr-color-primary)' }} />
                    </Box>
                    <Box component="span" sx={{ textAlign: 'right', fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{bucket.count}</Box>
                  </Box>
                ))}
              </Box>
            </RadarMonitorSection>
          </Box>

          <Box component="div" sx={{ display: 'grid', gap: 0, '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' }, borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', '@media (min-width:1024px)': { gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', '& > :not(:last-child)': { borderBottomWidth: 0 } } }}>
            <RadarMonitorSection title="今日跳过原因（canonicalUrl 去重）">
              <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', columnGap: 2, rowGap: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>
                <span>规则噪声 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.ruleNoise}</Box></span>
                <span>评分噪声 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.distilledNoise}</Box></span>
                <span>不可评估 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.unassessable}</Box></span>
                <span>硬否决 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.hardVeto}</Box></span>
                <span>抓取失败 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.contentFetchFailed}</Box></span>
                <span>内容不足 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.lowQuality}</Box></span>
                <span>待评分 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.pendingScore}</Box></span>
                <span>其他 <Box component="strong" sx={{ fontFamily: 'monospace', color: 'text.primary' }}>{monitor.governance.skipReasons.other}</Box></span>
              </Box>
            </RadarMonitorSection>
            <RadarMonitorSection title="失败原因">
              {monitor.runs.failures.length === 0 ? (
                <Box component="p" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>今天暂无失败来源。</Box>
              ) : (
                <Box component="div" sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                  {monitor.runs.failures.slice(0, 6).map((failure) => (
                    <Badge key={failure.code} variant="outline" sx={{ color: 'error.main' }}>
                      {failure.code} · {failure.count}
                    </Badge>
                  ))}
                </Box>
              )}
            </RadarMonitorSection>
          </Box>
        </div>
      </Box>
    </Box>
  );
}

function RadarMonitorSection({
  title,
  hint,
  children,
}: {
  title: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <Box component="div" sx={{ minWidth: 0, px: 2, py: 1.5 }}>
      <Box component="div" sx={{ mb: 1.5, display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1 }}>
        <Box component="h3" sx={{ fontSize: 'var(--dr-type-body)', fontWeight: 'var(--dr-weight-semibold)' }}>{title}</Box>
        {hint ? <Box component="span" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>{hint}</Box> : null}
      </Box>
      {children}
    </Box>
  );
}

function RadarScoringRules() {
  return (
    <Box data-admin-hover-group="true" component="details" sx={{ mb: 2, overflow: 'hidden', borderRadius: 'var(--dr-radius-small)', border: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'background.paper' }}>
      <Box component="summary" sx={{ display: 'flex', cursor: 'pointer', listStyle: 'none', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, px: 2, py: 1.5, '&::-webkit-details-marker': { display: 'none' } }}>
        <div>
          <Box component="h2" sx={{ fontSize: 'var(--dr-type-title-small)', fontWeight: 'var(--dr-weight-semibold)' }}>评分与阅读等级规则</Box>
          <Box component="p" sx={{ mt: 0.5, fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>7 个评分维度 · 3 个来源 profile</Box>
        </div>
        <Box component={ChevronDown} sx={{ width: 16, height: 16, flexShrink: 0, color: 'text.secondary', transition: 'transform var(--dr-motion-fast)', 'details[open] &': { transform: 'rotate(180deg)' } }} aria-hidden />
      </Box>
      <Box component="div" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5 }}>
        <Box component="p" sx={{ fontSize: 'var(--dr-type-caption)', lineHeight: '20px', color: 'text.secondary' }}>
          总分为 7 个维度的加权分数（0–100）。等级按经相关性、适用范围和证据校准后的等级分判断。原收藏级已并入精读；所有内容统一在原站阅读。
        </Box>
      </Box>
      <Box component="div" sx={{ overflowX: 'auto' }}>
        <Box component="table" sx={{ width: '100%', minWidth: 560, textAlign: 'left', fontSize: 'var(--dr-type-caption)' }}>
          <Box component="thead" sx={{ borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-surface-container) 20%, var(--dr-color-surface))', color: 'text.secondary' }}>
            <tr>
              <Box component="th" sx={{ px: 2, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>评分 profile</Box>
              <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>精读</Box>
              <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>速读</Box>
              <Box component="th" sx={{ px: 1.5, py: 1, fontWeight: 'var(--dr-weight-medium)' }}>不推荐</Box>
            </tr>
          </Box>
          <Box component="tbody" sx={{ '& > :not(:last-child)': { borderBottom: '1px solid var(--dr-color-outline)', borderColor: 'var(--dr-color-outline)' } }}>
            <tr>
              <Box component="td" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>工程内容 / GitHub</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>≥ 55</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>38–54.99</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>&lt; 38</Box>
            </tr>
            <tr>
              <Box component="td" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>研究论文 / arXiv</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>≥ 60</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>42–59.99</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>&lt; 42</Box>
            </tr>
            <tr>
              <Box component="td" sx={{ px: 2, py: 1.5, fontWeight: 'var(--dr-weight-medium)' }}>行业新闻 / 产品动态</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>≥ 52</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>38–51.99</Box>
              <Box component="td" sx={{ px: 1.5, py: 1.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>&lt; 38</Box>
            </tr>
          </Box>
        </Box>
      </Box>
      <Box component="div" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', px: 2, py: 1.5, fontSize: 'var(--dr-type-caption)', lineHeight: '20px', color: 'text.secondary' }}>
        评分维度：信息增量、分析深度、可行动性、事实可信度、时效性、表达质量、综合信号。实际分级还会应用相关性、论文可迁移性、风险和疑似搬运等规则。
      </Box>
    </Box>
  );
}

function RunFailureDetails({ runId, sourceName }: { runId: string; sourceName: string }) {
  const q = useQuery<RadarDiagnosticListResponse>({
    queryKey: ['admin-radar-failures', runId],
    queryFn: async () => {
      const r = await fetch(
        `/api/admin/radar/diagnostics?kind=failed&status=all&runId=${encodeURIComponent(runId)}`,
        { cache: 'no-store' },
      );
      if (!r.ok) throw new Error('加载失败条目失败');
      return r.json();
    },
  });
  return (
    <Box component="div" sx={{ borderTop: '1px solid var(--dr-color-outline)', borderColor: 'divider', backgroundColor: 'color-mix(in srgb, var(--dr-color-danger) 3%, var(--dr-color-surface))', px: 2, py: 1.5 }}>
      <Box component="div" sx={{ mb: 1, display: 'flex', alignItems: 'center', gap: 1, fontSize: 'var(--dr-type-caption)', fontWeight: 'var(--dr-weight-semibold)', color: 'error.main' }}>
        <Box component={FileWarning} sx={{ width: 14, height: 14 }} />
        {sourceName} · 失败条目
      </Box>
      {q.isLoading ? <Skeleton sx={{ height: 40, width: '100%' }} /> : null}
      {q.isError ? <Box component="p" sx={{ fontSize: 'var(--dr-type-caption)', color: 'error.main' }}>{(q.error as Error).message}</Box> : null}
      <Box component="div" sx={{ display: 'grid', gap: 1 }}>
        {(q.data?.items ?? []).map((item) => (
          <Box component="div" key={item.id} sx={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 1.5, borderRadius: 'var(--dr-radius-xs)', border: '1px solid var(--dr-color-outline)', borderColor: 'color-mix(in srgb, var(--dr-color-danger) 20%, var(--dr-color-outline))', backgroundColor: 'background.paper', p: 1.5, fontSize: 'var(--dr-type-caption)' }}>
            <Box component="div" sx={{ minWidth: 0 }}>
              <Box component="div" sx={{ fontWeight: 'var(--dr-weight-medium)' }}>{item.title}</Box>
              <Box component="div" sx={{ mt: 0.5, color: 'text.secondary' }}>
                {item.reasonCode} · {item.errorType ?? 'unknown'} · {item.errorDomain ?? 'unknown'}
              </Box>
              {item.reasonMessage ? <Box component="div" sx={{ mt: 0.5, overflowWrap: 'anywhere', color: 'error.main' }}>{item.reasonMessage}</Box> : null}
            </Box>
            <Box component="a" href={item.url} target="_blank" rel="noreferrer" title="打开原文" aria-label="打开原文" sx={{ flexShrink: 0, color: 'text.secondary', '&:hover': { color: 'text.primary' } }}>
              <Box component={ExternalLink} sx={{ width: 14, height: 14 }} />
            </Box>
          </Box>
        ))}
      </Box>
      {!q.isLoading && !q.isError && (q.data?.items.length ?? 0) === 0 ? (
        <Box component="p" sx={{ fontSize: 'var(--dr-type-caption)', color: 'text.secondary' }}>暂无逐条失败记录。历史运行未持久化失败候选。</Box>
      ) : null}
    </Box>
  );
}
