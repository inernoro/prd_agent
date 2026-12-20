import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { prepareReportHtml } from '../../web/src/components/reports/prepareReportHtml';

const readerCss = readFileSync(new URL('../../web/src/components/reports/reader.generated.css', import.meta.url), 'utf8');
const meta = '<meta name="map-acceptance-template" content="interactive-html-v2"/>';
const body = '<body><figure class="lb-frame"></figure></body>';
const old = '<head>' + meta + '</head>' + body;

describe('交互验收报告旧版排版', () => {
  it('只给老模板的副本加样式，使用与离线包一致的布局', () => {
    const css = readFileSync(new URL('../../../.claude/skills/create-visual-test-to-kb/scripts/reader.css', import.meta.url), 'utf8');
    const rendered = prepareReportHtml(old, readerCss);
    expect(rendered).toContain(css);
    expect(rendered.endsWith('</style></head>' + body)).toBe(true);
    expect(rendered).not.toContain('<script');
    expect(prepareReportHtml(rendered, readerCss)).toBe(rendered);
  });
  it('回补旧阅读器的风险标志换行问题，保留原图序、时间和风险状态', () => {
    const early = old.replace('</head>', '<meta name="map-acceptance-reader" content="2"/></head>');
    const rendered = prepareReportHtml(early, readerCss);
    expect(rendered).toContain('<style data-reader-compat>');
    expect(rendered).toContain('.nav-copy span { white-space:nowrap }');
    expect(rendered.endsWith('</style></head>' + body)).toBe(true);
    expect(prepareReportHtml(rendered, readerCss)).toBe(rendered);
  });
  it('普通 HTML、正文中的代码示例和带阅读器版本的新模板保持原样', () => {
    for (const html of [
      body, '<head></head>' + meta + body, '<head>' + meta.replace('v2', 'v3') + '</head>' + body,
      old.replace('</head>', '<meta name="map-acceptance-reader" content="3"/></head>'),
      old.replace('</head>', '<meta name="map-acceptance-reader" content="4"/></head>'),
    ]) expect(prepareReportHtml(html, readerCss)).toBe(html);
  });
});
