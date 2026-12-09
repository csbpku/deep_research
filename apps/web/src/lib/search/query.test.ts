import { SEARCH_STALENESS_BOOST, STALENESS_THRESHOLDS } from './staleness-policy';
import { describe, expect, it } from 'vitest';

import { buildSearchSql, shapeSearchRow } from './query';
import { RADAR_PUBLIC_REVIEW_SQL } from '../radar/visibility';

describe('buildSearchSql public and knowledge contracts', () => {
  it('uses stored score validity and the unchanged public review predicate', () => {
    const { rowsSql } = buildSearchSql({ q: 'repository', type: 'radar', page: 1, perPage: 20 });
    expect(rowsSql).toContain('s."isPublicScoreValid"');
    expect(rowsSql).toContain(RADAR_PUBLIC_REVIEW_SQL);
    expect(rowsSql).toContain('radar_search_body(s.body, s."distilledTier", s."contentReviewStatus", s.tags)');
  });

  it('ranks stale judgements before paging using the shared staleness policy', () => {
    const { rowsSql } = buildSearchSql({ q: '调用关系', page: 1, perPage: 20 });
    expect(rowsSql).toContain(`interval '${STALENESS_THRESHOLDS.aged} days'`);
    expect(rowsSql).toContain(`interval '${STALENESS_THRESHOLDS.abandoned} days'`);
    expect(rowsSql).toContain(`ELSE ${SEARCH_STALENESS_BOOST.fresh}`);
    expect(rowsSql.indexOf('AS boost')).toBeLessThan(rowsSql.indexOf('LIMIT $4'));
    expect(rowsSql).toContain('sd."searchJudgement"');
    expect(rowsSql).toContain('AS "judgementMatch"');
    expect(rowsSql).toContain('left(r2.judgement,240)');
  });
});

describe('shapeSearchRow match reasons', () => {
  const base = {
    id: 'a', type: 'knowledge', refId: 'r1', title: 't', snippet: 's',
    highlighted: '', publishedAt: new Date(), rank: 1,
  };
  it('prefers judgement, then title, then tag', () => {
    expect(shapeSearchRow({ ...base, judgementMatch: 'j' }).matchReason).toBe('judgement');
    expect(shapeSearchRow({ ...base, titleMatch: true }).matchReason).toBe('title');
    expect(shapeSearchRow({ ...base, tagMatch: true }).matchReason).toBe('tag');
    expect(shapeSearchRow(base).matchReason).toBeNull();
  });
});

describe('shapeSearchRow multiple match reasons', () => {
  it('keeps every reason in priority order', () => {
    const shaped = shapeSearchRow({
      id: 'radar:1', type: 'radar', refId: 'r1', title: 'PostgreSQL',
      snippet: 's', highlighted: '', publishedAt: new Date(), rank: 1,
      judgementMatch: 'j', titleMatch: true, tagMatch: true,
    });
    expect(shaped.matchReasons).toEqual(['judgement', 'title', 'tag']);
    expect(shaped.matchReason).toBe('judgement');
  });

  it('returns an empty reason list for a body-only match', () => {
    const shaped = shapeSearchRow({
      id: 'radar:1', type: 'radar', refId: 'r1', title: 'x',
      snippet: 's', highlighted: '<mark>s</mark>', publishedAt: new Date(), rank: 1,
    });
    expect(shaped.matchReasons).toEqual([]);
    expect(shaped.matchReason).toBeNull();
  });
});

describe('shapeSearchRow judgement preview', () => {
  it('returns a trimmed body preview next to the judgement match', () => {
    const shaped = shapeSearchRow({
      id: 'private:1', type: 'knowledge', refId: 'r1', title: 'Card',
      snippet: 'j', highlighted: '', publishedAt: new Date(), rank: 1,
      judgementMatch: 'j', bodyPreview: '  正文  ',
    });
    expect(shaped.bodyPreview).toBe('正文');
  });
});

describe('shapeSearchRow judgement context', () => {
  it('returns the confidence and scope beside a judgement match', () => {
    const shaped = shapeSearchRow({
      id: 'private:1', type: 'knowledge', refId: 'r1', title: 'Card',
      snippet: 'j', highlighted: '', publishedAt: new Date(), rank: 1,
      judgementMatch: 'j', judgementConfidence: 'high', judgementScope: ' 单库 ',
    });
    expect(shaped.judgementConfidence).toBe('high');
    expect(shaped.judgementScope).toBe('单库');
  });
});

describe('shapeSearchRow judgement staleness', () => {
  it('marks an expired judgement as stale', () => {
    const shaped = shapeSearchRow({
      id: 'private:1', type: 'knowledge', refId: 'r1', title: 'Card',
      snippet: 'j', highlighted: '', publishedAt: new Date(), rank: 1,
      judgementMatch: 'j', judgementStale: true,
    });
    expect(shaped.judgementStale).toBe(true);
  });
});
