import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import http from 'node:http';
import https from 'node:https';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
function run(command, args, options = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: 60_000, ...options });
  assert.equal(r.status, 0, `${command} ${args.join(' ')}\n${r.error ?? ''}${r.stderr}${r.stdout}`);
  return r.stdout.trim();
}
const docker = (...args) => run('docker', args);
const request = (url, method = 'GET', headers = {}) => new Promise((resolveRequest, reject) => {
  const client = url.startsWith('https:') ? https : http;
  const req = client.request(url, { method, headers, rejectUnauthorized: false }, res => {
    res.resume();
    res.on('end', () => resolveRequest({ status: res.statusCode, headers: res.headers }));
    res.on('error', reject);
  });
  req.setTimeout(3_000, () => req.destroy(new Error('fixture request timeout')));
  req.on('error', reject);
  req.end();
});

for (const tls of [false, true]) {
  test(`${tls ? 'TLS' : 'HTTP'} static cache strips credentials and caches logged-in GET/HEAD safely`, { timeout: 90_000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'nginx-static-regression-'));
    const name = `nginx-static-${process.pid}-${tls ? 'tls' : 'http'}-${Date.now()}`;
    if (tls) run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', join(dir, 'privkey.pem'), '-out', join(dir, 'fullchain.pem')]);
    let config = readFileSync(join(repo, 'infra', tls ? 'nginx-tls.conf' : 'nginx.conf'), 'utf8')
      .replaceAll('server web:3000;', 'server 127.0.0.1:3000;')
      .replaceAll('server ai-engine:4000;', 'server 127.0.0.1:4000;')
      .replaceAll('/etc/nginx/certs/live/techradar.top/', '/fixtures/');
    // Keep the shipped edge config intact except upstream addresses/cert paths.
    // A local upstream exposes received headers and a unique response identity.
    const stub = `
    map $uri $fixture_set_cookie {
        default "";
        /_next/static/set-cookie.js "unexpected=session; Path=/";
        /api/fixture "normal=session; Path=/";
    }
    server {
        listen 3000;
        add_header Cache-Control "public, max-age=31536000" always;
        add_header Set-Cookie $fixture_set_cookie always;
        add_header X-Fixture-Cookie $http_cookie always;
        add_header X-Fixture-Authorization $http_authorization always;
        add_header X-Fixture-Host $http_host always;
        add_header X-Fixture-Connection $http_connection always;
        add_header X-Fixture-Forwarded-For $http_x_forwarded_for always;
        add_header X-Fixture-Proto $http_x_forwarded_proto always;
        add_header X-Fixture-Id $request_id always;
        return 200 "static fixture";
    }
`;
    const end = config.lastIndexOf('}');
    config = config.slice(0, end) + stub + config.slice(end);
    writeFileSync(join(dir, 'nginx.conf'), config);
    writeFileSync(join(dir, 'stream-proxy.conf'), readFileSync(join(repo, 'infra/nginx-stream.conf')));
    docker('create', '--name', name, '--memory', '64m', '--cpus', '2', '-p', `127.0.0.1::${tls ? 443 : 80}`, 'nginx:1.27-alpine');
    try {
      // docker cp works with remote/VM daemons without host path sharing.
      docker('cp', `${dir}/.`, `${name}:/fixtures`);
      docker('cp', join(dir, 'nginx.conf'), `${name}:/etc/nginx/nginx.conf`);
      docker('cp', join(dir, 'stream-proxy.conf'), `${name}:/etc/nginx/stream-proxy.conf`);
      docker('start', name);
      docker('exec', name, 'nginx', '-t');
      const port = docker('port', name, `${tls ? 443 : 80}/tcp`).split(':').at(-1);
      const base = `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
      for (let attempt = 0; ; attempt++) {
        try { await request(`${base}/api/fixture`); break; }
        catch (error) {
          if (attempt >= 30) throw error;
          await new Promise(resolveWait => setTimeout(resolveWait, 100));
        }
      }
      const credentials = { Cookie: 'next-auth.session-token=logged-in', Authorization: 'Bearer fixture', 'X-Forwarded-For': 'spoofed-client' };
      for (const [method, path] of [['GET', 'cookie-get.js'], ['HEAD', 'cookie-head.js']]) {
        const first = await request(`${base}/_next/static/${path}`, method, credentials);
        const second = await request(`${base}/_next/static/${path}`, method, credentials);
        assert.equal(first.status, 200);
        assert.equal(first.headers['x-cache-status'], 'MISS');
        assert.equal(second.headers['x-cache-status'], 'HIT');
        assert.equal(first.headers['x-fixture-id'], second.headers['x-fixture-id']);
        for (const response of [first, second]) {
          assert.equal(response.headers['set-cookie'], undefined);
          assert.equal(response.headers['x-fixture-cookie'], undefined);
          assert.equal(response.headers['x-fixture-authorization'], undefined);
          assert.equal(response.headers['x-fixture-host'], '127.0.0.1');
          assert.equal(response.headers['x-fixture-connection'], undefined);
          assert.notEqual(response.headers['x-fixture-forwarded-for'], 'spoofed-client');
          assert.ok(response.headers['x-fixture-forwarded-for']);
          assert.equal(response.headers['x-fixture-proto'], tls ? 'https' : 'http');
        }
      }
      const anonymous = await request(`${base}/_next/static/cookie-get.js`);
      assert.equal(anonymous.headers['x-cache-status'], 'HIT');
      assert.equal(anonymous.headers['x-fixture-cookie'], undefined);
      const cookieResponses = await Promise.all([0, 1].map(() => request(`${base}/_next/static/set-cookie.js`, 'GET', credentials)));
      for (const response of cookieResponses) {
        assert.equal(response.headers['x-cache-status'], 'MISS');
        assert.equal(response.headers['set-cookie'], undefined);
      }
      assert.notEqual(cookieResponses[0].headers['x-fixture-id'], cookieResponses[1].headers['x-fixture-id']);
      const posts = await Promise.all([0, 1].map(() => request(`${base}/_next/static/cookie-get.js`, 'POST', credentials)));
      assert.notEqual(posts[0].headers['x-fixture-id'], posts[1].headers['x-fixture-id']);
      for (const response of posts) assert.notEqual(response.headers['x-cache-status'], 'HIT');
      // Authentication and Set-Cookie are preserved outside the static location.
      const api = await request(`${base}/api/fixture`, 'GET', credentials);
      assert.equal(api.headers['x-fixture-cookie'], credentials.Cookie);
      assert.equal(api.headers['x-fixture-authorization'], credentials.Authorization);
      assert.deepEqual(api.headers['set-cookie'], ['normal=session; Path=/']);
      t.diagnostic('GET/HEAD Cookie+Authorization MISS→HIT; upstream credentials stripped; Set-Cookie hidden/uncached; API auth preserved');
    } finally {
      // Preserve containers and fixture artifacts for review; stop only our fixture.
      docker('stop', name);
      t.diagnostic(`Preserved ${name} and ${dir}`);
    }
  });
}

test('base and registry Compose keep the Direct-only four-service budget at 1472 MiB', () => {
  const env = { ...process.env, COMPOSE_PROFILES: '', POSTGRES_PASSWORD: 'compose-fixture', NEXTAUTH_SECRET: 'compose-fixture-secret', INTERNAL_SERVICE_TOKEN: 'compose-fixture-token', WEB_IMAGE: 'fixture-web:test', AI_ENGINE_IMAGE: 'fixture-ai:test' };
  for (const registry of [false, true]) {
    const files = ['-f', 'infra/docker-compose.yml', ...(registry ? ['-f', 'infra/docker-compose.registry.yml'] : [])];
    const config = JSON.parse(run('docker', ['compose', '--env-file', '/dev/null', ...files, 'config', '--format', 'json'], { cwd: repo, env }));
    const expected = { postgres: 512, web: 384, 'ai-engine': 512, nginx: 64 };
    for (const [name, mib] of Object.entries(expected)) assert.equal(Number(config.services[name].deploy.resources.limits.memory), mib * 1024 ** 2);
    assert.equal(Object.keys(expected).reduce((total, name) => total + Number(config.services[name].deploy.resources.limits.memory), 0), 1472 * 1024 ** 2);
    assert.equal(config.services['ai-engine'].environment.AI_ENGINE_ADAPTER, 'direct');
    const defaults = run('docker', ['compose', '--env-file', '/dev/null', ...files, 'config', '--services'], { cwd: repo, env }).split('\n').sort();
    assert.deepEqual(defaults, Object.keys(expected).sort());
    assert.equal(config.services.anythingllm, undefined);
    const optional = JSON.parse(run('docker', ['compose', '--env-file', '/dev/null', ...files, '--profile', 'anythingllm', 'config', '--format', 'json'], { cwd: repo, env }));
    assert.deepEqual(optional.services.anythingllm.profiles, ['anythingllm']);
  }
});
