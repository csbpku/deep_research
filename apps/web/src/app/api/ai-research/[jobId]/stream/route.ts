// Shared PostgreSQL wakeups accelerate durable private snapshots; 60s sweeps recover notification loss.

import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { z } from 'zod';

import { ERROR_CODES } from '@deep-research/shared/errors';
import { apiHandler } from '../../../../../lib/api-handler';
import { requireUser } from '../../../../../lib/auth/session';
import { toApiErrorResponse } from '../../../../../lib/errors';
import { withRequestId } from '../../../../../lib/log';
import { readJobProgress } from '../../../../../lib/ai-bff/job-progress';
import { progressListener } from '../../../../../lib/ai-bff/progress-listener';

const IdParam = z.object({ jobId: z.string().uuid() });
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled', 'partial']);

export const GET = apiHandler<[NextRequest, { params: Promise<{ jobId: string }> }]>(async (req, ctx) => {
  const requestId = withRequestId(req.headers);
  const user = await requireUser(req);
  if (user instanceof NextResponse) return user;

  const parsed = IdParam.safeParse(await ctx.params);
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: 'jobId 必须为 UUID',
      requestId,
    });
  }

  // Keep the same ownership boundary as the regular status endpoint.
  const { prisma } = await import('../../../../../lib/db');
  const job = await prisma.aiResearchJob.findUnique({
    where: { id: parsed.data.jobId },
    select: { requesterId: true },
  });
  if (!job || job.requesterId !== user.id) {
    return toApiErrorResponse({
      code: ERROR_CODES.AI_JOB_NOT_FOUND,
      message: '任务不存在',
      requestId,
    });
  }

  const jobId = parsed.data.jobId;
  const encoder = new TextEncoder();
  const abort = new AbortController();
  req.signal.addEventListener('abort', () => abort.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let dirty = true;
      let wake: (() => void) | undefined;
      const notify = () => { dirty = true; wake?.(); };
      const unsubscribe = progressListener.subscribe(jobId, notify);
      let last = '';
      let lastRead = 0;
      try {
        while (!abort.signal.aborted && !req.signal.aborted) {
          if (dirty || Date.now() - lastRead >= 60_000) {
            dirty = false;
            const snapshot = await readJobProgress(jobId, user.id);
            lastRead = Date.now();
            if (!snapshot) break; // disabled/deleted/ownership changed: fail closed
            const data = JSON.stringify(snapshot);
            if (data !== last) {
              controller.enqueue(encoder.encode(`event: progress\ndata: ${data}\n\n`));
              last = data;
            }
            if (TERMINAL.has(snapshot.finalStatus) &&
                !['queued', 'reviewing'].includes(snapshot.review?.status ?? snapshot.review?.phase ?? '')) break;
          }
          if (dirty) continue;
          await new Promise<void>(resolve => {
            const done = () => { clearTimeout(timer); abort.signal.removeEventListener('abort', done); wake = undefined; resolve(); };
            const timer = setTimeout(done, 20_000);
            wake = done;
            abort.signal.addEventListener('abort', done, { once: true });
            if (abort.signal.aborted) done();
          });
          if (!abort.signal.aborted) controller.enqueue(encoder.encode(': keepalive\n\n'));
        }
      } catch {
        // Closing restores client polling; never expose raw database errors.
      } finally {
        unsubscribe();
        if (!abort.signal.aborted) controller.close();
      }
    },
    cancel() { abort.abort(); },
  });

  return new Response(stream, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no',
      'x-request-id': requestId,
    },
  });
});
