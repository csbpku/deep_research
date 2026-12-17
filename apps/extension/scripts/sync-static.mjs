import { copyFile, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import './render-privacy.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const publicDir = resolve(root, 'public');
const flavor = process.env.READER_FLAVOR === 'standalone' ? 'standalone' : 'full';
await mkdir(publicDir, { recursive: true });
await import('./generate-design-system.mjs');
const sharedSource = new URL('../../../packages/design-system/src/', import.meta.url);
const lightTokens = JSON.parse(await readFile(new URL('tokens.json', sharedSource), 'utf8'));
const darkOverrides = JSON.parse(await readFile(new URL('dark.json', sharedSource), 'utf8'));
// Both sets are complete, not a light set plus overrides: the content script
// writes the whole palette onto each shadow host, so a switch has no values to
// inherit from the page and no key can keep a stale light value.
const designTokens = { light: lightTokens, dark: { ...lightTokens, ...darkOverrides } };
// Ship the scope selector and both palettes together in every content-script injection.
const readingScopeSource = await readFile(resolve(root, 'reading-scope.js'), 'utf8');
const contentSource = `${readingScopeSource}\n${await readFile(resolve(root, 'content.js'), 'utf8')}`;
const tokenPlaceholder = 'const READER_DESIGN_TOKENS = {};';
if (!contentSource.includes(tokenPlaceholder)) {
  throw new Error('content.js is missing the design token placeholder');
}
const english = JSON.parse(await readFile(resolve(root, 'locales/en.json'), 'utf8'));
await writeFile(resolve(publicDir, 'content.js'), contentSource
  .replace(tokenPlaceholder, `const READER_DESIGN_TOKENS = ${JSON.stringify(designTokens)};`)
  .replace('const READER_EN_MESSAGES = {};', `const READER_EN_MESSAGES = ${JSON.stringify(english)};`));
if (flavor === 'full') {
  await copyFile(resolve(root, 'reader-platform-bridge.js'), resolve(publicDir, 'reader-platform-bridge.js'));
} else {
  await rm(resolve(publicDir, 'reader-platform-bridge.js'), { force: true });
}
// The demo article ships with the extension so the first run can show the
// whole reading loop without asking for access to a real website. It loads
// the generated content script directly: chrome-extension:// pages cannot be
// targeted by chrome.scripting, but they can load their own resources.
const demoSource = await readFile(resolve(root, 'demo-article.html'), 'utf8');
await writeFile(resolve(publicDir, 'demo.html'), demoSource.replace(
  '</body>',
  '  <script src="content.js"></script>\n  </body>',
));
for (const locale of ['en', 'zh_CN']) {
  const localeDir = resolve(publicDir, '_locales', locale);
  await mkdir(localeDir, { recursive: true });
  const messages = await readFile(resolve(root, '_locales', locale, 'messages.json'), 'utf8');
  await writeFile(resolve(localeDir, 'messages.json'), messages);
}
for (const file of ['callback.html', 'callback.js']) {
  if (flavor === 'full') {
    await copyFile(resolve(root, file), resolve(publicDir, file));
  } else {
    await rm(resolve(publicDir, file), { force: true });
  }
}
await mkdir(resolve(publicDir, 'icons'), { recursive: true });
for (const size of [16, 32, 48, 128]) {
  await copyFile(resolve(root, 'assets/icons', `icon-${size}.png`), resolve(publicDir, 'icons', `icon-${size}.png`));
}
await mkdir(resolve(publicDir, 'providers'), { recursive: true });
for (const file of await readdir(resolve(root, 'assets/providers'))) {
  if (file.endsWith('.svg') || file === 'LICENSE.txt') {
    await copyFile(resolve(root, 'assets/providers', file), resolve(publicDir, 'providers', file));
  }
}
