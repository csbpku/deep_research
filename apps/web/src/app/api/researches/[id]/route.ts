import { materializeReviewCheckpoints, reviewCheckpointSelect } from '@/lib/research-review-checkpoints';
// BFF handler: GET    /api/researches/[id] — 详情
//               PUT    /api/researches/[id] — 编辑（含 published 修改审计）
//               DELETE /api/researches/[id] — owner 永久删除自己的 draft
//
// 契约源：
//   - docs/contracts/state-machines.md §5: ResearchStatus
//   - 验收: draft 仅 owner/admin 可见; published 全员可见
//   - 修改已发布内容 → $transaction 写 research_audit(diff)
//
// GET: 返回 research；审计快照通过 ?include=audits 按需读取
// PUT:  owner 可改自己的 draft；手工 published 内容沿用审计编辑；
//       已发布 AI 内容必须先 fork 为新 draft；任何失败整事务回滚

import { after, NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import {
  buildWeeklyProductEventDedupeKey,
  recordProductEvent,
} from '@/lib/product-events';
import { z } from 'zod';
import { Prisma } from '@prisma/client';
import { prisma } from '../../../../lib/db';
import { apiHandler, parseBody } from '../../../../lib/api-handler';
import { requireUser } from '../../../../lib/auth/session';
import { toApiErrorResponse } from '../../../../lib/errors';
import { log, withRequestId } from '../../../../lib/log';
import { MAX_RESEARCH_UPDATE_BODY_CHARS, UpdateResearchInput } from '../../../../lib/schemas';
import { ERROR_CODES } from '@deep-research/shared/errors';
import { RESEARCH_STATUS } from '@deep-research/shared/states';
import { resolveResearchSourceLink } from '../../../../lib/research-source-link';
import { resolveCurrentReviewState } from '../../../../lib/research-review-state';
import { resolveResearchReviewInventory } from '../../../../lib/research-review-inventory';
import { hasCompletedReviewInventory, projectResearchReviewForReader } from '../../../../lib/research-review-reader';
import { coerceIntentCoverage, parseIntCoverage } from '../../../../lib/research-intent-coverage';
import { cleanResearchArtifact } from '../../../../lib/research-artifact-cleanup';
import { researchPublicationVersion } from '../../../../lib/research-publication-version';
import { evaluateResearchSufficiency } from '../../../../lib/research-sufficiency';
import { ResearchBriefSchema } from '@deep-research/shared/schemas';
import {
  confirmedKnowledgeIndexText,
  knowledgeCardIndexText,
  queuePersonalKnowledgeIndex,
  readingKnowledgeIndexTextFromBody,
} from '../../../../lib/personal-knowledge-index';

const IdParam = z.object({ id: z.string().uuid() });

const researchSelect = {
  id: true,
  type: true,
  status: true,
  title: true,
  body: true,
  background: true,
  conclusion: true,
  risks: true,
  judgement: true,
  judgementConfidence: true,
  judgementScope: true,
  judgementReviewAt: true,
  tags: true,
  authorId: true,
  creationMethod: true,
  aiAssisted: true,
  originContentSha256: true,
  supersedesResearchId: true,
  reviewStatus: true,
  reviewAttempts: true,
  reviewSummary: true,
  reviewClaims: true,
  reviewStartedAt: true,
  reviewRunToken: true,
  reviewedAt: true,
  reviewDetails: true,
  publishedReviewVersion: true,
  publishedReviewDisclosure: true,
  publishedIntentCoverage: true,
  publishedReviewAcknowledgedAt: true,
  sourceAiJob: {
    select: {
      id: true,
      reportType: true,
      brief: true,
      sourcePolicy: true,
      aiResearchSources: {
        orderBy: { createdAt: 'asc' },
        select: {
          canonicalKey: true,
          title: true,
          snippet: true,
        },
      },
    },
  },
  reviewRuns: {
    orderBy: { createdAt: 'desc' },
    take: 2,
    select: {
      id: true,
      revisionHash: true,
      sourceSnapshotHash: true,
      policyVersion: true,
      executionStatus: true,
      outcome: true,
      attempt: true,
      startedAt: true,
      leaseExpiresAt: true,
      heartbeatAt: true,
      completedAt: true,
      summary: true,
      claims: true,
      details: true,
      checkpoints: reviewCheckpointSelect,
      triggeredBy: true,
      createdAt: true,
      decisions: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          claimId: true,
          revisionHash: true,
          action: true,
          reason: true,
          metadata: true,
          actorId: true,
          createdAt: true,
        },
      },
    },
  },
  sourceCommentId: true,
  researchTopics: {
    where: { topic: { enabled: true } }, take: 20,
    select: { topic: { select: { id: true, slug: true, name: true } } },
  },
  publishedAt: true,
  featuredAt: true,
  createdAt: true,
  updatedAt: true,
  author: { select: { id: true, name: true, email: true } },
  _count: { select: { comments: true, audit: true } },
} as const;

// ─── GET /api/researches/[id] ─────────────────────────────────────────

export const GET = apiHandler<[NextRequest, { params: Promise<{ id: string }> }]>(async (req, ctx) => {
  const requestId = withRequestId(req.headers);
  const u = await requireUser(req);
  if (u instanceof NextResponse) return u;

  const parsed = IdParam.safeParse(await ctx.params);
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: 'id 必须为 UUID',
      requestId,
      details: parsed.error.flatten(),
    });
  }

  const research = await prisma.research.findUnique({
    where: { id: parsed.data.id },
    select: researchSelect,
  });

  if (!research) {
    return toApiErrorResponse({
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: '调研库不存在',
      requestId,
    });
  }

  // 权限检查：published 全员可见；draft/archived 仅 owner 与 admin 可见。
  // Admin 可查看草稿与归档内容，但不能编辑他人草稿；非 owner 成员仍返回
  // 404，不泄露草稿存在性。
  if (research.status !== RESEARCH_STATUS.PUBLISHED && research.authorId !== u.id && u.role !== 'admin') {
    return toApiErrorResponse({
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: '调研库不存在',
      requestId,
    });
  }

  // 服务端权限计算（避免前端硬编码 isOwner = true）：
  //   - canEdit：owner 可编辑自己的内容；admin 仅可编辑已发布内容
  //   - canManageStatus：owner 可归档/恢复自己的内容；admin 可管理
  //     published/archived，但不能管理他人的 draft
  const canEdit =
    research.authorId === u.id ||
    (u.role === 'admin' && research.status === RESEARCH_STATUS.PUBLISHED);
  const canManageStatus =
    research.authorId === u.id ||
    (u.role === 'admin' && research.status !== RESEARCH_STATUS.DRAFT);

  const includeAudits = new URL(req.url).searchParams.get('include')?.split(',').includes('audits') === true;
  // All three reads are authorized above and independent. Large historical
  // snapshots are fetched only when the user opens the audit/version surface.
  const [audits, sources, sc] = await Promise.all([
    includeAudits ? prisma.researchAudit.findMany({
      where: { researchId: research.id }, orderBy: { createdAt: 'desc' },
      select: {
        id: true, action: true, diff: true, prevSnapshot: true, sourceMessageId: true,
        sourceIntent: true, sourceQuestion: true, reason: true, sourceRefs: true,
        createdAt: true, editor: { select: { id: true, name: true, email: true } },
      },
    }) : Promise.resolve([]),
    research.type === 'research' || research.type === 'knowledge'
      ? prisma.researchSource.findMany({
        where: { researchId: research.id }, orderBy: { createdAt: 'asc' },
        select: { id: true, sourceRef: true, canonicalKey: true, title: true, description: true },
      }) : Promise.resolve([]),
    research.sourceCommentId ? prisma.comment.findUnique({
      where: { id: research.sourceCommentId },
      select: {
        id: true, body: true, authorId: true, targetType: true, summaryId: true, researchId: true,
        author: { select: { name: true } }, summary: { select: { title: true } }, research: { select: { title: true } },
      },
    }) : Promise.resolve(null),
  ]);
  const researchSources = sources.filter((source) => {
    const ref = (source.sourceRef ?? {}) as { type?: string; value?: string };
    return resolveResearchSourceLink(ref, source.canonicalKey) !== null;
  });
  const sourceComment = sc ? {
    id: sc.id, body: sc.body, authorId: sc.authorId, authorName: sc.author.name,
    targetType: sc.targetType, targetId: sc.summaryId ?? sc.researchId,
    targetTitle: sc.targetType === 'summary' ? sc.summary?.title ?? null : sc.research?.title ?? null,
  } : null;

  const fromTopic = new URL(req.url).searchParams.get('fromTopic');
  const referer = req.headers.get('referer') ?? '';
  if ((research.status === RESEARCH_STATUS.DRAFT && research.authorId === u.id)
    || fromTopic || /\/topics\/[^/?#]+/.test(referer)) {
    after(async () => {
      if (research.status === RESEARCH_STATUS.DRAFT && research.authorId === u.id) {
        await recordProductEvent({
          userId: u.id,
          eventType: 'research_draft_opened',
          targetType: 'research',
          targetId: research.id,
          dedupeKey: buildWeeklyProductEventDedupeKey({
            userId: u.id,
            eventType: 'research_draft_opened',
            targetType: 'research',
            targetId: research.id,
          }),
          metadata: { authorRole: u.role },
        }).catch(() => undefined);
      }
      if (
        !fromTopic &&
        !/\/topics\/[^/?#]+/.test(referer)
      ) {
        // no-op
      } else {
        await recordProductEvent({
          userId: u.id,
          eventType: 'research_reopened_from_topic',
          targetType: 'research',
          targetId: research.id,
          metadata: {
            fromTopicId: fromTopic,
            refererTopicSlug: (referer.match(/\/topics\/([^/?#]+)/) ?? [])[1] ?? null,
          },
        }).catch(() => undefined);
      }
    });
  }

  let readerReviewRuns = research.reviewRuns;
  const revisionHash = resolveCurrentReviewState(research, research.reviewRuns, research.reviewStatus).revisionHash;
  if (research.creationMethod === 'ai_research'
    && research.reviewRuns.length >= researchSelect.reviewRuns.take
    && !research.reviewRuns.some((run) => run.revisionHash === revisionHash && hasCompletedReviewInventory(run))) {
    // The history panel is bounded; safety warnings are not. Repeated failed
    // retries must not push the last complete inventory out of the reader's
    // evidence window. Only load the tail for this exact text revision.
    const history = await prisma.research.findUnique({
      where: { id: research.id },
      select: { reviewRuns: {
        where: { revisionHash }, orderBy: { createdAt: 'desc' },
        select: researchSelect.reviewRuns.select,
      } },
    });
    readerReviewRuns = [...new Map([...readerReviewRuns, ...(history?.reviewRuns ?? [])].map((run) => [run.id, run])).values()];
  }
  return NextResponse.json({
    ...shapeResearchDetail(research, readerReviewRuns, research.authorId === u.id || u.role === 'admin'),
    canEdit,
    canManageStatus,
    researchTopics: research.researchTopics ?? [],
    researchSources: researchSources.map((s) => ({
      id: s.id,
      sourceRef: s.sourceRef,
      canonicalKey: s.canonicalKey,
      title: s.title,
      description: s.description,
    })),
    sourceComment,
    auditCount: research._count.audit,
    ...(includeAudits ? { audits: audits.map((a) => ({
      id: a.id,
      action: a.action,
      diff: a.diff,
      prevSnapshot: a.prevSnapshot,
      sourceMessageId: a.sourceMessageId,
      sourceIntent: a.sourceIntent,
      sourceQuestion: a.sourceQuestion,
      reason: a.reason,
      sourceRefs: a.sourceRefs,
      createdAt: a.createdAt.toISOString(),
      editor: { id: a.editor.id, name: a.editor.name },
    })) } : {}),
    commentCount: research._count.comments,
  });
});

// ─── PUT /api/researches/[id] ─────────────────────────────────────────

export const PUT = apiHandler<[NextRequest, { params: Promise<{ id: string }> }]>(async (req, ctx) => {
  const requestId = withRequestId(req.headers);
  const u = await requireUser(req);
  const saveMode = req.headers.get('x-save-mode') === 'auto' ? 'auto' : 'manual';
  if (u instanceof NextResponse) return u;

  const parsed = IdParam.safeParse(await ctx.params);
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: 'id 必须为 UUID',
      requestId,
      details: parsed.error.flatten(),
    });
  }

  const body = await parseBody(req, UpdateResearchInput);
  if (body instanceof NextResponse) return body;

  // 读取当前版本
  const existing = await prisma.research.findUnique({
    where: { id: parsed.data.id },
    select: {
      id: true,
      type: true,
      title: true,
      body: true,
      background: true,
      conclusion: true,
      risks: true,
      judgement: true,
      judgementConfidence: true,
      judgementScope: true,
      tags: true,
      authorId: true,
      status: true,
      creationMethod: true,
      aiAssisted: true,
      readingSaveKey: true,
      knowledgeIndexText: true,
      sourceAiJob: {
        select: {
          id: true,
          brief: true,
          requesterId: true,
          aiResearchSources: {
            orderBy: { createdAt: 'asc' },
            select: { sourceRef: true, canonicalKey: true, title: true, snippet: true, createdAt: true },
          },
        },
      },
    },
  });

  if (!existing) {
    return toApiErrorResponse({
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: '调研库不存在',
      requestId,
    });
  }

  // owner 可编辑自己的草稿/已发布/已归档；admin 只能代编辑已发布内容
  if (
    existing.authorId !== u.id &&
    !(u.role === 'admin' && existing.status === RESEARCH_STATUS.PUBLISHED)
  ) {
    return toApiErrorResponse({
      code: ERROR_CODES.PERMISSION_DENIED,
      message: '没有权限编辑这份调研',
      requestId,
    });
  }

  // A passed review belongs to this exact public snapshot. Mutating a
  // PUBLISHED AI report in place would make the old verdict appear to cover
  // new text, so callers must create a revision draft first.
  // ARCHIVED AI reports may be edited by the owner (the status stays
  // archived). Integrity is kept at the exit: restore returns a report to
  // published without a new review, so restore of an ai_research is gated on
  // the current revision having a passing review (see
  // ResearchRestoreReviewRequiredError in lib/research-status-actions.ts).
  if (existing.status === RESEARCH_STATUS.PUBLISHED && existing.creationMethod === 'ai_research') {
    return toApiErrorResponse({
      code: ERROR_CODES.AI_PUBLISHED_IMMUTABLE,
      message: '已发布的 AI 调研不可原地修改，请先创建修订草稿',
      requestId,
      details: { createRevision: `/api/researches/${existing.id}/fork` },
    });
  }

  const resolvedRevision = body.revisionContext
    ? await resolveRevisionAuditContext({
        sourceMessageId: body.revisionContext.sourceMessageId,
        userId: u.id,
        aiJobId: existing.sourceAiJob?.id ?? null,
        sources: existing.sourceAiJob?.aiResearchSources ?? [],
        requestId,
      })
    : null;
  if (resolvedRevision instanceof NextResponse) return resolvedRevision;
  const revisionAudit = resolvedRevision?.audit ?? null;
  const revisionBody = resolvedRevision
    ? appendFollowUpRevision(existing.body, resolvedRevision.sourceQuestion, resolvedRevision.sourceAnswer)
    : body.body;
  if (revisionBody && revisionBody.length > MAX_RESEARCH_UPDATE_BODY_CHARS) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: `追问修订超过研究稿 ${MAX_RESEARCH_UPDATE_BODY_CHARS.toLocaleString('en-US')} 字符上限，请缩短追问回答后重试`,
      requestId,
    });
  }

  // 不允许 edited→published（发布必须走 publish endpoint）
  // 契约（state-machines.md §5）：owner 可编辑自己的 draft / published / archived。
  // archived 与 published 同走“update + audit”路径且不改变状态（恢复仍须走 restore）。
  if (existing.status !== RESEARCH_STATUS.DRAFT) {
    // 已发布/已归档的用 $transaction 包住 update + audit
    const prevSnapshot = {
      title: existing.title,
      body: existing.body,
      background: existing.background,
      conclusion: existing.conclusion,
      risks: existing.risks,
      tags: existing.tags,
      judgement: existing.judgement,
      judgementConfidence: existing.judgementConfidence,
      judgementScope: existing.judgementScope,
    };

    const nextSnapshot = {
      title: body.title ?? existing.title,
      body: body.body ?? existing.body,
      background: body.background !== undefined ? body.background : existing.background,
      conclusion: body.conclusion !== undefined ? body.conclusion : existing.conclusion,
      risks: body.risks !== undefined ? body.risks : existing.risks,
      tags: body.tags ?? existing.tags,
      judgement: existing.judgement,
      judgementConfidence: existing.judgementConfidence,
      judgementScope: existing.judgementScope,
    };

    const diff = computeDiff(prevSnapshot, nextSnapshot);
    const publishedIndexText = existing.type === 'knowledge'
      ? knowledgeCardIndexText({
          ...nextSnapshot,
          judgement: existing.judgement,
          judgementConfidence: existing.judgementConfidence,
          judgementScope: existing.judgementScope,
        })
      : undefined;

    // $transaction: update + audit 原子
    const result = await prisma.$transaction(async (tx) => {
      if (existing.creationMethod === 'ai_research' && Object.keys(diff).length > 0) {
        // Same as draft PUT / version restore: an in-flight review belongs to
        // the old content and must not certify the edited revision.
        const reviewRuns = (tx as typeof tx & {
          researchReviewRun?: { updateMany: (args: unknown) => Promise<unknown> };
        }).researchReviewRun;
        if (reviewRuns) {
          await reviewRuns.updateMany({
            where: { researchId: parsed.data.id, executionStatus: { in: ['queued', 'reviewing'] } },
            data: { executionStatus: 'stale', outcome: 'stale', completedAt: new Date() },
          });
        }
      }
      const updated = await tx.research.update({
        where: { id: parsed.data.id },
        data: {
          ...(body.title !== undefined ? { title: body.title } : {}),
          ...(body.body !== undefined ? { body: body.body } : {}),
          background: body.background !== undefined ? body.background : undefined,
          conclusion: body.conclusion !== undefined ? body.conclusion : undefined,
          risks: body.risks !== undefined ? body.risks : undefined,
          ...(body.tags !== undefined ? { tags: body.tags } : {}),
          ...(existing.type === 'knowledge'
            ? { knowledgeIndexText: publishedIndexText }
            : {}),
        },
        select: researchSelect,
      });

      await tx.researchAudit.create({
        data: {
          researchId: parsed.data.id,
          editorId: u.id,
          action: 'edit',
          diff: diff as unknown as Prisma.InputJsonValue,
          prevSnapshot: prevSnapshot as unknown as Prisma.InputJsonValue,
          ...(revisionAudit ?? {}),
        },
      });

      return updated;
    });

    log.info('research.edit', 'published research updated with audit', {
      requestId,
      userId: u.id,
      researchId: existing.id,
    });

    return NextResponse.json({
      ...shapeResearchDetail(result),
      commentCount: result._count.comments,
    });
  }

  // draft 状态：自动保存不创建版本；显式保存保留可恢复快照。
  const prevSnapshot = {
    title: existing.title,
    body: existing.body,
    background: existing.background,
    conclusion: existing.conclusion,
    risks: existing.risks,
    tags: existing.tags,
    judgement: existing.judgement,
    judgementConfidence: existing.judgementConfidence,
    judgementScope: existing.judgementScope,
  };
  const nextSnapshot = {
    title: body.title ?? existing.title,
    body: revisionBody ?? body.body ?? existing.body,
    background: body.background !== undefined ? body.background : existing.background,
    conclusion: body.conclusion !== undefined ? body.conclusion : existing.conclusion,
    risks: body.risks !== undefined ? body.risks : existing.risks,
    tags: body.tags ?? existing.tags,
  };
  const diff = computeDiff(prevSnapshot, nextSnapshot);
  const contentChanged = Object.keys(diff).length > 0;
  const nextKnowledgeIndexText = existing.type === 'knowledge'
    ? existing.judgement
      ? knowledgeCardIndexText(nextSnapshot)
      : existing.readingSaveKey && existing.creationMethod === 'manual'
        ? readingKnowledgeIndexTextFromBody(nextSnapshot.body)
        : knowledgeCardIndexText(nextSnapshot)
    : undefined;
  const invalidatedReview = contentChanged ? {
    reviewStatus: null,
    reviewAttempts: 0,
    reviewSummary: Prisma.DbNull,
    reviewClaims: [] as Prisma.InputJsonValue,
    reviewedAt: null,
    reviewStartedAt: null,
    reviewRunToken: null,
    reviewDetails: Prisma.DbNull,
  } : {};
  const updated = await prisma.$transaction(async (tx) => {
    if (contentChanged) {
      // The optional access keeps older transaction test doubles and staged
      // databases compatible while the new migration is rolled out.
      const reviewRuns = (tx as typeof tx & {
        researchReviewRun?: { updateMany: (args: unknown) => Promise<unknown> };
      }).researchReviewRun;
      if (reviewRuns) {
        await reviewRuns.updateMany({
          where: {
            researchId: parsed.data.id,
            executionStatus: { in: ['queued', 'reviewing'] },
          },
          data: {
            executionStatus: 'stale',
            outcome: 'stale',
            completedAt: new Date(),
          },
        });
      }
    }
    if (contentChanged && existing.sourceAiJob?.id) {
      // Keep the same lock order as review claim/complete (job first, then
      // research). Clearing both the status and token is the cancellation
      // boundary for an in-flight reviewer; a late result must be a no-op.
      const aiResearchJob = (tx as {
        aiResearchJob?: {
          update?: (args: unknown) => Promise<unknown>;
        };
      }).aiResearchJob;
      if (aiResearchJob?.update) {
        await aiResearchJob.update({
          where: { id: existing.sourceAiJob.id },
          data: {
            reviewStatus: null,
            reviewAttempts: 0,
            reviewSummary: Prisma.DbNull,
            reviewClaims: [] as Prisma.InputJsonValue,
            reviewedAt: null,
            reviewStartedAt: null,
            reviewRunToken: null,
            reviewDetails: Prisma.DbNull,
          },
        });
      }
    }
    const next = await tx.research.update({
      // The publish endpoint transitions the same row under a draft/status
      // compare-and-set.  Keeping this predicate here prevents an edit that
      // started before publish from writing back onto an already-published
      // AI snapshot after its initial read became stale.
      where: { id: parsed.data.id, status: RESEARCH_STATUS.DRAFT },
      data: {
        ...(body.title !== undefined ? { title: body.title } : {}),
        ...(revisionBody !== undefined ? { body: revisionBody } : {}),
        background: body.background !== undefined ? body.background : undefined,
        conclusion: body.conclusion !== undefined ? body.conclusion : undefined,
        risks: body.risks !== undefined ? body.risks : undefined,
        ...(body.tags !== undefined ? { tags: body.tags } : {}),
        ...(existing.type === 'knowledge'
          ? { knowledgeIndexText: contentChanged ? nextKnowledgeIndexText : existing.knowledgeIndexText }
          : {}),
        // A review is valid only for the exact document snapshot it saw.
        // Any draft edit invalidates the old verdict before the new version
        // can be published or reviewed again.
        ...invalidatedReview,
      },
      select: researchSelect,
    });
    if (saveMode === 'manual' && Object.keys(diff).length > 0) {
        await tx.researchAudit.create({
          data: {
            researchId: parsed.data.id,
            editorId: u.id,
            action: 'edit',
            diff: diff as unknown as Prisma.InputJsonValue,
            prevSnapshot: prevSnapshot as unknown as Prisma.InputJsonValue,
            ...(revisionAudit ?? {}),
          },
      });
    }
    if (contentChanged && existing.type === 'knowledge') {
      await queuePersonalKnowledgeIndex(tx, {
        ownerId: existing.authorId,
        researchId: existing.id,
        operation: nextKnowledgeIndexText ? 'upsert' : 'delete',
      });
    }
    return next;
  }).catch((error: unknown) => {
    // A publish that won the row race changes status from draft to published;
    // the stale editor must refresh instead of receiving a false save success.
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025') {
      return null;
    }
    throw error;
  });
  if (updated === null) {
    return NextResponse.json(
      { code: ERROR_CODES.AI_REVIEW_CONFLICT, message: '研究版本已发生变化，请刷新后再保存。', requestId },
      { status: 409 },
    );
  }

  log.info('research.edit', 'draft updated', {
    requestId,
    userId: u.id,
    researchId: existing.id,
  });

  return NextResponse.json({
    ...shapeResearchDetail(updated),
    commentCount: updated._count.comments,
  });
});

// ─── POST /api/researches/[id]/versions/[versionId]/restore ─────────


// ─── DELETE /api/researches/[id] ──────────────────────────────────────

export const DELETE = apiHandler<[NextRequest, { params: Promise<{ id: string }> }]>(async (req, ctx) => {
  const requestId = withRequestId(req.headers);
  const u = await requireUser(req);
  if (u instanceof NextResponse) return u;

  const parsed = IdParam.safeParse(await ctx.params);
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: 'id 必须为 UUID',
      requestId,
      details: parsed.error.flatten(),
    });
  }

  const existing = await prisma.research.findUnique({
    where: { id: parsed.data.id },
    select: {
      id: true,
      authorId: true,
      type: true,
      status: true,
      sourceAiJob: { select: { id: true } },
    },
  });

  if (!existing) {
    return toApiErrorResponse({
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: '草稿不存在',
      requestId,
    });
  }
  if (existing.authorId !== u.id) {
    if (u.role === 'admin') {
      return toApiErrorResponse({
        code: ERROR_CODES.PERMISSION_DENIED,
        message: 'admin 不能删除他人的草稿',
        requestId,
      });
    }
    return toApiErrorResponse({
      // Do not reveal that another user's private draft exists.
      code: ERROR_CODES.DRAFT_NOT_FOUND,
      message: '草稿不存在',
      requestId,
    });
  }
  if (existing.status !== RESEARCH_STATUS.DRAFT) {
    return toApiErrorResponse({
      code: ERROR_CODES.DRAFT_ALREADY_PUBLISHED,
      message: '只有草稿可以永久删除',
      requestId,
    });
  }

  await prisma.$transaction(async (tx) => {
    if (existing.sourceAiJob?.id) {
      await tx.aiResearchJob.delete({
        where: { id: existing.sourceAiJob.id },
      });
    }
    if (existing.type === 'knowledge') {
      await queuePersonalKnowledgeIndex(tx, {
        ownerId: existing.authorId,
        researchId: existing.id,
        operation: 'delete',
      });
    }
    await tx.research.delete({ where: { id: existing.id } });
  });

  log.info('research.delete', 'draft permanently deleted', {
    requestId,
    userId: u.id,
    researchId: existing.id,
    linkedAiJobId: existing.sourceAiJob?.id ?? null,
  });

  return NextResponse.json({ ok: true, id: existing.id });
});

// ──────────────────────────────────────────────────────────────────────
// Helpers
// ──────────────────────────────────────────────────────────────────────

function shapeResearchDetail(r: {
  id: string;
  type: string;
  status: string;
  title: string;
  body: string;
  background: string | null;
  conclusion: string | null;
  risks: string | null;
  judgement?: string | null;
  judgementConfidence?: string | null;
  judgementScope?: string | null;
  judgementReviewAt?: Date | null;
  tags: string[];
  authorId: string;
  creationMethod: string;
  aiAssisted: boolean;
  originContentSha256: string | null;
  supersedesResearchId: string | null;
  reviewStatus: string | null;
  reviewAttempts: number;
  reviewSummary: unknown;
  reviewClaims: unknown;
  reviewStartedAt?: Date | null;
  reviewRunToken?: string | null;
  reviewedAt: Date | null;
  reviewDetails: unknown;
  publishedReviewVersion?: string | null;
  publishedReviewDisclosure?: unknown;
  publishedIntentCoverage?: unknown;
  publishedReviewAcknowledgedAt?: Date | null;
  sourceAiJob?: {
    id: string;
    reportType?: string | null;
    brief: unknown;
    sourcePolicy: string;
    aiResearchSources: Array<{
      canonicalKey: string;
      title: string | null;
      snippet: string | null;
    }>;
  } | null;
  reviewRuns?: Array<{
    checkpoints?: Array<{ claimToken: string; phase: string; payload: unknown }>;
    id: string;
    revisionHash: string;
    sourceSnapshotHash: string;
    policyVersion: string;
    executionStatus: string;
    outcome: string | null;
    attempt: number;
    startedAt: Date | null;
    leaseExpiresAt?: Date | null;
    heartbeatAt?: Date | null;
    completedAt: Date | null;
    summary: unknown;
    claims: unknown;
    details: unknown;
    triggeredBy: string;
    decisions?: Array<{
      id: string;
      claimId: string;
      revisionHash: string;
      action: string;
      reason: string | null;
      metadata: unknown;
      actorId: string;
      createdAt: Date;
    }>;
    createdAt: Date;
  }>;
  publishedAt: Date | null;
  featuredAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
  author: { id: string; name: string; email: string };
}, readerReviewRuns = r.reviewRuns, includeAuditInternals = true) {
  r = { ...r, reviewRuns: r.reviewRuns?.map(materializeReviewCheckpoints) };
  readerReviewRuns = readerReviewRuns?.map(materializeReviewCheckpoints);
  const currentReview = resolveCurrentReviewState(r, readerReviewRuns, r.reviewStatus);
  const currentRevisionHash = currentReview.revisionHash;
  const parsedBrief = ResearchBriefSchema.safeParse(r.sourceAiJob?.brief);
  const researchSufficiency = evaluateResearchSufficiency({
    brief: parsedBrief.success ? parsedBrief.data : null,
    sources: r.sourceAiJob?.aiResearchSources ?? [],
    reportContent: r.body,
    sourcePolicy: r.sourceAiJob?.sourcePolicy
      ?? (parsedBrief.success ? parsedBrief.data.sourcePolicy : null),
  });
  const currentReviewPublicationGate = resolveResearchReviewInventory({
    reviewRuns: readerReviewRuns, revisionHash: currentReview.revisionHash,
    researchSufficiencyStatus: researchSufficiency.status,
  }).gate;
  const readerReview = projectResearchReviewForReader({
    status: r.status, creationMethod: r.creationMethod, currentReview,
    reviewRuns: readerReviewRuns, researchSufficiencyStatus: researchSufficiency.status,
  });
  const publicationDisclosure = r.status === 'draft'
    ? projectResearchReviewForReader({
        status: 'published', creationMethod: r.creationMethod, currentReview,
        reviewRuns: readerReviewRuns, researchSufficiencyStatus: researchSufficiency.status,
      })
    : readerReview;
  const publicationVersion = researchPublicationVersion(
    { ...r, reviewRuns: readerReviewRuns }, researchSufficiency.status,
  );
  return {
    id: r.id,
    type: r.type,
    status: r.status,
    title: r.title,
    body: cleanResearchArtifact({
      reportType: r.sourceAiJob?.reportType ?? null,
      body: r.body,
    }),
    background: r.background,
    conclusion: r.conclusion,
    risks: r.risks,
    judgement: r.judgement ?? null,
    judgementConfidence: r.judgementConfidence ?? null,
    judgementScope: r.judgementScope ?? null,
    judgementReviewAt: r.judgementReviewAt?.toISOString() ?? null,
    tags: r.tags,
    authorId: r.authorId,
    creationMethod: r.creationMethod,
    aiAssisted: r.aiAssisted,
    supersedesResearchId: r.supersedesResearchId,
    reviewStatus: r.reviewStatus,
    reviewAttempts: r.reviewAttempts,
    reviewSummary: r.reviewSummary,
    reviewClaims: r.reviewClaims,
    reviewStartedAt: r.reviewStartedAt?.toISOString() ?? null,
    reviewRunToken: includeAuditInternals ? r.reviewRunToken : null,
    reviewedAt: r.reviewedAt?.toISOString() ?? null,
    reviewDetails: includeAuditInternals ? r.reviewDetails : null,
    // Published AI research must carry the reader-facing consequence of an
    // accepted low/medium-risk exception. This is derived from the exact
    // current run, so it cannot survive an edit as if it still applied.
    ...readerReview,
    publicationVersion,
    publicationHardBlocked: publicationDisclosure.reviewVerification === 'conflicted' || currentReviewPublicationGate?.status === 'blocked',
    aiJobId: r.sourceAiJob?.id ?? null,
    researchReportType: r.sourceAiJob?.reportType ?? null,
    researchObjective: parsedBrief.success ? parsedBrief.data.objective : null,
    intentCoverage: coerceIntentCoverage(r.publishedIntentCoverage) ?? parseIntCoverage(cleanResearchArtifact({ reportType: r.sourceAiJob?.reportType ?? null, body: r.body })),
    intentCoverageSnapshot: Boolean(r.publishedIntentCoverage),
    publishedReviewAcknowledgedAt: r.publishedReviewAcknowledgedAt?.toISOString() ?? null,
    publishedReviewDisclosure: r.publishedReviewDisclosure,
    publicationAcknowledgementOutdated: r.status === 'published'
      && Boolean(r.publishedReviewVersion)
      && r.publishedReviewVersion !== publicationVersion,
    publicationDisclosure: publicationDisclosure.reviewDisclosure,
    publicationDisclosureSummary: publicationDisclosure.reviewDisclosureSummary,
    researchSufficiency,
    // `reviewRuns` is the audit trail. This projection is the single state
    // used by current-version UI decisions, so clients do not need to infer
    // whether a historical run still applies.
    currentReview: {
      revisionHash: currentReview.revisionHash,
      status: currentReview.status,
      outcome: currentReview.outcome,
      isCurrentRevision: currentReview.isCurrentRevision,
      isLegacyFallback: currentReview.isLegacyFallback,
      runId: currentReview.run?.id ?? null,
      executionStatus: currentReview.run?.executionStatus ?? null,
      attempt: currentReview.attempt,
      publicationGate: currentReviewPublicationGate,
      startedAt: currentReview.run?.startedAt
        ? new Date(currentReview.run.startedAt).toISOString()
        : null,
      completedAt: currentReview.run?.completedAt
        ? new Date(currentReview.run.completedAt).toISOString()
        : null,
    },
    reviewRuns: Array.isArray(r.reviewRuns)
      ? r.reviewRuns.map((run) => ({
          id: run.id,
          revisionHash: run.revisionHash,
          isCurrentRevision: run.revisionHash === currentRevisionHash,
          sourceSnapshotHash: run.sourceSnapshotHash,
          policyVersion: run.policyVersion,
          executionStatus: run.executionStatus,
          outcome: run.outcome,
          attempt: run.attempt,
          startedAt: run.startedAt?.toISOString() ?? null,
          leaseExpiresAt: run.leaseExpiresAt?.toISOString() ?? null,
          heartbeatAt: run.heartbeatAt?.toISOString() ?? null,
          completedAt: run.completedAt?.toISOString() ?? null,
          summary: run.summary,
          claims: includeAuditInternals ? run.claims : [],
          details: includeAuditInternals ? run.details : null,
          triggeredBy: run.triggeredBy,
          decisions: includeAuditInternals ? (run.decisions ?? []).map((decision) => ({
            id: decision.id,
            claimId: decision.claimId,
            revisionHash: decision.revisionHash,
            action: decision.action,
            reason: decision.reason,
            metadata: decision.metadata,
            actorId: decision.actorId,
            createdAt: decision.createdAt.toISOString(),
          })) : [],
          createdAt: run.createdAt.toISOString(),
        }))
      : [],
    publishedAt: r.publishedAt?.toISOString() ?? null,
    featuredAt: r.featuredAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    author: { id: r.author.id, name: r.author.name },
  };
}

/** 计算 edit diff（浅层字段比较） */
function computeDiff(
  prev: Record<string, unknown>,
  next: Record<string, unknown>,
): Record<string, { from: unknown; to: unknown }> {
  const diff: Record<string, { from: unknown; to: unknown }> = {};
  for (const key of Object.keys(next)) {
    const from = prev[key];
    const to = next[key];
    if (JSON.stringify(from) !== JSON.stringify(to)) {
      diff[key] = { from, to };
    }
  }
  return diff;
}

interface RevisionAuditData {
  sourceMessageId: string;
  sourceIntent: 'revise';
  sourceQuestion: string;
  reason: string;
  sourceRefs: Prisma.InputJsonValue;
}

interface ResolvedRevisionAudit {
  audit: RevisionAuditData;
  sourceQuestion: string;
  sourceAnswer: string;
}

function appendFollowUpRevision(reportBody: string, question: string, answer: string): string {
  const quotedQuestion = question.split(/\r?\n/u).map((line) => `> ${line}`).join('\n');
  const addition = [
    '## 追问补充',
    '',
    `**追问：**\n${quotedQuestion}`,
    '',
    answer.trim(),
    '',
  ].join('\n');
  const original = reportBody.trimEnd();
  return `${original}${original.endsWith('\n') ? '\n' : '\n\n'}${addition}`;
}

/**
 * Resolve revision provenance on the server. The client sends only the id of
 * the assistant answer it accepted; ownership, job linkage, question and
 * actual captured sources are all read again from the database.
 */
async function resolveRevisionAuditContext({
  sourceMessageId,
  userId,
  aiJobId,
  sources,
  requestId,
}: {
  sourceMessageId: string;
  userId: string;
  aiJobId: string | null;
  sources: Array<{
    sourceRef: Prisma.JsonValue;
    canonicalKey: string;
    title: string | null;
    createdAt: Date;
  }>;
  requestId: string;
}): Promise<ResolvedRevisionAudit | NextResponse> {
  if (!aiJobId) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '只有 AI 调研草稿可以从追问生成修订',
      requestId,
    });
  }

  const sourceMessage = await prisma.aiResearchConversationMessage.findUnique({
    where: { id: sourceMessageId },
    select: {
      id: true,
      role: true,
      intent: true,
      content: true,
      createdAt: true,
      conversation: { select: { id: true, userId: true, jobId: true } },
    },
  });
  if (
    !sourceMessage
    || sourceMessage.role !== 'assistant'
    || sourceMessage.intent !== 'revise'
    || typeof sourceMessage.content !== 'string'
    || !sourceMessage.content.trim()
    || sourceMessage.conversation.userId !== userId
    || sourceMessage.conversation.jobId !== aiJobId
  ) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '追问回答与这份调研不匹配，无法生成修订',
      requestId,
    });
  }

  const conversation = await prisma.aiResearchConversation.findUnique({
    where: { id: sourceMessage.conversation.id },
    select: {
      messages: {
        where: {
          role: 'user',
          createdAt: { lt: sourceMessage.createdAt },
        },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { content: true },
      },
    },
  });
  const sourceQuestion = conversation?.messages[0]?.content?.trim();
  if (!sourceQuestion) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '找不到这次追问的问题，请重新发起追问',
      requestId,
    });
  }

  const boundedQuestion = sourceQuestion.slice(0, 32_000);
  const quotedQuestion = boundedQuestion.slice(0, 180);
  return {
    audit: {
      sourceMessageId,
      sourceIntent: 'revise',
      sourceQuestion: boundedQuestion,
      reason: `根据追问「${quotedQuestion}${boundedQuestion.length > 180 ? '…' : ''}」补充报告`.slice(0, 2_000),
      sourceRefs: sources.map((source) => ({
        sourceRef: source.sourceRef as Prisma.InputJsonValue,
        canonicalKey: source.canonicalKey,
        title: source.title,
        capturedAt: source.createdAt.toISOString(),
      })) as unknown as Prisma.InputJsonValue,
    },
    sourceQuestion: boundedQuestion,
    sourceAnswer: sourceMessage.content,
  };
}
