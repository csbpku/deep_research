import { createHash } from 'node:crypto';

const PUBLIC_JSON_CACHE = 'public, s-maxage=15, stale-while-revalidate=60';
const PRIVATE_JSON_CACHE = 'private, max-age=10';

/**
 * Add a content-derived ETag while keeping user-scoped data out of shared
 * caches. Callers must set `authenticated` from the verified server session.
 */
export function cacheableJson(
  request: Request,
  value: unknown,
  options: { authenticated: boolean; varyCookie?: boolean; status?: number },
): Response {
  return cacheableBody(request, JSON.stringify(value), {
    contentType: 'application/json; charset=utf-8',
    cacheControl: options.authenticated ? PRIVATE_JSON_CACHE : PUBLIC_JSON_CACHE,
    varyCookie: options.authenticated || Boolean(options.varyCookie),
    status: options.status,
  });
}

export function cacheableBody(
  request: Request,
  body: BodyInit | null,
  options: {
    contentType: string;
    cacheControl: string;
    varyCookie?: boolean;
    status?: number;
  },
): Response {
  const bytes = typeof body === 'string'
    ? new TextEncoder().encode(body)
    : null;
  const digest = bytes
    ? createHash('sha256').update(bytes).digest('base64url')
    : createHash('sha256').update(String(body)).digest('base64url');
  const etag = `"${digest}"`;
  const headers = new Headers({
    'Cache-Control': options.cacheControl,
    ETag: etag,
    'Content-Type': options.contentType,
  });
  if (options.varyCookie) headers.set('Vary', 'Cookie');
  if (isFresh(request, etag)) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(body, { status: options.status ?? 200, headers });
}

export function isFresh(request: Request, etag: string): boolean {
  const candidates = request.headers.get('if-none-match')?.split(',') ?? [];
  return candidates.some((candidate) => {
    const value = candidate.trim();
    return value === '*' || value === etag || value === `W/${etag}`;
  });
}
