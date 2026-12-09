import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hashResearchRevision } from '../../../lib/research-revision';
import { buildResearchMarkdown } from '../../../lib/export-research-markdown';

const mocks = vi.hoisted(() => ({
  findUnique: vi.fn(), txFindUnique: vi.fn(), updateMany: vi.fn(), update: vi.fn(),
  transaction: vi.fn(), audit: vi.fn(), event: vi.fn(),
}));
// These tests invoke Route Handlers directly, outside Next's request runtime.
vi.mock('next/server', async (original) => ({
  ...await original<typeof import('next/server')>(),
  after: (work: () => Promise<void>) => { void work(); },
}));
vi.mock('../../../lib/api-handler.js', async (original) => ({
  ...await original<typeof import('../../../lib/api-handler.js')>(), apiHandler: (fn: unknown) => fn,
}));
vi.mock('../../../lib/auth/session.js', () => ({ requireUser: async () => ({ id: '11111111-1111-4111-8111-111111111111', role: 'member' }) }));
vi.mock('../../../lib/product-events.js', () => ({ recordProductEvent: async () => {}, buildWeeklyProductEventDedupeKey: () => 'test' }));
vi.mock('../../../lib/db.js', () => ({ prisma: {
  research: { findUnique: mocks.findUnique },
  researchAudit: { findMany: async () => [] }, researchSource: { findMany: async () => [] },
  $transaction: mocks.transaction,
} }));
import { GET } from '../researches/[id]/route';
import { POST } from '../researches/[id]/publish/route';

const id = '22222222-2222-4222-8222-222222222222';
const now = new Date('2026-11-12T10:00:00Z');
const base = {
  id, type: 'research', status: 'published', title: '风险报告', body: '报告正文',
  background: '背景', conclusion: '结论', risks: '待验证', tags: [],
  authorId: '11111111-1111-4111-8111-111111111111', creationMethod: 'ai_research',
  aiAssisted: true, reviewStatus: 'needs_revision', reviewAttempts: 1,
  reviewSummary: null, reviewClaims: [], reviewDetails: null,
  originContentSha256: null, supersedesResearchId: null, reviewedAt: now,
  reviewRunToken: null, publishedAt: now, featuredAt: null, createdAt: now, updatedAt: now,
  author: { id: '11111111-1111-4111-8111-111111111111', name: '作者', email: 'author@e2e.local' },
  _count: { comments: 0 }, sourceAiJob: null,
};
const a = { claim_id: 'a', claim: '已接受但尚未核验的结论', risk: 'medium', verdict: 'unverified' };
const b = { claim_id: 'b', claim: '仍未核验的另一结论', risk: 'medium', verdict: 'unverified' };
const decision = { id: 'decision-a', claimId: 'a', action: 'accept_uncertainty', reason: '作者接受作为下一轮待验证项', actorId: base.authorId, createdAt: now };
function run(overrides: Record<string, unknown> = {}) {
  return { id: '33333333-3333-4333-8333-333333333333', revisionHash: hashResearchRevision(base),
    executionStatus: 'completed', outcome: 'attention', attempt: 1,
    summary: { coverage_status: 'complete' }, claims: [a], decisions: [decision],
    createdAt: now, ...overrides };
}
const params = { params: Promise.resolve({ id }) };
async function detail(row: Record<string, unknown>) {
  mocks.findUnique.mockResolvedValue(row);
  const response = await GET(new Request(`http://localhost/api/researches/${id}`) as never, params);
  expect(response.status).toBe(200);
  return response.json();
}
function setupPublish(row: Record<string, unknown>, fresh = row) {
  mocks.findUnique.mockResolvedValue(row);
  mocks.txFindUnique.mockResolvedValue(fresh);
  mocks.updateMany.mockImplementation(async ({ where }: { where: { reviewStatus?: string | null | { in: string[] } } }) => {
    const predicate = where.reviewStatus;
    const matches = predicate === undefined || (typeof predicate === 'object' && predicate !== null
      ? predicate.in.includes(fresh.reviewStatus as string) : predicate === fresh.reviewStatus);
    return { count: matches ? 1 : 0 };
  });
  mocks.update.mockResolvedValue({ ...fresh, status: 'published', aiAssisted: true });
}
async function publish(version: string | undefined, acknowledgeDisclosure = true) {
  return POST(new Request(`http://localhost/api/researches/${id}/publish`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ acknowledgeDisclosure, publicationVersion: version }),
  }) as never, params);
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.transaction.mockImplementation((cb) => cb({
    research: { findUnique: mocks.txFindUnique, updateMany: mocks.updateMany, update: mocks.update },
    researchAudit: { create: mocks.audit }, productEvent: { create: mocks.event },
  }));
});

const supportedB = { ...b, verdict: 'verified', judgment_status: 'settled', evidence: { excerpt: '保存的直接支持原文' } };

describe('empty intent coverage cannot bypass publication acknowledgement', () => {
  it.each(['learning_path', 'comparison_matrix'])('requires explicit disclosure for %s with a header-only table', async (reportType) => {
    const body = '## 对比矩阵\n\n| 方案 | 成本 |\n|---|---|\n| A | 未知 |\n| B | 未知 |\n\n'
      + '## 概念图\n\n| 概念 | 定义 | 关系 |\n|---|---|---|\n'
      + ['A', 'B', 'C', 'D'].map(name => `| ${name} | A concept | Depends on another concept |`).join('\n')
      + '\n\n## 覆盖检查\n\n| 必答问题 | 状态 | 依据 |\n|---|---|---|\n';
    const fields = { ...base, status: 'draft', body, reviewStatus: 'passed', sourceAiJob: { reportType, brief: null } };
    const row = { ...fields, reviewRuns: [run({ revisionHash: hashResearchRevision(fields),
      outcome: 'clear', claims: [supportedB], decisions: [] })] };
    const payload = await detail(row);
    setupPublish(row);
    const response = await publish(payload.publicationVersion, false);
    expect(response.status).toBe(400);
    expect((await response.json()).details).toMatchObject({ requiresIntentCoverageAcknowledgement: true, intentCoverage: null });
    expect(mocks.update).not.toHaveBeenCalled();
    expect((await publish(payload.publicationVersion, true)).status).toBe(200);
  });
});

function scopeFixture(status: string, oldClaim = { ...a, risk: 'high', verdict: 'contradicted' }) {
  return { ...base, status, reviewStatus: 'passed', reviewRuns: [
    run({ id: 'challenge', createdAt: new Date(now.getTime() + 1000), outcome: 'clear', claims: [supportedB], decisions: [],
      triggeredBy: 'evidence_challenge', details: { reviewMode: 'evidence_challenge', targetClaim: supportedB, requestedFromRunId: 'full-review' } }),
    run({ id: 'full-review', outcome: 'blocked', claims: [oldClaim, supportedB], decisions: [] }),
  ] };
}
describe('single-claim verification scope', () => {
  it('does not let a completed one-claim review clear unrelated full-inventory contradictions', async () => {
    const payload = await detail(scopeFixture('published'));
    expect(payload.reviewVerification).toBe('conflicted');
    expect(payload.reviewDisclosure).toEqual([expect.objectContaining({ claimId: 'a', evidenceStatus: 'contradicted' })]);
    expect(payload.publicationHardBlocked).toBe(true);
  });
  it('does not let a completed one-claim review unlock publication of another high-risk contradiction', async () => {
    const row = scopeFixture('draft');
    const payload = await detail(row);
    setupPublish(row);
    expect((await publish(payload.publicationVersion)).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('still requires acknowledgement for medium-risk gaps outside the one reviewed claim', async () => {
    const row = scopeFixture('draft', a);
    const payload = await detail(row);
    setupPublish(row);
    const response = await publish(payload.publicationVersion, false);
    expect(response.status).toBe(400);
    expect((await response.json()).details.disclosure.items).toEqual([expect.objectContaining({ claimId: 'a' })]);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('replaces only a correctly identified target claim after a settled supporting re-verification', async () => {
    const target = { ...a, risk: 'high', verdict: 'contradicted' };
    const corrected = { ...target, verdict: 'verified', judgment_status: 'settled', evidence: { excerpt: '已确认支持这个相同声明的新证据' } };
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: 'challenge', createdAt: new Date(now.getTime() + 1000), outcome: 'clear', claims: [corrected], decisions: [],
        triggeredBy: 'evidence_challenge', details: { review_mode: 'evidence_challenge', targetClaim: target, requestedFromRunId: 'full-review' } }),
      run({ id: 'full-review', outcome: 'blocked', claims: [target, b], decisions: [] }),
    ] });
    expect(payload.reviewDisclosure.map((item: { claimId: string }) => item.claimId)).toEqual(['b']);
    expect(payload.publicationHardBlocked).toBe(false);
    expect(payload.reviewVerification).not.toBe('verified');
  });
  it('cannot mint whole-report verified status without any full-report inventory', async () => {
    const row = scopeFixture('published');
    const payload = await detail({ ...row, reviewRuns: [row.reviewRuns[0]] });
    expect(payload.reviewVerification).toBe('unverified');
    expect(payload.reviewDisclosureSummary.machineIncomplete).toBe(true);
  });
  it('binds publication confirmation to all still-contributing full-inventory findings', async () => {
    const row = scopeFixture('draft', a);
    const payload = await detail(row);
    const changed = { ...row, reviewRuns: [row.reviewRuns[0], { ...row.reviewRuns[1], claims: [{ ...a, claim: '先前全文清单的新风险项' }, supportedB] }] };
    setupPublish(changed);
    expect((await publish(payload.publicationVersion)).status).toBe(409);
  });
  it('treats a legacy evidence_challenge trigger as partial even without a reviewMode marker', async () => {
    const row = scopeFixture('published');
    expect((await detail({ ...row, reviewRuns: [
      { ...row.reviewRuns[0], details: { targetClaim: supportedB, requestedFromRunId: 'full-review' } }, row.reviewRuns[1],
    ] })).publicationHardBlocked).toBe(true);
  });
  it.each(['wrong_lineage', 'different_target'])('does not withdraw a known fact through %s', async (error) => {
    const target = { ...a, risk: 'high', verdict: 'contradicted' };
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: 'challenge', createdAt: new Date(now.getTime() + 1000), outcome: 'clear',
        claims: [{ ...target, verdict: 'verified', evidence: { excerpt: '支持原文' } }], decisions: [],
        triggeredBy: 'evidence_challenge', details: { reviewMode: 'evidence_challenge',
          targetClaim: error === 'different_target' ? supportedB : target,
          requestedFromRunId: error === 'wrong_lineage' ? 'unrelated-run' : 'full-review' } }),
      run({ id: 'full-review', outcome: 'blocked', claims: [target, supportedB], decisions: [] }),
    ] });
    expect(payload.publicationHardBlocked).toBe(true);
    expect(payload.reviewDisclosure[0].claimId).toBe('a');
  });
  it('allows a real full claim_verification inventory to replace the earlier report assessment', async () => {
    const row = scopeFixture('published');
    const payload = await detail({ ...row, reviewRuns: [
      run({ id: 'full-reverification', createdAt: new Date(now.getTime() + 2000), outcome: 'clear',
        claims: [supportedB], decisions: [], triggeredBy: 'claim_verification', details: { review_mode: 'claim_verification' } }),
      ...row.reviewRuns,
    ] });
    expect(payload.reviewVerification).toBe('verified');
    expect(payload.reviewDisclosure).toEqual([]);
    expect(payload.publicationHardBlocked).toBe(false);
  });
  it('retains new contradictory findings from a malformed local run that has no target metadata', async () => {
    const payload = await detail({ ...base, reviewRuns: [
      run({ triggeredBy: 'evidence_challenge', details: {}, outcome: 'blocked',
        claims: [{ ...a, risk: 'high', verdict: 'contradicted' }], decisions: [] }),
    ] });
    expect(payload.reviewVerification).toBe('conflicted');
    expect(payload.publicationHardBlocked).toBe(true);
    expect(payload.reviewDisclosure[0]).toMatchObject({ claimId: 'a', evidenceStatus: 'contradicted' });
  });
  it('does not erase an unexplained blocked outcome with a later clear one-claim result', async () => {
    const row = scopeFixture('published');
    const payload = await detail({ ...row, reviewRuns: [row.reviewRuns[0],
      { ...row.reviewRuns[1], claims: [supportedB] },
    ] });
    expect(payload.reviewVerification).toBe('conflicted');
    expect(buildResearchMarkdown(payload)).toContain('高风险来源冲突');
    expect(payload.publicationHardBlocked).toBe(true);
  });
  it.each(['self', 'future', 'unfinished_source'])('does not treat %s lineage as evidence to withdraw a known conflict', async (lineage) => {
    const target = { ...a, risk: 'high', verdict: 'contradicted' };
    const supported = { ...target, verdict: 'verified', evidence: { excerpt: '伪造来源链的支持摘录' } };
    const source = run({ id: 'claimed-source', executionStatus: 'reviewing', outcome: null, claims: [supported], decisions: [],
      createdAt: new Date(now.getTime() + (lineage === 'future' ? 2000 : 500)),
      ...(lineage === 'future' ? { executionStatus: 'completed', outcome: 'clear', triggeredBy: 'evidence_challenge',
        details: { reviewMode: 'evidence_challenge', targetClaim: target, requestedFromRunId: 'claimed-source' } } : {}),
    });
    const partial = run({ id: 'challenge', createdAt: new Date(now.getTime() + 1000), outcome: 'clear', claims: [supported], decisions: [],
      triggeredBy: 'evidence_challenge', details: { review_mode: 'evidence_challenge', targetClaim: target,
        requestedFromRunId: lineage === 'self' ? 'challenge' : source.id } });
    const payload = await detail({ ...base, reviewRuns: [partial, ...(lineage === 'self' ? [] : [source]),
      run({ id: 'full-review', outcome: 'blocked', claims: [target], decisions: [] }),
    ] });
    expect(payload.publicationHardBlocked).toBe(true);
    expect(payload.reviewDisclosure[0]).toMatchObject({ claimId: 'a', evidenceStatus: 'contradicted' });
  });
  it('preserves the canonical last ledger decision when decision timestamps are equal', async () => {
    const payload = await detail({ ...base, reviewRuns: [run({ decisions: [decision,
      { ...decision, id: 'newer-event', action: 'request_verification' },
    ] })] });
    expect(payload.reviewDisclosureSummary.disclosedCount).toBe(0);
    expect(payload.reviewDisclosure[0].action).toBeUndefined();
  });
});

describe('reader risks survive publication and re-verification', () => {
  it('exposes a newly discovered high-risk contradiction on a published report', async () => {
    const payload = await detail({ ...base, reviewStatus: 'blocked', reviewRuns: [run({ outcome: 'blocked',
      claims: [{ ...b, risk: 'high', verdict: 'contradicted', evidence: { excerpt: '来源反证' } }], decisions: [] })] });
    expect(payload.reviewDisclosureSummary?.hardBlockCount).toBe(1);
    expect(payload.reviewDisclosure).toEqual(expect.arrayContaining([expect.objectContaining({ claimId: 'b', evidenceStatus: 'contradicted' })]));
    expect(payload.reviewVerification).not.toBe('verified');
  });
  it.each(['queued', 'reviewing', 'unavailable', 'stale'])('retains the same revision previous risks while the newest run is %s', async (executionStatus) => {
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: '44444444-4444-4444-8444-444444444444', executionStatus, outcome: executionStatus === 'unavailable' ? 'unavailable' : null, claims: [], decisions: [], createdAt: new Date(now.getTime() + 1000) }), run(),
    ] });
    expect(payload.reviewDisclosureSummary?.machineIncomplete).toBe(true);
    expect(payload.reviewDisclosure).toEqual(expect.arrayContaining([expect.objectContaining({ claimId: 'a', reason: decision.reason })]));
    expect(payload.reviewVerification).not.toBe('verified');
  });
  it('keeps both accepted and still-open risks, including the author reason', async () => {
    const payload = await detail({ ...base, reviewRuns: [run({ claims: [a, b] })] });
    expect(payload.reviewDisclosure.map((item: { claimId: string }) => item.claimId).sort()).toEqual(['a', 'b']);
    expect(payload.reviewDisclosure.find((item: { claimId: string }) => item.claimId === 'a').reason).toBe(decision.reason);
  });
  it('marks an AI report with no current review as unverified', async () => {
    const payload = await detail({ ...base, reviewStatus: null, reviewRuns: [] });
    expect(payload.reviewDisclosureSummary?.machineIncomplete).toBe(true);
    expect(payload.reviewVerification).not.toBe('verified');
  });
  it('carries the same disclosure and author reasons into the Markdown export', async () => {
    const payload = await detail({ ...base, reviewRuns: [run({ claims: [a, b] })] });
    const markdown = buildResearchMarkdown(payload);
    expect(markdown).toContain('核验与披露');
    expect(markdown).toContain(a.claim);
    expect(markdown).toContain(b.claim);
    expect(markdown).toContain(decision.reason);
  });
  it('lets a completed clear replacement supersede previous findings on the same revision', async () => {
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: 'new', createdAt: new Date(now.getTime() + 1000), outcome: 'clear',
        claims: [{ ...a, verdict: 'verified', evidence: { excerpt: '直接支持的来源原文' } }], decisions: [] }), run(),
    ] });
    expect(payload.reviewVerification).toBe('verified');
    expect(payload.reviewDisclosure).toEqual([]);
    expect(payload.reviewDisclosureSummary).toBeNull();
  });
  it('does not transfer the previous text revision warnings onto an edited report', async () => {
    const payload = await detail({ ...base, body: '编辑后的新正文', reviewRuns: [run()] });
    expect(payload.reviewDisclosure).toEqual([]);
    expect(payload.reviewDisclosureSummary.machineIncomplete).toBe(true);
  });
  it('preserves a known high-risk contradiction while a failed retry only has partial lower-risk findings', async () => {
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: 'failed', executionStatus: 'unavailable', outcome: 'unavailable',
        createdAt: new Date(now.getTime() + 1000), claims: [{ ...b, verdict: 'contradicted' }], decisions: [] }),
      run({ outcome: 'blocked', claims: [{ ...b, risk: 'high', verdict: 'contradicted' }], decisions: [] }),
    ] });
    expect(payload.reviewVerification).toBe('conflicted');
    expect(payload.reviewDisclosureSummary.hardBlockCount).toBe(1);
    expect(buildResearchMarkdown(payload)).toContain('高风险来源冲突');
  });
  it('keeps the author acceptance when a partial failed retry repeats the same unresolved claim', async () => {
    const payload = await detail({ ...base, reviewRuns: [
      run({ id: 'failed', executionStatus: 'unavailable', outcome: 'unavailable',
        createdAt: new Date(now.getTime() + 1000), claims: [a], decisions: [] }), run(),
    ] });
    expect(payload.reviewDisclosure).toEqual([expect.objectContaining({ action: 'accept_uncertainty', reason: decision.reason })]);
    expect(payload.reviewDisclosureSummary.disclosedCount).toBe(1);
  });
  it('loads the exact revision risk history when twenty failed retries filled the history panel', async () => {
    const retries = Array.from({ length: 20 }, (_, index) => run({ id: `failed-${index}`,
      executionStatus: 'unavailable', outcome: 'unavailable', claims: [], decisions: [], createdAt: new Date(now.getTime() + index + 1) }));
    mocks.findUnique.mockResolvedValueOnce({ ...base, reviewRuns: retries })
      .mockResolvedValueOnce({ reviewRuns: [...retries, run()] });
    const response = await GET(new Request(`http://localhost/api/researches/${id}`) as never, params);
    const payload = await response.json();
    expect(payload.reviewDisclosure[0]).toMatchObject({ claimId: 'a', reason: decision.reason });
    expect(mocks.findUnique).toHaveBeenCalledTimes(2);
  });
});

describe('publication snapshot compare-and-set', () => {
  it('requires the reviewed publication version for an explicit AI disclosure acknowledgement', async () => {
    setupPublish({ ...base, status: 'draft', reviewStatus: null, reviewRuns: [] });
    const response = await publish(undefined);
    expect(response.status).toBe(409);
    expect((await response.json()).code).toBe('AI_REVIEW_CONFLICT');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it.each([null, 'review_unavailable', 'queued', 'reviewing'])('publishes an explicitly acknowledged draft with reviewStatus=%s', async (reviewStatus) => {
    const row = { ...base, status: 'draft', reviewStatus, reviewRuns: [] };
    const payload = await detail(row);
    setupPublish(row);
    const response = await publish(payload.publicationVersion);
    expect(response.status).toBe(200);
    expect(mocks.audit).toHaveBeenCalledOnce();
  });
  it('rejects a content change with the same legacy review status after the initial read', async () => {
    const row = { ...base, status: 'draft', reviewRuns: [run({ claims: [a, b] })] };
    const payload = await detail(row);
    setupPublish(row, { ...row, body: '并发编辑后的不同正文', updatedAt: new Date(now.getTime() + 1000) });
    const response = await publish(payload.publicationVersion);
    expect(response.status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('rejects a new review that completed between confirmation and request', async () => {
    const row = { ...base, status: 'draft', reviewRuns: [run()] };
    const payload = await detail(row);
    const changed = { ...row, reviewRuns: [run({ id: '44444444-4444-4444-8444-444444444444', claims: [a, b] })] };
    setupPublish(changed);
    expect((await publish(payload.publicationVersion)).status).toBe(409);
    expect(mocks.update).not.toHaveBeenCalled();
  });
  it('does not let an unfinished retry bypass a previous high-risk conflict on the same text', async () => {
    const row = { ...base, status: 'draft', reviewStatus: 'queued', reviewRuns: [
      run({ id: 'new', executionStatus: 'queued', outcome: null, claims: [], decisions: [], createdAt: new Date(now.getTime() + 1) }),
      run({ outcome: 'blocked', claims: [{ ...b, risk: 'high', verdict: 'contradicted' }], decisions: [] }),
    ] };
    const payload = await detail(row);
    expect(payload.publicationHardBlocked).toBe(true);
    setupPublish(row);
    expect((await publish(payload.publicationVersion)).status).toBe(400);
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
