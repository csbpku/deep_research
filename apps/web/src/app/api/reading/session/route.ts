import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

import { ERROR_CODES } from '@deep-research/shared/errors';
import { ReadingSessionStateSchema, ReadingSessionSyncInputSchema, ReadingSessionProgressInputSchema } from '@deep-research/shared/schemas';
import { apiHandler, parseBody } from '../../../../lib/api-handler';
import { prisma } from '../../../../lib/db';
import { toApiErrorResponse } from '../../../../lib/errors';
import { knowledgePageUrl } from '../../../../lib/knowledge-provenance';
import { withRequestId } from '../../../../lib/log';
import { requireReadingUser } from '../../../../lib/reading/auth';

export const dynamic = 'force-dynamic';

function documentKey(url: string, version?: string | null): string {
  return createHash('sha256')
    .update(JSON.stringify({ url, version: version || null }), 'utf8')
    .digest('hex');
}

function shapeSession(row: {
  clientId: string;
  documentUrl: string;
  title: string;
  documentVersion: string | null;
  state: unknown;
  updatedAt: Date;
}) {
  const parsedState = ReadingSessionStateSchema.safeParse(row.state);
  const state = parsedState.success ? parsedState.data : ReadingSessionStateSchema.parse({});
  return {
    clientId: row.clientId,
    deviceLabel: typeof state.deviceLabel === 'string' && state.deviceLabel ? state.deviceLabel : '其他设备',
    document: { url: row.documentUrl, title: row.title, version: row.documentVersion },
    state,
    updatedAt: row.updatedAt.toISOString(),
  };
}

export const POST = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  const input = await parseBody(req, ReadingSessionSyncInputSchema);
  if (input instanceof NextResponse) return input;

  const key = documentKey(input.document.url, input.document.version);
  const row = await prisma.readingSession.upsert({
    where: {
      userId_clientId_documentKey: {
        userId: user.id,
        clientId: input.clientId,
        documentKey: key,
      },
    },
    create: {
      userId: user.id,
      clientId: input.clientId,
      documentKey: key,
      documentUrl: input.document.url,
      title: input.document.title,
      documentVersion: input.document.version || null,
      state: input.state,
      lastSyncKey: input.idempotencyKey,
    },
    update: {
      title: input.document.title,
      documentUrl: input.document.url,
      documentVersion: input.document.version || null,
      state: input.state,
      lastSyncKey: input.idempotencyKey,
    },
    select: {
      clientId: true,
      documentUrl: true,
      title: true,
      documentVersion: true,
      state: true,
      updatedAt: true,
    },
  });
  return NextResponse.json({ ok: true, session: shapeSession(row), requestId });
});

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  const searchParams = new URL(req.url).searchParams;
  const allDevices = searchParams.get('allDevices') === '1';
  const clientId = allDevices ? undefined : searchParams.get('clientId') || undefined;
  const rawUrl = searchParams.get('url');
  const canonicalUrl = rawUrl !== null ? knowledgePageUrl(rawUrl) : null;
  if (rawUrl !== null && (rawUrl.length > 2048 || !canonicalUrl)) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '网页地址无效',
      requestId,
    });
  }
  const rows = await prisma.readingSession.findMany({
    where: { userId: user.id, ...(clientId ? { clientId } : {}) },
    orderBy: { updatedAt: 'desc' },
    take: 50,
    select: {
      clientId: true,
      documentUrl: true,
      title: true,
      documentVersion: true,
      state: true,
      updatedAt: true,
    },
  });
  const filteredRows = canonicalUrl
    ? rows.filter((row) => knowledgePageUrl(row.documentUrl) === canonicalUrl)
    : rows;
  return NextResponse.json({ ok: true, sessions: filteredRows.map(shapeSession), requestId });
});

/** Scroll does not resend or replace the conversation JSON. */
export const PATCH = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  const input = await parseBody(req, ReadingSessionProgressInputSchema);
  if (input instanceof NextResponse) return input;
  const key = documentKey(input.document.url, input.document.version);
  const updated = await prisma.$executeRaw`
    UPDATE reading_sessions SET state = state || ${JSON.stringify(input.progress)}::jsonb,
      "updatedAt" = NOW()
    WHERE "userId" = ${user.id}::uuid AND "clientId" = ${input.clientId}::uuid AND "documentKey" = ${key}`;
  return NextResponse.json({ ok: true, updated, requestId });
});
