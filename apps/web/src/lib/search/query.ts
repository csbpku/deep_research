// Search query builder —— 构造 raw SQL 用于 search_docs。
//
// 契约源：docs/archive/2026-09-08-agent-prompts/week4-engineer-a.md §任务 2
// 约束：
//   - simple 字典全文检索 + pg_trgm 近似匹配（两者均已在基础 migration 启用）
//   - 参数化查询；禁止拼接
//   - search_docs 保持 published-only；雷达候选从 summaries 动态加入；本人草稿独立按 owner 召回
//   - 全部结果中，已发布雷达只保留 radar 形态，避免与 summary 重复

import type { Prisma } from '@prisma/client';
import { SEARCH_STALENESS_BOOST, STALENESS_THRESHOLDS } from './staleness-policy';
import { cleanResearchLabel } from '@/lib/research-markdown-cleanup';
import { RADAR_PUBLIC_REVIEW_SQL } from '@/lib/radar/visibility';

/**
 * 搜索参数。
 * q.trim() 已由上游 zod 完成；这里不再 trim。
 */
export interface BuildSearchArgs {
  q: string;
  type?: SearchableType | undefined;
  userId?: string | null;
  page: number;
  perPage: number;
}

export interface SearchRow {
  id: string;
  type: string;
  refId: string;
  title: string;
  snippet: string;
  highlighted: string;
  publishedAt: Date;
  rank: number;
  isPrivate: boolean;
}

export type SearchableType = 'summary' | 'long_research' | 'knowledge' | 'radar';

/** One indexed candidate scan, window count and post-page hydration. */
export function buildSearchSql(args: BuildSearchArgs): {
  rowsSql: string;
  params: unknown[];
} {
  const body = `radar_search_body(s.body, s."distilledTier", s."contentReviewStatus", s.tags)`;
  const snippet = 's.search_snippet';
  // Operators use the same 0.35 threshold as the former numeric comparison.
  // MATERIALIZED evaluates these transaction-local settings before dependent
  // GIN scans. Every arm consumes sq, so pooled sessions retain no GUC changes.
  const contains = (column: string) => `${column} LIKE sq.pattern ESCAPE E'\\\\'`;
  const fuzzy = (column: string) => `${column} %>> sq.needle`;
  const matches = (vector: string, title: string, texts: string[], fuzzyTexts: string[]) => `(
    ${[title, ...texts].map(contains).join(' OR ')}
    OR ${vector} @@ sq.tsq
    OR (char_length(sq.needle) >= 3 AND (
      ${title} % sq.needle OR ${[title, ...fuzzyTexts].map(fuzzy).join(' OR ')}
    ))
  )`;
  const judgementMatches = (column: string) => `(${column} IS NOT NULL AND (
    strpos(lower(${column}), sq.needle) > 0 OR similarity(lower(${column}), sq.needle) >= 0.35
  ))`;
  const rowsSql = String.raw`
    WITH search_query AS MATERIALIZED (
      SELECT websearch_to_tsquery('simple', $1) AS tsq, lower($1) AS needle,
        '%' || replace(replace(replace(lower($1), E'\\', E'\\\\'), '%', E'\\%'), '_', E'\\_') || '%' AS pattern,
        set_config('pg_trgm.similarity_threshold', '0.35', true) AS similarity_threshold,
        set_config('pg_trgm.strict_word_similarity_threshold', '0.35', true) AS word_threshold
    ), candidates AS (
      SELECT sd.id::text AS id, sd.type::text AS type, sd."refId", sd.title,
        sd.snippet, sd."publishedAt", false AS "isPrivate",
        (ts_rank(sd.doc_tsv, sq.tsq)*4
          + CASE WHEN lower(sd.title)=sq.needle THEN 8 ELSE 0 END
          + CASE WHEN strpos(lower(sd.title),sq.needle)>0 THEN 4 ELSE 0 END
          + greatest(similarity(lower(sd.title),sq.needle), strict_word_similarity(sq.needle,lower(sd.title)))*3
          + strict_word_similarity(sq.needle,lower(sd.snippet))*1.5)::float8 AS rank,
        ${judgementMatches('sd."searchJudgement"')} AS "judgementMatched",
        sd."searchJudgementReviewAt" AS "rankReviewAt", false AS "tagMatch"
      FROM search_query sq CROSS JOIN search_docs sd
      WHERE ${matches('sd.doc_tsv', 'lower(sd.title)', ['lower(sd.snippet)'], ['lower(sd.snippet)'])}

      UNION ALL
      SELECT 'radar:' || s.id::text, 'radar'::text, s.id, s.title, ${snippet},
        COALESCE(s."publishedAt",s."createdAt"), false,
        (ts_rank(s.search_tsv,sq.tsq)*4
          + CASE WHEN lower(s.title)=sq.needle THEN 8 ELSE 0 END
          + CASE WHEN strpos(lower(s.title),sq.needle)>0 THEN 4 ELSE 0 END
          + CASE WHEN EXISTS (SELECT 1 FROM unnest(s.tags) tag WHERE lower(tag)=sq.needle) THEN 3 ELSE 0 END
          + greatest(similarity(lower(s.title),sq.needle),strict_word_similarity(sq.needle,lower(s.title)))*3
          + strict_word_similarity(sq.needle,lower(COALESCE(s.interpretation,'')))*1.5
          + strict_word_similarity(sq.needle,s.search_body_prefix)*0.75)::float8,
        false, NULL::timestamptz,
        EXISTS (SELECT 1 FROM unnest(s.tags) tag WHERE strpos(lower(tag),sq.needle)>0)
      FROM search_query sq CROSS JOIN summaries s
      WHERE s.source='daily' AND s."syncRunId" IS NOT NULL AND s."isPublicScoreValid"
        AND s.status IN ('candidate','published')
        AND (s."distilledTier"='skim'
          OR (s."distilledTier" IN ('collection','deep_read') AND 'external_reading'=ANY(COALESCE(s.tags,ARRAY[]::text[])))
          OR (s."distilledTier" IN ('collection','deep_read') AND ${RADAR_PUBLIC_REVIEW_SQL}))
        AND (
          ${matches('s.search_tsv', 'lower(s.title)', ["lower(COALESCE(s.interpretation,''))", `lower(${body})`], ["lower(COALESCE(s.interpretation,''))", `s.search_body_prefix`])}
          OR (${contains('lower(radar_search_tags(s.tags))')}
            AND EXISTS (SELECT 1 FROM unnest(s.tags) tag WHERE strpos(lower(tag),sq.needle)>0))
        )

      UNION ALL
      SELECT 'private:' || r.id::text,
        CASE WHEN r.type::text='knowledge' THEN 'knowledge' ELSE 'long_research' END,
        r.id, r.title, left(COALESCE(NULLIF(r.conclusion,''),r.body),1000), r."updatedAt", true,
        (ts_rank(r.search_tsv,sq.tsq)*4
          + CASE WHEN lower(r.title)=sq.needle THEN 8 ELSE 0 END
          + CASE WHEN strpos(lower(r.title),sq.needle)>0 THEN 4 ELSE 0 END
          + greatest(similarity(lower(r.title),sq.needle),strict_word_similarity(sq.needle,lower(r.title)))*3)::float8,
        ${judgementMatches('r.judgement')}, r."judgementReviewAt", false
      FROM search_query sq CROSS JOIN researches r
      WHERE $3::uuid IS NOT NULL AND r."authorId"=$3::uuid AND r.status='draft'
        AND ${matches('r.search_tsv', 'lower(r.title)', ["lower(COALESCE(r.conclusion,''))", 'lower(r.body)'], ["lower(COALESCE(r.conclusion,''))", 'lower(left(r.body,2000))'])}
    ), matches AS MATERIALIZED (
      SELECT candidates.*,
        CASE WHEN type='knowledge' AND "judgementMatched" THEN
          CASE WHEN "rankReviewAt" < now()-interval '${STALENESS_THRESHOLDS.abandoned} days' THEN ${SEARCH_STALENESS_BOOST.abandoned}
            WHEN "rankReviewAt" < now()-interval '${STALENESS_THRESHOLDS.aged} days' THEN ${SEARCH_STALENESS_BOOST.aged}
            ELSE ${SEARCH_STALENESS_BOOST.fresh} END
          ELSE 0.0 END AS boost
      FROM candidates WHERE ($2::text IS NULL OR type=$2)
    ), page_rows AS MATERIALIZED (
      SELECT *, count(*) OVER()::int AS total FROM matches
      ORDER BY (rank+boost) DESC, "publishedAt" DESC, id ASC LIMIT $4 OFFSET $5
    )
    SELECT ranked.id, ranked.type, ranked."refId", ranked.title, ranked.snippet,
      CASE WHEN ranked.id IS NOT NULL THEN ts_headline('simple',ranked.snippet,
        (SELECT tsq FROM search_query),'StartSel=<mark>, StopSel=</mark>, MaxWords=20, MinWords=5') END AS highlighted,
      ranked."publishedAt", ranked."isPrivate", ranked.rank,
      CASE WHEN ranked."judgementMatched" THEN left(r2.judgement,240) END AS "judgementMatch",
      left(r2.body,240) AS "bodyPreview", r2."judgementConfidence",
      left(r2."judgementScope",120) AS "judgementScope", r2."judgementReviewAt",
      r2."judgementReviewAt" < now() AS "judgementStale",
      strpos(lower(ranked.title),lower($1))>0 AS "titleMatch", ranked."tagMatch",
      -- An empty/out-of-range page still returns its exact total, using the
      -- already materialized matches rather than rescanning source tables.
      COALESCE(ranked.total,(SELECT count(*)::int FROM matches)) AS total
    FROM (VALUES (1)) AS anchor(n)
    LEFT JOIN page_rows ranked ON true
    LEFT JOIN researches r2 ON ranked.type='knowledge' AND r2.id=ranked."refId"
    ORDER BY (ranked.rank+ranked.boost) DESC, ranked."publishedAt" DESC, ranked.id ASC
  `;
  return { rowsSql, params: [args.q, args.type ?? null, args.userId ?? null, args.perPage, (args.page-1)*args.perPage] };
}

/**
 * 把 Prisma 返回的 row 转成 API 响应需要的形状（数字 → string/dict）。
 * publishedAt: Date → ISO string；rank: number → 4 位精度浮点。
 */
export function shapeSearchRow(row: {
  id: string;
  type: string;
  refId: string;
  title: string;
  snippet: string;
  highlighted: string;
  publishedAt: Date;
  rank: number;
  isPrivate?: boolean;
  judgementMatch?: string | null;
  bodyPreview?: string | null;
  judgementConfidence?: string | null;
  judgementScope?: string | null;
  judgementStale?: boolean;
  judgementReviewAt?: Date | string | null;
  titleMatch?: boolean;
  tagMatch?: boolean;
}) {
  const judgementMatch = row.judgementMatch?.trim() || null;
  const matchReasons: Array<'judgement' | 'title' | 'tag'> = [];
  if (judgementMatch) matchReasons.push('judgement');
  if (row.titleMatch) matchReasons.push('title');
  if (row.tagMatch) matchReasons.push('tag');
  return {
    id: row.id,
    type: row.type,
    refId: row.refId,
    title: cleanResearchLabel(row.title),
    snippet: row.snippet,
    highlighted: sanitizeSearchHighlight(row.highlighted),
    judgementMatch,
    bodyPreview: row.bodyPreview?.trim() || null,
    judgementConfidence: row.judgementConfidence ?? null,
    judgementScope: row.judgementScope?.trim() || null,
    judgementStale: row.judgementStale === true,
    judgementReviewAt: row.judgementReviewAt ?? null,
    matchReasons,
    matchReason: matchReasons[0] ?? null,
    publishedAt: row.publishedAt.toISOString(),
    rank: Number(row.rank.toFixed(4)),
    isPrivate: row.isPrivate === true,
  };
}

/**
 * 详情链接：根据 search_doc.type 决定指向哪个详情页。
 * - summary → /radar/{refId}（摘要记录统一通过雷达详情展示）
 * - long_research / knowledge → /researches/{refId}
 */
export function detailHrefForSearchRow(type: string, refId: string): string {
  if (type === 'radar') return `/radar/${refId}`;
  if (type === 'summary') return `/radar/${refId}`;
  return `/researches/${refId}`;
}

/**
 * Type guard：保留给将来其他模块复用，目前仅文档化。
 */
export function isSearchableType(t: string): t is SearchableType {
  return t === 'summary' || t === 'long_research' || t === 'knowledge' || t === 'radar';
}

/** 清掉摘要里不适合搜索结果展示的 Markdown 外壳，保留可读文本。 */
function stripSearchMarkdown(value: string): string {
  return value
    .replace(/!\[!\[([^\]]*)\]\([^)]*\)\]\([^)]*\)/gu, '$1')
    .replace(/!\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/`{1,3}/gu, '')
    .replace(/[ \t]{2,}/gu, ' ');
}

/** 只允许数据库高亮器生成的 <mark>，其余来源文本一律转义。 */
export function sanitizeSearchHighlight(value: string): string {
  const markStart = '\u0001';
  const markEnd = '\u0002';
  return stripSearchMarkdown(value)
    .replaceAll('<mark>', markStart)
    .replaceAll('</mark>', markEnd)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
    .replaceAll(markStart, '<mark>')
    .replaceAll(markEnd, '</mark>');
}

/** 类型 re-export 保留，便于 IDE 推断。 */
export type SearchArgs = Prisma.Sql;
