import { Marked, type Token, type Tokens } from 'marked';

export function markdownInlineText(tokens: Token[]): string {
  return tokens.map(token => {
    if (token.type === 'br' || token.type === 'image') return '\n';
    if (token.type === 'html') return /<\s*br\b/i.test(token.raw) ? '\n' : '';
    if ('tokens' in token && Array.isArray(token.tokens)) return markdownInlineText(token.tokens);
    return 'text' in token && typeof token.text === 'string' ? token.text : token.raw;
  }).join('');
}

export function markdownTableColumns(table: Tokens.Table) {
  const rows = [table.header, ...table.rows];
  const short = table.header.map((_, column) => rows.every(row => {
    const text = markdownInlineText(row[column].tokens);
    return !text.includes('\n') && Array.from(text.trim()).length <= 12;
  }));
  const hasTextColumn = short.includes(false);
  return short.map(isShort => isShort ? (hasTextColumn ? 'compact' : 'short') : 'text');
}

const markdown = new Marked({
  gfm: true,
  renderer: {
    table(table) {
      const columns = markdownTableColumns(table);
      const row = (cells: Tokens.TableCell[], heading: boolean) => {
        const tag = heading ? 'th' : 'td';
        return '<tr>' + cells.map((cell, index) => {
          const align = cell.align ? ` align="${cell.align}"` : '';
          const scope = heading ? ' scope="col"' : '';
          return `<${tag}${scope}${align} data-markdown-column="${columns[index]}">${this.parser.parseInline(cell.tokens)}</${tag}>`;
        }).join('') + '</tr>';
      };
      const body = table.rows.length ? '<tbody>' + table.rows.map(cells => row(cells, false)).join('') + '</tbody>' : '';
      return '<div class="markdown-table-scroll" role="region" aria-label="表格" tabindex="0"><table><thead>'
        + row(table.header, true) + '</thead>' + body + '</table></div>\n';
    },
  },
});

export function renderMarkdownDocument(source: string, breaks = false): string {
  return markdown.parse(source, { async: false, breaks });
}
