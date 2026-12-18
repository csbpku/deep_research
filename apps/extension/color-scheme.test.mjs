import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  READER_COLOR_SCHEME_KEY,
  normalizeColorSchemePreference,
  resolveColorScheme,
  shouldFollowSystem,
} from './color-scheme.js';
import { loadTsModules } from './test-helpers/ts-module-loader.mjs';

test('the storage key stays the one the settings surface writes', () => {
  assert.equal(READER_COLOR_SCHEME_KEY, 'readerColorScheme');
});

test('an explicit light preference ignores a dark system', () => {
  assert.equal(resolveColorScheme('light', true), 'light');
  assert.equal(resolveColorScheme('light', false), 'light');
});

test('an explicit dark preference ignores a light system', () => {
  assert.equal(resolveColorScheme('dark', false), 'dark');
  assert.equal(resolveColorScheme('dark', true), 'dark');
});

test('system follows the operating-system preference', () => {
  assert.equal(resolveColorScheme('system', true), 'dark');
  assert.equal(resolveColorScheme('system', false), 'light');
});

test('missing and invalid preferences behave like system', () => {
  for (const preference of [undefined, null, '', 'auto', 'sepia', 1, {}, []]) {
    assert.equal(normalizeColorSchemePreference(preference), 'system');
    assert.equal(resolveColorScheme(preference, true), 'dark');
    assert.equal(resolveColorScheme(preference, false), 'light');
  }
});

test('case and surrounding whitespace are normalized', () => {
  assert.equal(resolveColorScheme(' DARK ', false), 'dark');
  assert.equal(resolveColorScheme('\tLight\n', true), 'light');
  assert.equal(resolveColorScheme(' System ', true), 'dark');
});

test('shouldFollowSystem only reports the system preference', () => {
  assert.equal(shouldFollowSystem('system'), true);
  assert.equal(shouldFollowSystem(' SYSTEM '), true);
  assert.equal(shouldFollowSystem('light'), false);
  assert.equal(shouldFollowSystem('dark'), false);
  // An unknown value is the system preference, so it follows the OS.
  assert.equal(shouldFollowSystem('auto'), true);
});

// The modular content theme module imports the shared resolver directly instead
// of carrying a copied helper, so both runtimes stay in sync.
test('the content-script theme module uses the shared resolver', async () => {
  const themeSource = readFileSync(new URL('./src/content/theme.ts', import.meta.url), 'utf8');
  assert.match(themeSource, /from\s+['"]\.\.\/\.\.\/color-scheme\.js['"]/u);

  let darkMatches = false;
  const prevWindow = globalThis.window;
  globalThis.window = {
    matchMedia: () => ({
      get matches() {
        return darkMatches;
      },
      addEventListener() {},
      removeEventListener() {},
    }),
  };

  try {
    const [theme] = await loadTsModules(['src/content/theme.ts']);
    assert.equal(theme.READER_COLOR_SCHEME_KEY, READER_COLOR_SCHEME_KEY);
    for (const preference of ['light', 'dark', 'system', ' DARK ', 'Light', 'auto', '', undefined, null, 1]) {
      for (const systemPrefersDark of [true, false]) {
        darkMatches = systemPrefersDark;
        theme.setReaderColorSchemePreference(preference);
        assert.equal(
          theme.getReaderColorScheme(),
          resolveColorScheme(preference, systemPrefersDark),
          `preference=${String(preference)} systemPrefersDark=${systemPrefersDark}`,
        );
      }
    }
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});
