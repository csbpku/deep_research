import { describe, expect, it } from 'vitest';

import { buildResearchBundle, researchBundleFilename } from './export-research-bundle';

const entry = (title: string, markdown: string) => ({ title, markdown });

describe('buildResearchBundle', () => {
  it('lists every entry in the table of contents in input order', () => {
    const bundle = buildResearchBundle([entry('甲', '# 甲\n'), entry('乙', '# 乙\n')]);
    expect(bundle).toContain('## 目录');
    expect(bundle.indexOf('- 甲')).toBeLessThan(bundle.indexOf('- 乙'));
    expect(bundle).toContain('> 共 2 篇');
  });

  it('separates documents so one title cannot absorb the next', () => {
    const bundle = buildResearchBundle([entry('甲', 'A'), entry('乙', 'B')]);
    expect(bundle).toContain('A\n\n---\n\nB');
  });

  it('keeps notes visible so a failed article is not silently dropped', () => {
    const bundle = buildResearchBundle(
      [entry('甲', 'A')],
      { notes: ['「乙」读取失败（HTTP 403），未包含在本次导出中。'] },
    );
    expect(bundle).toContain('> - 「乙」读取失败（HTTP 403），未包含在本次导出中。');
  });

  it('omits the table of contents when nothing was exported', () => {
    const bundle = buildResearchBundle([], { notes: ['当前筛选下没有可导出的内容。'] });
    expect(bundle).toContain('> 共 0 篇');
    expect(bundle).not.toContain('## 目录');
    expect(bundle.endsWith('\n')).toBe(true);
  });

  it('falls back to a placeholder title rather than emitting an empty bullet', () => {
    const bundle = buildResearchBundle([entry('   ', 'A')]);
    expect(bundle).toContain('- 未命名');
  });

  it('records the export time when given one', () => {
    const bundle = buildResearchBundle([entry('甲', 'A')], { generatedAt: new Date('2026-12-01T02:30:00Z') });
    expect(bundle).toMatch(/> 导出时间：/);
  });
});

describe('researchBundleFilename', () => {
  it('encodes label, date and count', () => {
    const name = researchBundleFilename('成果', 3, new Date(2026, 11, 1));
    expect(name).toBe('成果-2026-12-01-3篇.md');
  });

  it('strips path separators from the label', () => {
    const name = researchBundleFilename('a/b:c', 1, new Date(2026, 0, 5));
    expect(name).toBe('a b c-2026-01-05-1篇.md');
  });

  it('falls back when the label has nothing usable', () => {
    expect(researchBundleFilename('   ', 0, new Date(2026, 0, 5))).toBe('研究库-2026-01-05-0篇.md');
  });
});
