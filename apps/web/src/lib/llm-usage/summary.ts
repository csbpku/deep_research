/**
 * Pure aggregation helpers for the Admin LLM usage console.
 *
 * The route used to inline every Map reduce; keeping them here makes the
 * grouping rules testable and lets the "per member" view reuse the same
 * call/fallback/failure semantics instead of drifting.
 */

export type UsageRow = {
  operation: string;
  requestedModel: string;
  status: string;
  usedFallback: boolean;
  errorKind: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  costCents: number | null;
  createdAt: Date;
  userId?: string | null;
};

export type UsageBreakdown = {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  fallbackCount: number;
  failureCount: number;
};

function emptyBreakdown(): UsageBreakdown {
  return { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, fallbackCount: 0, failureCount: 0 };
}

function accumulate(target: UsageBreakdown, row: UsageRow): void {
  target.calls += 1;
  target.inputTokens += row.inputTokens ?? 0;
  target.outputTokens += row.outputTokens ?? 0;
  target.totalTokens = target.inputTokens + target.outputTokens;
  if (row.usedFallback) target.fallbackCount += 1;
  if (row.status === 'failed') target.failureCount += 1;
}

export function buildOperationBreakdown(rows: UsageRow[]): Array<{ operation: string } & UsageBreakdown> {
  const map = new Map<string, UsageBreakdown>();
  for (const row of rows) {
    const bucket = map.get(row.operation) ?? emptyBreakdown();
    accumulate(bucket, row);
    map.set(row.operation, bucket);
  }
  return [...map.entries()]
    .map(([operation, value]) => ({ operation, ...value }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

export function buildModelBreakdown(rows: UsageRow[]): Array<{ model: string } & UsageBreakdown> {
  const map = new Map<string, UsageBreakdown>();
  for (const row of rows) {
    const bucket = map.get(row.requestedModel) ?? emptyBreakdown();
    accumulate(bucket, row);
    map.set(row.requestedModel, bucket);
  }
  return [...map.entries()]
    .map(([model, value]) => ({ model, ...value }))
    .sort((a, b) => b.totalTokens - a.totalTokens);
}

/** Local-day buckets; the caller passes the same formatter the console labels use. */
export function buildDailyBreakdown(
  rows: UsageRow[],
  dayFormatter: Intl.DateTimeFormat,
): Array<{
  date: string;
  calls: number;
  totalTokens: number;
  fallbackCount: number;
  failureCount: number;
  knownCostCents: number;
}> {
  const map = new Map<string, {
    calls: number;
    totalTokens: number;
    fallbackCount: number;
    failureCount: number;
    knownCostCents: number;
  }>();
  for (const row of rows) {
    const dayKey = dayFormatter.format(row.createdAt);
    const day = map.get(dayKey) ?? {
      calls: 0,
      totalTokens: 0,
      fallbackCount: 0,
      failureCount: 0,
      knownCostCents: 0,
    };
    day.calls += 1;
    day.totalTokens += (row.inputTokens ?? 0) + (row.outputTokens ?? 0);
    if (row.usedFallback) day.fallbackCount += 1;
    if (row.status === 'failed') day.failureCount += 1;
    day.knownCostCents += row.costCents ?? 0;
    map.set(dayKey, day);
  }
  return [...map.entries()].map(([date, value]) => ({ date, ...value })).sort((a, b) => a.date.localeCompare(b.date));
}

export function buildFailureBreakdown(
  rows: UsageRow[],
): Array<{ kind: string; count: number; operations: string[] }> {
  const map = new Map<string, { count: number; operations: Set<string> }>();
  for (const row of rows) {
    if (row.status !== 'failed') continue;
    const kind = row.errorKind ?? 'unknown';
    const failure = map.get(kind) ?? { count: 0, operations: new Set<string>() };
    failure.count += 1;
    failure.operations.add(row.operation);
    map.set(kind, failure);
  }
  return [...map.entries()]
    .map(([kind, value]) => ({
      kind,
      count: value.count,
      operations: [...value.operations].sort(),
    }))
    .sort((a, b) => b.count - a.count);
}

export type UserUsageBreakdown = {
  /** NULL groups rows written before attribution existed, or with an unusable requester. */
  userId: string | null;
  calls: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  fallbackCount: number;
  failureCount: number;
  knownCostCents: number;
};

/**
 * Group spend by attributed member.
 *
 * Rows with `userId === null` are kept as their own bucket and labelled
 * "未归属" by the UI; they are never redistributed across members.
 */
export function buildUserBreakdown(rows: UsageRow[]): UserUsageBreakdown[] {
  const map = new Map<string | null, UserUsageBreakdown>();
  for (const row of rows) {
    const id = row.userId ?? null;
    const bucket = map.get(id) ?? {
      userId: id,
      calls: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      fallbackCount: 0,
      failureCount: 0,
      knownCostCents: 0,
    };
    bucket.calls += 1;
    bucket.inputTokens += row.inputTokens ?? 0;
    bucket.outputTokens += row.outputTokens ?? 0;
    bucket.totalTokens = bucket.inputTokens + bucket.outputTokens;
    if (row.usedFallback) bucket.fallbackCount += 1;
    if (row.status === 'failed') bucket.failureCount += 1;
    bucket.knownCostCents += row.costCents ?? 0;
    map.set(id, bucket);
  }
  return [...map.values()].sort((a, b) => b.totalTokens - a.totalTokens);
}
