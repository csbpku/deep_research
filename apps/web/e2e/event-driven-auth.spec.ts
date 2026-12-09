import { test, expect } from '@playwright/test';
import { PrismaClient } from '@prisma/client';
import { createHmac, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { writeFile } from 'node:fs/promises';
import { hashPassword } from '../src/lib/auth/password';

// Mutate only this test's random identity on an explicitly isolated database.
const url = new URL(process.env.DATABASE_URL ?? 'postgresql://invalid/invalid');
const isolated = ['localhost', '127.0.0.1'].includes(url.hostname) && /(?:_test|_e2e|^\/perf_)/.test(url.pathname);
test('committed disable, role change and Reader revocation take effect on the next request', async ({ request }, info) => {
  test.skip(!isolated, 'Requires explicit loopback fixture database');
  const db = new PrismaClient();
  const email = `perf-${randomUUID()}@e2e.local`;
  const password = process.env.PERF_AUTH_PASSWORD;
  if (password) await db.user.create({ data: { email, name: 'Performance fixture', passwordHash: await hashPassword(password) } });
  const login = async () => {
  const { csrfToken } = await (await request.get('/api/auth/csrf')).json();
  await request.post(`/api/auth/callback/${password ? 'password' : 'e2e-credentials'}`, { form: {
    csrfToken, email, ...(password ? { password } : {}), role: 'member', e2eToken: process.env.E2E_CREDENTIALS_TOKEN!, callbackUrl: '/',
  }, maxRedirects: 0 });
  };
  await login();
  const session = await (await request.get('/api/auth/session')).json();
  expect(session.user?.email).toBe(email);
  const userId = session.user.id as string;
  const jti = randomUUID();
  const payload = Buffer.from(JSON.stringify({ sub: userId, jti, exp: Math.floor(Date.now()/1000)+3600 })).toString('base64url');
  const signature = createHmac('sha256', process.env.NEXTAUTH_SECRET!).update(payload).digest('base64url');
  const headers = { authorization: `Bearer dr_reader.${payload}.${signature}` };
  const latencies: number[] = [];
  try {
    expect((await request.get('/api/reading/session', { headers })).status()).toBe(200); // compile/warm outside timing
    for (let i=0; i<10; i++) {
      await db.user.update({ where: { id: userId }, data: { disabledAt: new Date() } });
      const start = performance.now();
      expect((await request.get('/api/reading/session', { headers })).status()).toBe(401);
      latencies.push(performance.now()-start);
      expect((await (await request.get('/api/auth/session')).json())?.user).toBeUndefined();
      await db.user.update({ where: { id: userId }, data: { disabledAt: null } });
      expect((await request.get('/api/reading/session', { headers })).status()).toBe(200);
    }
    await login(); // disabling the account intentionally clears the old JWT cookie
    await db.user.update({ where: { id: userId }, data: { role: 'admin' } });
    expect((await request.get('/api/admin/ping')).status()).toBe(200);
    await db.user.update({ where: { id: userId }, data: { role: 'member' } });
    const demotedAt = performance.now();
    expect((await request.get('/api/admin/ping')).status()).toBe(403);
    const demotionMs = performance.now()-demotedAt;
    await db.productEvent.create({ data: { userId, eventName: 'reading_authorization_revoked',
      entityType: 'reading_grant', entityId: jti, dedupeKey: `reading-revoke:${jti}` } });
    const revokedAt = performance.now();
    expect((await request.get('/api/reading/session', { headers })).status()).toBe(401);
    const revocationMs = performance.now()-revokedAt;
    const p99 = [...latencies].sort((a,b) => a-b).at(-1)!;
    const evidence=info.outputPath('auth-freshness.json');
    await writeFile(evidence,JSON.stringify({ disableMs: latencies, disableP99Ms: p99, demotionMs, revocationMs, staleSuccessfulReads:0 },null,2));
    await info.attach('auth-freshness.json', { path:evidence, contentType:'application/json' });
    // Request latency includes the local HTTP trip; freshness has no cache window.
    const deadline = Number(process.env.PERF_AUTH_MAX_REQUEST_MS ?? 0);
    if (deadline > 0) {
      expect(p99).toBeLessThan(deadline);
      expect(revocationMs).toBeLessThan(deadline);
      expect(demotionMs).toBeLessThan(deadline);
    }
  } finally {
    await db.user.update({ where: { id: userId }, data: { disabledAt: null, role: 'member' } });
    await db.$disconnect();
  }
});
