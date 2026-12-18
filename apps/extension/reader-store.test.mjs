import test from 'node:test';
import assert from 'node:assert/strict';
import { readerStore } from './reader-store.js';

const turn = index => [{ role: 'user', content: `Question ${index}` }, { role: 'assistant', content: `Answer ${index}` }];

test('reading the same article restores all turns across versioned snapshots without duplicates', async () => {
  const url = 'https://history.test/article';
  const first = turn(1);
  const second = [...first, ...turn(2)];
  await readerStore.saveSession({ url, version: 'v1', discussion: first, answer: 'Answer 1' });
  await readerStore.saveSession({ url, version: 'v2', discussion: second, answer: 'Answer 2' });
  await readerStore.saveSession({ url, version: 'v3', discussion: [], answer: '' });
  const restored = await readerStore.getReadingSession(url, 'v3');
  assert.deepEqual(restored.discussion, second);
  assert.equal(restored.stale, true);
  assert.equal(restored.answer, 'Answer 2');
  assert.equal(await readerStore.getReadingSession('https://other.test/article', 'v3'), null);
});

test('conversation persistence retains more than ten turns and never creates a saved insight', async () => {
  const url = 'https://history.test/long';
  const discussion = Array.from({ length: 16 }, (_, index) => turn(index)).flat();
  const before = (await readerStore.listInsights()).length;
  await readerStore.saveSession({ url, version: 'v1', discussion, answer: 'Answer 15' });
  await readerStore.saveSession({ url, version: 'v1', discussion: [], answer: '' });
  assert.equal((await readerStore.getReadingSession(url, 'v1')).discussion.length, 32);
  assert.equal((await readerStore.listInsights()).length, before);
});

const radarId = '10000000-0000-4000-8000-000000000001';
const researchId = '10000000-0000-4000-8000-000000000002';

test('one saved record owns both its excerpt and optional highlight through edits and export', async () => {
  const url = 'https://unified.test/article';
  const document = { url, title: 'Unified', version: 'a'.repeat(64) };
  const anchor = { quote: 'Original excerpt', startOffset: 0, endOffset: 16, contentHash: document.version };
  const record = await readerStore.saveInsight({ id: 'unified', url, document, quote: anchor.quote, anchor, highlight: true, note: 'Note', aiAnswer: 'AI', tags: ['tag'] });
  assert.equal((await readerStore.findInsightForSource(record)).id, record.id);
  assert.equal((await readerStore.listAnnotations()).filter(item => item.insightId === record.id).length, 1);
  const exported = await readerStore.exportData();
  assert.equal(exported.insights.filter(item => item.id === record.id).length, 1);
  assert.equal(exported.annotations.filter(item => item.id === record.id).length, 0);
  await readerStore.importData(exported);
  assert.equal((await readerStore.listAnnotations()).find(item => item.insightId === record.id).note, 'Note');
  await readerStore.saveInsight({ ...record, highlight: false });
  assert.equal((await readerStore.listAnnotations()).some(item => item.insightId === record.id), false);
  await readerStore.saveInsight({ ...record, quote: 'Edited excerpt' });
  assert.equal((await readerStore.listAnnotations()).some(item => item.insightId === record.id), false);
  await readerStore.deleteInsight(record.id);
  assert.equal((await readerStore.listAnnotations()).some(item => item.insightId === record.id), false);
});

test('editing a legacy annotation preserves its identity and data in the unified record', async () => {
  const document = { url: 'https://legacy.test/article', title: 'Legacy', version: 'b'.repeat(64) };
  const anchor = { quote: 'Legacy excerpt', contentHash: document.version };
  await readerStore.saveAnnotation({ id: 'legacy', document, anchor, note: 'Legacy note' });
  const record = await readerStore.saveInsight({ id: 'legacy', url: document.url, document, anchor, quote: anchor.quote, note: 'Updated note', highlight: true }, { legacyAnnotationId: 'legacy' });
  const data = await readerStore.exportData();
  assert.equal(data.annotations.some(item => item.id === record.id), false);
  assert.equal(data.insights.find(item => item.id === record.id).note, 'Updated note');
  assert.equal((await readerStore.listAnnotations()).filter(item => item.id === record.id).length, 1);
  await readerStore.deleteInsight(record.id);
});

test('knowledge identity drops only known tracking and reader hints, not session or page identity', () => {
  const base = 'https://recall.test/article?a=1&b=2';
  assert.equal(readerStore.knowledgePageKey(`${base}&utm_source=radar&fbclid=click&gclid=ad&deep-research-summary=${radarId}#section`), base);
  assert.equal(readerStore.knowledgePageKey('https://recall.test/article?b=2&a=1'), base);
  assert.notEqual(readerStore.knowledgePageKey(`${base}&page=2`), base);
  assert.notEqual(readerStore.pageKey(`${base}&utm_source=radar`), readerStore.pageKey(base));
  for (const url of ['javascript:alert(1)', 'file:///article', 'https://user:secret@recall.test/article', 'not a url', null]) {
    assert.equal(readerStore.knowledgePageKey(url), '');
  }
});

test('radar provenance is explicit, same-page only and frozen at capture', async () => {
  const context = { url: 'https://capture.test/a', radarSummaryId: radarId };
  const captured = readerStore.captureInsightSource({ url: `${context.url}?utm_source=radar#section`, quote: 'Excerpt' }, context);
  context.url = 'https://capture.test/b';
  context.radarSummaryId = researchId;
  assert.equal(captured.radarSummaryId, radarId);
  assert.equal(readerStore.captureInsightSource({ url: 'https://capture.test/a' }, context).radarSummaryId, undefined);
  assert.equal(readerStore.captureInsightSource({ url: context.url, radarSummaryId: undefined }, context).radarSummaryId, undefined);
  assert.equal(readerStore.captureInsightSource({ url: context.url, radarSummaryId: radarId }, context).radarSummaryId, radarId);
  const invalid = await readerStore.saveInsight({ id: 'invalid-radar', url: context.url, quote: 'Excerpt', radarSummaryId: 'not-a-uuid' });
  assert.equal(invalid.radarSummaryId, undefined);
});

test('same-page recall returns at most three confirmed records, labels stale versions, never promotes session answers', async () => {
  const url = 'https://confirmed.test/article?item=1';
  await readerStore.saveSession({ url, version: 'v2', answer: 'Unconfirmed AI answer', discussion: turn(1) });
  assert.deepEqual(await readerStore.listPageKnowledge(url), []);
  await readerStore.saveInsight({ id: 'confirmed-ai', url, document: { url, version: 'v1' }, quote: 'Evidence', aiAnswer: 'Confirmed AI conclusion' });
  await readerStore.saveAnnotation({ id: 'confirmed-note', document: { url, version: 'v1' }, anchor: { quote: 'Original' }, note: 'My note' });
  await readerStore.saveInsight({ id: 'different-page', url: `${url}&page=2`, quote: 'Other page' });
  const remote = Array.from({ length: 4 }, (_, i) => ({
    id: `20000000-0000-4000-8000-00000000000${i}`, url: `${url}&utm_medium=reader#intro`,
    title: `Saved ${i}`, conclusion: `Confirmed ${i}`, status: 'draft', updatedAt: '2020-01-01T00:00:00Z',
  }));
  const items = await readerStore.listPageKnowledge(`${url}#intro`, { version: 'v2', platformItems: remote, origin: 'https://platform.test' });
  assert.equal(items.length, 3);
  assert.equal(items.find(item => item.id === 'confirmed-ai').aiAnswer, 'Confirmed AI conclusion');
  assert.equal(items.find(item => item.id === 'confirmed-note').note, 'My note');
  assert.ok(items.filter(item => item.kind !== 'platform').every(item => item.stale));
  assert.ok(items.every(item => !String(item.quote).includes('Other page')));
  assert.deepEqual(await readerStore.listPageKnowledge('https://confirmed.test/other', { platformItems: remote, origin: 'https://platform.test' }), []);
});

test('platform links merge into the current insight, deduplicate recall and disappear when disconnected', async () => {
  const url = 'https://linked.test/article';
  await readerStore.saveInsight({ id: 'linked', url, quote: 'Original' });
  await readerStore.saveInsight({ id: 'linked', url, quote: 'Edited while sync was in flight', radarSummaryId: radarId });
  const linked = await readerStore.linkInsightToPlatform('linked', researchId, 'https://platform.test/');
  assert.equal(linked.quote, 'Edited while sync was in flight');
  assert.equal(linked.radarSummaryId, radarId);
  assert.equal(linked.platformResearchId, researchId);
  assert.equal(linked.platformOrigin, 'https://platform.test');
  const platformItems = [
    { id: researchId, url, conclusion: 'Synced copy', status: 'draft' },
    { id: radarId, url, conclusion: 'Archived', status: 'archived' },
  ];
  const connected = await readerStore.listPageKnowledge(url, { platformItems, origin: 'https://platform.test' });
  assert.equal(connected.length, 1);
  assert.equal(connected[0].platformResearchId, researchId);
  for (const origin of ['', 'https://other-platform.test']) {
    const disconnected = await readerStore.listPageKnowledge(url, { platformItems: origin ? [] : platformItems, origin });
    assert.equal(disconnected.length, 1);
    assert.equal(disconnected[0].platformResearchId, undefined);
  }
  await readerStore.deleteInsight('linked');
  assert.equal(await readerStore.linkInsightToPlatform('linked', researchId, 'https://platform.test'), null);
  assert.equal(await readerStore.linkInsightToPlatform('invalid-radar', 'not-a-uuid', 'https://platform.test'), null);
});

test('bulk translation cache retains the newest 10k entries and supports an ordered sparse read', async () => {
  await readerStore.clearCache();
  const entries = Array.from({ length: 10020 }, (_, i) => ({ key: `bulk-${i}`, value: `Translation ${i}` }));
  await readerStore.cacheTranslations(entries);
  const cache = await readerStore.getCachedTranslations(['bulk-0', 'bulk-19', 'bulk-20', 'bulk-10019', 'absent']);
  assert.deepEqual([...cache.values()], [null, null, 'Translation 20', 'Translation 10019', null]);
  assert.equal((await readerStore.exportData()).cache, undefined);
  await readerStore.clearCache();
});

test('tag maintenance updates every matching insight without touching updatedAt', async () => {
  const base = { url: 'https://tags.test/article', document: { url: 'https://tags.test/article', title: 'Tags' }, quote: 'Quote', anchor: { quote: 'Quote' } };
  const first = await readerStore.saveInsight({ ...base, id: 'tags-1', tags: ['React', 'performance'] });
  const second = await readerStore.saveInsight({ ...base, id: 'tags-2', tags: ['performance'] });
  const renamed = await readerStore.updateInsightTags({ renameFrom: 'react', renameTo: 'React 19' });
  assert.equal(renamed, 1);
  assert.deepEqual((await readerStore.getInsight('tags-1')).tags, ['React 19', 'performance']);
  assert.equal((await readerStore.getInsight('tags-1')).updatedAt, first.updatedAt);
  const removed = await readerStore.updateInsightTags({ remove: 'PERFORMANCE' });
  assert.equal(removed, 2);
  assert.deepEqual((await readerStore.getInsight('tags-1')).tags, ['React 19']);
  assert.deepEqual((await readerStore.getInsight('tags-2')).tags, []);
  assert.equal((await readerStore.getInsight('tags-2')).updatedAt, second.updatedAt);
  assert.equal(await readerStore.updateInsightTags({ remove: 'missing' }), 0);
});

test('tag maintenance cannot overwrite concurrent note edits or revive concurrently deleted insights', async () => {
  for (const operation of ['edit', 'delete', 'link']) {
    const prefix = `tag-race-${operation}`;
    for (let i = 0; i < 20; i += 1) {
      await readerStore.saveInsight({ id: `${prefix}-${i}`, url: 'https://tags.test/race', note: 'before', tags: [prefix] });
    }
    const id = `${prefix}-19`;
    const rename = readerStore.updateInsightTags({ renameFrom: prefix, renameTo: `${prefix}-renamed` });
    if (operation === 'delete') await readerStore.deleteInsight(id);
    if (operation === 'edit') await readerStore.saveInsight({ id, url: 'https://tags.test/race', note: 'after', tags: [prefix] });
    if (operation === 'link') await readerStore.linkInsightToPlatform(id, researchId, 'https://platform.test');
    await rename;
    const record = await readerStore.getInsight(id);
    if (operation === 'delete') assert.equal(record, null);
    if (operation === 'edit') assert.equal(record.note, 'after');
    if (operation === 'link') assert.equal(record.platformResearchId, researchId);
    for (let i = 0; i < 20; i += 1) await readerStore.deleteInsight(`${prefix}-${i}`);
  }
});

test('getReadingSession preserves per-turn structured evidence across multi-turn conversations', async () => {
  const url = 'https://structured.test/article';
  const turn1User = { id: 't1:user', role: 'user', content: 'First question', scopeLabel: '选段' };
  const turn1Assistant = {
    id: 't1:assistant',
    role: 'assistant',
    content: 'First answer',
    structured: {
      answer: 'First answer',
      evidence: [{ quote: 'Quote one', claim: 'Claim one' }],
      background: 'Background one',
      inference: 'Inference one',
      limitations: ['Limitation one'],
      warnings: ['Warning one'],
    },
  };
  const turn2User = { id: 't2:user', role: 'user', content: 'Second question', scopeLabel: '整篇' };
  const turn2Assistant = {
    id: 't2:assistant',
    role: 'assistant',
    content: 'Second answer',
    structured: {
      answer: 'Second answer',
      evidence: [{ quote: 'Quote two', claim: 'Claim two' }],
      background: 'Background two',
      inference: 'Inference two',
      limitations: ['Limitation two'],
      warnings: [],
    },
  };

  await readerStore.saveSession({
    url,
    version: 'v1',
    discussion: [turn1User, turn1Assistant],
    answer: 'First answer',
    answerStructured: turn1Assistant.structured,
  });
  await readerStore.saveSession({
    url,
    version: 'v1',
    discussion: [
      { id: 't1:user', role: 'user', content: 'First question' },
      { id: 't1:assistant', role: 'assistant', content: 'First answer' },
      turn2User,
      turn2Assistant,
    ],
    answer: 'Second answer',
    answerStructured: turn2Assistant.structured,
  });

  const restored = await readerStore.getReadingSession(url, 'v1');
  assert.equal(restored.discussion.length, 4);
  assert.equal(restored.discussion[0].scopeLabel, '选段');
  assert.deepEqual(restored.discussion[1].structured, turn1Assistant.structured);
  assert.equal(restored.discussion[2].scopeLabel, '整篇');
  assert.deepEqual(restored.discussion[3].structured, turn2Assistant.structured);

  // Also verify cross-snapshot enrichment when v2 omits turn 1's structured field
  const urlCross = 'https://structured.test/cross-version';
  await readerStore.saveSession({
    url: urlCross,
    version: 'v1',
    discussion: [turn1User, turn1Assistant],
    answer: 'First answer',
    answerStructured: turn1Assistant.structured,
  });
  await readerStore.saveSession({
    url: urlCross,
    version: 'v2',
    discussion: [
      { id: 't1:user', role: 'user', content: 'First question' },
      { id: 't1:assistant', role: 'assistant', content: 'First answer' },
      turn2User,
      turn2Assistant,
    ],
    answer: 'Second answer',
    answerStructured: turn2Assistant.structured,
  });
  const restoredCross = await readerStore.getReadingSession(urlCross, 'v2');
  assert.equal(restoredCross.discussion.length, 4);
  assert.equal(restoredCross.discussion[0].scopeLabel, '选段');
  assert.deepEqual(restoredCross.discussion[1].structured, turn1Assistant.structured);
  assert.deepEqual(restoredCross.discussion[3].structured, turn2Assistant.structured);
});

test('mergeRemoteSession adopts newer remote cross-device turns without overwriting longer local conversation and marks stale when version differs', async () => {
  // (a) Remote has 4 turns and local has 2 matching prefix turns
  const urlA = 'https://merge-remote.test/adopt';
  const s1 = {
    answer: 'A1',
    evidence: [{ quote: 'E1', claim: 'C1' }],
    background: 'B1',
    inference: 'I1',
    limitations: ['L1'],
    warnings: [],
  };
  const s2 = {
    answer: 'A2',
    evidence: [{ quote: 'E2', claim: 'C2' }],
    background: 'B2',
    inference: 'I2',
    limitations: ['L2'],
    warnings: ['W2'],
  };
  await readerStore.saveSession({
    url: urlA,
    title: 'Merge Adopt',
    version: 'v1',
    discussion: [
      { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
      { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
    ],
    answer: 'A1',
    answerStructured: s1,
  });
  const mergedAdopt = await readerStore.mergeRemoteSession({
    clientId: '33333333-3333-4333-8333-333333333333',
    deviceLabel: 'Work Laptop',
    document: { url: urlA, title: 'Merge Adopt', version: 'v1' },
    state: {
      deviceLabel: 'Work Laptop',
      discussionScope: 'selection',
      answer: 'A2',
      answerStructured: s2,
      discussion: [
        { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
        { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
        { id: 't2:user', role: 'user', content: 'Q2', scopeLabel: '整篇' },
        { id: 't2:assistant', role: 'assistant', content: 'A2', structured: s2 },
      ],
    },
  }, 'v1');
  assert.equal(mergedAdopt.discussion.length, 4);
  assert.equal(mergedAdopt.stale, false);
  assert.deepEqual(mergedAdopt.discussion[1].structured, s1);
  assert.deepEqual(mergedAdopt.discussion[3].structured, s2);
  assert.equal(mergedAdopt.answer, 'A2');

  // (b) Local has 4 turns and remote has only 2 matching prefix turns -> local 4 turns preserved
  const urlB = 'https://merge-remote.test/preserve-local';
  await readerStore.saveSession({
    url: urlB,
    title: 'Local Longer',
    version: 'v1',
    discussion: [
      { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
      { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      { id: 't2:user', role: 'user', content: 'Q2' },
      { id: 't2:assistant', role: 'assistant', content: 'A2', structured: s2 },
    ],
    answer: 'A2',
    answerStructured: s2,
  });
  const mergedLocal = await readerStore.mergeRemoteSession({
    clientId: '44444444-4444-4444-8444-444444444444',
    deviceLabel: 'Phone',
    document: { url: urlB, title: 'Local Longer', version: 'v1' },
    state: {
      discussionScope: 'selection',
      answer: 'A1',
      answerStructured: s1,
      discussion: [
        { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
        { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      ],
    },
  }, 'v1');
  assert.equal(mergedLocal.discussion.length, 4);
  assert.deepEqual(mergedLocal.discussion[3].structured, s2);
  assert.equal(mergedLocal.answer, 'A2');

  // (c) remote.document.version !== currentVersion -> stale: true
  const urlC = 'https://merge-remote.test/stale-version';
  const mergedStale = await readerStore.mergeRemoteSession({
    clientId: '55555555-5555-4555-8555-555555555555',
    document: { url: urlC, title: 'Stale Doc', version: 'v1' },
    state: {
      discussionScope: 'page',
      answer: 'A1',
      answerStructured: s1,
      discussion: [
        { id: 't1:user', role: 'user', content: 'Q1' },
        { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      ],
    },
  }, 'v2');
  assert.equal(mergedStale.stale, true);
  assert.equal(mergedStale.discussion.length, 2);

  // (d) Longer local at v2 + shorter remote at v1 with currentVersion='v2' stays stale: false
  const urlD = 'https://merge-remote.test/local-v2-remote-v1';
  await readerStore.saveSession({
    url: urlD,
    title: 'Local V2',
    version: 'v2',
    discussion: [
      { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
      { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      { id: 't2:user', role: 'user', content: 'Q2' },
      { id: 't2:assistant', role: 'assistant', content: 'A2', structured: s2 },
    ],
    answer: 'A2',
    answerStructured: s2,
  });
  const mergedLocalV2 = await readerStore.mergeRemoteSession({
    clientId: '66666666-6666-4666-8666-666666666666',
    document: { url: urlD, title: 'Local V2', version: 'v1' },
    state: {
      discussionScope: 'selection',
      answer: 'A1',
      answerStructured: s1,
      discussion: [
        { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
        { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      ],
    },
  }, 'v2');
  assert.equal(mergedLocalV2.version, 'v2');
  assert.equal(mergedLocalV2.stale, false);
  assert.equal(mergedLocalV2.discussion.length, 4);
  assert.equal((await readerStore.getReadingSession(urlD, 'v2')).stale, false);

  // (e) Longer local at v1 + shorter remote at v2 with currentVersion='v2' stays stale: true
  const urlE = 'https://merge-remote.test/local-v1-remote-v2';
  await readerStore.saveSession({
    url: urlE,
    title: 'Local V1',
    version: 'v1',
    discussion: [
      { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
      { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      { id: 't2:user', role: 'user', content: 'Q2' },
      { id: 't2:assistant', role: 'assistant', content: 'A2', structured: s2 },
    ],
    answer: 'A2',
    answerStructured: s2,
  });
  const mergedLocalV1 = await readerStore.mergeRemoteSession({
    clientId: '77777777-7777-4777-8777-777777777777',
    document: { url: urlE, title: 'Local V1', version: 'v2' },
    state: {
      discussionScope: 'selection',
      answer: 'A1',
      answerStructured: s1,
      discussion: [
        { id: 't1:user', role: 'user', content: 'Q1', scopeLabel: '选段' },
        { id: 't1:assistant', role: 'assistant', content: 'A1', structured: s1 },
      ],
    },
  }, 'v2');
  assert.equal(mergedLocalV1.version, 'v1');
  assert.equal(mergedLocalV1.stale, true);
  assert.equal(mergedLocalV1.discussion.length, 4);
  assert.equal((await readerStore.getReadingSession(urlE, 'v2')).stale, true);
});
