'use client';

// 研究库的批量导出按钮：把当前筛选下的所有研究拼成一份 Markdown。
//
// 为什么不用 zip：仓库里没有压缩库，而"带走内容"的目标用一份带目录的 .md
// 就能满足——能直接打开、能 diff、能进版本库，还省掉二进制依赖。

import React, { useState } from 'react';
import Alert from '@mui/material/Alert';
import Box from '@mui/material/Box';
import { Download } from 'lucide-react';

import { AppButton } from '@/components/material/AppButton';
import { AppDialog } from '@/components/material/AppDialog';
import { downloadTextFile } from '@/lib/download-text-file';
import { buildResearchBundle, researchBundleFilename } from '@/lib/export-research-bundle';
import { buildResearchMarkdown } from '@/lib/export-research-markdown';
import { fetchResearchExportDetails, type ResearchExportTarget } from '@/lib/research-export-client';

export interface ExportQuery {
  scope: 'published' | 'draft' | 'mine';
  type: string;
  q: string;
  sort: string;
  needsReview: boolean;
  judgementDue: boolean;
}

/** 一次导出的上限：再多就是"全库下载"，应该走别的路径而不是浏览器内存。 */
const MAX_ITEMS = 200;
const PAGE_LIMIT = 50;
const MARKDOWN_MIME = 'text/markdown;charset=utf-8';

const SCOPE_LABEL: Record<ExportQuery['scope'], string> = {
  published: '成果',
  draft: '草稿',
  mine: '我的已发布',
};

function listParams(query: ExportQuery, page: number): URLSearchParams {
  const params = new URLSearchParams({
    scope: query.scope,
    page: String(page),
    limit: String(PAGE_LIMIT),
    sort: query.sort,
  });
  if (query.type !== 'all') params.set('type', query.type);
  if (query.q.trim()) params.set('q', query.q.trim());
  if (query.needsReview) params.set('needsReview', 'true');
  if (query.judgementDue) params.set('judgementDue', 'true');
  return params;
}

interface ListPage {
  items: ResearchExportTarget[];
  total: number;
  totalPages: number;
}

async function fetchPage(query: ExportQuery, page: number, fetchImpl: typeof fetch): Promise<ListPage> {
  const response = await fetchImpl(`/api/researches?${listParams(query, page)}`);
  if (!response.ok) throw new Error(`读取研究列表失败（HTTP ${response.status}）。`);
  return (await response.json()) as ListPage;
}

/** 收集当前筛选下的全部条目；超过上限时截断并说明。 */
export async function collectExportTargets(
  query: ExportQuery,
  fetchImpl: typeof fetch = fetch,
): Promise<{ targets: ResearchExportTarget[]; truncatedFrom: number | null }> {
  const first = await fetchPage(query, 1, fetchImpl);
  const targets: ResearchExportTarget[] = first.items.map((item) => ({ id: item.id, title: item.title }));
  const totalPages = first.totalPages;
  const truncatedFrom = first.total > MAX_ITEMS ? first.total : null;
  for (let page = 2; page <= totalPages && targets.length < MAX_ITEMS; page += 1) {
    const next = await fetchPage(query, page, fetchImpl);
    targets.push(...next.items.map((item) => ({ id: item.id, title: item.title })));
  }
  return { targets: targets.slice(0, MAX_ITEMS), truncatedFrom };
}

interface Outcome {
  count: number;
  notes: string[];
  failure?: string;
}

export function ExportResearchBundleButton({ query }: { query: ExportQuery }) {
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<Outcome | null>(null);

  const run = async () => {
    setBusy(true);
    try {
      const { targets, truncatedFrom } = await collectExportTargets(query);
      if (targets.length === 0) {
        setOutcome({ count: 0, notes: [], failure: '当前筛选下没有可导出的内容。' });
        return;
      }
      const { details, notes } = await fetchResearchExportDetails(targets);
      const now = new Date();
      const notes2 = [...notes];
      if (truncatedFrom !== null) {
        notes2.unshift(`共 ${truncatedFrom} 篇，本次只导出前 ${MAX_ITEMS} 篇；请缩小筛选范围后再导一次。`);
      }
      const bundle = buildResearchBundle(
        details.map((detail) => ({ title: detail.title, markdown: buildResearchMarkdown(detail) })),
        { generatedAt: now, notes: notes2 },
      );
      downloadTextFile(researchBundleFilename(SCOPE_LABEL[query.scope], details.length, now), bundle, MARKDOWN_MIME);
      setOutcome({ count: details.length, notes: notes2 });
    } catch (cause) {
      setOutcome({
        count: 0,
        notes: [],
        failure: cause instanceof Error ? cause.message : '导出失败，请重试。',
      });
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <AppButton
        type="button"
        variant="outlined"
        onClick={() => void run()}
        disabled={busy}
        startIcon={<Download size={16} aria-hidden="true" />}
      >
        {busy ? '导出中…' : '批量导出'}
      </AppButton>
      <AppDialog
        open={outcome !== null}
        onClose={() => setOutcome(null)}
        title={outcome?.failure ? '导出未完成' : '导出完成'}
        description={outcome?.failure ?? (outcome ? `已导出 ${outcome.count} 篇研究，合并成一个 Markdown 文件。` : undefined)}
        actions={<AppButton variant="contained" onClick={() => setOutcome(null)}>知道了</AppButton>}
      >
        {outcome && outcome.notes.length > 0 ? (
          <Alert severity="warning" sx={{ mb: 1 }}>
            <Box component="ul" sx={{ m: 0, pl: 2 }}>
              {outcome.notes.map((note) => <li key={note}>{note}</li>)}
            </Box>
          </Alert>
        ) : null}
      </AppDialog>
    </>
  );
}
