// Admin 将被过滤候选提升为普通雷达候选。

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { apiHandler } from '@/lib/api-handler';
import { requireAdmin } from '@/lib/auth/session';
import { prisma } from '@/lib/db';
import { toApiErrorResponse } from '@/lib/errors';
import { log, withRequestId } from '@/lib/log';
import {
  ADMIN_RADAR_ACTIONS,
  ADMIN_TARGET_TYPE,
  newAdminActionRequestId,
  writeAdminAction,
} from '@/lib/radar/admin-actions';
import { ERROR_CODES } from '@deep-research/shared/errors';

export const POST = apiHandler<[NextRequest, { params: Promise<{ id: string }> }]>(
  async (req, ctx) => {
    const requestId = withRequestId(req.headers);
    const admin = await requireAdmin(req);
    if (admin instanceof NextResponse) return admin;
    const id = (await ctx.params).id;

    const actionRequestId = newAdminActionRequestId();
    try {
      const result = await prisma.$transaction(async (tx) => {
        const diagnostic = await tx.radarSyncDiagnostic.findUnique({ where: { id } });
        if (
          !diagnostic || diagnostic.kind !== 'filtered' || diagnostic.status !== 'pending'
          || diagnostic.reasonCode === 'SOURCE_FEED_EXCERPT'
          || diagnostic.reasonCode === 'SOURCE_EXCERPT_NOISE_PENDING'
          || diagnostic.reasonCode === 'MODEL_QUOTA_STOPPED'
        ) {
          throw new Error('DIAGNOSTIC_NOT_PROMOTABLE');
        }

        const existing = await tx.summary.findUnique({
          where: { canonicalUrl: diagnostic.canonicalUrl },
          select: { id: true, tags: true },
        });
        let summaryId = existing?.id;
        if (existing) {
          const promotedTags = new Set([...existing.tags, 'admin_promoted', 'external_reading']);
          await tx.summary.update({
            where: { id: existing.id },
            data: {
              status: 'candidate',
              tags: [...promotedTags],
            },
          });
        }
        if (!summaryId) {
          const score = (diagnostic.distilledScore ?? {}) as Record<string, unknown>;
          const total = typeof score.rankingScore === 'number'
            ? score.rankingScore
            : typeof score.effectiveTotal === 'number'
              ? score.effectiveTotal
              : typeof score.total === 'number'
                ? score.total
                : null;
          const origin = diagnostic.contentOrigin === 'rss'
            ? 'rss'
            : diagnostic.contentOrigin === 'web'
              ? 'web'
              : 'api';
          const promotedTags = new Set([...diagnostic.tags, 'admin_promoted', 'external_reading']);
          const promotedBody = diagnostic.tags.includes('external_reading')
            ? diagnostic.body || diagnostic.title
            : diagnostic.title;
          const created = await tx.summary.create({
            data: {
              title: diagnostic.title,
              body: promotedBody,
              url: diagnostic.url,
              canonicalUrl: diagnostic.canonicalUrl,
              source: 'daily',
              contentOrigin: origin,
              summaryDate: diagnostic.publishedAt ?? diagnostic.createdAt,
              publishedAt: diagnostic.publishedAt,
              tags: [...promotedTags],
              status: 'candidate',
              distilledScore: diagnostic.distilledScore ?? undefined,
              distilledTotal: total,
              distilledTier: diagnostic.distilledTier,
              syncRunId: diagnostic.runId,
              interpretation: (promotedBody || '').slice(0, 2000) || null,
              originalMarkdown: null,
              originalKind: diagnostic.originalKind,
              originalFetchedAt: null,
              originalBytes: null,
            },
            select: { id: true },
          });
          summaryId = created.id;
        }

        const updated = await tx.radarSyncDiagnostic.update({
          where: { id: diagnostic.id },
          data: { status: 'promoted', promotedSummaryId: summaryId },
          select: { id: true, status: true, promotedSummaryId: true },
        });
        await writeAdminAction(tx, {
          actorId: admin.id,
          action: ADMIN_RADAR_ACTIONS.PROMOTE_DIAGNOSTIC,
          targetType: ADMIN_TARGET_TYPE.RADAR_DIAGNOSTIC,
          targetId: diagnostic.id,
          requestId: actionRequestId,
          metadata: { summaryId, runId: diagnostic.runId, reasonCode: diagnostic.reasonCode },
        });
        return updated;
      });

      log.info('admin.radar.promote_diagnostic', 'filtered radar candidate promoted', {
        requestId,
        diagnosticId: id,
        summaryId: result.promotedSummaryId,
      });
      return NextResponse.json({ ok: true, diagnostic: result, enrichmentQueued: false, actionRequestId, requestId });
    } catch (error) {
      if (error instanceof Error && error.message === 'DIAGNOSTIC_NOT_PROMOTABLE') {
        return toApiErrorResponse({
          code: ERROR_CODES.VALIDATION_FAILED,
          message: '该过滤记录不存在、已处理或不可提升',
          requestId,
        });
      }
      throw error;
    }
  },
);
