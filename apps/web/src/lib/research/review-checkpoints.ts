/** Hydrate lease-fenced progress and exhausted-run audit evidence from deltas. */
export const reviewCheckpointSelect = {
  where: { run: { OR: [
    { executionStatus: 'reviewing' },
    { executionStatus: 'unavailable', details: { path: ['error_code'], equals: 'REVIEW_RETRY_EXHAUSTED' } },
  ] } },
  orderBy: { createdAt: 'asc' as const },
  select: { claimToken: true, phase: true, payload: true },
};

type Checkpoint = { claimToken: string; phase: string; payload: unknown };
function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
}

export function materializeReviewCheckpoints<T extends {
  details?: unknown; executionStatus?: string; checkpoints?: Checkpoint[];
}>(run: T): T {
  const details = { ...record(run.details) };
  const exhausted = run.executionStatus === 'unavailable'
    && details.error_code === 'REVIEW_RETRY_EXHAUSTED' && !Array.isArray(details.claims);
  if ((!exhausted && run.executionStatus !== 'reviewing') || !run.checkpoints?.length) return run;
  const claimToken = details.claimToken;
  if (typeof claimToken !== 'string') return run;
  const phases = new Map<string, Record<string, unknown>>();
  const claims = new Map<string, Record<string, unknown>>();
  for (const checkpoint of run.checkpoints) {
    if (checkpoint.claimToken !== claimToken) continue;
    const phase = phases.get(checkpoint.phase) ?? { ...record(details[checkpoint.phase]) };
    const payload = record(checkpoint.payload);
    if (payload.inventory !== undefined) phase.inventory = payload.inventory;
    const delta = payload.settled_claims_delta ?? payload.settled_claims;
    if (Array.isArray(delta)) {
      for (const value of delta) {
        const claim = record(value);
        if (typeof claim.claim_id === 'string') claims.set(claim.claim_id, claim);
      }
      phase.settled_claims = [...claims.values()];
    }
    phases.set(checkpoint.phase, phase);
  }
  for (const [phase, payload] of phases) details[phase] = payload;
  return { ...run, details, checkpoints: undefined };
}
