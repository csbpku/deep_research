import test from 'node:test';
import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

async function collect(dir, filter) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await collect(path, filter));
    else if (filter(path)) out.push(path);
  }
  return out;
}

const relativeToRepo = path => relative(repoRoot, path);

/**
 * The shared token layer is the single source of truth for colour, spacing
 * and typography. These guards fail when a legacy palette or a hard-coded
 * colour reappears, so a migration cannot silently regress.
 */
test('web sources never reference the removed legacy --ink palette', async () => {
  const files = await collect(join(repoRoot, 'apps/web/src'), path => /\.(tsx|ts|css)$/.test(path));
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    // A test may legitimately assert that the removed palette stays removed.
    if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
    if (content.includes('--ink-')) offenders.push(relativeToRepo(file));
  }
  assert.deepEqual(offenders, [], `legacy --ink variables are still referenced: ${offenders.join(', ')}`);
});

test('web sources never hard-code a hex colour outside the brand sign-in marks', async () => {
  const files = await collect(join(repoRoot, 'apps/web/src'), path => /\.(tsx|ts)$/.test(path));
  const offenders = [];
  for (const file of files) {
    if (file.endsWith('.test.ts') || file.endsWith('.test.tsx')) continue;
    // The Google brand marks are the only licensed third-party colours.
    if (relativeToRepo(file) === 'apps/web/src/app/signin/page.tsx') continue;
    const content = await readFile(file, 'utf8');
    const match = content.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/);
    if (match) offenders.push(`${relativeToRepo(file)}: ${match[0]}`);
  }
  assert.deepEqual(offenders, [], `hard-coded colours found: ${offenders.join(', ')}`);
});

test('reader styles never hard-code a hex colour', async () => {
  const files = await collect(join(repoRoot, 'apps/extension'), path => {
    if (!/\.css$/.test(path)) return false;
    // Generated files mirror the shared token source and legitimately carry
    // the token values; only hand-written styles are under this rule.
    return !path.includes('/.output/')
      && !path.includes('/node_modules/')
      && !path.endsWith('/design-system/tokens.css');
  });
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const match = content.match(/#[0-9a-fA-F]{6}\b|#[0-9a-fA-F]{3}\b/);
    if (match) offenders.push(`${relativeToRepo(file)}: ${match[0]}`);
  }
  assert.deepEqual(offenders, [], `hard-coded colours found: ${offenders.join(', ')}`);
});

test('reader content script uses shared tokens instead of literal rgba colours', async () => {
  const files = await collect(
    join(repoRoot, 'apps/extension/src/content'),
    path => /\.ts$/.test(path) && !/\.test\.ts$/.test(path),
  );
  assert.ok(files.length > 0, 'expected modular content script sources');
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const literals = content.match(/rgba?\(\s*\d+/g) ?? [];
    if (literals.length) offenders.push(`${relativeToRepo(file)}: ${literals.join(', ')}`);
  }
  assert.deepEqual(offenders, [], `literal rgba colours found in content script: ${offenders.join(', ')}`);
});

test('the shared token files stay the single colour source for both runtimes', async () => {
  const tokens = JSON.parse(await readFile(join(repoRoot, 'packages/design-system/src/tokens.json'), 'utf8'));
  const dark = JSON.parse(await readFile(join(repoRoot, 'packages/design-system/src/dark.json'), 'utf8'));
  const webCss = await readFile(join(repoRoot, 'packages/design-system/generated/tokens.css'), 'utf8');
  const readerCss = await readFile(join(repoRoot, 'apps/extension/design-system/tokens.css'), 'utf8');

  for (const [key, value] of Object.entries(tokens)) {
    if (!key.startsWith('color-')) continue;
    assert.ok(webCss.includes(`--dr-${key}: ${value};`), `web css is missing ${key}`);
    assert.ok(readerCss.includes(`--reader-${key}: ${value};`), `reader css is missing ${key}`);
    assert.ok(key in dark, `dark scheme is missing ${key}`);
  }
});

test('the Reader ships the shared dark palette instead of a second one', async () => {
  const readerCss = await readFile(join(repoRoot, 'apps/extension/design-system/tokens.css'), 'utf8');
  // Dark mode is allowed, but only as the shared overrides: a Reader-only
  // colour block would drift from the platform palette.
  assert.match(readerCss, /:root\[data-reader-scheme="dark"\]\s*\{/u, 'the Reader stylesheet must expose the shared dark scheme');
  const darkBlock = readerCss.split(':root[data-reader-scheme="dark"]')[1] || '';
  const darkOverrides = JSON.parse(await readFile(join(repoRoot, 'packages/design-system/src/dark.json'), 'utf8'));
  for (const [key, value] of Object.entries(darkOverrides)) {
    if (!key.startsWith('color-')) continue;
    assert.ok(darkBlock.includes(`--reader-${key}: ${value};`), `reader dark css is missing ${key}`);
  }
  // A `.dark` class would be a second switch MUI could toggle independently.
  assert.ok(!/^\.dark\s*\{/mu.test(readerCss), 'the Reader stylesheet must not declare a .dark block');
});

test('the Reader scheme follows one stored preference and never MUI colour schemes', async () => {
  const srcFiles = await collect(
    join(repoRoot, 'apps/extension/src'),
    path => /\.(ts|tsx)$/.test(path) && !/\.test\.(ts|tsx)$/.test(path),
  );
  const offenders = [];
  for (const file of [
    ...srcFiles.map(relativeToRepo),
    'apps/extension/entrypoints/sidepanel/main.tsx',
    'apps/extension/scripts/generate-design-system.mjs',
    'apps/extension/scripts/sync-static.mjs',
  ]) {
    const content = await readFile(join(repoRoot, file), 'utf8');
    // MUI's `useColorScheme`/`colorSchemes` would let two providers fight over
    // a class on <html>; the Reader keeps one explicit preference instead.
    if (/\buseColorScheme\b|\bcolorSchemes\s*:/u.test(content)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `the Reader must not use MUI colour schemes: ${offenders.join(', ')}`);

  const scheme = await readFile(join(repoRoot, 'apps/extension/src/lib/color-scheme.js'), 'utf8');
  assert.ok(scheme.includes("'readerColorScheme'"), 'the scheme preference key must live in one module');
});

test('the Reader theme declares no colour schemes, so MUI never writes a scheme class', async () => {
  await assert.rejects(
    readFile(join(repoRoot, 'apps/extension/components/reader-theme.tsx')),
    { code: 'ENOENT' },
    'the retired legacy MUI reader theme wrapper should remain removed',
  );
  const files = [
    ...(await collect(join(repoRoot, 'apps/extension/src'), path => /\.(ts|tsx)$/.test(path) && !/\.test\.(ts|tsx)$/.test(path))),
    ...(await collect(join(repoRoot, 'apps/extension/entrypoints'), path => /\.(ts|tsx)$/.test(path) && !/\.test\.(ts|tsx)$/.test(path))),
  ];
  const offenders = [];
  for (const file of files) {
    const content = await readFile(file, 'utf8');
    const code = content.split('\n').filter(line => !/^\s*(?:\/\/|\*|\/\*)/u.test(line)).join('\n');
    if (/\bcolorSchemes\b|\bcssVariables\b/u.test(code)) offenders.push(relativeToRepo(file));
  }
  assert.deepEqual(offenders, [], `the Reader theme must not declare colourSchemes or cssVariables: ${offenders.join(', ')}`);
});

test('Admin surfaces use MUI sx and no longer depend on the page-level Tailwind bridge', async () => {
  const files = [
    'apps/web/src/app/admin/AdminConsole.tsx',
    'apps/web/src/app/admin/AdminMaterial.tsx',
    'apps/web/src/app/admin/page.tsx',
    'apps/web/src/app/admin/radar/AdminRadarClient.tsx',
    'apps/web/src/app/admin/radar/page.tsx',
    'apps/web/src/app/admin/llm-usage/LlmUsageConsole.tsx',
    'apps/web/src/app/admin/llm-usage/page.tsx',
  ];
  const offenders = [];
  for (const file of files) {
    const content = await readFile(join(repoRoot, file), 'utf8');
    if (/\bclassName\s*=/u.test(content) || /admin\.module\.css/u.test(content)) offenders.push(file);
  }
  assert.deepEqual(offenders, [], `Admin pages still contain legacy style wiring: ${offenders.join(', ')}`);

  await assert.rejects(
    readFile(join(repoRoot, 'apps/web/src/app/admin/admin.module.css')),
    { code: 'ENOENT' },
    'the obsolete admin CSS bridge should be removed',
  );
});

test('Web authoring no longer includes the retired Tailwind compatibility pipeline', async () => {
  const webPackage = JSON.parse(await readFile(join(repoRoot, 'apps/web/package.json'), 'utf8'));
  const dependencies = { ...webPackage.dependencies, ...webPackage.devDependencies };
  for (const name of [
    '@radix-ui/react-dialog',
    '@radix-ui/react-slot',
    '@tailwindcss/typography',
    'class-variance-authority',
    'clsx',
    'tailwind-merge',
    'tailwindcss',
    'tailwindcss-animate',
  ]) {
    assert.ok(!(name in dependencies), `${name} should not be part of the Web styling stack`);
  }

  for (const path of [
    'apps/web/tailwind.config.ts',
    'apps/web/postcss.config.js',
    'apps/web/components.json',
    'apps/web/src/lib/utils.ts',
    'packages/design-system/generated/legacy-bridge.css',
  ]) {
    await assert.rejects(readFile(join(repoRoot, path)), { code: 'ENOENT' }, `${path} should be retired`);
  }

  const globals = await readFile(join(repoRoot, 'apps/web/src/app/globals.css'), 'utf8');
  assert.doesNotMatch(globals, /@tailwind\b|@apply\b|\.prose(?:\b|\.)/u);
  const layout = await readFile(join(repoRoot, 'apps/web/src/app/layout.tsx'), 'utf8');
  assert.doesNotMatch(layout, /legacy-bridge/u);
});

