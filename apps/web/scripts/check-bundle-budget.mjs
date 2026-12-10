import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const distDir = process.env.NEXT_DIST_DIR ?? '.next';
const manifestPath = path.join(process.cwd(), distDir, 'app-build-manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
const routes = {
  '/ai-research/page': 420 * 1024,
  '/researches/[id]/page': 360 * 1024,
  '/radar/page': 340 * 1024,
  '/radar/[id]/page': 340 * 1024,
};

const failures = [];
const measured = {};
for (const [route, budget] of Object.entries(routes)) {
  let gzipBytes = 0;
  for (const relativePath of manifest.pages?.[route] ?? []) {
    if (!relativePath.endsWith('.js')) continue;
    const asset = path.join(process.cwd(), distDir, relativePath);
    if (fs.existsSync(asset)) gzipBytes += zlib.gzipSync(fs.readFileSync(asset)).byteLength;
  }
  measured[route] = gzipBytes;
  if (gzipBytes >= budget) failures.push(`${route}: ${gzipBytes} bytes >= ${budget}`);
}

console.log(JSON.stringify({ budgets: 'gzip-js-bytes', measured }, null, 2));
if (failures.length) {
  console.error(failures.join('\n'));
  process.exitCode = 1;
}
