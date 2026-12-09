import type { NextRequest } from 'next/server';
import { apiHandler } from '../../../../lib/api-handler';
import { requireReadingUser } from '../../../../lib/reading-auth';
import { withRequestId } from '../../../../lib/log';
import { proxyReadingStream } from '../../../../lib/reading-stream-proxy';

export const dynamic = 'force-dynamic';
export const POST = apiHandler<[NextRequest]>(async (req) => {
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;
  return proxyReadingStream(req, '/api/ai/reading/translate-image/proxy', user.id, withRequestId(req.headers));
});
