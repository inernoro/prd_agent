import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// 滚动容器应用 transform 后会裁掉 fixed 抽屉。只允许卡片快照移动。
describe('主导航切页不重播入场动画，固定抽屉仍以视口为参照', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '../../web/src/index.css'), 'utf8');
  const shell = fs.readFileSync(path.resolve(__dirname, '../../web/src/components/layout/AppShell.tsx'), 'utf8');
  it('页面壳和 CSS 都不再挂载全页入场动画', () => {
    expect(shell).not.toContain('cds-page-enter');
    expect(css).not.toContain('cds-page-enter');
    expect(shell).toContain('cds-main');
  });
  it('滚动容器不变换，也不持有动画填充态', () => {
    const main = [...css.matchAll(/\.cds-main\s*\{([^}]*)\}/g)].map(m => m[1]).join('\n');
    expect(main).toMatch(/overflow-y\s*:\s*auto/);
    expect(main).not.toMatch(/(?:^|[;\s])(?:transform|animation(?:-fill-mode)?)\s*:\s*(?!none\b)/);
    expect(main).toContain('view-transition-name: cds-content');
  });
});
