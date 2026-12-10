import { describe, expect, it } from 'vitest';

import { cacheableJson } from './cache-policy';

describe('cacheableJson', () => {
  it('allows a shared edge cache for anonymous public data', async () => {
    const response = cacheableJson(
      new Request('https://example.test/api/radar'),
      { items: [] },
      { authenticated: false },
    );
    expect(response.headers.get('cache-control')).toBe('public, s-maxage=15, stale-while-revalidate=60');
    expect(response.headers.get('etag')).toMatch(/^"[A-Za-z0-9_-]+"$/u);
    expect(response.headers.has('vary')).toBe(false);
  });

  it('keeps authenticated responses private and cookie-varying', async () => {
    const response = cacheableJson(
      new Request('https://example.test/api/radar'),
      { items: [{ mine: ['read'] }] },
      { authenticated: true },
    );
    expect(response.headers.get('cache-control')).toBe('private, max-age=10');
    expect(response.headers.get('vary')).toBe('Cookie');
  });

  it('returns a bodyless 304 for a matching valid ETag', async () => {
    const first = cacheableJson(
      new Request('https://example.test/api/topics'),
      { items: [1] },
      { authenticated: false },
    );
    const etag = first.headers.get('etag');
    const second = cacheableJson(
      new Request('https://example.test/api/topics', {
        headers: { 'if-none-match': etag! },
      }),
      { items: [1] },
      { authenticated: false },
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
  });

  it('uses weak and wildcard If-None-Match validators without stale bodies', async () => {
    const first = cacheableJson(
      new Request('https://example.test/api/radar'),
      { items: ['public'] },
      { authenticated: false },
    );
    const etag = first.headers.get('etag')!;
    const weak = cacheableJson(
      new Request('https://example.test/api/radar', { headers: { 'if-none-match': `W/${etag}` } }),
      { items: ['public'] },
      { authenticated: false },
    );
    const star = cacheableJson(
      new Request('https://example.test/api/radar', { headers: { 'if-none-match': '*' } }),
      { items: ['public'] },
      { authenticated: false },
    );
    expect(weak.status).toBe(304);
    expect(star.status).toBe(304);
  });
});
