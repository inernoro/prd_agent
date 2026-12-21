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
  it.each([2, 3, 4, 5])('旧阅读器 %i 的竖图和风险标志使用新版布局，保留原文', version => {
    const early = old.replace('</head>', '<meta name="map-acceptance-reader" content="' + version + '"/></head>');
    const rendered = prepareReportHtml(early, readerCss);
    expect(rendered).toContain('<style data-reader-compat>');
    expect(rendered).toContain('.nav-copy span { white-space:nowrap }');
    expect(rendered).toContain('.vw-image-layer .vw-stage img { min-width:0; height:100%');
    expect(rendered).toContain('点图放大');
    expect(rendered.endsWith('</style></head>' + body)).toBe(true);
    expect(prepareReportHtml(rendered, readerCss)).toBe(rendered);
  });
  it('普通 HTML、正文中的代码示例和带阅读器版本的新模板保持原样', () => {
    for (const html of [
      body, '<head></head>' + meta + body, '<head>' + meta.replace('v2', 'v3') + '</head>' + body,
      old.replace('</head>', '<meta name="map-acceptance-reader" content="7"/></head>'),
      old.replace('</head>', '<meta name="map-acceptance-reader" content="6"/></head>'),
    ]) expect(prepareReportHtml(html, readerCss)).toBe(html);
  });
});
