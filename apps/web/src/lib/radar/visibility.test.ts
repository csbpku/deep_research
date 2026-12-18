import { validRadarScore } from './test-score';
import { describe, expect, it } from 'vitest';
import { canSeedChatFromSummary, isRadarSummaryVisible } from './visibility';

const base = {
  source: 'daily', syncRunId: 'r1', shareSource: null, distilledScore: validRadarScore,
  distilledTier: 'deep_read', tags: [],
};

describe('isRadarSummaryVisible', () => {
  it('shows scored deep_read and skim items', () => {
    expect(isRadarSummaryVisible(base, false)).toBe(true);
    expect(isRadarSummaryVisible({ ...base, distilledTier: 'skim' }, false)).toBe(true);
  });
  it('keeps summary-only deep_read rows visible to shared consumers while redacting cached chat seed', () => {
    expect(isRadarSummaryVisible(base, false)).toBe(true);
    expect(canSeedChatFromSummary({ ...base, status: 'candidate' }, false)).toBe(false);
    expect(canSeedChatFromSummary({ ...base, tags: ['external_reading'], status: 'candidate' }, false)).toBe(true);
  });
  it('hides unscored for members, not admins', () => {
    const s = { ...base, distilledScore: null };
    expect(isRadarSummaryVisible(s, false)).toBe(false);
    expect(isRadarSummaryVisible(s, true)).toBe(true);
  });
  it('hides noise and missing tier for members', () => {
    expect(isRadarSummaryVisible({ ...base, distilledTier: 'noise' }, false)).toBe(false);
    expect(isRadarSummaryVisible({ ...base, distilledScore: null, distilledTier: null }, false)).toBe(false);
  });
  it('hides non-radar rows', () => {
    expect(isRadarSummaryVisible({ ...base, source: 'user', shareSource: { status: 'pending' } }, true)).toBe(false);
  });
});

describe('canSeedChatFromSummary', () => {
  const seed = { ...base, distilledTier: 'skim', status: 'candidate' };
  it('allows visible skim radar candidates', () => expect(canSeedChatFromSummary(seed, false)).toBe(true));
  it('rejects archived, unscored, and noise for members', () => {
    expect(canSeedChatFromSummary({ ...seed, status: 'archived' }, true)).toBe(false);
    expect(canSeedChatFromSummary({ ...seed, distilledScore: null }, false)).toBe(false);
    expect(canSeedChatFromSummary({ ...seed, distilledTier: 'noise' }, false)).toBe(false);
  });
  it('allows published non-radar summaries only when published', () => {
    const plain = { ...seed, source: 'manual', syncRunId: null };
    expect(canSeedChatFromSummary({ ...plain, status: 'published' }, false)).toBe(true);
    expect(canSeedChatFromSummary(plain, false)).toBe(false);
  });
});
