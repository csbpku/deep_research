import test from 'node:test';
import assert from 'node:assert/strict';

test('translation delivery requires a page receipt and retains explicit per-passage failures', async () => {
  const { applyTextTranslations } = await import('./reader-core.js');
  const items = [{ id: 'a', text: '第一段', sourceText: 'First' }, { id: 'b', text: '第二段', sourceText: 'Second' }];
  for (const deliver of [async () => undefined, async () => { throw new Error('closed tab'); }]) {
    const results = await applyTextTranslations(items, deliver);
    assert.ok(results.every(item => !item.text && item.error));
  }
  const results = await applyTextTranslations(items, async message => {
    assert.equal(message.type, 'deep-research:apply-translations');
    return { ok: true, appliedIds: ['a'], failedItems: [{ id: 'b', error: 'source changed' }] };
  });
  assert.deepEqual(results[0], items[0]);
  assert.equal(results[1].text, '');
  assert.equal(results[1].error, 'source changed');
  const replay = await applyTextTranslations(items, async () => ({ ok: true, appliedIds: ['a', 'b'], count: 0 }));
  assert.deepEqual(replay, items, 'already displayed translations are valid confirmations too');
});

test('loopback model discovery omits empty authentication; cloud still requires a key', async () => {
  const { discoverModels, providerReady, requestChat } = await import('./reader-core.js');
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, request) => {
    seen.push({ url: String(url), headers: request.headers });
    return new Response(JSON.stringify(String(url).endsWith('/models') ? { data: [{ id: 'local-chat' }, { id: 'local-chat' }] } : { choices: [{ message: { content: 'OK' } }] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    const local = { providerKind: 'local-proxy', baseUrl: 'http://127.0.0.1:1234/v1', model: 'local-chat', apiKey: '' };
    assert.equal(providerReady(local), true);
    assert.equal(providerReady({ ...local, baseUrl: 'https://cloud.example/v1' }), false);
    assert.deepEqual((await discoverModels(local)).map(m => m.id), ['local-chat']);
    await requestChat(local, [{ role: 'user', content: 'hi' }]);
    assert.ok(seen.every(r => !('authorization' in r.headers)));
    await assert.rejects(discoverModels({ ...local, baseUrl: 'https://cloud.example/v1' }), /API Key/);
  } finally { globalThis.fetch = originalFetch; }
});

test('translation prefix is immutable across batches and carries a compact outline', async () => {
  const { translationContext } = await import('./reader-core.js');
  const blocks = [{ id: 'a', kind: 'heading', text: 'Queues' }, { id: 'b', text: 'The queue holds work.' }, { id: 'c', text: 'It has a bounded capacity.' }, { id: 'd', text: 'This constraint protects memory.' }];
  const context = JSON.parse(translationContext({ title: 'Scheduling', blocks }, [blocks[2]]));
  assert.equal(context.before, undefined);
  assert.equal(context.after, undefined);
  assert.equal(translationContext({ title: 'Scheduling', blocks }, [blocks[0]]), JSON.stringify(context));
  assert.match(context.outline, /Queues/);
  assert.ok(JSON.stringify(context).length <= 3500);
});

test('ordinary long articles stream through one call with their ending retained', async () => {
  const { explainSelection } = await import('./reader-core.js');
  const originalFetch = globalThis.fetch;
  const requests = [];
  const body = 'Long article paragraph. '.repeat(1000) + 'ENDING_SENTINEL';
  globalThis.fetch = async (_url, options) => {
    const request = JSON.parse(options.body); requests.push(request);
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"answer":"Conclusion","evidence":[]}' } }] }), { headers: { 'content-type': 'application/json' } });
  };
  try {
    await explainSelection({ baseUrl: 'http://localhost:1234/v1', model: 'test' }, { title: 'Long', url: 'https://article.test', scope: 'page', body }, 'Why?', [], { onDelta: () => {} });
    assert.equal(requests.length, 1);
    assert.match(requests[0].messages.at(-1).content, /ENDING_SENTINEL/);
    assert.equal(requests[0].stream, true);
  } finally { globalThis.fetch = originalFetch; }
});

import { boundTaskContext, buildAnnotationUrl, cleanTranslationText, combineTranslationParts, explainImage, explainSelection, loadProvider, mergeProcessedIds, mergeTranslationFailures, parseReadingAnswer, providerReady, requestChat, requestChatStream, saveProvider, splitReadingText, splitTranslationBlocks, stripReasoningText, testVisionProvider, translateBlocks, translateImage } from './reader-core.js';
import { readerStore } from './reader-store.js';

test('translation cache isolates glossary revisions and reuses the matching revision', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    const request = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: {
      content: request.messages[0].content.includes('NEW_GLOSSARY') ? '新术语负责调度。' : '旧术语负责调度。',
    }, finish_reason: 'stop' }] }), { headers: { 'content-type': 'application/json' } });
  };
  const provider = { baseUrl: 'http://127.0.0.1:1234/v1', model: 'glossary-cache-test', language: 'zh-CN', apiKey: '' };
  const block = { id: 'glossary-cache-block', text: 'The scheduler schedules work.', kind: 'paragraph' };
  const document = { title: 'Glossary revision cache', blocks: [block] };
  try {
    const [old] = await translateBlocks(provider, document, [block], { glossaryPrompt: 'OLD_GLOSSARY' });
    const [updated] = await translateBlocks(provider, document, [block], { glossaryPrompt: 'NEW_GLOSSARY' });
    const [revisited] = await translateBlocks(provider, document, [block], { glossaryPrompt: 'OLD_GLOSSARY' });
    assert.equal(old.text, '旧术语负责调度。');
    assert.equal(updated.text, '新术语负责调度。');
    assert.equal(revisited.text, old.text);
    assert.equal(calls, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test('provider readiness requires address, model and key', () => {
  assert.equal(providerReady({ baseUrl: 'https://example.com/v1', model: 'm', apiKey: 'k' }), true);
  assert.equal(providerReady({ baseUrl: 'https://example.com/v1', model: 'm', apiKey: '' }), false);
});

test('translation output removes prompt labels without deleting real content', () => {
  assert.equal(cleanTranslationText('页面标题：AI 原生 SDLC 实战手册 | Anthropic 的 Claude 原文翻译。'), '');
  assert.equal(cleanTranslationText('页面标题：Docs\n\n译文：这是正文。'), '这是正文。');
  assert.equal(cleanTranslationText('原文：Hello\n译文：你好'), '你好');
  assert.equal(cleanTranslationText('原文中提到的边界条件需要保留。'), '原文中提到的边界条件需要保留。');
});

test('annotation return URL preserves existing query and fragment', () => {
  const url = buildAnnotationUrl('https://example.com/docs?lang=zh#section-2', { quote: 'bounded queue' });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get('lang'), 'zh');
  assert.equal(parsed.hash, '#section-2');
  assert.deepEqual(JSON.parse(parsed.searchParams.get('deep-research-anchor')), { quote: 'bounded queue' });
});

test('provider settings reject non-HTTP model endpoints', async () => {
  await assert.rejects(
    () => saveProvider({ baseUrl: 'file:///tmp/model', model: 'm', apiKey: 'k' }),
    /HTTP\(S\)/u,
  );
});

test('provider settings use one model and migrate legacy fields on read', async () => {
  const saved = await saveProvider({
    providerKind: 'minimax',
    baseUrl: 'https://api.minimaxi.com/v1',
    model: 'MiniMax-M3',
    visionModel: 'legacy-vision-model',
    language: 'ja-JP',
    apiKey: 'secret',
  });
  assert.equal(saved.model, 'MiniMax-M3');
  assert.equal(Object.hasOwn(saved, 'visionModel'), false);
  assert.equal(Object.hasOwn(saved, 'language'), false);

  await readerStore.setSetting('provider', {
    baseUrl: 'https://example.com/v1',
    visionModel: 'legacy-only-model',
    apiKey: 'secret',
  });
  const migrated = await loadProvider();
  assert.equal(migrated.model, 'legacy-only-model');
  assert.equal(Object.hasOwn(migrated, 'visionModel'), false);
});

test('vision capability check requires reading a marker from the image', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages.find((item) => item.role === 'system')?.content || '';
    return new Response(JSON.stringify({ choices: [{ message: { content: system.includes('视觉能力检查器') ? 'READER_VISION_CHECK' : 'OK' } }] }), { status: 200 });
  };
  try {
    const provider = { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret' };
    assert.equal((await testVisionProvider(provider)).includes('READER_VISION_CHECK'), true);
    globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), { status: 200 });
    await assert.rejects(() => testVisionProvider(provider), /未能可靠读取图片文字/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('vision capability check times out without blocking text setup', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => new Promise((_, reject) => {
    options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
  });
  try {
    await assert.rejects(
      () => testVisionProvider({ baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' }, { timeoutMs: 5 }),
      /视觉能力检查超时（5ms）/u,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenAI-compatible request sends the configured model and returns payload', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const payload = await requestChat({ baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' }, [
      { role: 'user', content: 'ping' },
    ]);
    assert.equal(payload.choices[0].message.content, 'OK');
    assert.equal(request.url, 'https://example.com/v1/chat/completions');
    assert.equal(JSON.parse(request.options.body).model, 'reader-model');
    assert.equal(request.options.headers.authorization, 'Bearer secret');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Anthropic Messages request converts system and image messages', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, options) => {
    request = { url, options };
    return new Response(JSON.stringify({ content: [{ type: 'text', text: 'OK' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  };
  try {
    const payload = await requestChat({
      providerKind: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1',
      model: 'claude-sonnet-4-5',
      apiKey: 'secret',
    }, [
      { role: 'system', content: 'Follow the reader contract.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Read this image.' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AQID', detail: 'high' } },
        ],
      },
    ]);
    const body = JSON.parse(request.options.body);
    assert.equal(payload.content[0].text, 'OK');
    assert.equal(request.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(request.options.headers['x-api-key'], 'secret');
    assert.equal(request.options.headers['anthropic-version'], '2023-06-01');
    assert.equal(request.options.headers['anthropic-dangerous-direct-browser-access'], 'true');
    assert.equal(body.model, 'claude-sonnet-4-5');
    assert.equal(body.system, 'Follow the reader contract.');
    assert.equal(body.messages.some((item) => item.role === 'system'), false);
    assert.equal(body.messages[0].content[0].text, 'Read this image.');
    assert.deepEqual(body.messages[0].content[1], {
      type: 'image',
      source: { type: 'base64', media_type: 'image/png', data: 'AQID' },
    });
    assert.equal(body.max_tokens, 4096);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('OpenAI-compatible streaming responses emit deltas in order', async () => {
  const originalFetch = globalThis.fetch;
  const deltas = [];
  globalThis.fetch = async (_url, options) => {
    assert.equal(JSON.parse(options.body).stream, true);
    return new Response([
      'data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"第二段"}}]}\n\n',
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const answer = await requestChatStream(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      [{ role: 'user', content: 'ping' }],
      { onDelta: (text) => deltas.push(text) },
    );
    assert.equal(answer, '第一段第二段');
    assert.deepEqual(deltas, ['第一段', '第二段']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Anthropic streaming responses emit text deltas in order', async () => {
  const originalFetch = globalThis.fetch;
  const deltas = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(body.stream, true);
    return new Response([
      'event: message_start\n',
      'data: {"type":"message_start","message":{"id":"msg_1"}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"第一段"}}\n\n',
      'event: content_block_delta\n',
      'data: {"type":"content_block_delta","delta":{"type":"text_delta","text":"第二段"}}\n\n',
      'event: message_stop\n',
      'data: {"type":"message_stop"}\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const answer = await requestChatStream(
      { providerKind: 'custom-anthropic', baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      [{ role: 'user', content: 'ping' }],
      { onDelta: (text) => deltas.push(text) },
    );
    assert.equal(answer, '第一段第二段');
    assert.deepEqual(deltas, ['第一段', '第二段']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('streaming request falls back to a blocking JSON response when the provider ignores stream', async () => {
  const originalFetch = globalThis.fetch;
  const deltas = [];
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: 'blocking fallback' } }] }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
  try {
    const answer = await requestChatStream(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      [{ role: 'user', content: 'ping' }],
      { onDelta: (text) => deltas.push(text) },
    );
    assert.equal(answer, 'blocking fallback');
    assert.deepEqual(deltas, ['blocking fallback']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('streaming and blocking responses hide provider reasoning tags, including split tags', async () => {
  assert.equal(stripReasoningText('<think>private</think>visible'), 'visible');
  assert.equal(stripReasoningText('<analysis>private without close'), '');
  const originalFetch = globalThis.fetch;
  const deltas = [];
  globalThis.fetch = async (_url, options) => {
    if (JSON.parse(options.body).stream) {
      return new Response([
        'data: {"choices":[{"delta":{"content":"<thi"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"nk>private</think>visible"}}]}\n\n',
        'data: [DONE]\n\n',
      ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '<analysis>private</analysis>visible' } }] }), { status: 200 });
  };
  try {
    const streamed = await requestChatStream({ baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' }, [{ role: 'user', content: 'ping' }], { onDelta: (text) => deltas.push(text) });
    assert.equal(streamed, 'visible');
    assert.equal(deltas.join(''), 'visible');
    const blocked = await explainSelection(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      { title: 'Docs', url: 'https://example.com/docs', body: 'visible' },
    );
    assert.equal(blocked.answer, 'visible');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('whole-page questions analyze every text chunk before synthesizing an answer', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ answer: 'bounded answer', evidence: [] }) } }] }), { status: 200 });
  };
  try {
    const body = `START_SENTINEL\n\n${'intro '.repeat(5_000)}\n\n${'queue capacity relevant '.repeat(2_000)}\n\n${'tail '.repeat(5_000)}\n\nEND_SENTINEL`;
    const result = await explainSelection(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      { url: 'https://example.com/docs', title: 'Long docs', body, scope: 'page' },
      'queue capacity',
    );
    const submitted = requests.map((request) => request.messages.at(-1).content).join('\n');
    assert.ok(requests.length > 2);
    assert.match(submitted, /START_SENTINEL/u);
    assert.match(submitted, /END_SENTINEL/u);
    assert.match(submitted, /第 \d+\/\d+ 块/u);
    assert.equal(result.answer, 'bounded answer');
    assert.equal(result.warnings.some((warning) => /只覆盖与问题相关/u.test(warning)), false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reading text chunks are lossless and retain a final short section', () => {
  const source = `Intro\n\n${'long paragraph. '.repeat(2_000)}\n\nTAIL_SENTINEL`;
  const chunks = splitReadingText(source, 4_000);
  assert.ok(chunks.length > 1);
  assert.equal(chunks.map((chunk) => chunk.text).join(''), source);
  assert.equal(chunks.at(-1).text.endsWith('TAIL_SENTINEL'), true);
});

test('code blocks are preserved and never sent to the translation model', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    const body = JSON.parse(options.body);
    assert.match(body.messages[0].content, /避免逐词直译/u);
    assert.match(body.messages[0].content, /"title":/u);
    assert.doesNotMatch(body.messages[1].content, /文章标题（仅作术语语境/u);
    assert.match(body.messages[1].content, /prose/u);
    return new Response(JSON.stringify({ choices: [{ message: { content: '译文' } }] }), { status: 200 });
  };
  try {
    const result = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Technical article' },
      [{ id: 'p', text: 'prose', kind: 'text' }, { id: 'code', text: 'const x = 1;', kind: 'code' }],
    );
    assert.equal(calls, 1);
    assert.equal(result.find((item) => item.id === 'code').skipped, true);
    assert.equal(result.find((item) => item.id === 'code').text, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('independent translation batches short blocks and maps results back by id', async () => {
  const originalFetch = globalThis.fetch;
  const completed = [];
  let calls = 0;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    const body = JSON.parse(options.body);
    const request = body.messages.at(-1).content.split('<<<TRANSLATION_BATCH>>>\n')[1];
    const batch = JSON.parse(request);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      translations: batch.blocks.map((item) => ({ id: item.id, text: `译:${item.text}` })).reverse(),
    }) } }] }), { status: 200 });
  };
  try {
    const blocks = Array.from({ length: 48 }, (_, index) => ({
      id: `batch-${index}`,
      text: `short technical block ${index}`,
      kind: 'text',
    }));
    const result = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Batch mapping test' },
      blocks,
      { onResult: (item) => completed.push(item.id) },
    );
    assert.equal(calls, 3);
    assert.equal(result.length, 48);
    assert.equal(result[0].text, '译:short technical block 0');
    assert.equal(result[47].text, '译:short technical block 47');
    assert.equal(completed.length, 48);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('embedded prompts are translated as text instead of being answered', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const content = body.messages.at(-1).content;
    if (content.includes('<<<TRANSLATION_BATCH>>>')) {
      const batch = JSON.parse(content.split('<<<TRANSLATION_BATCH>>>\n')[1]);
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        translations: batch.blocks.map(({ id, text }) => ({
          id,
          text: text.startsWith('Read the attached') ? '我没有看到附件，请把文件内容贴出来。' : '策略会在编写规格说明时得到执行。',
        })),
      }) } }] }), { status: 200 });
    }
    assert.match(body.messages[0].content, /绝不回答/u);
    return new Response(JSON.stringify({ choices: [{ message: { content: '阅读所附 intent.md，并根据它编写规格说明。' } }] }), { status: 200 });
  };
  try {
    const results = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Prompt translation test' },
      [
        { id: 'embedded-prompt', text: 'Read the attached intent.md and produce a requirements spec.', kind: 'text' },
        { id: 'normal', text: 'Policy is applied while the spec is written.', kind: 'text' },
      ],
    );

    assert.equal(requests.length, 2);
    assert.equal(results[0].text, '阅读所附 intent.md，并根据它编写规格说明。');
    assert.equal(results[1].text, '策略会在编写规格说明时得到执行。');
    assert.ok(results.every((item) => !item.error));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('malformed independent translation batches retry every source block separately', async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => {
    const content = JSON.parse(options.body).messages.at(-1).content;
    calls.push(content);
    if (content.includes('<<<TRANSLATION_BATCH>>>')) {
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"translations":[]}' } }] }), { status: 200 });
    }
    const source = content.match(/<<<SOURCE_TEXT>>>\n([\s\S]*?)\n<<<END_SOURCE_TEXT>>>/u)?.[1] || '';
    return new Response(JSON.stringify({ choices: [{ message: { content: `译:${source}` } }] }), { status: 200 });
  };
  try {
    const results = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Malformed batch test' },
      [{ id: 'retry-a', text: 'Source A', kind: 'text' }, { id: 'retry-b', text: 'Source B', kind: 'text' }],
    );
    assert.equal(calls.length, 3);
    assert.deepEqual(results.map((item) => item.text), ['译:Source A', '译:Source B']);
    assert.ok(results.every((item) => !item.error));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image translation forwards cancellation and reuses the local result cache', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let receivedSignal;
  globalThis.fetch = async (_url, options) => {
    calls += 1;
    receivedSignal = options.signal;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ regions: [{ text: 'Hello', translation: '你好', x: 1, y: 2, width: 20, height: 10 }], confidence: 0.9, note: '' }) } }] }), { status: 200 });
  };
  try {
    const controller = new AbortController();
    const provider = { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' };
    const image = { id: 'image-1', src: 'https://example.com/image.png', width: 100, height: 80 };
    const first = await translateImage(provider, { title: 'Test' }, image, { signal: controller.signal });
    const second = await translateImage(provider, { title: 'Test' }, image, { signal: controller.signal });
    assert.equal(calls, 1);
    assert.equal(receivedSignal, controller.signal);
    assert.deepEqual(second.regions, first.regions);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('an inconclusive image result is retried through the model, then a usable result is cached', async () => {
  const originalFetch = globalThis.fetch;
  const originalCache = readerStore.cacheTranslation;
  let calls = 0;
  let writes = 0;
  readerStore.cacheTranslation = async (...args) => { writes += 1; return originalCache.apply(readerStore, args); };
  globalThis.fetch = async () => {
    calls += 1;
    const result = calls <= 2
      ? { hasReadableText: false, regions: [], confidence: 0.1, note: '无法确认图片文字。' }
      : { regions: [{ text: 'Hello', translation: '你好', x: 1, y: 2, width: 20, height: 10 }], confidence: 0.99 };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(result) } }] }));
  };
  try {
    const provider = { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' };
    const image = { id: 'retry-inconclusive', src: 'https://example.com/retry-inconclusive.png', width: 100, height: 80 };
    const first = await translateImage(provider, { title: 'Retry' }, image);
    assert.equal(first.noText, false);
    assert.equal(first.regions.length, 0);
    assert.equal(writes, 0, 'A failed attempt must not become a translation cache hit');
    const retried = await translateImage(provider, { title: 'Retry' }, image);
    assert.equal(calls, 3, 'A new user attempt must reach the model');
    assert.equal(retried.regions[0].translation, '你好');
    assert.equal(writes, 1);
    assert.deepEqual((await translateImage(provider, { title: 'Retry' }, image)).regions, retried.regions);
    assert.equal(calls, 3, 'Successful output still reuses the cache');
  } finally { globalThis.fetch = originalFetch; readerStore.cacheTranslation = originalCache; }
});

test('legacy cached image failures do not prevent a fresh model request', async () => {
  const originalFetch = globalThis.fetch;
  const originalGet = readerStore.getCachedTranslation;
  let calls = 0;
  readerStore.getCachedTranslation = async () => ({ regions: [], fallbackRegions: [], fallbackText: '', noText: false, keptOriginal: false, confidence: 0, note: '需要重试' });
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'Hello', translation: '你好', x: 1, y: 2, width: 20, height: 10 }], confidence: 0.99,
    }) } }] }));
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Legacy cache' }, { id: 'legacy-image-failure', src: 'https://example.com/legacy-image-failure.png', width: 100, height: 80 },
    );
    assert.equal(calls, 1);
    assert.equal(result.regions[0].translation, '你好');
  } finally { globalThis.fetch = originalFetch; readerStore.getCachedTranslation = originalGet; }
});

test('vision-unavailable images stay original without becoming retryable failures', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    throw new Error('image request must not be sent');
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'text-only', apiKey: 'secret', visionReady: false, language: 'zh-CN' },
      { title: 'Test' },
      { id: 'vision-unavailable', src: 'https://example.com/diagram.png', width: 400, height: 200, status: 'ready' },
    );
    assert.equal(calls, 0);
    assert.equal(result.skipped, true);
    assert.equal(result.keptOriginal, true);
    assert.equal(result.regions.length, 0);
    assert.equal(result.fallbackText, '');
    assert.match(result.note, /保留原图/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image translation accepts a valid JSON object wrapped in provider prose', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: '<think>示例路径为 /v1/payment_intents/{id}。</think>\n结果如下：```json\n{"regions":[{"text":"Queue {A}","translation":"队列 {A}","x":1,"y":2,"width":120,"height":40}],"confidence":0.9,"note":""}\n```\n补充说明：示例中的 } 不是新的结果。' } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'wrapped-json', src: 'https://example.com/wrapped-json-image.png', width: 200, height: 100, status: 'ready' },
    );
    assert.equal(result.regions.length, 1);
    assert.equal(result.regions[0].translation, '队列 {A}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image translation follows the configured target language', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'Hello', translation: 'Bonjour', x: 1, y: 2, width: 20, height: 10 }],
      confidence: 0.9,
      note: '',
    }) } }] }), { status: 200 });
  };
  try {
    await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'fr-FR' },
      { title: 'Test' },
      { id: 'language-image', src: 'https://example.com/image.png', width: 100, height: 80, status: 'ready' },
    );
    assert.match(request.messages[0].content, /fr-FR/u);
    assert.match(request.messages[0].content, /穷尽识别图片内每一处清晰可读文字/u);
    assert.match(request.messages[0].content, /x、y 是文字框左上角/u);
    assert.doesNotMatch(request.messages[0].content, /翻译成中文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image translation can read a permitted cross-origin image before sending it to the model', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options = {}) => {
    if (options.body) {
      requests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ regions: [{ text: 'Hello', translation: '你好', x: 1, y: 2, width: 20, height: 10 }], confidence: 0.9, note: '' }) } }] }), { status: 200 });
    }
    requests.push({ image: true });
    return new Response(new Uint8Array([137, 80, 78, 71]), { status: 200, headers: { 'content-type': 'image/png' } });
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'remote-image', src: 'https://images.example.com/diagram.png', width: 100, height: 80, status: 'ready' },
      { fetchImageBytes: true },
    );
    assert.equal(result.regions.length, 1);
    assert.equal(requests[0].image, true);
    assert.equal(requests[1].messages[1].content.some((part) => part.type === 'image_url' && part.image_url.url.startsWith('data:image/png;base64,')), true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('platform image translation sends browser-read image bytes, never a remote URL', async () => {
  let request;
  const result = await translateImage(
    { baseUrl: 'https://platform.example/api/reading', model: 'platform-reading-vision', language: 'zh-CN', visionReady: true },
    { title: 'Architecture' },
    {
      id: 'platform-image',
      src: 'https://cdn.example/diagram.png',
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      width: 100,
      height: 80,
      status: 'ready',
      alt: 'Architecture diagram',
    },
    {
      requireImageBytes: true,
      requestVision: async (payload) => {
        request = payload;
        return { choices: [{ message: { content: JSON.stringify({
          regions: [{ text: 'Service', translation: '服务', x: 2, y: 3, width: 24, height: 12 }],
          confidence: 0.95,
          note: '',
        }) } }] };
      },
    },
  );

  assert.equal(request.imageDataUrl, 'data:image/png;base64,iVBORw0KGgo=');
  assert.doesNotMatch(JSON.stringify(request), /https:\/\/cdn\.example/u);
  assert.equal(result.regions[0].translation, '服务');
});

test('platform image translation refuses remote URL fallback when browser byte access fails', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('permission denied'); };
  try {
    await assert.rejects(
      () => translateImage(
        { baseUrl: 'https://platform.example/api/reading', model: 'platform-reading-vision', language: 'zh-CN', visionReady: true },
        { title: 'Architecture' },
        { id: 'no-bytes', src: 'https://cdn.example/diagram.png', width: 100, height: 80, status: 'ready' },
        { requireImageBytes: true, fetchImageBytes: true, requestVision: async () => { throw new Error('must not run'); } },
      ),
      /平台不会抓取图片 URL/u,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unloaded images fail explicitly instead of being silently skipped', async () => {
  await assert.rejects(
    () => translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'pending', src: 'https://example.com/lazy.png', width: 0, height: 0, status: 'pending' },
    ),
    /尚未加载/u,
  );
});

test('low-confidence image OCR keeps a side translation instead of covering the original', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'tiny', translation: '不可靠', x: 1, y: 2, width: 20, height: 10 }],
      confidence: 0.5,
      fallbackTranslation: '这张图展示一个队列处理流程。',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'fallback', src: 'https://example.com/fallback.png', width: 320, height: 180, status: 'ready' },
    );
    assert.deepEqual(result.regions, []);
    assert.equal(result.fallbackText, '这张图展示一个队列处理流程。');
    assert.equal(result.fallbackRegions.length, 1);
    assert.deepEqual(result.fallbackRegions[0], { text: 'tiny', translation: '不可靠', x: 1, y: 2, width: 20, height: 10 });
    assert.match(result.note, /旁侧译文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('empty image fallback labels are discarded instead of rendered as blank fields', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [],
      confidence: 0.4,
      fallbackTranslation: '原文：\n译文：',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'blank-fallback', src: 'https://example.com/image.png', width: 320, height: 180, status: 'ready' },
    );
    assert.equal(result.fallbackText, '');
    assert.equal(result.fallbackRegions.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('high-confidence no-text images are completed without being marked for retry', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
    // A no-text classification is terminal and must not trigger the
    // ambiguous-result retry path.
    choices: [{ message: { content: JSON.stringify({
      hasReadableText: false,
      regions: [],
      confidence: 0.96,
      fallbackTranslation: '',
      note: '图片为装饰照片，没有可读文字。',
    }) } }],
    }), { status: 200 });
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'no-text-image', src: 'https://example.com/no-text-image.png', width: 100, height: 80, status: 'ready' },
    );
    assert.equal(result.noText, true);
    assert.equal(result.regions.length, 0);
    assert.equal(result.fallbackText, '');
    // A >=0.9 explicit no-text result is terminal; low confidence still retries.
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('repeated low-confidence no-text answers remain retryable', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      hasReadableText: false,
      regions: [],
      confidence: 0.85,
      fallbackTranslation: '',
      note: '可能没有可读文字。',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'low-confidence-no-text-repeat', src: 'https://example.com/uncertain.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.noText, false);
    assert.equal(result.keptOriginal, false);
    assert.match(result.note, /重试|未自动覆盖|未识别/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('unchanged technical identifiers stay in the original image without uncertain overlays', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [
        { text: 'MyApp', translation: 'MyApp（我的应用）', x: 80, y: 20, width: 260, height: 100 },
        { text: 'count', translation: 'count（计数）', x: 90, y: 120, width: 160, height: 60 },
      ],
      confidence: 0.98,
      fallbackTranslation: '',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'identifiers-only', src: 'https://example.com/diagram.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.equal(result.fallbackText, '');
    assert.equal(result.keptOriginal, true);
    assert.match(result.note, /保留原文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('high-confidence technical-only notes keep the original image without retry', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [],
      confidence: 0.97,
      note: '图中文字均为代码标识符与数值，按规则保留原文不做翻译。',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Code diagram' },
      { id: 'technical-note-only', src: 'https://example.com/technical-note-only.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.keptOriginal, true);
    assert.equal(result.noText, false);
    assert.equal(result.fallbackText, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image OCR maps downscaled model coordinates back to source pixels', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'Label', translation: '标签', x: 100, y: 50, width: 50, height: 20 }],
      confidence: 0.95,
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'scaled-image', src: 'https://example.com/scaled.png', width: 2_000, height: 1_000, modelWidth: 1_000, modelHeight: 500, status: 'ready' },
    );
    assert.deepEqual(result.regions[0], { text: 'Label', translation: '标签', x: 200, y: 100, width: 100, height: 40 });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('low-confidence no-text answers remain visible retryable results', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({
        hasReadableText: calls === 1 ? false : true,
        regions: [],
        confidence: 0.85,
        note: '可能是截图，但没有可靠定位。',
      }) } }],
    }), { status: 200 });
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'ambiguous-no-text', src: 'https://example.com/ambiguous.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.noText, false);
    assert.equal(result.regions.length, 0);
    assert.match(result.note, /未自动覆盖|未识别/u);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dense or overlong image regions fall back beside the original image', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{
        text: 'A very long explanatory label that does not fit',
        translation: '这是一个很长的解释标签，无法放入原位区域',
        x: 10, y: 10, width: 120, height: 24,
      }],
      confidence: 0.98,
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'dense-image', src: 'https://example.com/dense.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.match(result.fallbackText, /无法安全原位覆盖/u);
    assert.match(result.note, /旁侧译文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('chart axis and legend labels stay at their source positions when they fit', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [
        { text: 'Completion Time (ms)', translation: '完成时间（毫秒）', x: 18, y: 80, width: 22, height: 180 },
        { text: 'Competing Clients', translation: '竞争客户端数', x: 140, y: 320, width: 150, height: 22 },
        { text: 'Backoff Algorithm', translation: '退避算法', x: 410, y: 120, width: 120, height: 22 },
      ],
      confidence: 0.98,
      fallbackTranslation: '',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Chart' },
      { id: 'chart-labels', src: 'https://example.com/chart-labels.png', width: 640, height: 400, status: 'ready' },
    );
    assert.equal(result.regions.length, 3);
    assert.equal(result.fallbackRegions.length, 0);
    assert.equal(result.fallbackText, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('oversized OCR boxes fall back instead of covering surrounding diagram content', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'Application heading', translation: '应用标题组件', x: 20, y: 20, width: 420, height: 160 }],
      confidence: 0.99,
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'oversized-box', src: 'https://example.com/diagram.png', width: 800, height: 500, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.match(result.fallbackText, /应用标题组件/u);
    assert.match(result.note, /旁侧译文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('dense multi-region images use one side translation instead of many uncertain overlays', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: Array.from({ length: 5 }, (_, index) => ({
        text: `Label${index}`,
        translation: `标签${index}`,
        x: 10 + index * 20,
        y: 10 + index * 8,
        width: 50,
        height: 24,
      })),
      confidence: 0.98,
      fallbackTranslation: '',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'dense-multi-region', src: 'https://example.com/dense-many.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.match(result.fallbackText, /标签0/u);
    assert.match(result.note, /区域较多|旁侧译文/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('separated high-confidence image regions can remain inline', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [
        { text: 'Producer', translation: '生产者', x: 12, y: 18, width: 72, height: 18 },
        { text: 'Consumer', translation: '消费者', x: 360, y: 240, width: 78, height: 18 },
      ],
      confidence: 0.98,
      fallbackTranslation: '',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Diagram' },
      { id: 'separated-regions', src: 'https://example.com/separated-regions.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.regions.length, 2);
    assert.equal(result.fallbackText, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('numeric image labels remain in the original image', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{ text: '2500', translation: '250', x: 10, y: 10, width: 40, height: 18 }],
      confidence: 0.98,
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Chart' },
      { id: 'numeric-image', src: 'https://example.com/chart.png', width: 640, height: 360, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.equal(result.fallbackText, '');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('ambiguous image OCR gets one bounded second visual attempt', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const content = calls === 1
      ? JSON.stringify({ hasReadableText: true, regions: [], confidence: 0.9, note: '暂未定位' })
      : JSON.stringify({ hasReadableText: true, regions: [{ text: 'Dark label', translation: '深色标签', x: 1, y: 2, width: 30, height: 12 }], confidence: 0.9, note: '' });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'ambiguous-image', src: 'https://example.com/ambiguous-image.png', width: 100, height: 80, status: 'ready' },
    );
    assert.equal(calls, 2);
    assert.equal(result.visionAttempts, 2);
    assert.equal(result.regions.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image OCR rejects regions that extend outside the source image', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: JSON.stringify({
      regions: [{ text: 'edge', translation: '越界', x: 90, y: 2, width: 30, height: 10 }],
      confidence: 0.99,
      fallbackTranslation: '',
      note: '',
    }) } }],
  }), { status: 200 });
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Test' },
      { id: 'bounds', src: 'https://example.com/bounds.png', width: 100, height: 80, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.match(result.note, /未识别到|可靠定位/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('temporary task input keeps complete body and exposes inline image overflow', () => {
  const oversized = `data:image/svg+xml;base64,${'A'.repeat(8_100_000)}`;
  const bounded = boundTaskContext({
    url: 'https://example.com/long',
    body: 'x'.repeat(260_000),
    blocks: [{ id: 'long', kind: 'text', text: 'x'.repeat(14_000) }],
    images: [{ id: 'inline-only', dataUrl: oversized, width: 320, height: 120, status: 'ready' }],
  });
  assert.equal(bounded.body.length, 260_000);
  assert.equal(bounded.blocks[0].text.length, 12_000);
  assert.equal(bounded.images[0].dataUrl, null);
  assert.match(bounded.images[0].inputWarning, /没有可回退的 URL/u);
  assert.ok(bounded.taskWarnings.length >= 2);
});

test('whole-page translation preserves more than 1,024 blocks and the final table cell', () => {
  const sourceBlocks = Array.from({ length: 1_030 }, (_, index) => ({
    id: `block-${index}`,
    kind: 'text',
    text: `Technical section ${index} has enough content to be translated.`,
  }));
  sourceBlocks.push({ id: 'table-cell-last', kind: 'text', text: 'AI-native SDLC comparison' });
  const bounded = boundTaskContext({
    body: sourceBlocks.map((block) => block.text).join('\n\n'),
    blockCount: sourceBlocks.length,
    blocks: sourceBlocks,
  }, { preserveAllBlocks: true });

  assert.equal(bounded.blocks.length, 1_031);
  assert.equal(bounded.blocks.at(-1).id, 'table-cell-last');
  assert.equal(bounded.blocksTruncated, false);
});

test('whole-page translation preserves long blocks instead of silently clipping them', () => {
  const sourceBlocks = Array.from({ length: 1_030 }, (_, index) => ({
    id: `block-${index}`,
    kind: 'text',
    text: `Technical section ${index} has enough content to be translated.`,
  }));
  sourceBlocks[0].text = `Start ${'long technical content. '.repeat(700)}TAIL_SENTINEL`;
  const sourceBody = sourceBlocks.map((block) => block.text).join('\n\n');
  const bounded = boundTaskContext({
    body: sourceBody,
    blockCount: sourceBlocks.length,
    blocks: sourceBlocks,
  }, { preserveAllBlocks: true });

  assert.equal(bounded.blocks.length, 1_030);
  assert.equal(bounded.blockCount, 1_030);
  assert.equal(bounded.body, sourceBody);
  assert.equal(bounded.blocks[0].text, sourceBlocks[0].text);
  assert.equal(bounded.blocksTruncated, false);
  assert.equal(bounded.bodyTruncated, false);
});

test('translation chunks retain every source character and combine only a complete set', () => {
  const source = `Start. ${'long technical passage. '.repeat(900)}TAIL_SENTINEL`;
  const blocks = [{ id: 'long-paragraph', kind: 'text', text: source }];
  const parts = splitTranslationBlocks(blocks, 1_000);
  assert.ok(parts.length > 1);
  assert.ok(parts.every((part) => part.text.length <= 1_000));
  assert.equal(parts.map((part, index) => `${index ? part.separatorBefore : ''}${part.text}`).join(''), source);

  const translated = parts.map((part) => ({ ...part, text: `译${part.text}` }));
  const [combined] = combineTranslationParts(blocks, translated);
  assert.equal(combined.id, 'long-paragraph');
  assert.ok(combined.text.endsWith('TAIL_SENTINEL'));
  assert.equal(combined.text.length, source.length + parts.length);
  const [incomplete] = combineTranslationParts(blocks, translated.slice(1));
  assert.match(incomplete.error, /不完整/u);
});

test('local whole-page translation sends long paragraphs in complete model-sized chunks', async () => {
  const originalFetch = globalThis.fetch;
  const source = `Start. ${'complete long source sentence. '.repeat(500)}TAIL_SENTINEL`;
  const received = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const text = body.messages.at(-1).content.match(/<<<SOURCE_TEXT>>>\n([\s\S]*?)\n<<<END_SOURCE_TEXT>>>/u)?.[1] || '';
    received.push(text);
    return new Response(JSON.stringify({ choices: [{ message: { content: text } }] }), { status: 200 });
  };
  try {
    const results = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Long page' },
      [{ id: 'long', kind: 'text', text: source }],
    );
    assert.ok(received.length > 1);
    assert.ok(received.every((text) => text.length <= 3_000));
    assert.equal(results[0].id, 'long');
    assert.ok(results[0].text.endsWith('TAIL_SENTINEL'));
    assert.equal(results[0].text, source);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('local translation refuses to display a provider response marked as truncated', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({
    choices: [{ message: { content: 'partial translation' }, finish_reason: 'length' }],
  }), { status: 200 });
  try {
    const [result] = await translateBlocks(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Truncated response' },
      [{ id: 'truncated-local', kind: 'text', text: 'The source must not be hidden by a partial translation.' }],
    );
    assert.equal(result.text, '');
    assert.match(result.error, /输出达到长度上限/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image explanations send visual input and warn when page evidence is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (_url, options) => {
    request = JSON.parse(options.body);
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
      answer: '图中展示了一个请求进入队列后由消费者处理的流程。',
      evidence: [{ quote: '这句不在正文里', claim: '不应伪造证据。' }],
      background: '队列用于平滑生产者和消费者的速度差。',
      inference: '图中可能通过队列吸收突发流量。',
      limitations: ['仅凭图示无法确认队列容量。'],
    }) } }] }), { status: 200 });
  };
  try {
    const result = await explainImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret' },
      { title: 'Queues', body: 'The queue smooths bursts.' },
      { id: 'image-1', src: 'https://example.com/diagram.png', alt: '队列架构图', width: 640, height: 360 },
      '这张图的瓶颈在哪里？',
    );
    const content = request.messages[1].content;
    assert.equal(content.some((part) => part.type === 'image_url' && part.image_url.url === 'https://example.com/diagram.png'), true);
    assert.match(content.find((part) => part.type === 'text').text, /这张图的瓶颈在哪里/u);
    assert.equal(result.evidence.length, 0);
    assert.ok(result.warnings.some((warning) => /没有可核对的原文证据/u.test(warning)));
    assert.ok(result.warnings.some((warning) => /视觉输入/u.test(warning)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('image explanations support streaming structured answers', async () => {
  const originalFetch = globalThis.fetch;
  const deltas = [];
  globalThis.fetch = async (_url, options) => {
    assert.equal(JSON.parse(options.body).stream, true);
    const raw = JSON.stringify({ answer: '图中有两个服务。', evidence: [], limitations: [] });
    return new Response([
      `data: ${JSON.stringify({ choices: [{ delta: { content: raw.slice(0, 14) } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { content: raw.slice(14) } }] })}\n\n`,
      'data: [DONE]\n\n',
    ].join(''), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  try {
    const result = await explainImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', visionModel: 'vision-model', apiKey: 'secret' },
      { title: 'Services', body: 'A service receives requests.' },
      { id: 'image-stream', dataUrl: 'data:image/png;base64,AA==', alt: '服务图', width: 120, height: 80 },
      '',
      [],
      { onDelta: (text) => deltas.push(text) },
    );
    assert.equal(result.answer, '图中有两个服务。');
    assert.equal(deltas.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reading answers keep only exact source evidence and expose anchors', () => {
  const body = 'Bounded queues keep browser work responsive. Cancellation stops stale requests.';
  const result = parseReadingAnswer(JSON.stringify({
    answer: '队列限制工作量，取消可以释放过期请求。',
    evidence: [
      { quote: 'Bounded queues keep browser work responsive.', claim: '原文说明队列的作用。' },
      { quote: 'This sentence is not in the page.', claim: '不应进入证据。' },
    ],
    background: '需要理解取消语义。',
    inference: '这有助于控制模型成本。',
    limitations: ['未说明队列大小。'],
  }), {
    url: 'https://example.com/docs',
    body,
    selection: { quote: 'Bounded queues keep browser work responsive.', contentHash: 'a'.repeat(64) },
  });
  assert.equal(result.answer, '队列限制工作量，取消可以释放过期请求。');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.citations[0].anchor.startOffset, 0);
  assert.match(result.warnings[0], /无法在当前原文中/u);
});

test('reading evidence and verification notes stay compact for citation cards', () => {
  const quote = 'Evidence remains exact and linked to its source.';
  const result = parseReadingAnswer(JSON.stringify({
    answer: '结论见 [1]。',
    evidence: [{ quote, claim: 'c'.repeat(240) }],
    limitations: Array.from({ length: 6 }, () => 'l'.repeat(240)),
  }), { url: 'https://example.com/article', body: quote });

  assert.equal(result.evidence[0].claim.length, 160);
  assert.equal(result.evidence[0].anchor.quote, quote);
  assert.equal(result.limitations.length, 4);
  assert.ok(result.limitations.every((item) => item.length === 180));
});

test('reading answer normalization preserves Markdown block boundaries', () => {
  const markdown = '## 1. 结论\n\n有界队列限制并发工作量。[1]\n\n- 保持浏览器响应。\n- 取消过期请求。';
  const result = parseReadingAnswer(JSON.stringify({ answer: markdown, evidence: [] }), {
    url: 'https://example.com/article',
    body: '原文正文。',
  });

  assert.equal(result.answer, markdown);
});

test('ordinary prose still gets a selected-source citation', () => {
  const result = parseReadingAnswer('这是普通文本回答。', {
    url: 'https://example.com/docs',
    body: 'The selected source passage.',
    selection: { quote: 'The selected source passage.', contentHash: 'b'.repeat(64) },
  });
  assert.equal(result.structured, false);
  assert.equal(result.evidence[0].quote, 'The selected source passage.');
  assert.equal(result.citations.length, 1);
});

test('malformed structured output keeps the readable answer instead of exposing the JSON envelope', () => {
  const raw = String.raw`{"answer":"这段话说明 AI 写代码速度提高，但周边流程没有同步变化。","evidence":[{"quote":"The selected source passage.","claim":"原文说明流程没有同步变化。"}],"background":"背景中包含一个未转义的 ' 字符，导致整体 JSON 无法解析。}`;
  const result = parseReadingAnswer(raw, {
    url: 'https://example.com/docs',
    body: 'The selected source passage.',
    selection: { quote: 'The selected source passage.', contentHash: 'c'.repeat(64) },
  });
  assert.equal(result.answer, '这段话说明 AI 写代码速度提高，但周边流程没有同步变化。');
  assert.equal(result.structured, true);
  assert.equal(result.evidence[0].quote, 'The selected source passage.');
  assert.match(result.warnings[0], /结构化结果不完整/u);
  assert.doesNotMatch(result.answer, /"evidence"/u);
});

test('escaped or brace-less structured output recovers the answer and evidence', () => {
  const raw = String.raw`answer\":\"否。人工审批仍然保留在关键 gate。\",\"evidence\":[{\"quote\":\"The selected source passage.\",\"claim\":\"原文支持人工判断仍存在。\"}]}`;
  const result = parseReadingAnswer(raw, {
    url: 'https://example.com/docs',
    body: 'The selected source passage.',
    selection: { quote: 'The selected source passage.', contentHash: 'd'.repeat(64) },
  });
  assert.equal(result.answer, '否。人工审批仍然保留在关键 gate。');
  assert.equal(result.evidence.length, 1);
  assert.equal(result.warnings.length, 0);
  assert.doesNotMatch(result.answer, /evidence/u);
});

test('incomplete structured output never exposes JSON syntax as the answer', () => {
  const result = parseReadingAnswer('{"answer":"文章的核心结论是把 SDLC 改造成闭环', {
    url: 'https://example.com/docs',
    body: 'The selected source passage.',
  });
  assert.equal(result.answer, '文章的核心结论是把 SDLC 改造成闭环');
  assert.doesNotMatch(result.answer, /"answer"|evidence/u);
  assert.match(result.warnings[0], /结构化结果不完整/u);
});

test('incomplete structured output retries once before returning the answer', async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    const content = calls === 1
      ? '{"answer":"第一次输出被截断'
      : JSON.stringify({ answer: '第二次返回完整回答。', evidence: [], limitations: [] });
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  };
  try {
    const result = await explainSelection(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret' },
      { title: 'Docs', url: 'https://example.com/docs', body: 'The source passage.' },
      '请总结这段。',
      [],
      { maxTokens: 5000 },
    );
    assert.equal(calls, 2);
    assert.equal(result.answer, '第二次返回完整回答。');
    assert.match(result.warnings[0], /自动重试一次/u);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('local data can be cleared without relying on IndexedDB', async () => {
  await readerStore.setSetting('test', 'value');
  await readerStore.setSetting('provider', { baseUrl: 'https://example.com/v1', model: 'm', visionModel: 'v', language: 'zh-CN', apiKey: 'secret' });
  await readerStore.saveInsight({ title: 'T', url: 'https://example.com', quote: 'Q', apiKey: 'must-never-leak', nested: { token: 'also-secret' } });
  await readerStore.saveAnnotation({
    id: 'annotation-1',
    document: { url: 'https://example.com/docs', title: 'Docs', version: 'version-a' },
    anchor: { quote: 'Old evidence', contentHash: 'a'.repeat(64) },
    note: 'Check this later.',
    apiKey: 'must-never-leak',
  });
  await readerStore.saveJob({ id: 'job-1', documentUrl: 'https://example.com', kind: 'text', status: 'queued' });
  await readerStore.saveTaskInput('job-1', { url: 'https://example.com', body: 'temporary page input' });
  await readerStore.saveSession({ url: 'https://example.com/docs', title: 'Docs', version: 'version-a', answer: 'old evidence' });
  await readerStore.saveSession({ url: 'https://example.com/docs', title: 'Docs', version: 'version-b', answer: 'new evidence' });
  assert.equal(await readerStore.getSetting('test'), 'value');
  assert.equal((await readerStore.listInsights()).length, 1);
  assert.equal((await readerStore.listAnnotations()).length, 1);
  assert.equal((await readerStore.listJobs()).length, 1);
  assert.equal((await readerStore.getTaskInput('job-1')).body, 'temporary page input');
  assert.equal((await readerStore.getSession('https://example.com/docs', 'version-a')).answer, 'old evidence');
  assert.equal((await readerStore.getSession('https://example.com/docs', 'version-b')).answer, 'new evidence');
  assert.equal((await readerStore.getSession('https://example.com/docs')).answer, 'new evidence');
  const exported = await readerStore.exportData();
  assert.equal(Object.hasOwn(exported.settings.find((item) => item.id === 'provider').value, 'apiKey'), false);
  assert.equal(Object.hasOwn(exported, 'taskInputs'), false);
  assert.equal(JSON.stringify(exported).includes('must-never-leak'), false);
  assert.equal(JSON.stringify(exported).includes('also-secret'), false);
  assert.equal(exported.annotations[0].note, 'Check this later.');
  assert.equal(Object.hasOwn(exported.annotations[0], 'apiKey'), false);
  await readerStore.clearAll();
  assert.equal(await readerStore.getSetting('test'), null);
  assert.equal((await readerStore.listInsights()).length, 0);
  assert.equal((await readerStore.listAnnotations()).length, 0);
  assert.equal((await readerStore.listJobs()).length, 0);
  assert.equal(await readerStore.getTaskInput('job-1'), null);
  assert.equal(await readerStore.getSession('https://example.com/docs', 'version-a'), null);
});

test('session sync keys are stable per page version and differ across versions', async () => {
  await readerStore.clearAll();
  const first = await readerStore.getSessionSyncKey('https://example.com/docs', 'v1');
  const repeat = await readerStore.getSessionSyncKey('https://example.com/docs', 'v1');
  const changed = await readerStore.getSessionSyncKey('https://example.com/docs', 'v2');
  assert.match(first, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu);
  assert.equal(repeat, first);
  assert.notEqual(changed, first);
  await readerStore.clearAll();
});

test('page-version changes mark older sessions stale without changing their evidence', async () => {
  await readerStore.clearAll();
  await readerStore.saveSession({ url: 'https://example.com/docs', title: '旧讨论', version: 'v1', answer: 'old evidence', discussion: [{ role: 'user', content: '旧问题' }] });
  await readerStore.saveSession({ url: 'https://example.com/docs', title: '当前讨论', version: 'v2', answer: 'new evidence', discussion: [{ role: 'user', content: '新问题' }] });
  await readerStore.markSessionsStale('https://example.com/docs', 'v2');
  const oldSession = await readerStore.getSession('https://example.com/docs', 'v1');
  const currentSession = await readerStore.getSession('https://example.com/docs', 'v2');
  assert.equal(oldSession.stale, true);
  assert.equal(oldSession.answer, 'old evidence');
  assert.equal(currentSession.stale, undefined);
  await readerStore.clearAll();
});

test('animated images fail explicitly instead of being translated as a random frame', async () => {
  await assert.rejects(
    () => translateImage({ baseUrl: 'https://example.com/v1', model: 'text', visionModel: 'vision', apiKey: 'key', visionReady: true, language: 'zh-CN' }, { title: 'T' }, { id: 'gif-1', status: 'animated', src: 'https://example.com/diagram.gif', width: 400, height: 200 }),
    /动画图片只处理明确标记的静态帧/u,
  );
});

test('SVG text remains readable beside the original when rasterization is unavailable', async () => {
  const originalFetch = globalThis.fetch;
  await readerStore.clearCache();
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const system = body.messages.find((item) => item.role === 'system')?.content || '';
    assert.match(system, /SVG 图中提取出的文字/u);
    return new Response(JSON.stringify({ choices: [{ message: { content: '生产者\n有界队列' } }] }), { status: 200 });
  };
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'text', visionModel: 'vision', apiKey: 'key', visionReady: true, language: 'zh-CN' },
      { title: 'SVG diagram' },
      { id: 'svg-1', isSvg: true, svgText: 'Producer\nBounded Queue', dataUrl: 'data:image/svg+xml;base64,PHN2Zy8+', width: 720, height: 180, modelWidth: 720, modelHeight: 180, status: 'ready' },
    );
    assert.equal(result.regions.length, 0);
    assert.match(result.fallbackText, /生产者/u);
    assert.match(result.note, /旁侧译文/u);
  } finally {
    globalThis.fetch = originalFetch;
    await readerStore.clearCache();
  }
});

test('unloaded remote SVG is fetched, rasterized to PNG, and translated in platform-compatible form', async () => {
  const originalFetch = globalThis.fetch;
  const originalCreateImageBitmap = globalThis.createImageBitmap;
  const originalOffscreenCanvas = globalThis.OffscreenCanvas;
  const pngBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
  let submittedImage = '';
  globalThis.createImageBitmap = async () => ({ width: 640, height: 320, close() {} });
  globalThis.OffscreenCanvas = class {
    constructor(width, height) { this.width = width; this.height = height; }
    getContext() { return { clearRect() {}, drawImage() {} }; }
    async convertToBlob() { return new Blob([pngBytes], { type: 'image/png' }); }
  };
  globalThis.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url === 'https://example.com/lazy-diagram.svg') {
      return new Response('<svg xmlns="http://www.w3.org/2000/svg"/>', { status: 200, headers: { 'content-type': 'image/svg+xml' } });
    }
    if (url.startsWith('data:image/svg+xml')) return originalFetch(input, options);
    if (url.endsWith('/chat/completions')) {
      const body = JSON.parse(options.body);
      submittedImage = body.messages.at(-1).content.find((part) => part.type === 'image_url').image_url.url;
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({
        regions: [{ text: 'Bounded Queue', translation: '有界队列', x: 20, y: 20, width: 150, height: 32 }],
        confidence: 0.99,
        fallbackTranslation: '',
        note: '',
      }) } }] }), { status: 200 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  await readerStore.clearCache();
  try {
    const result = await translateImage(
      { baseUrl: 'https://example.com/v1', model: 'reader-model', apiKey: 'secret', visionReady: true, language: 'zh-CN' },
      { title: 'Lazy image test' },
      { id: 'lazy-svg', src: 'https://example.com/lazy-diagram.svg', width: 0, height: 0, status: 'pending' },
      { fetchImageBytes: true, requireImageBytes: true },
    );

    assert.match(submittedImage, /^data:image\/png;base64,/u);
    assert.equal(result.regions[0].translation, '有界队列');
    assert.equal(result.regions[0].x, 20);
    assert.equal(result.regions[0].width, 150);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalCreateImageBitmap === undefined) delete globalThis.createImageBitmap;
    else globalThis.createImageBitmap = originalCreateImageBitmap;
    if (originalOffscreenCanvas === undefined) delete globalThis.OffscreenCanvas;
    else globalThis.OffscreenCanvas = originalOffscreenCanvas;
    await readerStore.clearCache();
  }
});

test('local import preserves the existing API key and rejects malformed collections', async () => {
  await readerStore.clearAll();
  await readerStore.setSetting('provider', {
    baseUrl: 'https://example.com/v1',
    model: 'reader-model',
    visionModel: 'reader-vision',
    language: 'zh-CN',
    apiKey: 'local-secret',
  });
  await readerStore.importData({
    version: 2,
    settings: [{
      id: 'provider',
      value: {
        baseUrl: 'https://imported.example/v1',
        model: 'imported-model',
        apiKey: 'attacker-controlled-key',
      },
    }],
    sessions: [
      { url: 'https://example.com/docs', title: 'Imported docs', version: 'v1', answer: 'saved answer' },
      { url: 'javascript:alert(1)', title: 'must be ignored', version: 'bad' },
    ],
    insights: [
      { url: 'https://example.com/docs', title: 'Imported insight', quote: 'Exact source quote', tags: ['one', 2, 'two'] },
      { url: 'https://example.com/docs', title: 'missing quote' },
    ],
    annotations: [
      {
        id: 'imported-annotation',
        document: { url: 'https://example.com/docs', title: 'Imported docs', version: 'v1' },
        anchor: { quote: 'Exact source quote', prefix: '', suffix: '' },
        note: 'Imported note',
      },
      {
        id: 'invalid-annotation',
        document: { url: 'javascript:alert(1)', title: 'bad' },
        anchor: { quote: 'must be ignored' },
      },
    ],
    taskInputs: [{ id: 'should-not-import', context: { body: 'temporary' } }],
  });
  const provider = await readerStore.getSetting('provider');
  assert.equal(provider.apiKey, 'local-secret');
  assert.equal(provider.model, 'imported-model');
  assert.equal((await readerStore.getSession('https://example.com/docs', 'v1')).answer, 'saved answer');
  assert.equal((await readerStore.listInsights()).length, 1);
  assert.equal((await readerStore.listAnnotations()).length, 1);
  assert.equal((await readerStore.listAnnotations())[0].note, 'Imported note');
  assert.deepEqual((await readerStore.listInsights())[0].tags, ['one', 'two']);
  assert.equal(await readerStore.getTaskInput('should-not-import'), null);
  await assert.rejects(() => readerStore.importData({ version: 2, sessions: {} }), /会话导入格式无效/u);
  await readerStore.clearAll();
});

test('incremental translation keeps old failures until an item resolves', () => {
  const failures = mergeTranslationFailures(
    [{ id: 'block-1', kind: 'text', error: '第一次失败' }, { id: 'image-1', kind: 'image', error: '图片失败' }],
    [{ id: 'block-2', kind: 'text', error: '动态段落失败' }],
    ['block-1'],
  );
  assert.deepEqual(failures.map((item) => item.id), ['image-1', 'block-2']);
  assert.deepEqual(mergeProcessedIds(['block-1'], ['block-1', 'block-3']), ['block-1', 'block-3']);
});

test('a complete document snapshot retires failures for images outside the current article', () => {
  const previous = [
    { id: 'footer-decoration', kind: 'image', error: 'Old ornament failed' },
    { id: 'diagram', kind: 'image', error: 'Diagram still needs retry' },
    { id: 'paragraph', kind: 'text', error: 'Text still needs retry' },
  ];
  const context = { full: true, images: [{ id: 'diagram' }], imageCandidateCount: 1, imageTruncated: false };
  const result = mergeTranslationFailures(previous, [], [], context);
  assert.deepEqual(result.map((item) => item.id), ['diagram', 'paragraph']);
  assert.equal(previous.length, 3, 'reconciliation must not mutate the stored input');
  assert.deepEqual(mergeTranslationFailures(previous, [], [], { ...context, images: [], imageCandidateCount: 0 }).map((item) => item.id), ['paragraph']);
});

test('partial, selected, or truncated image snapshots preserve earlier failures', () => {
  const previous = [{ id: 'not-in-snapshot', kind: 'image', error: 'Still retryable' }];
  const complete = { full: true, images: [], imageCandidateCount: 0, imageTruncated: false };
  for (const context of [
    {},
    { ...complete, full: false },
    { ...complete, scope: 'selection' },
    { ...complete, imageTruncated: true },
    { ...complete, imageTruncated: undefined },
    { ...complete, imageCandidateCount: undefined },
    { ...complete, imageCandidateCount: 41 },
    { ...complete, images: undefined },
  ]) {
    assert.deepEqual(mergeTranslationFailures(previous, [], [], context), previous);
  }
});


test('plain Markdown citations recover only exact source quotes and tolerate emphasis', () => {
  const quote = 'A combined coffee/tea pot that is temporarily out of coffee should instead return 503.';
  const context = { body: quote, url: 'https://example.com/article', contentHash: 'current' };
  const result = parseReadingAnswer('原文："A combined coffee/tea pot that is **temporarily** out of coffee should instead return 503."', context);
  assert.equal(result.evidence.length, 1);
  assert.equal(result.evidence[0].quote, quote);
  assert.equal(result.evidence[0].anchor.contentHash, 'current');
  assert.equal(parseReadingAnswer('原文："A combined coffee/tea pot should always return 418."', context).evidence.length, 0);
});


test('unescaped quotes inside a complete answer do not leak the JSON envelope or cut off the explanation', async () => {
  const { readingAnswerText } = await import('./reader-core.js');
  const raw = String.raw`{ "answer": "418 是永久拒绝，503 则用于"暂时缺咖啡"这种临时不可用场景。\n\n> \"A combined coffee/tea pot that is temporarily out of coffee should instead return 503.\"", "evidence": [{"quote":"A combined coffee/tea pot that is temporarily out of coffee should instead return 503."}], "background":"", "inference":"", "limitations":[] }`;
  const displayed = readingAnswerText(raw);
  assert.match(displayed, /"暂时缺咖啡"这种临时不可用场景/);
  assert.match(displayed, /should instead return 503/);
  assert.doesNotMatch(displayed, /"answer":|"evidence":/);
  assert.equal(readingAnswerText('An ordinary Markdown answer.'), 'An ordinary Markdown answer.');
  assert.equal(readingAnswerText('API example: {"answer":"example"}'), 'API example: {"answer":"example"}');
});

test('platform selection translation envelopes display only the translated text', async () => {
  const { readingAnswerText } = await import('./reader-core.js');
  const raw = JSON.stringify({ translation: 'Read on the original webpage.\nDiscuss in the sidebar.' });
  assert.equal(readingAnswerText(raw), 'Read on the original webpage.\nDiscuss in the sidebar.');
  assert.equal(parseReadingAnswer(raw, { body: '在原网页阅读', url: 'https://example.com' }).answer, 'Read on the original webpage.\nDiscuss in the sidebar.');
  assert.equal(readingAnswerText('API example: {"translation":"example"}'), 'API example: {"translation":"example"}');
});

test('partial batch results preserve valid paragraphs and retry only missing or duplicate IDs', async () => {
  const originalFetch = globalThis.fetch;
  const singles = [];
  globalThis.fetch = async (_url, options) => {
    const content = JSON.parse(options.body).messages.at(-1).content;
    let answer;
    if (content.includes('<<<TRANSLATION_BATCH>>>')) {
      answer = JSON.stringify({ translations: [
        { id: 'block-0', text: '有效译文' },
        { id: 'block-1', text: '冲突甲' },
        { id: 'block-1', text: '冲突乙' },
        { id: 'invented-id', text: '不属于原文' },
      ] });
    } else {
      const source = content.match(/<<<SOURCE_TEXT>>>\n([\s\S]*?)\n<<<END_SOURCE_TEXT>>>/u)[1];
      singles.push(source);
      answer = `补译：${source}`;
    }
    return Response.json({ choices: [{ message: { content: answer } }] });
  };
  try {
    const blocks = ['Valid source', 'Duplicated source', 'Missing source'].map((text, index) => ({ id: `partial-${index}`, text }));
    const emitted = [];
    const results = await translateBlocks(
      { baseUrl: 'https://partial.test/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Partial recovery test', blocks }, blocks, { onResult: item => emitted.push(item.id) },
    );
    assert.deepEqual(singles.sort(), ['Duplicated source', 'Missing source']);
    assert.equal(results[0].text, '有效译文');
    assert.ok(results.every(item => item.text && !item.error));
    assert.equal(new Set(emitted).size, 3);
    assert.equal(emitted.length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('malformed batch retries run concurrently within the configured limit', async () => {
  const originalFetch = globalThis.fetch;
  let active = 0;
  let peak = 0;
  const started = [];
  globalThis.fetch = async (_url, options) => {
    const content = JSON.parse(options.body).messages.at(-1).content;
    if (content.includes('<<<TRANSLATION_BATCH>>>')) return Response.json({ choices: [{ message: { content: '{}' } }] });
    const source = content.match(/<<<SOURCE_TEXT>>>\n([\s\S]*?)\n<<<END_SOURCE_TEXT>>>/u)[1];
    started.push(source);
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setTimeout(resolve, 10));
    active -= 1;
    return Response.json({ choices: [{ message: { content: `译文：${source}` } }] });
  };
  try {
    const blocks = Array.from({ length: 8 }, (_, i) => ({ id: `parallel-${i}`, text: `Bounded retry source ${i}` }));
    const results = await translateBlocks(
      { baseUrl: 'https://bounded.test/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Bounded retries' }, blocks, { concurrency: 3 },
    );
    assert.equal(peak, 3);
    assert.equal(started.length, 8);
    assert.ok(results.every(item => item.text && !item.error));
  } finally { globalThis.fetch = originalFetch; }
});

test('a long page paints its leading batch while later batches are still pending, with article context intact', async () => {
  const originalFetch = globalThis.fetch;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let firstPaint;
  const painted = new Promise(resolve => { firstPaint = resolve; });
  const batches = [];
  const blocks = Array.from({ length: 30 }, (_, i) => ({ id: `early-${i}`, text: `Paragraph ${i}: ${'technical content '.repeat(12)}` }));
  globalThis.fetch = async (_url, options) => {
    const content = JSON.parse(options.body).messages.at(-1).content;
    const batch = JSON.parse(content.split('<<<TRANSLATION_BATCH>>>\n')[1]).blocks;
    assert.match(JSON.parse(options.body).messages[0].content, /Architecture context/);
    batches.push(batch);
    if (!batch[0].text.startsWith('Paragraph 0:')) await gate;
    return Response.json({ choices: [{ message: { content: JSON.stringify({ translations: batch.map(item => ({ id: item.id, text: `译文：${item.text}` })) }) } }] });
  };
  try {
    const task = translateBlocks(
      { baseUrl: 'https://early.test/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Architecture context', blocks }, blocks,
      { onResult: item => { if (item.id === 'early-0') firstPaint(); } },
    );
    await Promise.race([painted, new Promise((_, reject) => setTimeout(() => reject(new Error('first batch waited for tail')), 1000).unref())]);
    assert.ok(batches[0].reduce((sum, item) => sum + item.text.length, 0) <= 600);
    release();
    const results = await task;
    assert.equal(results.length, blocks.length);
    assert.ok(results.every(item => item.text && !item.error));
  } finally { release(); globalThis.fetch = originalFetch; }
});

test('M3.1 standalone translation uses the platform low-effort policy in both protocols without leaking it to other models', async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    return Response.json(body.system
      ? { content: [{ type: 'text', text: '忠实译文' }] }
      : { choices: [{ message: { content: '忠实译文' } }] });
  };
  try {
    for (const [model, protocol] of [['MiniMax-M3.1', 'openai'], ['MiniMax-M3.1', 'anthropic'], ['another-model', 'openai']]) {
      await translateBlocks(
        { baseUrl: 'https://effort.test/v1', model, providerKind: protocol === 'anthropic' ? 'custom-anthropic' : 'custom', apiKey: 'secret', language: 'zh-CN' },
        { title: 'Effort policy' }, [{ id: 'effort', text: `Translate policy ${protocol} ${model}` }],
      );
    }
    assert.equal(requests[0].reasoning_effort, 'low');
    assert.equal(requests[0].max_completion_tokens, 6000);
    assert.equal(requests[0].max_tokens, undefined);
    assert.deepEqual(requests[1].output_config, { effort: 'low' });
    assert.equal(requests[1].max_tokens, 6000);
    assert.equal(requests[2].reasoning_effort, undefined);
    assert.equal(requests[2].max_tokens, 6000);
  } finally { globalThis.fetch = originalFetch; }
});

test('cancelling a failed batch never starts its queued per-paragraph retries', async () => {
  const originalFetch = globalThis.fetch;
  const controller = new AbortController();
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    controller.abort();
    return Response.json({ choices: [{ message: { content: 'invalid JSON' } }] });
  };
  try {
    await assert.rejects(translateBlocks(
      { baseUrl: 'https://abort-queue.test/v1', model: 'reader-model', apiKey: 'secret', language: 'zh-CN' },
      { title: 'Abort retry queue' },
      [{ id: 'a', text: 'First cancellable paragraph' }, { id: 'b', text: 'Second cancellable paragraph' }],
      { signal: controller.signal },
    ), { name: 'AbortError' });
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test('citation transcript formats answer and evidence as bounded Markdown', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  const text = answerCitationText({
    answer: '## 结论\n\n有界队列保护内存。[1][2]',
    evidence: [
      { quote: 'A bounded queue protects memory.', claim: '这条 claim 不应进入剪贴板', url: 'https://example.com/a?x=1#frag' },
      { quote: '   ' },
      { quote: 'The worker rejects stale work.', anchor: { quote: 'The worker rejects stale work.' } },
    ],
  }, { url: 'https://example.com/article' });
  const lines = text.split('\n');
  assert.ok(text.startsWith('## 结论\n\n有界队列保护内存。[1][2]'), 'the answer body stays untouched Markdown');
  assert.ok(lines.includes('## 原文证据'));
  assert.ok(lines.includes('[1] “A bounded queue protects memory.” — <https://example.com/a?x=1#frag>'));
  assert.ok(lines.includes('[3] “The worker rejects stale work.” — <https://example.com/article>'), 'quote links fall back to the page URL');
  assert.ok(!text.includes('这条 claim'), 'claims are not copied: a citation stays a quotation');
  assert.ok(!lines.some((line) => line.startsWith('[2]')), 'blank quotes are skipped without renumbering the rest');
});

test('citation transcript omits the evidence heading when nothing is citable', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  assert.equal(answerCitationText({ answer: 'Only the answer.' }), 'Only the answer.');
  assert.equal(answerCitationText({ answer: 'Only the answer.', evidence: [] }), 'Only the answer.');
  assert.equal(answerCitationText({ answer: 'Only the answer.', evidence: [{ quote: '  ' }, {}] }), 'Only the answer.');
  assert.equal(answerCitationText({}), '');
  assert.equal(
    answerCitationText({ answer: 'A', evidence: [{ quote: 'Q', url: 'javascript:alert(1)' }] }),
    'A\n\n## 原文证据\n\n[1] “Q”',
    'non-HTTP evidence URLs are dropped instead of becoming a link',
  );
});

test('citation transcript escapes Markdown in quotes but not in the answer', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  const text = answerCitationText({
    answer: 'Use `**bold**` and [a](b).',
    evidence: [{ quote: 'Call `a*b_c[d]` <b> & [x](javascript:alert(1))', url: 'https://example.com/path_(x)' }],
  });
  assert.ok(text.startsWith('Use `**bold**` and [a](b).'), 'the answer is already Markdown and must not be escaped');
  assert.ok(text.includes('“Call \\`a\\*b\\_c\\[d\\]\\` \\<b\\> & \\[x\\](javascript:alert(1))”'));
  assert.ok(!/(?<!\\)\]\(/u.test(text.split('\n').find((line) => line.startsWith('[1]'))), 'escaped brackets cannot form a link');
  assert.ok(!text.includes('<b>'), 'escaped angle brackets cannot form HTML');
  assert.ok(text.includes('<https://example.com/path_(x)>'));
});

test('citation transcript truncates within the requested character budget', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  const long = answerCitationText({ answer: 'A'.repeat(12_500), evidence: [{ quote: 'Q1' }, { quote: 'Q2' }] });
  assert.ok(long.length <= 12_000, `default limit must hold, got ${long.length}`);
  assert.match(long, /…（回答超过 12000 字符上限，已截断）/u);
  assert.match(long, /…（证据较多，已截断：0 \/ 2 条）/u, 'a truncated answer still states that its evidence was dropped');

  const clippedAnswer = answerCitationText({ answer: 'B'.repeat(500) }, { maxChars: 200 });
  assert.ok(clippedAnswer.length <= 200);
  assert.equal(clippedAnswer.split('\n\n').at(-1), '…（回答超过 200 字符上限，已截断）');

  const clippedEvidence = answerCitationText({
    answer: 'Answer',
    evidence: Array.from({ length: 4 }, (_, index) => ({ quote: `Quote ${index + 1} ${'x'.repeat(40)}`, url: 'https://example.com/a' })),
  }, { maxChars: 220 });
  assert.ok(clippedEvidence.length <= 220, `evidence budget must hold, got ${clippedEvidence.length}`);
  assert.match(clippedEvidence, /…（证据较多，已截断：\d+ \/ 4 条）/u);
});

test('citation transcript heading follows the injected translator', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  const text = answerCitationText(
    { answer: 'Answer', evidence: [{ quote: 'Q' }] },
    { translate: (message, ...values) => (message === '原文证据' ? 'Source evidence' : message.replace(/\{(\d+)\}/gu, (_, index) => String(values[Number(index)] ?? ''))) },
  );
  assert.match(text, /^Answer\n\n## Source evidence\n\n\[1\] “Q”$/u);
});

test('citation transcript tolerates partially valid evidence shapes', async () => {
  const { answerCitationText } = await import('./reader-core.js');
  assert.equal(answerCitationText({ answer: 'A', evidence: 'not-an-array' }), 'A');
  const text = answerCitationText({
    answer: 'A',
    evidence: [null, { claim: 'no quote' }, 42, { quote: 'Kept', anchor: { quote: 'Kept' } }],
  });
  assert.equal(text, 'A\n\n## 原文证据\n\n[4] “Kept”', 'an anchor without a URL still prints the quote, just without a link');
  assert.equal(answerCitationText({ answer: 'A', evidence: [{ quote: 'Q', anchor: { quote: 'Q' } }] }, { url: 'https://example.com/p' }),
    'A\n\n## 原文证据\n\n[1] “Q” — <https://example.com/p>');
});
