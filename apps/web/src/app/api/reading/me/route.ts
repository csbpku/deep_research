import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { apiHandler } from '@/lib/api-handler';
import { withRequestId } from '@/lib/log';
import { requireReadingUser } from '@/lib/reading/auth';

export const dynamic = 'force-dynamic';

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const requestId = withRequestId(req.headers);
  const user = await requireReadingUser(req);
  if (user instanceof Response) return user;

  return NextResponse.json(
    {
      ok: true,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        avatarUrl: user.image ?? null,
      },
      capabilities: {
        radarSubmit: true,
        knowledgeSync: true,
        aiResearch: true,
      },
      requestId,
    },
    { headers: { 'cache-control': 'private, no-store' } },
  );
});
