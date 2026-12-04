import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MAP_MARK, MapBrandMark } from './MapBrandMark';

describe('MapBrandMark', () => {
  it('画折页标志，不回退到图片，也不在标志里混第二种颜色', () => {
    const html = renderToStaticMarkup(<MapBrandMark />);
    expect(html).toContain('aria-label="MAP"');
    expect(html).toContain(MAP_MARK.front);
    expect(html).not.toMatch(/<img|<circle|semantic-/);
  });

  it('浏览器标签页图标和站内是同一枚', () => {
    const favicon = readFileSync(resolve(process.cwd(), 'public/favicon.svg'), 'utf8');
    expect(favicon).toContain(MAP_MARK.front);
    expect(favicon).toContain(MAP_MARK.back);
    expect(readFileSync(resolve(process.cwd(), 'index.html'), 'utf8')).toContain('/favicon.svg');
  });
});
