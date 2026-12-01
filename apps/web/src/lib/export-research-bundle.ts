// 批量导出：把多篇研究拼成一份 Markdown，而不是打 zip。
//
// 不引第三方压缩库：一份带目录的 .md 能直接打开、能 diff、能进版本库，
// 对"把内容带走"这个目标足够；zip 还要额外依赖与二进制处理。

export interface ResearchBundleEntry {
  title: string;
  markdown: string;
}

export interface ResearchBundleOptions {
  /** 导出时间；由调用方传入，保持函数纯净。 */
  generatedAt?: Date;
  /** 未能导出的条目说明，例如「读取失败」。 */
  notes?: string[];
}

const DOCUMENT_SEPARATOR = '\n\n---\n\n';

function filenameSafe(value: string): string {
  return value.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
}

function formatTimestamp(date: Date): string {
  // 与单篇导出保持同一格式来源，避免两处各写一套时间格式。
  return date.toLocaleString('zh-CN', { hour12: false });
}

export function buildResearchBundle(
  entries: ResearchBundleEntry[],
  options: ResearchBundleOptions = {},
): string {
  const lines = ['# 研究库导出', ''];
  if (options.generatedAt) lines.push(`> 导出时间：${formatTimestamp(options.generatedAt)}`, '');
  lines.push(`> 共 ${entries.length} 篇`, '');

  const notes = (options.notes ?? []).map((note) => note.trim()).filter(Boolean);
  if (notes.length > 0) {
    lines.push('> 注意：', ...notes.map((note) => `> - ${note}`), '');
  }

  if (entries.length > 0) {
    lines.push('## 目录', '');
    for (const entry of entries) lines.push(`- ${entry.title.trim() || '未命名'}`);
    lines.push('');
  }

  const body = entries.map((entry) => entry.markdown.trimEnd()).join(DOCUMENT_SEPARATOR);
  return `${lines.join('\n').trimEnd()}${body ? `${DOCUMENT_SEPARATOR}${body}` : ''}\n`;
}

export function researchBundleFilename(label: string, count: number, date: Date): string {
  const stamp = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, '0'),
    String(date.getDate()).padStart(2, '0'),
  ].join('-');
  const safe = filenameSafe(label);
  return `${safe || '研究库'}-${stamp}-${count}篇.md`;
}
