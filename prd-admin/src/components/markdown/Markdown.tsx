import ReactMarkdown, { type ExtraProps, type Options } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import './markdownTable.css';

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

function rehypeMarkdownTables() {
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

type MarkdownTableProps = React.ComponentProps<'table'> & ExtraProps & { label?: string };

export function MarkdownTable({ node: _node, label = '表格', ...props }: MarkdownTableProps) {
  return (
    <div className="markdown-table-scroll" role="region" aria-label={label} tabIndex={0}>
      <table {...props} />
    </div>
  );
}

type MarkdownProps = Options & {
  /** Render source newlines as line breaks. */
  breaks?: boolean;
};

export function Markdown({ breaks = true, remarkPlugins, rehypePlugins, components, ...props }: MarkdownProps) {
  return (
    <ReactMarkdown
      {...props}
      remarkPlugins={[remarkGfm, ...(breaks ? [remarkBreaks] : []), ...(remarkPlugins ?? [])]}
      rehypePlugins={[...(rehypePlugins ?? []), rehypeMarkdownTables]}
      components={{ table: MarkdownTable, ...components }}
    />
  );
}
