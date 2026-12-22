/**
 * 「持续优化」入口由两部分共用：检查与验收报告（/improvements）和项目性能（/perf）。
 * 侧栏只有一个「持续优化」，进入的是改进报告；项目性能靠页内入口互相到达。
 * 这几条链接删掉不会让任何页面报错，只会让一边变成找不到的页面，所以在这里钉住。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

describe('持续优化与项目性能互相可达', () => {
  it('侧栏的持续优化仍进入改进报告，并在 /perf 上保持高亮', () => {
    const shell = read('components/layout/AppShell.tsx');
    expect(shell).toMatch(/<Link to=\{projectDestination\('improvements', projectId\)\}[^>]*aria-label="持续优化"/);
    expect(shell).toMatch(/pathname === '\/improvements' \|\| pathname === '\/perf'\) return 'improvements'/);
    expect(read('App.tsx')).toMatch(/<Route path="\/perf" element=\{<PerfPage \/>\} \/>/);
  });

  it('成员看到的项目持续优化，标题行有「项目性能」，指向同一项目', () => {
    expect(read('pages/ProjectActivityPage.tsx'))
      .toMatch(/area === 'improvements' && project && <MotionLink[^>]*to=\{`\/perf\?project=\$\{encodeURIComponent\(project\.id\)\}`\}>项目性能<\/MotionLink>/);
  });

  it('平台改进报告的顶栏有「平台性能」', () => {
    expect(read('pages/ImprovementsPage.tsx')).toMatch(/right=\{<MotionLink[^>]*to="\/perf">平台性能<\/MotionLink>\}/);
  });

  it('性能页的面包屑「持续优化」回到同一项目的持续优化', () => {
    expect(read('pages/PerfPage.tsx')).toMatch(/\{ label: '持续优化', href: projectDestination\('improvements', projectId \|\| null\) \}/);
  });
});
