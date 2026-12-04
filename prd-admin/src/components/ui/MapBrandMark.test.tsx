import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MapBrandMark } from './MapBrandMark';

describe('MapBrandMark', () => {
  it('使用可缩放的路径节点标识，不回退到文字 favicon 图片', () => {
    const html = renderToStaticMarkup(<MapBrandMark />);
    expect(html).toContain('aria-label="MAP"');
    expect(html.match(/<circle/g)).toHaveLength(3);
    expect(html).not.toContain('<img');
  });
});
