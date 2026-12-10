'use client';

// 调研库详情页 —— 按 type 分支显示研究报告 / 知识卡片布局。
//
// draft: 仅 owner 可见；显示「编辑」「发布」按钮
// published: 全员可见；owner 可编辑，admin 仅可编辑已发布内容
// （W3 canEdit / canManageStatus 由服务端计算）
//
// 阅读顺序（P0-8 结果页重排）：结论/背景/风险 → 正文 → 证据/来源 → 审查。
//   - 发布披露只保留顶部一条可见警示条；完整披露明细、修改历史与原始元数据
//     统一收进页尾唯一的「审查与元数据」折叠区（不再堆叠多个 details）。
//   - type='knowledge'（知识卡片）沿用同一顺序：结论 → 正文 → 来源评论 → 来源。
// W9：评论使用右侧 Sheet 抽屉；正文 SectionCard 减少（仅保留 tone 区分手感）。
//
// 布局：max-w-measure（760px）—— 中文长文的舒适量度。

import { researchReviewDisclosureMessages, type ResearchReviewReaderItem, type ResearchReviewReaderSummary, type ResearchReviewVerification } from '@/lib/research-review-reader';
import type { IntentCoverage, IntentCoverageStatus } from '@/lib/research-intent-coverage';
import { useEffect, useState } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import Drawer from '@mui/material/Drawer';
import Box from '@mui/material/Box';
import IconButton from '@mui/material/IconButton';
import Skeleton from '@mui/material/Skeleton';
import Typography from '@mui/material/Typography';

import { CommentSection } from '@/components/CommentSection';
import MarkdownContent from '@/components/MarkdownContent';
import { EmptyState } from '@/components/EmptyState';
import { DeleteDraftButton } from '@/components/research/DeleteDraftButton';
import { ResearchStatusActionButton } from '@/components/research/ResearchStatusActionButton';
import { ExportResearchMarkdownButton } from '@/components/research/ExportResearchMarkdownButton';
import { ComparisonMatrixView } from '@/components/research/ComparisonMatrixView';
import { LearningSelfCheck } from '@/components/research/LearningSelfCheck';
import { parseSelfCheck, stripSelfCheckSection } from '@/lib/research-self-check';
import { shouldRenderResearchSummary } from '@/lib/research-artifact-shape';
import { KnowledgeJudgementForm, EMPTY_JUDGEMENT, type KnowledgeJudgementDraft } from '@/components/research/KnowledgeJudgementForm';
import { JUDGEMENT_CONFIDENCE_LABELS, isJudgementDue } from '@/lib/research-knowledge-judgement';
import { ReviewClaimsPanel, type ReviewClaimRun } from '@/components/ai-research/ReviewClaimsPanel';
import { MetaItem, MetaRow } from '@/components/domain/MetaRow';
import { SectionCard } from '@/components/domain/SectionCard';
import { StatusBadge } from '@/components/domain/StatusBadge';
import { TagChip, TagList } from '@/components/domain/TagChip';
import { LoadingState } from '@/components/StateMessage';
import { useCurrentUser } from '@/lib/auth/client';
import { BackToSearchButton } from '@/components/domain/BackToSearchButton';
import { AppButton } from '@/components/material/AppButton';
import { AppDialog } from '@/components/material/AppDialog';
import { JudgementReviewActions } from '@/components/research/JudgementReviewActions';
import { space } from '@deep-research/design-system';
import {
  cleanResearchLabel,
  cleanResearchMarkdown,
  cleanResearchText,
} from '@/lib/research-markdown-cleanup';
import { resolveResearchSourceLink } from '@/lib/research-source-link';
import { parseComparisonMatrix } from '@/lib/research-comparison-matrix';
import styles from '../research-detail.module.css';

function splitMarkdownSection(body: string, heading: string): { before: string; after: string } | null {
  const lines = body.split(/\r?\n/u);
  const start = lines.findIndex(line => new RegExp(`^##\\s+${heading}\\s*$`, 'u').test(line.trim()));
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^##\s+/u.test(lines[end])) end += 1;
  return { before: lines.slice(0, start).join('\n'), after: lines.slice(end).join('\n') };
}
import {
  AlertTriangle,
  ArrowUpRight,
  CalendarDays,
  CheckCircle2,
  Info,
  MessageSquare,
  Pencil,
  Send,
  Star,
  User,
  X,
} from 'lucide-react';

interface ResearchSourceItem {
  id: string;
  sourceRef: { type?: string; value?: string; anchor?: SavedSourceAnchor | null } | unknown;
  canonicalKey: string;
  title: string | null;
  description: string | null;
}

interface SavedSourceAnchor {
  quote?: string;
  prefix?: string;
  suffix?: string;
  startOffset?: number;
  endOffset?: number;
  contentHash?: string;
  selectorPath?: string;
}

interface SourceCommentItem {
  id: string;
  body: string;
  authorId: string;
  authorName: string;
  targetType: 'research' | 'summary';
  targetId: string | null;
  targetTitle: string | null;
}

export interface ResearchDetail {
  id: string;
  type: 'research' | 'knowledge';
  status: 'draft' | 'published' | 'archived';
  title: string;
  body: string;
  background: string | null;
  conclusion: string | null;
  risks: string | null;
  judgement?: string | null;
  judgementConfidence?: 'low' | 'medium' | 'high' | null;
  judgementScope?: string | null;
  judgementReviewAt?: string | null;
  tags: string[];
  authorId: string;
  creationMethod: string;
  aiAssisted: boolean;
  publishedAt: string | null;
  featuredAt: string | null;
  createdAt: string;
  updatedAt: string;
  author: { id: string; name: string };
  reviewStatus?: string | null;
  canEdit: boolean;
  aiJobId?: string | null;
  researchObjective?: 'explore' | 'learn' | 'investigate' | 'decide' | null;
  researchReportType?: string | null;
  intentCoverage?: IntentCoverage | null;
  intentCoverageSnapshot?: boolean;
  currentReview?: { revisionHash: string; status: string } | null;
  reviewRuns?: Array<{ id: string; revisionHash: string; executionStatus: string; outcome?: string | null; summary?: unknown; claims?: unknown; decisions?: unknown }>;
  canManageStatus: boolean;
  researchSources: ResearchSourceItem[];
  researchTopics?: Array<{ topic: { id: string; slug: string; name: string } }>;
  reviewDisclosure?: ResearchReviewReaderItem[];
  reviewVerification?: ResearchReviewVerification;
  reviewDisclosureSummary?: ResearchReviewReaderSummary | null;
  publishedReviewAcknowledgedAt?: string | null;
  publicationAcknowledgementOutdated?: boolean;
  sourceComment: SourceCommentItem | null;
  audits?: AuditEntry[];
  auditCount?: number;
  commentCount?: number;
}

const COVERAGE_LABEL: Record<IntentCoverageStatus, string> = {
  evidence: '有证据', partial: '部分覆盖', unknown: '未知', conflict: '冲突',
};

interface AuditEntry {
  id: string;
  action: string;
  diff: unknown;
  sourceIntent?: string | null;
  sourceQuestion?: string | null;
  reason?: string | null;
  createdAt: string;
  editor: { id: string; name: string };
}

/** Add a bounded fragment understood by the reader extension. The fragment
 * is harmless when the extension is not installed and preserves the saved
 * quote as the source of truth in the research library. */
function addReaderAnchor(href: string, anchor: SavedSourceAnchor): string {
  try {
    const url = new URL(href, window.location.origin);
    if (!/^https?:$/u.test(url.protocol) || !anchor.quote) return href;
    const payload = JSON.stringify({
      quote: anchor.quote.slice(0, 12_000),
      prefix: anchor.prefix?.slice(0, 500),
      suffix: anchor.suffix?.slice(0, 500),
      startOffset: anchor.startOffset,
      endOffset: anchor.endOffset,
      contentHash: anchor.contentHash,
      selectorPath: anchor.selectorPath,
    });
    // Keep a documentation section hash intact. The extension also accepts
    // the legacy hash form, but new links carry the bounded payload in a
    // query parameter so the site's own fragment navigation still works.
    url.searchParams.set('deep-research-anchor', payload);
    return url.toString();
  } catch {
    return href;
  }
}

/** 来源/证据列表：研究报告与知识卡片共用，保证证据区只有一套渲染。 */
function ResearchSourceList({ sources }: { sources: ResearchSourceItem[] }) {
  return (
    <div className={styles.sourceItems}>
      {sources.map((source) => {
        const ref = source.sourceRef && typeof source.sourceRef === 'object'
          ? source.sourceRef as { type?: string; value?: string; anchor?: SavedSourceAnchor | null; radarSummaryId?: string }
          : {};
        const link = resolveResearchSourceLink(ref, source.canonicalKey);
        if (!link) return null;
        const anchor = ref.anchor && typeof ref.anchor === 'object' ? ref.anchor : null;
        const readerHref = anchor?.quote ? addReaderAnchor(link.href, anchor) : link.href;
        return (
          <div key={source.id} className={styles.sourceItem}>
            <a
              href={readerHref}
              target={link.external ? '_blank' : undefined}
              rel={link.external ? 'noreferrer' : undefined}
              className={styles.sourceLink}
            >
              <ArrowUpRight size={14} className={styles.sourceLinkIcon} />
              <span className={styles.sourceLinkText}>{cleanResearchLabel(source.title ?? source.canonicalKey)}</span>
            </a>
            {ref.radarSummaryId && /^[0-9a-f-]{36}$/iu.test(ref.radarSummaryId) ? (
              <Link href={`/radar/${ref.radarSummaryId}`} className={styles.sourceLink}>关联雷达</Link>
            ) : null}
            {source.description ? (
              <p className={styles.sourceDescription}>{cleanResearchText(source.description)}</p>
            ) : null}
            {anchor?.quote ? (
              <div className={styles.anchor}>
                <p className={styles.anchorTitle}>已保存原文锚点</p>
                <p className={styles.anchorQuote}>“{cleanResearchText(anchor.quote)}”</p>
                <p className={styles.anchorHelp}>打开原文后点击阅读插件会尝试定位；如果正文已变化，插件会明确提示无法准确定位。</p>
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export default function ResearchDetailPage({
  initialData,
  initialId,
}: {
  initialData?: ResearchDetail | null;
  initialId?: string;
}) {
  const params = useParams<{ id: string }>();
  const searchParams = useSearchParams();
  const router = useRouter();
  const [reviewBusy, setReviewBusy] = useState(false);
  const [reviewError, setReviewError] = useState<string | null>(null);
  const queryClient = useQueryClient();
  const me = useCurrentUser();
  const [discussionOpen, setDiscussionOpen] = useState(false);
  const [reviewOpen, setReviewOpen] = useState(false);
  const [publishKnowledgeOpen, setPublishKnowledgeOpen] = useState(false);
  const [publishKnowledgeBusy, setPublishKnowledgeBusy] = useState(false);
  const [publishKnowledgeError, setPublishKnowledgeError] = useState<string | null>(null);
  const [judgementDraft, setJudgementDraft] = useState<KnowledgeJudgementDraft>(EMPTY_JUDGEMENT);
  const [loadingElapsed, setLoadingElapsed] = useState(0);

  const query = useQuery<ResearchDetail>({
    queryKey: ['research', params.id],
    queryFn: async () => {
      const controller = new AbortController();
      const timeout = window.setTimeout(() => controller.abort(), 15_000);
      try {
        const res = await fetch(`/api/researches/${params.id}`, { signal: controller.signal });
        if (!res.ok) {
          if (res.status === 404) throw new Error('调研库不存在');
          throw new Error('加载失败');
        }
        return res.json();
      } catch (cause) {
        if (cause instanceof DOMException && cause.name === 'AbortError') {
          throw new Error('加载调研超时，请重试。');
        }
        throw cause;
      } finally {
        window.clearTimeout(timeout);
      }
    },
    initialData: initialData?.id === initialId && params.id === initialId
      ? initialData ?? undefined
      : undefined,
    initialDataUpdatedAt: 0,
    retry: 1,
  });
  const { data, isLoading, isError, error, refetch } = query as typeof query & {
    data?: ResearchDetail;
  };

  const auditsQuery = useQuery<{ audits: AuditEntry[] }>({
    queryKey: ['research-audits', params.id, data?.updatedAt],
    enabled: reviewOpen && Boolean(data) && data?.audits === undefined,
    queryFn: async () => {
      const response = await fetch(`/api/researches/${params.id}?include=audits`);
      if (!response.ok) throw new Error('修改历史加载失败');
      return response.json();
    },
  });
  const audits = auditsQuery.data?.audits ?? data?.audits ?? [];

  useEffect(() => {
    if (!isLoading) {
      setLoadingElapsed(0);
      return;
    }
    const startedAt = Date.now();
    const timer = window.setInterval(() => {
      setLoadingElapsed(Math.floor((Date.now() - startedAt) / 1000));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isLoading]);

  if (isLoading) {
    return (
      <div className={styles.readingScreen} aria-busy="true">
        <div className={styles.loadingHeading}>
          <Skeleton variant="text" height={16} width={128} />
          <Skeleton variant="text" height={32} width="100%" sx={{ maxWidth: 672 }} />
          <Skeleton variant="text" height={16} width={192} />
        </div>
        <LoadingState
          label={
            loadingElapsed >= 5
              ? '正文仍在加载，正在准备阅读视图…'
              : '正在加载调研正文…'
          }
        />
        {loadingElapsed >= 10 ? (
          <div className={styles.loadingRetry}>
            <span>响应时间较长，可以重新尝试。</span>
            <AppButton type="button" size="small" variant="outlined" onClick={() => void refetch()}>
              重新加载
            </AppButton>
          </div>
        ) : null}
        <Skeleton variant="rounded" height={192} width="100%" />
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className={styles.readingScreen}>
        <EmptyState
          title={error instanceof Error ? error.message : '调研库不存在'}
          action={
            <AppButton component={Link} href="/researches" variant="outlined" size="small">
              返回列表
            </AppButton>
          }
        />
      </div>
    );
  }

  const isLongResearch = data.type === 'research';
  // Decision memos are markdown research drafts; the format is carried by the
  // artifact heading rather than researches.type, so surface it as a badge.
  const isComparisonMatrix = data.researchReportType === 'comparison_matrix';
  const comparisonMatrix = isComparisonMatrix ? parseComparisonMatrix(data.body) : null;
  const isLearningPath = data.researchReportType === 'learning_path';
  const learningBody = data.body;
  const selfCheck = isLearningPath ? parseSelfCheck(learningBody) : [];
  const comparisonParts = comparisonMatrix ? splitMarkdownSection(data.body, '对比矩阵') : null;
  const bodyMarkdown = selfCheck.length > 0 ? stripSelfCheckSection(learningBody) : learningBody;
  const isDecisionMemo = isLongResearch && data.body.trimStart().startsWith('# 决策备忘');
  const isKnowledge = data.type === 'knowledge';
  const isDraft = data.status === 'draft';
  const isArchived = data.status === 'archived';

  const disclosureItems = data.reviewDisclosure ?? [];
  const currentReviewRun: ReviewClaimRun | null = data.reviewRuns?.find(
    (run) => run.revisionHash === data.currentReview?.revisionHash,
  ) as ReviewClaimRun | undefined ?? null;
  const hasDisclosure = Boolean(data.reviewDisclosureSummary) || disclosureItems.length > 0;
  const auditCount = data.auditCount ?? audits.length;
  const hasAudits = auditCount > 0;

  const displayTitle = cleanResearchLabel(data.title);

  return (
    <div className={`material-surface ${styles.screen}`}>
      {/* 头部 */}
      <div className={styles.header}>
        <div className={styles.headerMain}>
          <nav className={styles.breadcrumbs}>
            <BackToSearchButton />
            <Link href="/researches" className={styles.breadcrumbLink}>
              研究库
            </Link>
            <span>/</span>
            <span className={styles.breadcrumbsCurrent}>{displayTitle}</span>
          </nav>

          <Typography component="h1" variant="pageTitle" className={styles.pageTitle}>
            {displayTitle}
          </Typography>

          <div className={styles.badges}>
            <StatusBadge kind="researchType" value={isDecisionMemo ? 'decision_memo' : isComparisonMatrix ? 'comparison_matrix' : isLearningPath ? 'learning_path' : isLongResearch ? 'research' : 'knowledge'} />
            {data.researchObjective ? <StatusBadge kind="researchIntent" value={data.researchObjective} /> : null}
            <StatusBadge kind="method" value={data.creationMethod} />
            {isDraft && <StatusBadge kind="research" value="draft" />}
            {!isDraft && data.reviewVerification
              ? <StatusBadge kind="verification" value={data.reviewVerification} icon={data.reviewVerification === 'verified' ? <CheckCircle2 size={14} /> : <AlertTriangle size={14} />} />
              : null}
            {data.featuredAt && <StatusBadge kind="featured" value="true" icon={<Star />} />}
          </div>

          <MetaRow className={styles.metaRow}>
            <MetaItem icon={<User />}>{data.author.name}</MetaItem>
            <MetaItem icon={<CalendarDays />}>
              创建 {new Date(data.createdAt).toLocaleString('zh-CN')}
            </MetaItem>
            {data.publishedAt && (
              <MetaItem>发布 {new Date(data.publishedAt).toLocaleString('zh-CN')}</MetaItem>
            )}
            {data.commentCount !== undefined && (
              <MetaItem icon={<MessageSquare />}>{data.commentCount}</MetaItem>
            )}
          </MetaRow>
        </div>

        {!isDraft || data.canEdit || data.canManageStatus ? (
          <div className={styles.actions}>
            {!isDraft ? (
              <ExportResearchMarkdownButton
                research={{
                  title: data.title,
                  background: data.background,
                  conclusion: data.conclusion,
                  risks: data.risks,
                  body: learningBody,
                  tags: data.tags,
                  publishedAt: data.publishedAt,
                  reviewDisclosure: data.reviewDisclosure,
                  reviewDisclosureSummary: data.reviewDisclosureSummary,
                  reviewVerification: data.reviewVerification,
                }}
              />
            ) : null}
            {isDraft && data.canEdit && isKnowledge ? (
              <AppButton
                variant="contained"
                size="small"
                startIcon={<Send size={16} aria-hidden="true" />}
                onClick={() => setPublishKnowledgeOpen(true)}
              >
                发布知识卡
              </AppButton>
            ) : null}
            {isDraft && data.canEdit ? (
              <DeleteDraftButton
                researchId={data.id}
                title={data.title}
                onDeleted={() => {
                  router.replace('/researches?tab=draft');
                  router.refresh();
                }}
              />
            ) : null}
            {!isDraft && data.canManageStatus && (
              <ResearchStatusActionButton
                researchId={data.id}
                title={data.title}
                status={isArchived ? 'archived' : 'published'}
                onChanged={() => {
                  queryClient.invalidateQueries({ queryKey: ['research', data.id] });
                  queryClient.invalidateQueries({ queryKey: ['researches'] });
                  router.refresh();
                }}
              />
            )}
            {!isDraft && data.canEdit && data.creationMethod === 'ai_research' ? (
              <AppButton
                variant="outlined"
                size="small"
                disabled={reviewBusy || data.reviewStatus === 'queued' || data.reviewStatus === 'reviewing'}
                onClick={() => {
                  setReviewBusy(true);
                  setReviewError(null);
                  void fetch(`/api/researches/${data.id}/review`, { method: 'POST' })
                    .then(async (response) => {
                      if (!response.ok) throw new Error(`核验请求失败（${response.status}）`);
                      await queryClient.invalidateQueries({ queryKey: ['research', data.id] });
                      router.refresh();
                    })
                    .catch((err: unknown) => {
                      setReviewError(err instanceof Error ? err.message : '核验请求失败，请稍后重试。');
                    })
                    .finally(() => setReviewBusy(false));
                }}
              >
                {reviewBusy || data.reviewStatus === 'queued' || data.reviewStatus === 'reviewing' ? '核验进行中…' : '重新核验'}
              </AppButton>
            ) : null}
            {data.canEdit && (
              <AppButton
                component={Link}
                href={`/researches/${data.id}/edit`}
                variant="outlined"
                size="small"
                startIcon={<Pencil size={16} aria-hidden="true" />}
              >
                编辑
              </AppButton>
            )}
          </div>
        ) : null}
      </div>
      <AppDialog
        open={publishKnowledgeOpen}
        onClose={() => { if (!publishKnowledgeBusy) setPublishKnowledgeOpen(false); }}
        title="发布这张知识卡？"
        description="发布后团队成员可以阅读、引用和评论。请先写下你愿意负责的判断，而不只是你读过什么。"
        actions={<>
          <AppButton variant="outlined" onClick={() => setPublishKnowledgeOpen(false)} disabled={publishKnowledgeBusy}>继续编辑</AppButton>
          <AppButton
            variant="contained"
            disabled={publishKnowledgeBusy}
            onClick={() => {
              setPublishKnowledgeBusy(true);
              setPublishKnowledgeError(null);
              void fetch(`/api/researches/${data.id}/publish`, {
                method: 'POST', headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                  judgement: judgementDraft.judgement,
                  judgementConfidence: judgementDraft.judgementConfidence,
                  judgementScope: judgementDraft.judgementScope,
                  judgementReviewAt: judgementDraft.judgementReviewAt,
                }),
              }).then(async response => {
                if (!response.ok) {
                  const payload = await response.json().catch(() => ({}));
                  throw new Error(payload.message || `发布失败（${response.status}）`);
                }
                setPublishKnowledgeOpen(false);
                await queryClient.invalidateQueries({ queryKey: ['research', data.id] });
                router.refresh();
              }).catch((error: unknown) => {
                setPublishKnowledgeError(error instanceof Error ? error.message : '发布失败，请稍后重试。');
              }).finally(() => setPublishKnowledgeBusy(false));
            }}
          >
            {publishKnowledgeBusy ? '发布中…' : '确认发布'}
          </AppButton>
        </>}
      >
        <KnowledgeJudgementForm value={judgementDraft} onChange={setJudgementDraft} disabled={publishKnowledgeBusy} />
        {publishKnowledgeError ? <Typography component="p" variant="body2" color="error.main" role="alert" sx={{ mt: 2 }}>{publishKnowledgeError}</Typography> : null}
      </AppDialog>
      {reviewError ? <Typography component="p" variant="metadata" color="error.main" role="alert">{reviewError}</Typography> : null}

      {data.tags.length > 0 && (
        <TagList className={styles.tags}>
          {data.tags.map((t) => (
            <TagChip key={t}>{t}</TagChip>
          ))}
        </TagList>
      )}

      {/* 发布披露：仅保留一条可见警示；完整清单与审查信息统一收进页尾折叠区。 */}
      {!isDraft && hasDisclosure && (
        <SectionCard
          title="核验与披露"
          tone="warning"
          icon={AlertTriangle}
          className={styles.disclosureBanner}
        >
          <p className={styles.disclosureIntro}>
            {data.reviewDisclosureSummary ? (
              <>
                {researchReviewDisclosureMessages(data.reviewDisclosureSummary).join(' ')}
                {' '}阅读时请结合原文证据和风险说明判断。
              </>
            ) : (
              '这份调研保留了尚未完全确定的结论，阅读时请结合原文证据和风险说明判断。'
            )}
          </p>
          {data.publicationAcknowledgementOutdated ? (
            <p className={styles.disclosureIntro} role="status">
              发布后核验状态已更新；下方为当前披露，作者发布时确认的版本保留在审计记录中。
            </p>
          ) : null}
          {data.canEdit && data.aiJobId && currentReviewRun ? (
            <Box sx={{ mt: 2 }}>
              <ReviewClaimsPanel
                jobId={data.aiJobId}
                draftResearchId={data.id}
                reviewRun={currentReviewRun}
              />
            </Box>
          ) : null}
          <p className={styles.disclosureJump}>
            {disclosureItems.length > 0 ? `共 ${disclosureItems.length} 条披露声明。` : null}
            {hasAudits ? `修改历史 ${auditCount} 条。` : null}
            {data.publishedReviewAcknowledgedAt
              ? `发布时已于 ${new Date(data.publishedReviewAcknowledgedAt).toLocaleString('zh-CN')} 确认披露。`
              : null}
            {' '}
            <a
              href="#review-audit"
              className={styles.disclosureLink}
              onClick={() => setReviewOpen(true)}
            >
              查看披露明细、修改历史与元数据
            </a>
          </p>
        </SectionCard>
      )}

      {data.intentCoverage?.present && data.intentCoverage.rows.length > 0 ? (
        <SectionCard
          title="必答问题覆盖"
          tone={data.intentCoverage.counts.unknown + data.intentCoverage.counts.conflict > 0 ? 'warning' : 'success'}
          icon={data.intentCoverage.counts.unknown + data.intentCoverage.counts.conflict > 0 ? AlertTriangle : CheckCircle2}
        >
          {data.intentCoverageSnapshot ? (
            <Typography variant="metadata" color="text.secondary" sx={{ mb: 1 }}>
              发布时确认的覆盖状态。
            </Typography>
          ) : null}
          <Box sx={{ display: 'flex', flexWrap: 'wrap', gap: 1, mb: 1.5 }}>
            {(['evidence', 'partial', 'unknown', 'conflict'] as IntentCoverageStatus[]).map(status => (
              <Typography key={status} component="span" variant="metadata" sx={{ px: 1, py: 0.5, borderRadius: 1, bgcolor: 'action.hover' }}>
                {COVERAGE_LABEL[status]} {data.intentCoverage!.counts[status]}
              </Typography>
            ))}
          </Box>
          <Box component="ul" sx={{ m: 0, pl: 2.5, display: 'grid', gap: 0.75 }}>
            {data.intentCoverage.rows.map((row, index) => (
              <Box component="li" key={`${row.question}-${index}`} sx={{ typography: 'body2' }}>
                <span>{row.question}</span>
                <Typography component="span" variant="metadata" sx={{ ml: 1, color: row.status === 'evidence' ? 'success.main' : row.status === 'conflict' ? 'error.main' : 'warning.main' }}>
                  {COVERAGE_LABEL[row.status]}
                </Typography>
                {row.evidence ? (
                  <Typography component="span" variant="metadata" color="text.secondary" sx={{ display: 'block', mt: 0.25 }}>
                    {row.evidence.replace(/\[([^\]]+)\]\([^)]*\)/gu, '$1').slice(0, 160)}
                  </Typography>
                ) : null}
              </Box>
            ))}
          </Box>
        </SectionCard>
      ) : null}

      <div className={styles.columns} data-has-aside={data.status === 'published' ? 'true' : 'false'}>
      <div className={styles.mainColumn}>
        {/* ── 长文布局：研究摘要 → 正文；参考文献由正文引用承担 ── */}
        {isLongResearch && (
          <>
            {shouldRenderResearchSummary(
              { type: data.type, reportType: data.researchReportType, body: data.body },
              { background: data.background, conclusion: data.conclusion, risks: data.risks },
            ) && (
              <SectionCard
                title="研究摘要"
                tone="default"
                icon={Info}
                variant="reading"
                bodySpacing="top"
              >
                <div className={styles.summarySections}>
                  {data.conclusion && (
                    <SectionCard tone="success" icon={CheckCircle2} title="结论">
                      <MarkdownContent content={cleanResearchMarkdown(data.conclusion)} />
                    </SectionCard>
                  )}
                  {data.background && (
                    <SectionCard tone="info" icon={Info} title="背景">
                      <MarkdownContent content={cleanResearchMarkdown(data.background)} />
                    </SectionCard>
                  )}
                  {data.risks && (
                    <SectionCard tone="destructive" icon={AlertTriangle} title="风险与待验证项">
                      <MarkdownContent content={cleanResearchMarkdown(data.risks)} />
                    </SectionCard>
                  )}
                </div>
              </SectionCard>
            )}

            <SectionCard title="正文">
              {comparisonParts ? (
                <>
                  <MarkdownContent content={cleanResearchMarkdown(comparisonParts.before)} />
                  <Box sx={{ my: 2 }}>
                    <Typography component="h2" sx={{ mb: 1, fontSize: "var(--dr-type-title-medium)", fontWeight: 600 }}>对比矩阵</Typography>
                    <ComparisonMatrixView matrix={comparisonMatrix!} />
                  </Box>
                  <MarkdownContent content={cleanResearchMarkdown(comparisonParts.after)} />
                </>
              ) : (
                <MarkdownContent content={cleanResearchMarkdown(bodyMarkdown)} />
              )}
              {selfCheck.length > 0 && <LearningSelfCheck items={selfCheck} researchId={data.id} />}
            </SectionCard>

            {data.researchSources.length > 0 && (
              <SectionCard title="来源与证据" tone="muted">
                <ResearchSourceList sources={data.researchSources} />
              </SectionCard>
            )}

          </>
        )}

        {/* ── 知识卡片：结论 → 正文 → 来源评论/来源，证据统一排在正文之后 ── */}
        {isKnowledge && (
          <>
            {data.judgement && (
              <SectionCard title="判断" tone="default" icon={CheckCircle2} id="knowledge-judgement">
                <Typography component="p" sx={{ m: 0, fontSize: 'var(--dr-type-body)', lineHeight: 1.7 }}>{data.judgement}</Typography>
                <div className={styles.sourceMeta}>
                  <span>置信度：{data.judgementConfidence ? JUDGEMENT_CONFIDENCE_LABELS[data.judgementConfidence] : '未标注'}</span>
                  {data.judgementScope ? <span>适用边界：{data.judgementScope}</span> : null}
                  {data.judgementReviewAt ? (
                    <span>{isJudgementDue(data.judgementReviewAt) ? '已到复查时间' : '复查时间'}：{new Date(data.judgementReviewAt).toLocaleDateString('zh-CN')}</span>
                  ) : null}
                </div>
                {isJudgementDue(data.judgementReviewAt) && data.canEdit ? (
                  <JudgementReviewActions researchId={data.id} initialJudgement={{
                    judgement: data.judgement,
                    judgementConfidence: data.judgementConfidence ?? 'medium',
                    judgementScope: data.judgementScope ?? '',
                    judgementReviewAt: data.judgementReviewAt?.slice(0, 10) ?? '',
                  }} />
                ) : null}
              </SectionCard>
            )}

            {data.conclusion && (
              <SectionCard title="结论" tone="success" icon={CheckCircle2}>
                <MarkdownContent content={cleanResearchMarkdown(data.conclusion)} />
              </SectionCard>
            )}

            {data.background && (
              <SectionCard title="背景">
                <MarkdownContent content={cleanResearchMarkdown(data.background)} />
              </SectionCard>
            )}

            {/* 风险字段:knowledge 布局也读 risks,字段对齐 research 布局 */}
            {data.risks && (
              <SectionCard title="风险与待验证项" tone="destructive" icon={AlertTriangle}>
                <MarkdownContent content={cleanResearchMarkdown(data.risks)} />
              </SectionCard>
            )}

            <SectionCard title="正文">
              {comparisonParts ? (
                <>
                  <MarkdownContent content={cleanResearchMarkdown(comparisonParts.before)} />
                  <Box sx={{ my: 2 }}>
                    <Typography component="h2" sx={{ mb: 1, fontSize: "var(--dr-type-title-medium)", fontWeight: 600 }}>对比矩阵</Typography>
                    <ComparisonMatrixView matrix={comparisonMatrix!} />
                  </Box>
                  <MarkdownContent content={cleanResearchMarkdown(comparisonParts.after)} />
                </>
              ) : (
                <MarkdownContent content={cleanResearchMarkdown(bodyMarkdown)} />
              )}
              {selfCheck.length > 0 && <LearningSelfCheck items={selfCheck} researchId={data.id} />}
            </SectionCard>

            {data.sourceComment && (
              <SectionCard title="来源评论" tone="accent">
                <blockquote className={styles.quote}>
                  {cleanResearchText(data.sourceComment.body)}
                </blockquote>
                <div className={styles.sourceMeta}>
                  <span>来自 {data.sourceComment.authorName}</span>
                  {data.sourceComment.targetId && (
                    <Link
                      href={
                        data.sourceComment.targetType === 'summary'
                          ? `/radar/${data.sourceComment.targetId}`
                          : `/researches/${data.sourceComment.targetId}`
                      }
                      className={styles.sourceTargetLink}
                    >
                      <ArrowUpRight size={12} />
                      查看原始{data.sourceComment.targetType === 'summary' ? '摘要' : '研究报告'}:{' '}
                      {cleanResearchLabel(data.sourceComment.targetTitle ?? '...')}
                    </Link>
                  )}
                </div>
              </SectionCard>
            )}

            {data.researchSources.length > 0 && (
              <SectionCard title="来源" tone="muted">
                <ResearchSourceList sources={data.researchSources} />
              </SectionCard>
            )}

            {data.researchTopics?.length ? (
              <Box component="nav" aria-label="关联专题" sx={{ display: 'flex', flexWrap: 'wrap', gap: 1 }}>
                {data.researchTopics.map(({ topic }) => <Link key={topic.id} href={`/topics/${topic.slug}`}>{topic.name}</Link>)}
              </Box>
            ) : null}
          </>
        )}
      </div>
      {/* 次要栏：只保留协作入口，元数据已移入页尾「审查与元数据」 */}
      {data.status === 'published' ? (
        <div className={styles.aside}>
          <SectionCard
            title="团队讨论"
            tone="muted"
            icon={MessageSquare}
            actions={
              <AppButton type="button" variant="outlined" size="small" onClick={() => setDiscussionOpen(true)}>
                <MessageSquare size={16} aria-hidden="true" />
                打开讨论
              </AppButton>
            }
          >
            <p className={styles.discussionHint}>发布后可在这里查看评论、回复并继续协作。</p>
          </SectionCard>
        </div>
      ) : null}
      </div>

      {/* 审查与审计：披露明细、原始元数据、修改历史合并为唯一折叠区（默认收起） */}
      <details
        id="review-audit"
        className={styles.reviewAudit}
        open={reviewOpen}
        onToggle={(event) => setReviewOpen(event.currentTarget.open)}
      >
        <summary className={styles.reviewAuditSummary}>
          <span className={styles.reviewAuditTitle}>审查与元数据</span>
          <span className={styles.reviewAuditHint}>披露明细 · 修改历史 · 原始元数据（默认收起）</span>
        </summary>

        <div className={styles.reviewAuditBody}>
          {auditsQuery.isFetching ? <p role="status">正在加载修改历史…</p> : null}
          {auditsQuery.isError ? <p role="alert">修改历史加载失败。<AppButton size="small" onClick={() => void auditsQuery.refetch()}>重试</AppButton></p> : null}
          {disclosureItems.length > 0 ? (
            <div className={styles.reviewAuditBlock}>
              <h3 className={styles.reviewAuditHeading}>披露声明（{disclosureItems.length}）</h3>
              <p className={styles.disclosureIntro}>
                以下结论尚未完全核验或已发现来源冲突，阅读时请结合原文证据与风险说明判断。
              </p>
              <ul className={styles.disclosureList}>
                {disclosureItems.map((item) => (
                  <li key={item.claimId} className={styles.disclosureItem}>
                    <p className={styles.disclosureClaim}>{item.claim}</p>
                    <p className={styles.disclosureNote}>
                      {item.label}{item.reason ? ` · ${item.reason}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
              {data.reviewDisclosureSummary && data.reviewDisclosureSummary.openCount > disclosureItems.length ? (
                <p className={styles.disclosureNote}>
                  其余 {data.reviewDisclosureSummary.openCount - disclosureItems.length} 条未在此展开。
                </p>
              ) : null}
            </div>
          ) : null}

          <div className={styles.reviewAuditBlock}>
            <h3 className={styles.reviewAuditHeading}>元数据</h3>
            <dl className={styles.evidenceList}>
              <div className={styles.evidenceItem}><dt>状态</dt><dd>{isDraft ? '草稿' : data.status === 'published' ? '已发布' : '已归档'}</dd></div>
              <div className={styles.evidenceItem}><dt>内容类型</dt><dd>{isLongResearch ? '研究报告' : '知识卡片'}</dd></div>
              <div className={styles.evidenceItem}><dt>更新时间</dt><dd className={styles.evidenceDate}>{new Date(data.updatedAt).toISOString().slice(0, 10)}</dd></div>
            </dl>
          </div>

          {hasAudits ? (
            <div className={styles.reviewAuditBlock}>
              <h3 className={styles.reviewAuditHeading}>修改历史（{auditCount}）</h3>
              <div className={styles.auditEntries}>
                {audits.map((a) => (
                  <div key={a.id} className={styles.auditEntry}>
                    <span className={styles.auditAction}>
                      {a.action === 'create'
                        ? '创建'
                        : a.action === 'edit'
                          ? '编辑'
                          : a.action === 'publish'
                        ? '发布'
                        : a.action === 'archive'
                          ? '归档'
                          : a.action === 'restore'
                            ? '恢复'
                            : a.action === 'feature'
                              ? '设为精华'
                              : a.action === 'unfeature'
                                ? '取消精华'
                        : a.action}
                    </span>{' '}
                    by {a.editor.name} at {new Date(a.createdAt).toLocaleString('zh-CN')}
                    {a.diff &&
                    typeof a.diff === 'object' &&
                    Object.keys(a.diff as Record<string, unknown>).length > 0 ? (
                      <span> （{Object.keys(a.diff as Record<string, unknown>).join(', ')} 变更）</span>
                    ) : null}
                    {a.sourceIntent === 'revise' ? (
                      <div className={styles.auditRevision}>
                        <span className={styles.auditRevisionLabel}>来自追问修订</span>
                        {a.sourceQuestion ? <span className={styles.auditQuestion}>：{a.sourceQuestion}</span> : null}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      </details>

      {data.status === 'published' ? (
        <Drawer open={discussionOpen} anchor="right" onClose={() => setDiscussionOpen(false)} slotProps={{
          paper: {
            className: 'material-surface',
            role: 'dialog',
            'aria-modal': true,
            'aria-labelledby': 'research-discussion-title',
            'aria-describedby': 'research-discussion-description',
            sx: {
              display: 'flex', flexDirection: 'column', width: { xs: '100%', sm: '448px' }, maxWidth: '100vw',
              borderRadius: 0,
            },
          },
        }}>
          <Box component="header" sx={{ display: 'flex', minHeight: '56px', alignItems: 'center', gap: space.sm, borderBottom: 1, borderColor: 'divider', paddingInline: space.lg }}>
            <MessageSquare size={18} aria-hidden="true" color="var(--dr-color-text-secondary)" />
            <Typography id="research-discussion-title" component="h2" variant="control" sx={{ flex: 1, fontWeight: 600 }}>
              讨论 · {data.commentCount ?? 0} 条
            </Typography>
            <IconButton aria-label="关闭讨论" onClick={() => setDiscussionOpen(false)}><X size={20} aria-hidden="true" /></IconButton>
          </Box>
          <Typography id="research-discussion-description" sx={{ position: 'absolute', width: 1, height: 1, overflow: 'hidden', clipPath: 'inset(50%)' }}>
            针对这篇调研的团队讨论与回复
          </Typography>
          <Box sx={{ minHeight: 0, flex: 1, overflowY: 'auto', padding: space.lg }}>
            <CommentSection targetType="research" targetId={data.id} currentUserId={me.data?.id ?? null} currentUserRole={me.data?.role ?? null} content={data.body} />
          </Box>
        </Drawer>
      ) : null}
    </div>
  );
}
