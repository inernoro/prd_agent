/**
 * 「持续优化」只保留项目性能（/perf）。原来的检查与验收报告页已删除，
 * 侧栏、项目卡片、监控里的入口都直达 /perf，旧地址带着项目参数转过去。
 * 这些接线删掉不会让任何页面报错，只会让入口退回旧页或变成找不到的页面，所以在这里钉住。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDestination, projectDestinations } from '../../web/src/lib/projectNavigation';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (file: string) => fs.readFileSync(path.join(SRC, file), 'utf8');

describe('持续优化直达项目性能', () => {
  it('项目入口「持续优化」解析到同一项目的 /perf', () => {
    const entry = projectDestinations.find(item => item.label === '持续优化');
    expect(entry?.area).toBe('perf');
    expect(projectDestination('perf', 'map')).toBe('/perf?project=map');
    expect(projectDestination('perf')).toBe('/perf');
  });

  it('侧栏的持续优化进入 /perf 并在该页高亮', () => {
    const shell = read('components/layout/AppShell.tsx');
    expect(shell).toMatch(/<Link to=\{projectDestination\('perf', projectId\)\}[^>]*aria-label="持续优化"/);
    expect(shell).toMatch(/pathname === '\/perf'\) return 'improvements'/);
    expect(read('App.tsx')).toMatch(/<Route path="\/perf" element=\{<PerfPage \/>\} \/>/);
  });

  it('旧地址 /improvements 带着项目参数转到 /perf，旧页面不再存在', () => {
    const app = read('App.tsx');
    expect(app).toMatch(/<Route path="\/improvements" element=\{<ImprovementsMovedRoute \/>\} \/>/);
    expect(app).toContain("<Navigate replace to={project ? `/perf?project=${encodeURIComponent(project)}` : '/perf'} />");
    expect(fs.existsSync(path.join(SRC, 'pages/ImprovementsPage.tsx'))).toBe(false);
    expect(fs.existsSync(path.join(SRC, 'components/improvements'))).toBe(false);
    expect(read('components/layout/MonitorViewNav.tsx')).toContain('<Link to="/perf">持续优化</Link>');
    expect(read('components/monitoring/MonitoringDialog.tsx')).toContain('<a href="/perf" aria-label="持续优化"');
  });

  it('复测分支默认选默认分支，而不是列表第一项', () => {
    expect(read('pages/PerfPage.tsx')).toContain('setBranch((data.targets.find(t => t.isDefault) ?? data.targets[0]).branch)');
  });
});
