'use client';

import { useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useEffect, useRef, useState } from 'react';
import dynamic from 'next/dynamic';
import { AlertTriangle, Check, CheckCircle2, Clock3, RotateCw } from 'lucide-react';
import NextLink from 'next/link';

import Box from '@mui/material/Box';
import LinearProgress from '@mui/material/LinearProgress';
import Paper from '@mui/material/Paper';
import { StatusBadge } from '@/components/domain/StatusBadge';
import { AiResearchButton as Button } from '@/components/ai-research/AiResearchMaterial';
import Skeleton from '@mui/material/Skeleton';
import Typography from '@mui/material/Typography';
import { ApiHttpError, toApiHttpError } from '@/lib/errors/api-error';
import { retryOnceAi, friendlyMessage } from '@/lib/errors/friendly';
import { progressPct } from '@/lib/ai-progress';
import { researchUserStatus } from '@/lib/research-user-status';
import { capturedResearchSourceCount } from '@/lib/research-evidence-profile';
import { DeepResearchProgressCard } from '@/components/ai-research/DeepResearchProgressCard';
import type { DeepResearchProgress } from '@/lib/ai-progress';
import { ReviewClaimsPanel, type ReviewClaimRun } from '@/components/ai-research/ReviewClaimsPanel';
import { ResearchChatPanel } from '@/components/ai-research/ResearchChatPanel';
import { KnowledgeCardComposer } from '@/components/KnowledgeCardComposer';
import type { AiResearchConversationDetail } from '@/lib/ai-research-chat';

import { usePageVisible } from '@/lib/use-page-visible';

const DeferredResearchOutput = dynamic(
  () => import('./ResearchOutputViews').then((module) => module.ResearchOutputViews),
  { ssr: false },
);
const DeferredMarkdownPreview = dynamic(
  () => import('@/components/MarkdownPreview').then((module) => module.MarkdownPreview),
  { ssr: false },
);
const DeferredResearchWebBrief = dynamic(
  () => import('./ResearchWebBrief').then((module) => module.ResearchWebBrief),
  { ssr: false },
);
const DeferredArtifactPreview = dynamic(
  () => import('./ArtifactPreview').then((module) => module.ArtifactPreview),
  { ssr: false },
);

interface InlineJob {
  jobId: string;
  topic: string | null;
  status: string;
  finalStatus: string | null;
  currentStep: string | null;
  sourcesCount: number;
  partialSourcesCount: number;
  capturedSourcesCount?: number;
  failedSourcesCount: number;
  savedSourcesCount?: number;
  draftResearchId: string | null;
  reportType: string | null;
  reportLength?: 'brief' | 'standard' | 'deep';
  deliverableStatus?: 'report' | 'evidence_only' | 'none';
  researchProgress?: DeepResearchProgress | null;
  outputText: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  artifact: {
    type: 'markdown' | 'slides' | 'table' | 'chart';
    title: string;
    content: string | null;
  } | null;
  sources: Array<{
    id: string;
    title: string;
    snippet?: string | null;
    score?: number | null;
    href?: string | null;
    type?: string;
    stepCaptured?: string | null;
    capturedAt?: string;
  }>;
  review?: { status?: string | null; phase?: string | null; error?: string | null; error_code?: string | null } | null;
  reviewRun?: ReviewClaimRun | null;
}

const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'partial']);
const REVIEW_IN_PROGRESS = new Set(['queued', 'reviewing']);
const STEP_ORDER = ['plan', 'search', 'compress', 'analyze', 'write'] as const;
const STEP_LABELS: Record<string, string> = {
  plan: '规划问题',
  search: '检索资料',
  compress: '整理证据',
  analyze: '分析对比',
  write: '生成产物',
};

export function shouldPollInlineResearch(job: Pick<InlineJob, 'status' | 'finalStatus' | 'review' | 'reviewRun'> | undefined): boolean {
  if (!job) return true;
  const status = job.finalStatus ?? job.status;
  const reviewStatus = job.reviewRun?.executionStatus ?? job.review?.status ?? job.review?.phase;
  return !status || !TERMINAL.has(status) || REVIEW_IN_PROGRESS.has(reviewStatus ?? '');
}

/** 横向阶段 stepper：plan → search → compress → analyze → write。 */
function StepStepper({
  currentStep,
  succeeded,
  briefOnly = false,
}: {
  currentStep: string | null;
  succeeded: boolean;
  briefOnly?: boolean;
}) {
  const activeIndex = currentStep ? STEP_ORDER.indexOf(currentStep as (typeof STEP_ORDER)[number]) : -1;
  const labels = briefOnly
    ? { ...STEP_LABELS, write: '生成摘要' }
    : STEP_LABELS;
  return (
    <Box component="ol" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, m: 0, p: 0, listStyle: 'none' }} aria-label="调研步骤">
      {STEP_ORDER.map((key, index) => {
        const state = succeeded || (activeIndex >= 0 && index < activeIndex) ? 'done' : index === activeIndex ? 'active' : 'todo';
        return (
          <Box component="li" key={key} sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
            {index > 0 ? <Box component="span" sx={{ mx: 0.5, width: 12, height: '1px', bgcolor: 'divider' }} aria-hidden /> : null}
            <Box
              component="span"
              sx={{
                display: 'flex', width: 20, height: 20, alignItems: 'center', justifyContent: 'center', borderRadius: '50%',
                typography: 'metadata', fontWeight: 500, lineHeight: 1,
                ...(state === 'done'
                  ? { bgcolor: 'var(--dr-color-success-container)', color: 'success.main' }
                  : state === 'active'
                    ? { bgcolor: 'primary.main', color: 'primary.contrastText' }
                    : { bgcolor: 'action.hover', color: 'text.disabled' }),
              }}
            >
              {state === 'done' ? <Check size={12} /> : index + 1}
            </Box>
            <Typography component="span" variant="metadata" sx={{ fontWeight: state === 'active' ? 500 : undefined, color: state === 'active' ? 'text.primary' : state === 'done' ? 'text.secondary' : 'text.disabled' }}>
              {labels[key]}
            </Typography>
          </Box>
        );
      })}
    </Box>
  );
}

export function InlineAiResearchStatus({
  jobId,
  onRestart,
  followUpConversation = null,
  onEnsureConversation = null,
}: {
  jobId: string;
  /** Reuse this job's configuration and return to the editable brief. */
  onRestart?: () => void | Promise<void>;
  /** Durable conversation bound to this job, for report follow-ups. */
  followUpConversation?: AiResearchConversationDetail | null;
  /** Create the durable conversation the first time a follow-up is sent. */
  onEnsureConversation?: (() => Promise<AiResearchConversationDetail>) | null;
}) {
  const queryClient = useQueryClient();
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const [reportOpen, setReportOpen] = useState(true);
  const [streamOpen, setStreamOpen] = useState(false);
  const visible = usePageVisible();
  const reads = useRef({ jobId, full: true, etag: '' });
  if (reads.current.jobId !== jobId) reads.current = { jobId, full: true, etag: '' };
  const query = useQuery<InlineJob>({
    queryKey: ['inline-ai-research', jobId],
    enabled: visible,
    queryFn: async () => {
      const old = queryClient.getQueryData<InlineJob>(['inline-ai-research', jobId]);
      const full = reads.current.full || !old;
      const response = await fetch(`/api/ai-research/${jobId}${full ? '' : '?view=progress'}`, {
        cache: 'no-store', headers: !full && reads.current.etag ? { 'if-none-match': reads.current.etag } : {},
      });
      if (response.status === 304 && old) return old;
      if (!response.ok) throw await toApiHttpError(response, '读取调研状态失败');
      reads.current.etag = full ? '' : response.headers.get('etag') ?? '';
      const value = await response.json() as InlineJob;
      reads.current.full = false;
      if (!full && TERMINAL.has(value.finalStatus ?? value.status)) {
        const detail = await fetch(`/api/ai-research/${jobId}`, { cache: 'no-store' });
        if (!detail.ok) throw await toApiHttpError(detail, '读取调研结果失败');
        return await detail.json() as InlineJob;
      }
      return full ? value : { ...old, ...value } as InlineJob;
    },
    retry: retryOnceAi,
    refetchInterval: (data) => visible && !streamOpen && shouldPollInlineResearch(data.state.data) ? 5_000 : false,
  });

  const liveStatus = query.data?.finalStatus ?? query.data?.status;
  const liveTerminal = !!liveStatus && TERMINAL.has(liveStatus) && !shouldPollInlineResearch(query.data);

  useEffect(() => {
    if (liveTerminal || !visible) return;
    const controller = new AbortController();
    let cancelled = false;

    async function consumeProgress() {
      try {
        const response = await fetch(`/api/ai-research/${jobId}/stream`, {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (!response.ok || !response.body) return;

        setStreamOpen(true);
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        while (!cancelled) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() ?? '';
          for (const frame of frames) {
            const dataLine = frame.split('\n').find((line) => line.startsWith('data: '));
            if (!dataLine) continue;
            const payload = JSON.parse(dataLine.slice(6)) as Partial<InlineJob> & { finalStatus?: string | null };
            if (TERMINAL.has(payload.finalStatus ?? payload.status ?? '')) {
              reads.current.full = true;
              queryClient.invalidateQueries({ queryKey: ['inline-ai-research', jobId] });
            }
            queryClient.setQueryData<InlineJob>(['inline-ai-research', jobId], (old) => {
              if (!old) return old;
              return { ...old, ...payload };
            });
          }
        }
      } catch {
        // Polling resumes as the durable fallback when SSE is unavailable.
      } finally {
        if (!cancelled) setStreamOpen(false);
      }
    }

    void consumeProgress();
    return () => {
      cancelled = true;
      controller.abort();
      setStreamOpen(false);
    };
  }, [jobId, liveTerminal, queryClient, visible]);

  if (query.isLoading) {
    return (
      <Paper component="section" variant="outlined" aria-label="调研状态" sx={{ p: 2 }}>
        <Skeleton variant="text" width={128} height={20} />
        <Skeleton variant="rounded" sx={{ mt: 1.5, height: 8, width: '100%' }} />
        <Skeleton variant="rounded" sx={{ mt: 2, height: 48, width: '100%' }} />
      </Paper>
    );
  }

  if (!query.data || (query.isError && query.error instanceof ApiHttpError && [401, 403, 404].includes(query.error.status))) {
    return (
      <Paper component="section" variant="outlined" role="alert" sx={{ p: 2, borderColor: 'error.main', bgcolor: 'var(--dr-color-danger-container)' }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, typography: 'body2', fontWeight: 500, color: 'error.main' }}>
          <AlertTriangle size={16} />
          调研状态暂时不可读
        </Box>
        <Typography component="p" variant="metadata" sx={{ mt: 0.5, color: 'text.secondary' }}>{friendlyMessage(query.error, '请稍后重试。')}</Typography>
      </Paper>
    );
  }

  const job = query.data;
  const status = job.finalStatus ?? job.status;
  const terminal = TERMINAL.has(status);
  const pct = progressPct({
    status: job.status,
    finalStatus: job.finalStatus,
    currentStep: job.currentStep,
    researchProgress: job.researchProgress,
  });
  // Deep runs expose captured evidence through the live progress payload
  // before the durable source count catches up. Never fall back to
  // sourcesCount here: that is a discovered-page count, not proof that a
  // body was fetched and can be inspected.
  const evidenceCount = capturedResearchSourceCount(job);
  const isBrief = job.reportType === 'summary_brief';
  const evidenceOnly = job.deliverableStatus === 'evidence_only';
  const userStatus = researchUserStatus({
    status,
    reportType: job.reportType,
    hasReport: Boolean(job.artifact?.content || job.outputText),
    reviewStatus: job.review?.status,
    deliverableStatus: job.deliverableStatus,
    capturedSourcesCount: evidenceCount,
  });
  const reviewUnavailable = userStatus.code === 'review_unavailable';
  const deliverableLabel = evidenceOnly
    ? '资料摘要'
    : status === 'partial'
      ? '阶段性研究稿'
      : job.reportType === 'slides'
        ? 'Slides 提纲'
        : job.reportType === 'web_brief'
          ? '网页简报'
        : job.reportType === 'summary_brief'
          ? '快速判断'
          : '研究稿';
  const terminalSummary = !terminal
    ? null
    : status === 'failed'
      ? '任务失败，可以调整配置后重新调研。'
      : status === 'cancelled'
        ? '任务已撤回。'
        : status === 'partial'
          ? evidenceOnly ? '已保留可核对资料快照；尚未生成研究结论。' : '阶段性研究稿已保存，关键结论确认未完成。'
          : isBrief
            ? '快速判断已生成，未创建调研草稿。'
            : job.reportType === 'slides'
              ? 'Slides 提纲已生成，可继续编辑或追问。'
              : job.reportType === 'web_brief'
                ? '网页简报已生成，可直接阅读、分享或继续追问。'
                : '研究稿已完成，私有草稿仅你本人可见。';
  const terminalTone = status === 'failed'
    ? 'error.main'
    : status === 'partial' || evidenceOnly
      ? 'warning.main'
      : 'success.main';
  // A brief can succeed with zero captured pages. That is a model-only
  // excerpt, not a verified research result, so say so next to the counters.
  const evidenceFreeBrief = status === 'succeeded' && isBrief && evidenceCount === 0;
  async function cancelRun(): Promise<void> {
    if (cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      const response = await fetch(`/api/ai-research/${encodeURIComponent(jobId)}/cancel`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      });
      if (!response.ok) throw await toApiHttpError(response, '停止调研失败');
      await query.refetch();
    } catch (error) {
      setCancelError(friendlyMessage(error, '停止调研失败，请稍后重试。'));
    } finally {
      setCancelling(false);
    }
  }

  // A full research report is tens of thousands of characters. Rendering it
  // inline pushed the follow-up composer thousands of pixels down, so keep
  // the reading pane collapsed until the reader asks for it.
  function renderReport() {
    if (job.artifact?.content) {
      if (job.artifact.type === 'slides') return <DeferredArtifactPreview content={job.artifact.content} />;
      if (job.reportType === 'web_brief') {
        return (
          <DeferredResearchWebBrief
            content={job.artifact.content}
            sources={job.sources}
            reviewStatus={job.review?.status}
          />
        );
      }
      return (
        <DeferredResearchOutput
          content={job.artifact.content}
          artifactType="markdown"
          sources={job.sources}
          presentationType="standard"
          reviewStatus={job.review?.status}
          showQualityStatus={false}
        />
      );
    }
    if (job.outputText) {
      return (
        <DeferredMarkdownPreview
          source={job.outputText}
          sx={{
            maxHeight: 'none',
            overflow: 'visible',
            bgcolor: 'background.paper',
            '@media (min-width: 1024px)': { maxHeight: 720, overflowY: 'auto' },
          }}
        />
      );
    }
    return null;
  }

  return (
    <Paper component="section" id="ai-research-result" variant="outlined" aria-label="调研状态" sx={{ overflow: 'hidden', scrollMarginTop: 72 }}>
      <Box component="header" sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, borderBottom: 1, borderColor: 'divider', px: 2, py: 1.5 }}>
        <Box sx={{ minWidth: 0 }}>
          <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
            {userStatus.code === 'failed' || userStatus.code === 'needs_revision'
              ? <AlertTriangle size={16} color="var(--dr-color-warning)" />
              : userStatus.code === 'ready'
                ? <CheckCircle2 size={16} color="var(--dr-color-success)" />
                : terminal
                  ? <AlertTriangle size={16} color="var(--dr-color-warning)" />
                  : <Clock3 size={16} color="var(--dr-color-primary)" />}
            <Typography component="span" variant="body2" sx={{ fontWeight: 600 }}>
              {terminal ? (evidenceFreeBrief ? '仅模型摘录' : '研究结果') : '正在研究'}
            </Typography>
            <StatusBadge kind="job" value={userStatus.code === 'ready' ? 'succeeded' : userStatus.code === 'failed' ? 'failed' : 'partial'} label={userStatus.label} />
          </Box>
          <Typography component="p" variant="metadata" noWrap sx={{ mt: 0.5, color: 'text.secondary' }}>{job.topic ?? '当前调研'}</Typography>
          {terminalSummary ? (
            <Typography component="p" variant="metadata" sx={{ mt: 0.5, color: terminalTone }}>
              {terminalSummary}
            </Typography>
          ) : null}
        </Box>
        {terminal ? (
          <Typography component="span" variant="metadata" color="text.secondary">结果与追问在本对话中</Typography>
        ) : (
          <Button type="button" size="xs" variant="outline" onClick={() => void cancelRun()} disabled={cancelling}>
            {cancelling ? '正在停止…' : '停止调研'}
          </Button>
        )}
      </Box>
      {cancelError ? <Typography component="p" role="alert" sx={{ px: 2, py: 1, typography: 'metadata', color: 'error.main' }}>{cancelError}</Typography> : null}

      <Box sx={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)', minWidth: 0, gap: 2, p: 2 }}>
        {query.isError ? (
          <Typography role="status" variant="metadata" color="warning.main">
            进度更新暂时中断，正在重试；以下保留最近一次状态。
          </Typography>
        ) : null}
        <StepStepper
          currentStep={job.currentStep}
          succeeded={terminal && status === 'succeeded'}
          briefOnly={isBrief}
        />
        {isBrief ? <Typography variant="metadata" color="text.secondary">快速判断不做完整检索或逐条核验；{evidenceCount > 0 ? `已参考 ${evidenceCount} 条可核对资料。` : '仅模型摘录，未保存可核对资料。'}</Typography> : null}

        {reviewUnavailable ? (
          <Box sx={{ border: 1, borderColor: 'warning.main', borderRadius: 1, bgcolor: 'var(--dr-color-warning-container)', px: 1.5, py: 1, typography: 'metadata', lineHeight: 1.6, color: 'warning.main' }} role="status">
            <Box component="strong" sx={{ fontWeight: 500 }}>{userStatus.description}</Box>
            <Box component="span" sx={{ ml: 1 }}>可以打开完整任务查看依据，或稍后重新检查。</Box>
          </Box>
        ) : null}

        <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, typography: 'metadata', color: 'text.secondary' }}>
          <LinearProgress variant="determinate" value={pct} sx={{ width: { xs: 128, sm: 192 }, height: 6, borderRadius: 'var(--dr-radius-pill)' }} />
          <Typography component="span" variant="metadata" sx={{ fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{pct}%</Typography>
        </Box>

        <Box sx={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }}>
          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'divider', borderRadius: 999, bgcolor: 'background.paper', px: 1, py: 0.5, typography: 'metadata', color: 'text.secondary' }}>
            {isBrief ? '可核对资料' : '已抓取正文'} <Box component="span" sx={{ ml: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums', color: 'text.primary' }}>{evidenceCount}</Box>
          </Box>
          {evidenceFreeBrief ? (
            <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'warning.main', borderRadius: 999, bgcolor: 'var(--dr-color-warning-container)', px: 1, py: 0.5, typography: 'metadata', color: 'warning.main' }}>
              无证据 · 仅模型摘录
            </Box>
          ) : null}
          {terminal && status === 'partial' && job.partialSourcesCount > 0 ? (
            <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'warning.main', borderRadius: 999, bgcolor: 'var(--dr-color-warning-container)', px: 1, py: 0.5, typography: 'metadata', color: 'warning.main' }}>
              部分 <Box component="span" sx={{ ml: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{job.partialSourcesCount}</Box>
            </Box>
          ) : null}
          {job.failedSourcesCount > 0 ? (
            <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'error.main', borderRadius: 999, bgcolor: 'var(--dr-color-danger-container)', px: 1, py: 0.5, typography: 'metadata', color: 'error.main' }}>
              失败 <Box component="span" sx={{ ml: 0.5, fontFamily: 'monospace', fontVariantNumeric: 'tabular-nums' }}>{job.failedSourcesCount}</Box>
            </Box>
          ) : null}
          <Box component="span" sx={{ display: 'inline-flex', alignItems: 'center', border: 1, borderColor: 'divider', borderRadius: 999, bgcolor: 'background.paper', px: 1, py: 0.5, typography: 'metadata', color: 'text.secondary' }}>
            {deliverableLabel}
          </Box>
        </Box>

        {job.reportLength === 'deep' && job.researchProgress?.mode === 'deep' ? (
          <DeepResearchProgressCard
            progress={job.researchProgress}
            savedSources={job.savedSourcesCount ?? job.sourcesCount}
            capturedSources={evidenceCount}
            terminalStatus={status}
            compact
          />
        ) : null}

        {status === 'failed' || status === 'partial' ? (
          <Box sx={{ border: 1, borderRadius: 1, p: 1.5, typography: 'body2', ...(status === 'partial' ? { borderColor: 'warning.main', bgcolor: 'var(--dr-color-warning-container)', color: 'warning.main' } : { borderColor: 'error.main', bgcolor: 'var(--dr-color-danger-container)', color: 'error.main' }) }} role="alert">
            <Box component="strong" sx={{ fontWeight: 500 }}>
              {evidenceOnly
                ? '资料已保留，但没有形成可交付结论'
                : status === 'partial' ? '本次调研提前停止' : '调研失败'}
            </Box>
            <Box component="span" sx={{ ml: 1 }}>
              {job.errorCode ? friendlyMessage({ code: job.errorCode }, '调研未能继续') : '请打开完整任务查看详情。'}
            </Box>
            {job.errorMessage ? <Typography component="p" variant="metadata" sx={{ mt: 1, opacity: 0.9 }}>{job.errorMessage}</Typography> : null}
            {status === 'partial' ? (
              <Typography component="p" variant="metadata" sx={{ mt: 1, opacity: 0.8 }}>
                {evidenceOnly
                  ? '已抓取的正文仍可核对；重新调研会重新生成研究稿，不会把这次资料摘要当成结论。'
                  : '已抓取的正文仍可核对；重新调研会创建一条新的调研任务。'}
              </Typography>
            ) : null}
          </Box>
        ) : null}

        {status === 'succeeded' && isBrief && evidenceCount === 0 ? (
          <Box sx={{ border: 1, borderColor: 'warning.main', borderRadius: 1, bgcolor: 'var(--dr-color-warning-container)', px: 1.5, py: 1.25 }} role="status">
            <Typography component="h3" variant="fieldTitle" sx={{ color: 'warning.main' }}>
              仅模型摘录
            </Typography>
            <Typography component="p" variant="metadata" sx={{ mt: 0.5, lineHeight: 1.6, color: 'warning.main' }}>
              本轮仅模型摘录，不做完整检索或逐条核验；未保存可核对资料，不能作为已验证的研究结论。
            </Typography>
          </Box>
        ) : null}

        {terminal && job.sources.length > 0 ? (
          <Box component="details" sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5 }}>
            <Box component="summary" sx={{ cursor: 'pointer', typography: 'metadata', fontWeight: 500 }}>
              证据与审查 · {job.sources.length} 条来源
              {job.review?.status ? ` · ${job.review.status}` : ''}
            </Box>
            <Box component="ul" sx={{ mt: 1, mb: 0, pl: 0, display: 'grid', gap: 1, maxHeight: 320, overflowY: 'auto', listStyle: 'none' }}>
              {job.sources.map((source) => (
                <Box component="li" key={source.id} sx={{ border: 1, borderColor: 'divider', borderRadius: 1, px: 1.5, py: 1 }}>
                  <Typography component="p" variant="metadata" sx={{ fontWeight: 500, overflowWrap: 'anywhere' }}>
                    {source.href ? (
                      <a href={source.href} target="_blank" rel="noreferrer noopener" style={{ color: 'inherit' }}>{source.title}</a>
                    ) : source.title}
                  </Typography>
                  {source.snippet ? (
                    <Typography component="p" variant="metadata" color="text.secondary" sx={{ mt: 0.5, display: '-webkit-box', WebkitLineClamp: 3, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}>
                      {source.snippet}
                    </Typography>
                  ) : null}
                </Box>
              ))}
            </Box>
          </Box>
        ) : null}

        {terminal && !evidenceOnly && job.reportType !== 'summary_brief' ? (
          <ReviewClaimsPanel
            jobId={jobId}
            draftResearchId={job.draftResearchId}
            reviewRun={job.reviewRun ?? null}
          />
        ) : null}

        {terminal ? (
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, borderTop: 1, borderColor: 'divider', pt: 1.5 }}>
            {onRestart ? (
              <Button type="button" size="sm" variant="outline" onClick={() => void onRestart()}>
                <RotateCw size={14} aria-hidden />
                重新调研
              </Button>
            ) : null}
            {status === 'succeeded' && job.draftResearchId ? (
              <Button asChild size="sm" variant="outline">
                <NextLink href={`/researches/${job.draftResearchId}`}>打开可编辑草稿</NextLink>
              </Button>
            ) : null}
            {status === 'succeeded' && job.reportType === 'slides' && job.draftResearchId ? (
              <Button asChild size="sm" variant="outline">
                <NextLink href={`/researches/${job.draftResearchId}/edit`}>编辑 Slides 提纲</NextLink>
              </Button>
            ) : null}
          </Box>
        ) : null}

        {terminal && (job.artifact?.content || job.outputText) ? (
          <Box sx={{ display: 'grid', gap: 1.5 }}>
            <Box
              component="details"
              open={reportOpen}
              onToggle={(event) => setReportOpen((event.currentTarget as HTMLDetailsElement).open)}
              sx={{ borderTop: 1, borderColor: 'divider', pt: 1.5 }}
            >
              <Box component="summary" sx={{ cursor: 'pointer', typography: 'metadata', fontWeight: 500 }}>
                研究全文{reportOpen ? '（可收起）' : '（已收起）'}
              </Box>
              {/* The knowledge-card composer extracts the selected text from
                  the rendered report, so it must wrap the report pane. */}
              <Box data-knowledge-source-message={job.draftResearchId ?? undefined} sx={{ pt: 1.5 }}>
                {renderReport()}
              </Box>
            </Box>
            {job.draftResearchId ? (
              <KnowledgeCardComposer sourceKind="research_report" messageId={job.draftResearchId} />
            ) : null}
            <ResearchChatPanel
              conversation={followUpConversation}
              canAsk
              ensureConversation={onEnsureConversation}
              reportId={job.draftResearchId}
              reportContent={job.artifact?.content ?? job.outputText ?? null}
              note={evidenceOnly
                ? '当前只有可核对资料快照；追问只会基于这批资料回答。'
                : '回答基于上方报告和本次研究上下文，会自动保存到该对话。'}
            />
          </Box>
        ) : null}
      </Box>
    </Paper>
  );
}
