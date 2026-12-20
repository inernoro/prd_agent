const template = '<meta name="map-acceptance-template" content="interactive-html-v2"/>';

/** 仅调整本地沙箱里旧版报告的排版。存档、下载、其它 HTML 和新版本均保持原样。 */
export function prepareReportHtml(raw: string, readerCss: string): string {
  const end = raw.indexOf('</head>');
  if (end < 0) return raw;
  const head = raw.slice(0, end);
  if (!head.includes(template) || head.includes('<style data-reader-compat>')) return raw;
  // 只回补明确识别的旧版本。未知排版可能有不同的控件结构。
  if (head.includes('name="map-acceptance-reader"') && !/<meta name="map-acceptance-reader" content="[2345]"\/>/.test(head)) return raw;
  return head + '<style data-reader-compat>' + readerCss + '</style>' + raw.slice(end);
}
