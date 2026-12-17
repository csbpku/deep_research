import { Prisma } from '@prisma/client';
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ERROR_CODES } from '@deep-research/shared/errors';
import { apiHandler, parseBody } from '@/lib/api-handler';
import { prisma } from '@/lib/db';
import { toApiErrorResponse } from '@/lib/errors';
import { withRequestId } from '@/lib/log';
import { detectUrlKind, isLikelySafeUrl } from '@/lib/radar/submissions/detect';
import { enqueueRadarSubmission } from '@/lib/radar/submissions/worker-bridge';
import { requireReadingUser } from '@/lib/reading-auth';

export const dynamic = 'force-dynamic';

const SubmitRadarInputSchema = z.object({
  url: z.string().trim().min(1).max(2048),
});

export const POST = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;

  const input = await parseBody(req, SubmitRadarInputSchema);
  if (input instanceof NextResponse) return input;

  const safety = isLikelySafeUrl(input.url);
  if (!safety.ok) {
    return toApiErrorResponse({
      code: ERROR_CODES.URL_FETCH_BLOCKED,
      message: safety.reason,
      requestId,
    });
  }

  const detected = detectUrlKind(input.url);
  if (!detected) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '仅支持 http(s) URL',
      requestId,
    });
  }

  const existing = await prisma.radarSubmission.findFirst({
    where: {
      submitterId: user.id,
      canonicalUrl: detected.canonicalUrl,
      status: { notIn: ['completed', 'duplicate', 'failed'] },
    },
    select: { id: true, status: true },
  });
  if (existing) {
    return NextResponse.json(
      {
        code: 'RADAR_SUBMISSION_DUPLICATE_ACTIVE',
        message: '该 URL 已在处理中',
        submissionId: existing.id,
        status: existing.status,
        requestId,
      },
      { status: 409 },
    );
  }

  let created;
  try {
    created = await prisma.radarSubmission.create({
      data: {
        submitterId: user.id,
        kind: detected.kind,
        rawInput: input.url,
        canonicalUrl: detected.canonicalUrl,
        detectedKind: detected.kind,
        status: 'type_detected',
      },
      select: {
        id: true,
        status: true,
        detectedKind: true,
        rawInput: true,
        canonicalUrl: true,
        summaryId: true,
        errorCode: true,
        errorMessage: true,
        createdAt: true,
        completedAt: true,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      const winner = await prisma.radarSubmission.findFirst({
        where: {
          submitterId: user.id,
          canonicalUrl: detected.canonicalUrl,
          status: { notIn: ['completed', 'duplicate', 'failed'] },
        },
        select: { id: true, status: true },
      });
      return NextResponse.json(
        {
          code: 'RADAR_SUBMISSION_DUPLICATE_ACTIVE',
          message: '该 URL 已在处理中',
          ...(winner ? { submissionId: winner.id, status: winner.status } : {}),
          requestId,
        },
        { status: 409 },
      );
    }
    throw error;
  }

  void enqueueRadarSubmission(created.id).catch((err) => {
    console.error('[reading.submit-radar] enqueue failed', { id: created.id, err });
  });

  return NextResponse.json(
    {
      ok: true,
      submission: {
        ...created,
        createdAt: created.createdAt.toISOString(),
        completedAt: created.completedAt?.toISOString() ?? null,
      },
      requestId,
    },
    { status: 202 },
  );
});
