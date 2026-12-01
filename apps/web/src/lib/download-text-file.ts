// 浏览器端下载文本文件。
//
// 单独抽出来是因为单篇导出与批量导出都要做同一件事：Blob → objectURL →
// 触发 anchor → 立刻释放。撤销必须紧跟在 click 之后，否则每次导出都会漏一个 URL。

export function downloadTextFile(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
