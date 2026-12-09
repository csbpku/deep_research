// Runs only against a dedicated loopback Web container with a 256 MiB heap.
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const origin = process.env.READER_PROXY_ORIGIN || 'http://127.0.0.1:34135';
const inspector = process.env.READER_PROXY_INSPECTOR || 'http://127.0.0.1:19229';
for (const value of [origin, inspector]) assert.equal(new URL(value).hostname, '127.0.0.1', 'fixture must be loopback only');
const imagePath = process.env.READER_PROXY_IMAGE;
assert.ok(imagePath, 'READER_PROXY_IMAGE must name a valid PNG fixture');
const image = await readFile(imagePath);
assert.equal(image.byteLength, 5 * 1024 * 1024);
const payload = Buffer.from(JSON.stringify({ sub: '12121212-1212-4212-8212-121212121212', jti: 'p12-image-fixture', exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url');
const token = 'dr_reader.' + payload + '.' + createHmac('sha256', 'perf-p12-local-test-secret-do-not-use-in-prod').update(payload).digest('base64url');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const [target] = await (await fetch(inspector + '/json/list')).json();
const socket = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
let sequence = 0; const pending = new Map();
socket.onmessage = event => {
  const message = JSON.parse(event.data); if (!pending.has(message.id)) return;
  const { resolve, reject, timer } = pending.get(message.id); pending.delete(message.id); clearTimeout(timer);
  if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
};
socket.onclose = () => { for (const { reject, timer } of pending.values()) { clearTimeout(timer); reject(new Error('inspector closed')); } pending.clear(); };
const command = (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++sequence; const timer = setTimeout(() => { pending.delete(id); reject(new Error('inspector timeout')); }, 5000);
  pending.set(id, { resolve, reject, timer }); socket.send(JSON.stringify({ id, method, params }));
});
const memory = async () => (await command('Runtime.evaluate', { expression: 'process.memoryUsage()', returnByValue: true })).result.value;
const dataUrl = 'data:image/png;base64,' + image.toString('base64');
const reports = [];
try {
  for (const path of ['/api/reading/translate-image', '/api/reading/answer-image']) {
    const body = JSON.stringify({ imageDataUrl: dataUrl, title: '5 MiB image fixture', language: 'zh-CN', ...(path.includes('answer-image') ? { prompt: 'Explain this image', body: 'Original source.' } : {}) });
    const request = async () => {
      const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body });
      const text = await response.text();
      assert.equal(response.status, 200, text.slice(0, 200));
      return { status: response.status, responseBytes: Buffer.byteLength(text) };
    };
    await request(); await request();
    for (const concurrency of [1, 10]) {
      await command('HeapProfiler.collectGarbage');
      const baseline = await memory(); const samples = []; let sampling = true;
      const sampler = (async () => {
        while (sampling) { try { samples.push(await memory()); } catch { return; } await pause(20); }
      })();
      const started = performance.now();
      const results = await Promise.allSettled(Array.from({ length: concurrency }, request));
      sampling = false; await sampler;
      const peak = Object.fromEntries(Object.keys(baseline).map(key => [key, Math.max(baseline[key], ...samples.map(item => item[key]))]));
      reports.push({ path, concurrency, imageBytes: image.byteLength, elapsedMs: performance.now() - started,
        succeeded: results.filter(item => item.status === 'fulfilled').length,
        errors: results.filter(item => item.status === 'rejected').map(item => String(item.reason)),
        baseline, peak, heapDeltaBytes: peak.heapUsed - baseline.heapUsed,
        externalDeltaBytes: peak.external - baseline.external, samples });
      if (process.env.READER_EXPECT_OOM !== '1') assert.ok(results.every(item => item.status === 'fulfilled'), 'all image requests must succeed');
    }
  }
} finally {
  socket.close();
  const report = { origin, heapLimitMiB: 256, fixture: 'valid lossless 5 MiB PNG', reports };
  if (process.env.READER_PROXY_REPORT) await writeFile(process.env.READER_PROXY_REPORT, JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ ...report, reports: reports.map(({ samples, ...summary }) => ({ ...summary, sampleCount: samples.length })) }, null, 2));
}
