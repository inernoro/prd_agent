// @vitest-environment jsdom
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { MobileReportRows } from './MobileReportRows';

it('手机逐行显示列名和多行内容，编辑和阅读保持同一坐标且保留空单元格', () => {
  const props = { columns: ['事项', '进展'], rows: [['列表\n搜索', '完成'], ['联调', '']] };
  const node = document.createElement('div');
  node.innerHTML = renderToStaticMarkup(<MobileReportRows {...props} />);
  expect([...node.querySelectorAll('dt')].map((cell) => cell.textContent)).toEqual(['事项', '进展', '事项', '进展']);
  expect([...node.querySelectorAll('dd')].map((cell) => cell.textContent)).toEqual(['列表\n搜索', '完成', '联调', '—']);
  node.innerHTML = renderToStaticMarkup(<MobileReportRows {...props}
    renderCell={(value, row, column, label) => <textarea aria-label={label} name={row + '-' + column} defaultValue={value} />} />);
  expect(node.querySelector('textarea[name="0-1"]')?.textContent).toBe('完成');
  expect(node.querySelector('textarea[name="1-1"]')?.getAttribute('aria-label')).toBe('进展');
});
