import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { initializeLocale, resolveUiLanguage, setUiLanguage, t, localizedMarkup } from './i18n.js';

const enCatalog = JSON.parse(readFileSync(new URL('../../locales/en.json', import.meta.url), 'utf8'));

function collectSourceFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) results.push(...collectSourceFiles(full));
    else if (/\.(ts|tsx|js|mjs)$/u.test(entry.name) && !/\.test\./u.test(entry.name)) results.push(full);
  }
  return results;
}

test('interface locale follows the browser with a persistent explicit override', async () => {
  let saved = {};
  globalThis.chrome = { storage: { local: { get: async () => saved, set: async value => { saved = { ...saved, ...value }; } } } };
  assert.equal(resolveUiLanguage('zh-TW'), 'zh-CN');
  assert.equal(resolveUiLanguage('fr-FR'), 'en');
  await setUiLanguage('en');
  await initializeLocale();
  assert.equal(t('聊天'), 'Chat');
  assert.equal(t('部分模型引用无法在当前原文中精确找到，已隐藏。'), 'Some model citations could not be found exactly in the source and were hidden.');
  assert.equal(t('本轮没有可核对的原文证据。'), 'No verifiable source evidence was found for this response.');
  assert.equal(t('{0} 条消息', 12), '12 messages');
  assert.equal(localizedMarkup('<button title="停止回答">停止回答</button>'), '<button title="Stop response">Stop response</button>');
  assert.equal(t('Untranslated user text stays intact'), 'Untranslated user text stays intact');
  await setUiLanguage('zh-CN');
  await initializeLocale();
  assert.equal(t('聊天'), '聊天');
  assert.equal(t('{0} 条消息', 12), '12 条消息');
  delete globalThis.chrome;
});

test('every t() Chinese literal in src/ has an English translation in locales/en.json', () => {
  const srcRoot = new URL('..', import.meta.url).pathname;
  const files = collectSourceFiles(srcRoot);
  const missing = [];
  const callPattern = /\bt\(\s*(["'`])((?:\\.|(?!\1)[\s\S])*?)\1/gu;

  const locPattern = /localizedMarkup\(\s*(`|["'])([\s\S]*?)\1\s*\)/gu;

  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    let match;
    while ((match = callPattern.exec(source))) {
      const key = match[2]
        .replace(/\\n/gu, '\n')
        .replace(/\\"/gu, '"')
        .replace(/\\'/gu, "'");
      if (/[\u3400-\u9fff]/u.test(key) && !Object.prototype.hasOwnProperty.call(enCatalog, key)) {
        missing.push(`${file.replace(`${srcRoot}/`, 'src/')}: ${key}`);
      }
    }
    while ((match = locPattern.exec(source))) {
      const html = match[2].replace(/\$\{[^}]*\}/gu, '');
      for (const textMatch of html.matchAll(/>([^<>]*[\u3400-\u9fff][^<>]*)</gu)) {
        const key = textMatch[1];
        if (!Object.prototype.hasOwnProperty.call(enCatalog, key)) {
          missing.push(`${file.replace(`${srcRoot}/`, 'src/')} (markup text): ${key}`);
        }
      }
      for (const attrMatch of html.matchAll(/(?:aria-label|title|placeholder|data-tooltip)="([^"]*)"/gu)) {
        const key = attrMatch[1];
        if (/[\u3400-\u9fff]/u.test(key) && !Object.prototype.hasOwnProperty.call(enCatalog, key)) {
          missing.push(`${file.replace(`${srcRoot}/`, 'src/')} (markup attr): ${key}`);
        }
      }
    }
  }

  assert.deepEqual(missing, [], `Missing locales/en.json entries:\n${missing.join('\n')}`);
});
