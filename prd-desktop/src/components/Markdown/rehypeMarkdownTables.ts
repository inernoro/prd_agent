import type { ExtraProps } from 'react-markdown';

type Element = NonNullable<ExtraProps['node']>;
type Node = Element['children'][number];
type Parent = { children: Node[] };

function cellText(node: Node): string {
  if (node.type === 'text') return node.value;
  if (node.type !== 'element') return '';
  if (node.tagName === 'br' || node.tagName === 'img') return '\n';
  return node.children.map(cellText).join('');
}

function tableRows(parent: Parent): Element[][] {
  const rows: Element[][] = [];
  for (const child of parent.children) {
    if (child.type !== 'element') continue;
    if (child.tagName === 'tr') {
      rows.push(child.children.filter((cell): cell is Element =>
        cell.type === 'element' && (cell.tagName === 'td' || cell.tagName === 'th')));
    } else if (['thead', 'tbody', 'tfoot'].includes(child.tagName)) {
      rows.push(...tableRows(child));
    }
  }
  return rows;
}

function sizeTableColumns(table: Element) {
  const rows = tableRows(table);
  const columns = rows[0]?.length;
  if (!columns || rows.some(row => row.length !== columns || row.some(cell =>
    Number(cell.properties.colSpan ?? 1) !== 1 || Number(cell.properties.rowSpan ?? 1) !== 1))) return;

  const short = Array.from({ length: columns }, (_, column) => rows.every(row => {
    const text = cellText(row[column]);
    return !text.includes('\n') && Array.from(text.trim()).length <= 12;
  }));
  const hasTextColumn = short.includes(false);
  for (const row of rows) {
    row.forEach((cell, column) => {
      cell.properties.dataMarkdownColumn = short[column] ? (hasTextColumn ? 'compact' : 'short') : 'text';
    });
  }
}

export function rehypeMarkdownTables() {
  return (tree: Parent) => {
    function visit(parent: Parent) {
      for (const child of parent.children) {
        if (child.type !== 'element') continue;
        if (child.tagName === 'table') sizeTableColumns(child);
        if (child.tagName === 'thead') {
          for (const row of tableRows(child)) {
            for (const cell of row) {
              if (cell.tagName === 'th') cell.properties.scope ??= 'col';
            }
          }
        }
        visit(child);
      }
    }
    visit(tree);
  };
}
