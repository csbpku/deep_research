'use client';

import { Download } from 'lucide-react';
import { AppButton } from '@/components/material/AppButton';
import { downloadTextFile } from '@/lib/download-text-file';
import { buildResearchMarkdown, researchMarkdownFilename, type ExportResearchMarkdownInput } from '@/lib/export-research-markdown';

export function ExportResearchMarkdownButton({ research }: { research: ExportResearchMarkdownInput }) {
  const download = () => {
    downloadTextFile(
      researchMarkdownFilename(research.title),
      buildResearchMarkdown(research),
      'text/markdown;charset=utf-8',
    );
  };

  return (
    <AppButton
      type="button"
      variant="outlined"
      size="small"
      onClick={download}
      startIcon={<Download size={16} aria-hidden="true" />}
    >
      导出 Markdown
    </AppButton>
  );
}
