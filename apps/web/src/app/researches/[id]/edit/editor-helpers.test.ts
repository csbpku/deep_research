import { describe, expect, it } from 'vitest';

import {
  auditActionLabel,
  auditDiffEntries,
  autoSaveLabel,
  clampOutlineWidth,
  clampToolsWidth,
  draftSnapshot,
  formatDiffValue,
  parseDraftSnapshot,
  sourceTypeLabel,
} from './editor-helpers';

describe('research editor helpers', () => {
  it('clamps sidebar widths within their accessible bounds', () => {
    expect(clampOutlineWidth(80)).toBe(150);
    expect(clampOutlineWidth(240)).toBe(240);
    expect(clampOutlineWidth(500)).toBe(320);

    expect(clampToolsWidth(120)).toBe(240);
    expect(clampToolsWidth(340)).toBe(340);
    expect(clampToolsWidth(640)).toBe(460);
  });

  it('round-trips draft snapshots and fills missing fields cleanly', () => {
    const raw = draftSnapshot({
      title: 'Title',
      body: 'Body',
      background: 'Bg',
      conclusion: 'Conc',
      risks: 'Risk',
      tagsInput: 'a, b',
    });
    expect(parseDraftSnapshot(raw)).toEqual({
      title: 'Title',
      body: 'Body',
      background: 'Bg',
      conclusion: 'Conc',
      risks: 'Risk',
      tagsInput: 'a, b',
    });
    expect(parseDraftSnapshot('{"title":"Only"}')).toEqual({
      title: 'Only',
      body: '',
      background: '',
      conclusion: '',
      risks: '',
      tagsInput: '',
    });
  });

  it('formats status labels, source types, and audit diffs', () => {
    expect(autoSaveLabel('pending')).toBe('编辑中…');
    expect(autoSaveLabel('saved')).toBe('已自动保存');
    expect(autoSaveLabel('idle')).toBe('');

    expect(auditActionLabel('publish')).toBe('发布');
    expect(auditActionLabel('custom')).toBe('custom');

    expect(sourceTypeLabel('github')).toBe('GitHub');
    expect(sourceTypeLabel('url')).toBe('网页');
    expect(sourceTypeLabel(undefined)).toBe('来源');

    expect(formatDiffValue(['a', 'b'])).toBe('a、b');
    expect(formatDiffValue(null)).toBe('（空）');

    expect(
      auditDiffEntries({
        body: { from: '', to: 'updated' },
        tags: { from: ['x'], to: ['x', 'y'] },
      }),
    ).toEqual([
      { field: '正文（按前后文本）', from: '（空）', to: 'updated' },
      { field: '标签', from: 'x', to: 'x、y' },
    ]);
  });
});
