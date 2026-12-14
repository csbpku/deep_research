import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { apiHandler, parseBody } from '@/lib/api-handler';
import { requireAdmin } from '@/lib/auth/session';
import { getWebEnv } from '@/lib/env';
import { withRequestId } from '@/lib/log';
import { routingRequest, routingResponse } from '@/app/admin/models/contracts';

async function proxy(req: NextRequest, actorId: string, body?: unknown) {
  const env = getWebEnv();
  const requestId = withRequestId(req.headers);
  const headers: Record<string, string> = { 'x-request-id': requestId, 'content-type': 'application/json' };
  if (env.INTERNAL_SERVICE_TOKEN) headers['x-internal-token'] = env.INTERNAL_SERVICE_TOKEN;
  try {
    const response = await fetch(`${env.AI_ENGINE_URL.replace(/\/$/u, '')}/internal/llm-routing`, {
      method: body === undefined ? 'GET' : 'PUT', headers, cache: 'no-store',
      body: body === undefined ? undefined : JSON.stringify({ ...(body as object), actorId }),
      signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    const data: unknown = await response.json();
    if (!response.ok) {
      const detail = data && typeof data === 'object' && 'detail' in data ? (data as { detail: unknown }).detail : null;
      // The internal control-plane errors are fixed messages, never provider responses.
      return NextResponse.json({ message: typeof detail === 'string' ? detail : '模型配置请求失败' }, {
        status: [400, 409, 422, 503].includes(response.status) ? response.status : 502,
        headers: { 'cache-control': 'no-store' },
      });
    }
    return NextResponse.json(routingResponse.parse(data), { headers: { 'cache-control': 'no-store' } });
  } catch {
    return NextResponse.json({ message: '模型配置服务暂不可用，请稍后重试', requestId }, { status: 503 });
  }
}

export const GET = apiHandler<[NextRequest]>(async (req) => {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;
  return proxy(req, admin.id);
});

export const PUT = apiHandler<[NextRequest]>(async (req) => {
  const admin = await requireAdmin(req);
  if (admin instanceof NextResponse) return admin;
  const body = await parseBody(req, routingRequest);
  if (body instanceof NextResponse) return body;
  return proxy(req, admin.id, body);
});
