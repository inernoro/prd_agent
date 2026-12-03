/** 根据 mimeType 推断扩展名，确保下载的附件带后缀 */
export function ensureDownloadName(name: string | undefined | null, mimeType?: string | null): string {
  const base = name || 'output';
  if (/\.\w{1,5}$/.test(base) || !mimeType) return /\.\w{1,5}$/.test(base) ? base : `${base}.txt`;
  const kinds: Array<[string, string]> = [['markdown', 'md'], ['json', 'json'], ['csv', 'csv'], ['html', 'html'], ['xml', 'xml'], ['javascript', 'js']];
  return `${base}.${kinds.find(([kind]) => mimeType.includes(kind))?.[1] ?? 'txt'}`;
}

/** 通知正文常带 Markdown 记号。弹出卡和列表只要一两行，去掉记号当纯文字显示。 */
export function notificationPlainText(text: string): string {
  return text
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/^\s*[-*]\s+/gm, '')
    .replace(/^[\s|:-]+$/gm, '')
    .replace(/\|/g, ' ')
    .replace(/\s*\n+\s*/g, ' ')
    .trim();
}
