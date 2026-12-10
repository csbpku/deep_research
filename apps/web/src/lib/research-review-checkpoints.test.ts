import { describe, expect, it } from 'vitest';
import { materializeReviewCheckpoints } from './research-review-checkpoints';

describe('review checkpoint projection', () => {
  it('keeps the inventory and every successful batch across interleaved deltas', () => {
    const run = materializeReviewCheckpoints({
      executionStatus: 'reviewing', details: { claimToken: 'current', adjudicating: { judged_claim_count: 2 } },
      checkpoints: [
        { claimToken: 'current', phase: 'adjudicating', payload: { inventory: [{ claim_id: 'a' }, { claim_id: 'b' }] } },
        { claimToken: 'old', phase: 'adjudicating', payload: { settled_claims_delta: [{ claim_id: 'a', verdict: 'contradicted' }] } },
        { claimToken: 'current', phase: 'adjudicating', payload: { settled_claims_delta: [{ claim_id: 'b', verdict: 'verified' }] } },
        { claimToken: 'current', phase: 'adjudicating', payload: { settled_claims_delta: [{ claim_id: 'a', verdict: 'unverified' }] } },
      ],
    });
    expect(run.checkpoints).toBeUndefined();
    expect(run.details.adjudicating).toEqual({
      judged_claim_count: 2, inventory: [{ claim_id: 'a' }, { claim_id: 'b' }],
      settled_claims: [{ claim_id: 'b', verdict: 'verified' }, { claim_id: 'a', verdict: 'unverified' }],
    });
  });
  it('never replaces a completed immutable verdict with transient checkpoints', () => {
    const run = { executionStatus: 'completed', details: { claimToken: 'current' }, checkpoints: [] };
    expect(materializeReviewCheckpoints(run)).toBe(run);
  });
});


describe('exhausted review checkpoint audit', () => {
  it('keeps the last lease inventory and settled evidence readable after crash retry exhaustion', () => {
    const run = materializeReviewCheckpoints({
      executionStatus: 'unavailable',
      details: { claimToken: 'last', error_code: 'REVIEW_RETRY_EXHAUSTED', adjudicating: {} },
      checkpoints: [
        { claimToken: 'old', phase: 'adjudicating', payload: { inventory: [{ claim_id: 'stale' }] } },
        { claimToken: 'last', phase: 'adjudicating', payload: { inventory: [{ claim_id: 'last' }] } },
        { claimToken: 'last', phase: 'adjudicating', payload: { settled_claims_delta: [{ claim_id: 'last', verdict: 'verified' }] } },
      ],
    });
    expect(run.details.adjudicating).toEqual({
      inventory: [{ claim_id: 'last' }], settled_claims: [{ claim_id: 'last', verdict: 'verified' }],
    });
    expect(run.checkpoints).toBeUndefined();
  });
  it('never changes a finalized unavailable verdict that already owns immutable claims', () => {
    const run = { executionStatus: 'unavailable', details: { claimToken: 'last',
      error_code: 'REVIEW_RETRY_EXHAUSTED', claims: [] },
      checkpoints: [{ claimToken: 'last', phase: 'adjudicating', payload: { inventory: [{ claim_id: 'old' }] } }],
    };
    expect(materializeReviewCheckpoints(run)).toBe(run);
  });
});
