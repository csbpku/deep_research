import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';
import { z } from 'zod';

import { ERROR_CODES } from '@deep-research/shared/errors';
import { apiHandler } from '@/lib/api-handler';
import { prisma } from '@/lib/db';
import { toApiErrorResponse } from '@/lib/errors';
import { withRequestId } from '@/lib/log';
import { requireReadingUser } from '@/lib/reading-auth';

export const dynamic = 'force-dynamic';

const KnowledgeQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  tag: z.string().trim().max(40).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(30),
});

function extractReadingFields(body: string, conclusion: string | null, description: string | null) {
  let section: 'pre' | 'note' | 'ai' = 'pre';
  let hasReadingSection = false;
  let hasNonQuotePreContent = false;
  const quoteLines: string[] = [];
  const noteLines: string[] = [];
  const aiLines: string[] = [];

  for (const line of body.split(/\r?\n/u)) {
    const trimmed = line.trim();
    const heading = /^## (我的笔记|AI 解读)\s*$/u.exec(trimmed);
    if (heading) {
      hasReadingSection = true;
      section = heading[1] === '我的笔记' ? 'note' : 'ai';
      continue;
    }
    if (section === 'pre') {
      if (line.startsWith('> ') || line === '>') {
        quoteLines.push(line.replace(/^>\s?/u, ''));
      } else if (trimmed.length > 0) {
        hasNonQuotePreContent = true;
      }
      continue;
    }
    if (section === 'note') {
      noteLines.push(line);
      continue;
    }
    aiLines.push(line);
  }

  const isPureReadingQuote = !hasReadingSection && !hasNonQuotePreContent && quoteLines.length > 0;
  if ((hasReadingSection && !hasNonQuotePreContent) || isPureReadingQuote) {
    return {
      quote: quoteLines.join('\n').trim() || description || '',
      note: noteLines.join('\n').trim(),
      aiAnswer: aiLines.join('\n').trim() || null,
    };
  }

  return {
    quote: description || '',
    note: (conclusion || body || '').trim(),
    aiAnswer: null,
  };
}

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;

  const params = new URL(req.url).searchParams;
  const parsed = KnowledgeQuerySchema.safeParse({
    q: params.get('q')?.trim() || undefined,
    tag: params.get('tag')?.trim() || undefined,
    limit: params.get('limit') ?? undefined,
  });
  if (!parsed.success) {
    return toApiErrorResponse({
      code: ERROR_CODES.VALIDATION_FAILED,
      message: '查询参数无效',
      requestId,
      details: parsed.error.flatten(),
    });
  }

  const { q, tag, limit } = parsed.data;
  const rows = await prisma.research.findMany({
    where: {
      authorId: user.id,
      type: 'knowledge',
      status: { in: ['draft', 'published'] },
      ...(tag ? { tags: { has: tag } } : {}),
      ...(q
        ? {
            OR: [
              { title: { contains: q, mode: 'insensitive' } },
              { conclusion: { contains: q, mode: 'insensitive' } },
              { body: { contains: q, mode: 'insensitive' } },
            ],
          }
        : {}),
    },
    orderBy: { updatedAt: 'desc' },
    take: limit,
    select: {
      id: true,
      title: true,
      body: true,
      conclusion: true,
      tags: true,
      status: true,
      createdAt: true,
      updatedAt: true,
      researchSources: {
        orderBy: { createdAt: 'asc' },
        take: 1,
        select: { canonicalKey: true, description: true, sourceRef: true },
      },
    },
  });

  const items = rows.map((row) => {
    const source = row.researchSources[0];
    const ref =
      source?.sourceRef && typeof source.sourceRef === 'object' && !Array.isArray(source.sourceRef)
        ? (source.sourceRef as Record<string, unknown>)
        : null;
    const anchor =
      ref && 'anchor' in ref && ref.anchor && typeof ref.anchor === 'object' && !Array.isArray(ref.anchor)
        ? ref.anchor
        : null;
    const url = source?.canonicalKey ?? (typeof ref?.value === 'string' ? ref.value : null);
    const { quote, note, aiAnswer } = extractReadingFields(
      row.body,
      row.conclusion,
      source?.description ?? null,
    );

    return {
      id: row.id,
      title: row.title,
      url,
      quote,
      note,
      aiAnswer,
      tags: row.tags,
      status: row.status,
      anchor,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    };
  });

  return NextResponse.json(
    { ok: true, items, requestId },
    { headers: { 'cache-control': 'private, no-store' } },
  );
});
