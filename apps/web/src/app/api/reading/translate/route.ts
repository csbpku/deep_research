import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { ReadingTranslateInputSchema } from '@deep-research/shared/schemas';
import { apiHandler, parseBody } from '../../../../lib/api-handler';
import { proxyReadingStream } from '../../../../lib/reading-stream-proxy';
import { requireReadingUser } from '../../../../lib/reading-auth';
import { withRequestId } from '../../../../lib/log';
import { fetchAiEngine } from '../../../../lib/ai-bff/fetch-ai-engine';
import { getWebEnv } from '../../../../lib/env';

export const dynamic = 'force-dynamic';
export const POST = apiHandler<[NextRequest]>(async (req) => {
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  const input = await parseBody(req, ReadingTranslateInputSchema);
  if (input instanceof NextResponse) return input;
  return proxyReadingStream(req, '/api/ai/reading/translate', user.id, withRequestId(req.headers), {
    body: JSON.stringify(input), maxBytes: 2 * 1024 * 1024, timeoutMs: 125_000,
  });
});

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  const requestId = withRequestId(req.headers);
  const upstream = await fetchAiEngine<{ cacheIdentity: string; visionCacheIdentity: string }>({
    url: `${getWebEnv().AI_ENGINE_URL.replace(/\/$/u, '')}/api/ai/reading/translation-profile`,
    requestId, signal: req.signal, retry: false, context: 'reading.translation-profile',
  });
  return upstream.ok
    ? NextResponse.json(upstream.body, { headers: { 'cache-control': 'no-store' } })
    : NextResponse.json({ code: upstream.code, message: upstream.message, requestId }, { status: 503 });
});
