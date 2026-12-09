import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
assert.ok(process.argv[2], 'supply an E2E script');
const server = spawn(process.execPath, [new URL('./fake-openai.mjs', import.meta.url).pathname], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
try {
  const port = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fake provider did not become ready')), 10_000);
    server.once('exit', () => { clearTimeout(timer); reject(new Error('fake provider exited early')); });
    server.stdout.on('data', bytes => { const match = String(bytes).match(/listening on (\d+)/); if (match) { clearTimeout(timer); resolve(Number(match[1])); } });
  });
  const child = spawn(process.execPath, process.argv.slice(2), { env: { ...process.env, READER_FAKE_PROVIDER_URL: `http://127.0.0.1:${port}/v1` }, stdio: 'inherit' });
  const [code] = await once(child, 'exit'); process.exitCode = code ?? 1;
} finally { server.kill('SIGTERM'); if (server.exitCode === null) await once(server, 'exit'); }
