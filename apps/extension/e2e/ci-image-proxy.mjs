// Native-runner validation of the production Dockerfile. Test fixtures only.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { deflateSync } from 'node:zlib';
import { mkdtemp, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

assert.equal(process.arch, 'x64', 'this CI benchmark requires a native x86 runner');
const database = new URL(process.env.DATABASE_URL);
assert.ok(['localhost', '127.0.0.1'].includes(database.hostname));
assert.ok(/(?:test|e2e)/u.test(database.pathname), 'use an isolated test database');
const root = new URL('../../../', import.meta.url).pathname;
const directory = await mkdtemp(join(process.env.RUNNER_TEMP || tmpdir(), 'reader-image-proxy-'));
const run = (command, args, options = {}) => {
  const result = spawnSync(command, args, { cwd: root, stdio: 'inherit', ...options });
  assert.equal(result.status, 0, `${command} failed`);
};
const table = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let i = 0; i < 8; i++) n = n & 1 ? 0xedb88320 ^ n >>> 1 : n >>> 1;
  return n >>> 0;
});
const chunk = (kind, data) => {
  const type = Buffer.from(kind); const crcInput = Buffer.concat([type, data]); let crc = 0xffffffff;
  for (const byte of crcInput) crc = table[(crc ^ byte) & 255] ^ crc >>> 8;
  const head = Buffer.alloc(4); head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4); tail.writeUInt32BE((crc ^ 0xffffffff) >>> 0);
  return Buffer.concat([head, crcInput, tail]);
};
const width = 1360, height = 1280, stride = width * 3;
const pixels = randomBytes(stride * height), raw = Buffer.alloc((stride + 1) * height);
for (let y = 0; y < height; y++) pixels.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2;
const image = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw))]);
const keyword = Buffer.from('fixture\0\0\0\0\0');
const padding = 5 * 1024 ** 2 - image.length - 12 - 12 - keyword.length;
assert.ok(padding >= 0);
const imagePath = join(directory, 'valid-5m.png');
await writeFile(imagePath, Buffer.concat([image, chunk('iTXt', Buffer.concat([keyword, Buffer.alloc(padding, 120)])), chunk('IEND', Buffer.alloc(0))]));
const requireWeb = createRequire(new URL('../../web/package.json', import.meta.url));
const { PrismaClient } = requireWeb('@prisma/client');
const prisma = new PrismaClient();
try {
  await prisma.user.upsert({ where: { id: '12121212-1212-4212-8212-121212121212' }, update: {}, create: {
    id: '12121212-1212-4212-8212-121212121212', email: 'reader-transport@example.com', name: 'Reader transport fixture', role: 'member',
  } });
} finally { await prisma.$disconnect(); }
const name = `reader-image-ci-${process.pid}`;
const token = 'perf-p12-fixture-service-token';
const fixtureEnv = { ...process.env, READER_TRANSPORT_FIXTURE: '1', LLM_RUNTIME_ENV: 'test', INTERNAL_SERVICE_TOKEN: token,
  JOB_RUNNER_BACKEND: 'memory', AI_ENGINE_ADAPTER: 'fake', PORT: '14452' };
for (const key of ['AI_JOB_WORKER_ENABLED', 'SHARE_WORKER_ENABLED', 'FACT_REVIEW_WORKER_ENABLED', 'IMPORT_WORKER_ENABLED',
  'EVIDENCE_RECONCILIATION_ENABLED', 'RADAR_SYNC_CRON_ENABLED', 'RADAR_ENRICHMENT_RECOVERY_ENABLED', 'LLM_RECOVERY_ENABLED',
  'RADAR_RENDER_REVIEW_ENABLED', 'RADAR_REVIEW_RECONCILIATION_ENABLED', 'SUBMISSION_WORKER_ENABLED', 'TOPIC_PROPOSAL_ENABLED',
  'TOPIC_SYNTHESIS_ENABLED', 'TOPIC_ISSUE_ENABLED']) fixtureEnv[key] = '0';
const ai = spawn('uv', ['run', 'python', 'tools/benchmark_reader_transport.py'], {
  cwd: join(root, 'packages/ai-engine'), env: fixtureEnv, stdio: 'inherit',
});
const waitFor = async url => {
  for (let i = 0; i < 60; i++) {
    if (await fetch(url).then(response => response.ok).catch(() => false)) return;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  throw new Error(`fixture did not become ready: ${url}`);
};
let created = false;
try {
  await waitFor('http://127.0.0.1:14452/healthz');
  run('docker', ['build', '-f', 'infra/web.Dockerfile', '-t', 'reader-image-ci:fixture', '.']);
  const env = { DATABASE_URL: process.env.DATABASE_URL.replace('@localhost:', '@127.0.0.1:'),
    NEXTAUTH_SECRET: 'perf-p12-local-test-secret-do-not-use-in-prod', NEXTAUTH_URL: 'http://127.0.0.1:34135',
    INTERNAL_SERVICE_TOKEN: token, AI_ENGINE_URL: 'http://127.0.0.1:14452', GOOGLE_CLIENT_ID: 'ci-fake',
    GOOGLE_CLIENT_SECRET: 'ci-fake', ALLOWED_EMAIL_DOMAINS: 'example.com',
    NODE_OPTIONS: '--max-old-space-size=256 --inspect=0.0.0.0:9229' };
  run('docker', ['create', '--name', name, '--network', 'host', '--cpus', '2', '--memory', '384m',
    ...Object.entries(env).flatMap(([key, value]) => ['-e', `${key}=${value}`]), 'reader-image-ci:fixture']);
  created = true; run('docker', ['start', name]);
  await waitFor('http://127.0.0.1:3000/api/healthz');
  const reportPath = join(directory, 'memory.json');
  run(process.execPath, ['apps/extension/e2e/image-proxy-memory.mjs'], { env: { ...process.env,
    READER_PROXY_ORIGIN: 'http://127.0.0.1:3000', READER_PROXY_INSPECTOR: 'http://127.0.0.1:9229',
    READER_PROXY_IMAGE: imagePath, READER_PROXY_REPORT: reportPath } });
  const state = JSON.parse(spawnSync('docker', ['inspect', name], { encoding: 'utf8' }).stdout)[0];
  assert.equal(state.State.OOMKilled, false); assert.equal(state.State.Running, true);
  assert.equal(state.HostConfig.Memory, 384 * 1024 ** 2); assert.equal(state.HostConfig.NanoCpus, 2_000_000_000);
  const report = JSON.parse(await readFile(reportPath, 'utf8'));
  console.log(JSON.stringify({ directory, productionArchitecture: 'native amd64 CI runner', memoryLimitMiB: 384,
    heapLimitMiB: 256, oomKilled: false, rows: report.reports.map(({ path, concurrency, succeeded, heapDeltaBytes, peak }) => ({ path, concurrency, succeeded, heapDeltaBytes, peakRss: peak.rss })) }));
} finally {
  if (created) { spawnSync('docker', ['logs', name], { stdio: 'inherit' }); spawnSync('docker', ['stop', name], { stdio: 'inherit' }); }
  ai.kill('SIGTERM');
}
