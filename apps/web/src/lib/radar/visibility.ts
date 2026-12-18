// 雷达候选可见性规则 —— /api/radar/[id]、书签 seed 等共用。
//
// 规则与详情页一致：
//   - 仅自动雷达（daily + syncRunId）或已审核通过的用户分享；
//   - 非 admin：未评分 / noise / 无 tier 一律隐藏；
//   - 正文公开另行按 external_reading 或 non-skim 脱敏。

import { hasPublicRadarScore } from './score-validity';

export const RADAR_CACHED_CONTENT_REDACT_SQL = `(
  'external_reading' = ANY(COALESCE(s.tags, ARRAY[]::text[]))
  OR s."distilledTier" IS DISTINCT FROM 'skim'
)`;

export type RadarVisibilityInput = {
  source: string;
  syncRunId: string | null;
  shareSource?: { status: string } | null;
  distilledScore?: unknown;
  distilledTier?: string | null;
  tags?: string[] | null;
};

export const radarVisibilitySelect = {
  id: true,
  source: true,
  syncRunId: true,
  shareSource: { select: { status: true } },
  distilledScore: true,
  distilledTier: true,
  tags: true,
} as const;

export function isRadarSource(summary: Pick<RadarVisibilityInput, 'source' | 'syncRunId' | 'shareSource'>): boolean {
  return (
    (summary.source === 'daily' && summary.syncRunId !== null)
    || (summary.source === 'user' && summary.shareSource?.status === 'approved')
  );
}

export function radarTier(summary: Pick<RadarVisibilityInput, 'distilledScore' | 'distilledTier'>): string | null {
  if (summary.distilledTier) return summary.distilledTier;
  const score = summary.distilledScore;
  if (score && typeof score === 'object' && !Array.isArray(score)) {
    const tier = (score as Record<string, unknown>).tier;
    if (typeof tier === 'string') return tier;
  }
  return null;
}

/** High-value (collection/deep_read) items expose summary-only metadata in web radar. */
export function requiresRadarSummaryOnlyReading(
  summary: Pick<RadarVisibilityInput, 'distilledScore' | 'distilledTier'>,
): boolean {
  return radarTier(summary) !== 'skim';
}

export function redactsRadarCachedContent(
  summary: Pick<RadarVisibilityInput, 'distilledScore' | 'distilledTier' | 'tags'>,
): boolean {
  return Boolean(summary.tags?.includes('external_reading')) || requiresRadarSummaryOnlyReading(summary);
}

export function isRadarSummaryVisible(summary: RadarVisibilityInput, isAdmin: boolean): boolean {
  if (!isRadarSource(summary)) return false;
  if (isAdmin) return true;
  const automatic = summary.source === 'daily' && summary.syncRunId !== null;
  if (automatic && !hasPublicRadarScore(summary)) return false;
  const tier = radarTier(summary);
  if (tier === null || tier === 'noise') return false;
  return true;
}

/**
 * AI 对话 seed 的可见性：归档一律拒绝；雷达来源遵循与详情页完全相同的规则；
 * 非雷达来源仅允许已发布摘要。
 */
export function canSeedChatFromSummary(
  summary: RadarVisibilityInput & { status: string },
  isAdmin: boolean,
): boolean {
  if (summary.status === 'archived') return false;
  if (isRadarSource(summary)) {
    return isRadarSummaryVisible(summary, isAdmin)
      && (isAdmin || !requiresRadarSummaryOnlyReading(summary) || Boolean(summary.tags?.includes('external_reading')));
  }
  return summary.status === 'published';
}
