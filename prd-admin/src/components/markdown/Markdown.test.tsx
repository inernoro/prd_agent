// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from './Markdown';

function render(source: string): Document {
  return new DOMParser().parseFromString(renderToStaticMarkup(<Markdown>{source}</Markdown>), 'text/html');
}

describe('Markdown 表格', () => {
  it('紧凑呈现短状态列，保留长说明、列对齐和转义的分隔符', () => {
    const doc = render([
      '| 编号 | 判定 | 依据 |',
      '| --- | :---: | --- |',
      '| D1-1 | **未达标** | 截至本月底未发现必需的分支检查。详见 `required_status_checks`。 |',
      '| D1-2 | 待确认 | 查阅 [构建记录](https://example.com/builds) 并核实 A\\|B。 |',
    ].join('\n'));
    const table = doc.querySelector('.markdown-table-scroll[tabindex="0"] > table')!;
    const rows = [...table.querySelectorAll('tr')];
    expect(rows.map(row => row.children.length)).toEqual([3, 3, 3]);
    expect(rows[0].children[1].getAttribute('scope')).toBe('col');
    expect(rows[1].children[1].getAttribute('data-markdown-column')).toBe('compact');
    expect((rows[1].children[1] as HTMLElement).style.textAlign).toBe('center');
    expect(rows[1].children[1].querySelector('strong')?.textContent).toBe('未达标');
    expect(rows[1].children[2].getAttribute('data-markdown-column')).toBe('text');
    expect(rows[1].querySelector('code')?.textContent).toBe('required_status_checks');
    expect(rows[2].children[2].textContent).toContain('A|B');
  });

  it('由整列内容判断是否紧凑，短值表格保持自然分列', () => {
    const short = render('| 编号 | 判定 |\n| --- | --- |\n| 3-01 | 人工 |');
    expect(short.querySelector('td')?.getAttribute('data-markdown-column')).toBe('short');

    const mixed = render('| 判定 |\n| --- |\n| 通过 |\n| 这条结果需要等待人工补充完整的依据 |');
    expect(mixed.querySelector('td')?.getAttribute('data-markdown-column')).toBe('text');
  });
});
