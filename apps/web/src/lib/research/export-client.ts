// 批量导出的客户端数据准备：按 id 逐篇拉详情。
//
// 列表接口不返回 background/conclusion/risks/核验披露，所以只能逐篇取详情。
// 单篇失败只记一条说明，不能让整批导出失败——否则一篇权限变更就会让
// 用户连其余几十篇都拿不到。

import type { ExportResearchMarkdownInput } from '../export-research-markdown';

export interface ResearchExportTarget {
  id: string;
  title: string;
}

/** 详情接口里导出用到的字段；其余字段忽略。 */
export type ResearchExportDetail = ExportResearchMarkdownInput;

export interface ResearchExportFetchResult {
  details: ResearchExportDetail[];
  notes: string[];
}

const CONCURRENCY = 5;

export async function fetchResearchExportDetails(
  targets: ResearchExportTarget[],
  fetchImpl: typeof fetch = fetch,
): Promise<ResearchExportFetchResult> {
  const slots: Array<ResearchExportDetail | null> = new Array(targets.length).fill(null);
  const notes: string[] = [];
  let cursor = 0;

  // 有序并发：同时最多 5 个请求，但结果按原顺序落位。
  // 串行拉 200 篇要几十秒，用户会以为页面卡死；并发太高又会打爆 BFF。
  const worker = async () => {
    while (cursor < targets.length) {
      const index = cursor;
      cursor += 1;
      const target = targets[index];
      try {
        const response = await fetchImpl(`/api/researches/${target.id}`);
        if (!response.ok) {
          notes.push(`「${target.title}」读取失败（HTTP ${response.status}），未包含在本次导出中。`);
          continue;
        }
        slots[index] = (await response.json()) as ResearchExportDetail;
      } catch {
        notes.push(`「${target.title}」读取失败（网络异常或响应无效），未包含在本次导出中。`);
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, worker));
  return { details: slots.filter((slot): slot is ResearchExportDetail => slot !== null), notes };
}
