import { describe, expect, it } from 'vitest';
import { runInNewContext } from 'node:vm';
import { buildMarkdownReportDocument } from '../../web/src/lib/report-document.js';

describe('Markdown 报告同页锚点', () => {
  it('返回顶部的空片段只滚动当前文档，不触发 srcDoc 默认导航', () => {
    const html = buildMarkdownReportDocument('[返回顶部](#)\n\n## 正文', 'light');
    let listener: (event: unknown) => void = () => { throw new Error('未注册点击监听'); };
    let prevented = false;
    let top: unknown;
    class Anchor {
      closest() { return this; }
      getAttribute() { return '#'; }
    }
    runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
      Element: Anchor,
      document: { addEventListener: (_: string, callback: typeof listener) => { listener = callback; } },
      window: { scrollTo: (options: unknown) => { top = options; } },
    });
    listener({ target: new Anchor(), preventDefault: () => { prevented = true; } });
    expect(prevented).toBe(true);
    expect(top).toEqual({ top: 0, behavior: 'smooth' });
  });

  it('在 srcDoc 内接管有效锚点并保留外部链接默认行为', () => {
    const document = buildMarkdownReportDocument(
      '[查看](#目标)\n\n## 目标\n\n[外部](https://example.com)',
      'dark',
    );

    expect(document).toContain("source.closest('a[href^=\"#\"]')");
    expect(document).toContain("document.getElementById(targetId)");
    expect(document).toContain("event.preventDefault()");
    expect(document).toContain("target.scrollIntoView({ behavior: 'smooth', block: 'start' })");
    expect(document).not.toContain("location.hash =");
    expect(document).toContain('<h2 id="目标">目标</h2>');
    expect(document).toContain('<a href="https://example.com">外部</a>');
  });

  it('用真实 Markdown 渲染链路为英文标题与重复标题生成稳定 ID', () => {
    const document = buildMarkdownReportDocument(
      '[首个](#hello-world)\n\n## Hello World\n\n## Hello World',
      'light',
    );

    expect(document).toContain('<h2 id="hello-world">Hello World</h2>');
    expect(document).toContain('<h2 id="hello-world-1">Hello World</h2>');
  });

  it('先保留显式标题 ID，再为 Markdown 标题分配未占用的后缀', () => {
    const document = buildMarkdownReportDocument(
      '## Foo\n\n<h2 id="foo">显式标题</h2>\n\n<h2 id=foo-1>显式后缀</h2>\n\n## Foo',
      'light',
    );

    expect(document).toContain('<h2 id="foo-2">Foo</h2>');
    expect(document).toContain('<h2 id="foo">显式标题</h2>');
    expect(document).toContain('<h2 id=foo-1>显式后缀</h2>');
    expect(document).toContain('<h2 id="foo-3">Foo</h2>');
  });

  it('显式锚点与同名 Markdown 标题各自获得唯一 ID', () => {
    const document = buildMarkdownReportDocument(
      '[查看](#关联测试方法)\n\n<a id="关联测试方法"></a>\n## 关联测试方法',
      'light',
    );

    expect(document).toContain('<a id="关联测试方法"></a>');
    expect(document).toContain('<h2 id="关联测试方法-1">关联测试方法</h2>');
    expect(document.match(/id="关联测试方法"/g)).toHaveLength(1);
  });

  it('按当前主题生成可读链接颜色', () => {
    expect(buildMarkdownReportDocument('', 'light')).toContain('#2563eb');
    expect(buildMarkdownReportDocument('', 'dark')).toContain('#60a5fa');
  });

  it('报告长文列可换行，短状态列和 GFM 对齐规则保留在滚动表格内', () => {
    const document = buildMarkdownReportDocument([
      '| 红线 | 判定 | 依据 |',
      '| --- | :---: | --- |',
      '| D1-1 | **未达标** | 截至本月底未发现必需的分支检查。详见 `required_status_checks`。 |',
    ].join('\n'), 'dark');
    expect(document).toContain('<div class="markdown-table-scroll" role="region" aria-label="表格" tabindex="0"><table>');
    expect(document).toContain('<th scope="col" align="center" data-markdown-column="compact">判定</th>');
    expect(document).toContain('<td align="center" data-markdown-column="compact"><strong>未达标</strong></td>');
    expect(document).toContain('<td data-markdown-column="text">截至本月底');
  });

  it('保留引号内的大于号与属性文本，章节身份不写入属性值', () => {
    const document = buildMarkdownReportDocument(
      '<h2 title="a > b">Hello</h2>\n\n<h2 title=\'a > b\' id="kept">Existing</h2>',
      'light',
    );
    expect(document).toContain('<h2 title="a > b" id="hello">Hello</h2>');
    expect(document).toContain('<h2 title=\'a > b\' id="kept">Existing</h2>');
  });

  it('为 Markdown 中直接写入的 HTML 表格保留原来的边框与内边距', () => {
    const table = '<table><tr><td colspan="2">合并列</td></tr></table>';
    const document = buildMarkdownReportDocument(table, 'light');
    expect(document).toContain(table);
    expect(document).toContain('th, td { border: 1px solid rgba(127,127,127,0.3); padding: 0.375rem 0.625rem; }');
  });
});
