// Unit tests: W4 搜索 — query builder + zod schema + 高亮防护。
//
// 测试范围：
//   - SearchQuery zod 校验（q 必填、长度、type 枚举、page/per_page 上限）
//   - buildSearchSql：参数顺序、占位符、WHERE 子句（保证触发器过滤语义）
//   - shapeSearchRow：Date → ISO、rank 精度
//   - SQL injection：参数化生效（不拼接 q）
//   - 类型守卫：isSearchableType
//
// 依赖隔离：不连接 DB；只测纯函数。

import { describe, expect, it } from 'vitest';
import {
  buildSearchSql,
  shapeSearchRow,
  detailHrefForSearchRow,
  isSearchableType,
  sanitizeSearchHighlight,
} from '@/lib/search/query';
import { SearchQuery } from '@/lib/schemas';

// ──────────────────────────────────────────────────────────────────────
// SearchQuery zod schema
// ──────────────────────────────────────────────────────────────────────

describe('SearchQuery schema', () => {
  it('requires q to be non-empty', () => {
    const r = SearchQuery.safeParse({ q: '' });
    expect(r.success).toBe(false);
  });

  it('trims whitespace before checking min length', () => {
    const r = SearchQuery.safeParse({ q: '   ' });
    expect(r.success).toBe(false);
  });

  it('rejects q over 200 chars', () => {
    const r = SearchQuery.safeParse({ q: 'x'.repeat(201) });
    expect(r.success).toBe(false);
  });

  it('accepts q up to 200 chars', () => {
    const r = SearchQuery.safeParse({ q: 'x'.repeat(200) });
    expect(r.success).toBe(true);
  });

  it('defaults page to 1 and per_page to 20', () => {
    const r = SearchQuery.parse({ q: 'AI' });
    expect(r.page).toBe(1);
    expect(r.per_page).toBe(20);
  });

  it('rejects per_page > 50', () => {
    const r = SearchQuery.safeParse({ q: 'AI', per_page: 51 });
    expect(r.success).toBe(false);
  });

  it('accepts per_page = 50', () => {
    const r = SearchQuery.safeParse({ q: 'AI', per_page: 50 });
    expect(r.success).toBe(true);
  });

  it('rejects invalid type', () => {
    const r = SearchQuery.safeParse({ q: 'AI', type: 'unknown' });
    expect(r.success).toBe(false);
  });

  it('accepts each valid type', () => {
    for (const t of ['summary', 'long_research', 'knowledge', 'radar']) {
      const r = SearchQuery.safeParse({ q: 'AI', type: t });
      expect(r.success).toBe(true);
    }
  });

  it('coerces page from string', () => {
    const r = SearchQuery.parse({ q: 'AI', page: '3' });
    expect(r.page).toBe(3);
  });
});

// ──────────────────────────────────────────────────────────────────────
// buildSearchSql
// ──────────────────────────────────────────────────────────────────────

describe('buildSearchSql', () => {
  it('parameterizes query, type, trusted owner and bounded paging', () => {
    const query = buildSearchSql({ q: "AI' OR 1=1 --", type: 'radar', userId: 'owner', page: 3, perPage: 20 });
    expect(query.params).toEqual(["AI' OR 1=1 --", 'radar', 'owner', 20, 40]);
    expect(query.rowsSql).not.toContain("AI' OR");
    for (const placeholder of ['$1', '$2', '$3', '$4', '$5']) expect(query.rowsSql).toContain(placeholder);
  });

  it('uses indexed simple FTS and trigram operators at the unchanged fuzzy threshold', () => {
    const { rowsSql } = buildSearchSql({ q: '智能体', page: 1, perPage: 20 });
    expect(rowsSql).toContain("websearch_to_tsquery('simple', $1)");
    expect(rowsSql).toContain('s.search_tsv @@ sq.tsq');
    expect(rowsSql).toContain('r.search_tsv @@ sq.tsq');
    expect(rowsSql).toContain('LIKE sq.pattern');
    expect(rowsSql).toContain('%>> sq.needle');
    expect(rowsSql).toContain("set_config('pg_trgm.strict_word_similarity_threshold', '0.35', true)");
    expect(rowsSql).not.toContain('to_tsvector(');
  });

  it('keeps anonymous searches out of drafts and preserves owner scoping in SQL', () => {
    const { rowsSql, params } = buildSearchSql({ q: 'AI', page: 1, perPage: 20 });
    expect(params[2]).toBeNull();
    expect(rowsSql).toContain('$3::uuid IS NOT NULL');
    expect(rowsSql).toContain('r."authorId"=$3::uuid');
    expect(rowsSql).toContain("r.status='draft'");
    expect(rowsSql).toContain('CROSS JOIN search_docs sd');
    expect(rowsSql).toContain('CROSS JOIN summaries s');
    expect(rowsSql).toContain('s."isPublicScoreValid"');
  });

  it('counts once before paging and hydrates/highlights only the selected page', () => {
    const query = buildSearchSql({ q: 'AI', page: 1, perPage: 20 });
    expect(query).not.toHaveProperty('countSql');
    const sql = query.rowsSql;
    expect(sql).toContain('count(*) OVER()::int AS total');
    const limit = sql.indexOf('LIMIT $4 OFFSET $5');
    expect(sql.indexOf('ts_headline(')).toBeGreaterThan(limit);
    expect(sql.indexOf('LEFT JOIN researches r2')).toBeGreaterThan(limit);
    expect(sql.match(/LEFT JOIN researches/g)).toHaveLength(1);
    expect(sql).toContain('COALESCE(ranked.total,(SELECT count(*)::int FROM matches))');
    expect(sql).toContain('ORDER BY (rank+boost) DESC, "publishedAt" DESC, id ASC');
  });
});

describe('shapeSearchRow', () => {
  it('decodes legacy HTML entities in result titles', () => {
    const shaped = shapeSearchRow({
      id: 'radar:1',
      type: 'radar',
      refId: '1',
      title: 'Claude Preview&#x27;s capabilities',
      snippet: 'body',
      highlighted: 'body',
      publishedAt: new Date('2026-09-01T00:00:00Z'),
      rank: 1,
    });

    expect(shaped.title).toBe("Claude Preview's capabilities");
  });

  it('converts Date to ISO string', () => {
    const d = new Date('2026-07-23T10:00:00Z');
    const shaped = shapeSearchRow({
      id: 'a',
      type: 'summary',
      refId: 'r1',
      title: 't',
      snippet: 's',
      highlighted: '<mark>t</mark>',
      publishedAt: d,
      rank: 0.123456789,
    });
    expect(shaped.publishedAt).toBe('2026-07-23T10:00:00.000Z');
  });

  it('rounds rank to 4 decimal places', () => {
    const shaped = shapeSearchRow({
      id: 'a',
      type: 'summary',
      refId: 'r1',
      title: 't',
      snippet: 's',
      highlighted: '',
      publishedAt: new Date(),
      rank: 0.123456789,
    });
    expect(shaped.rank).toBe(0.1235);
  });

  it('removes markdown wrappers from highlighted snippets while preserving marks', () => {
    const shaped = shapeSearchRow({
      id: 'a',
      type: 'radar',
      refId: 'r1',
      title: 't',
      snippet: 's',
      highlighted: '![![diagram](https://example.com/image.png)](https://example.com) [](https://example.com/empty.png) <mark>GraphRAG</mark>',
      publishedAt: new Date(),
      rank: 1,
    });
    expect(shaped.highlighted).toBe('diagram <mark>GraphRAG</mark>');
  });
});

// ──────────────────────────────────────────────────────────────────────
// detailHrefForSearchRow
// ──────────────────────────────────────────────────────────────────────

describe('detailHrefForSearchRow', () => {
  it('summary → /radar/[id]', () => {
    expect(detailHrefForSearchRow('summary', 'abc')).toBe('/radar/abc');
  });

  it('long_research → /researches/[id]', () => {
    expect(detailHrefForSearchRow('long_research', 'abc')).toBe('/researches/abc');
  });

  it('knowledge → /researches/[id]', () => {
    expect(detailHrefForSearchRow('knowledge', 'abc')).toBe('/researches/abc');
  });

  it('radar → /radar/[id]', () => {
    expect(detailHrefForSearchRow('radar', 'abc')).toBe('/radar/abc');
  });
});

// ──────────────────────────────────────────────────────────────────────
// isSearchableType
// ──────────────────────────────────────────────────────────────────────

describe('isSearchableType', () => {
  it('accepts summary', () => {
    expect(isSearchableType('summary')).toBe(true);
  });

  it('accepts long_research', () => {
    expect(isSearchableType('long_research')).toBe(true);
  });

  it('accepts knowledge', () => {
    expect(isSearchableType('knowledge')).toBe(true);
  });

  it('accepts radar', () => {
    expect(isSearchableType('radar')).toBe(true);
  });

  it('rejects other strings', () => {
    expect(isSearchableType('research')).toBe(false);
    expect(isSearchableType('')).toBe(false);
    expect(isSearchableType('SUMMARY')).toBe(false); // 大小写敏感
  });
});

// ──────────────────────────────────────────────────────────────────────
// 中文按字节重叠匹配（simple 字典）的契约
// ──────────────────────────────────────────────────────────────────────

describe('simple-dictionary Chinese matching contract', () => {
  it('does not split CJK into single chars', () => {
    // simple 字典行为：plainto_tsquery('simple', '中文测试') 不切词；匹配靠字节重叠
    // 测试是行为契约：buildSearchSql 应该把 q 整体交给 plainto_tsquery('simple', $1)
    const { rowsSql } = buildSearchSql({
      q: '中文测试',
      type: undefined,
      page: 1,
      perPage: 20,
    });
    expect(rowsSql).toContain("websearch_to_tsquery('simple', $1)");
    // 不应试图切词
    expect(rowsSql).not.toContain('zhparser');
    expect(rowsSql).not.toContain('chinese_zh');
  });
});

describe('search highlight sanitization', () => {
  it('keeps mark tags and escapes source HTML', () => {
    expect(sanitizeSearchHighlight('<script>alert(1)</script><mark>RAG</mark>')).toBe(
      '&lt;script&gt;alert(1)&lt;/script&gt;<mark>RAG</mark>',
    );
  });
});

describe('shapeSearchRow match reason', () => {
  it('marks a knowledge row as a judgement match when the API supplies one', () => {
    const shaped = shapeSearchRow({
      id: 'private:1',
      type: 'knowledge',
      refId: 'r1',
      title: 'Card',
      snippet: 's',
      highlighted: '',
      judgementMatch: ' 跨仓库查调用关系时应先用 GitNexus 建索引。 ',
      publishedAt: new Date(),
      rank: 1,
    });
    expect(shaped.matchReason).toBe('judgement');
    expect(shaped.judgementMatch).toBe('跨仓库查调用关系时应先用 GitNexus 建索引。');
  });

  it('leaves matchReason null when the row matched only its snippet', () => {
    const shaped = shapeSearchRow({
      id: 'private:1',
      type: 'knowledge',
      refId: 'r1',
      title: 'Card',
      snippet: 's',
      highlighted: '',
      publishedAt: new Date(),
      rank: 1,
    });
    expect(shaped.matchReason).toBeNull();
  });
});
