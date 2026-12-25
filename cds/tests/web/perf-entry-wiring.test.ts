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
import { buildBoard, pickRemeasureBranch, uncounted, type PerfProjectView } from '../../web/src/pages/perf/board-model';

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
    const t = (branch: string, isDefault = false) => ({ branch, isDefault });
    expect(pickRemeasureBranch([t('abc'), t('main'), t('release', true)])).toBe('release');
    // 服务端没标默认分支（线上 prd-agent 出现过）：认 main，不认按名字排第一的 abc
    expect(pickRemeasureBranch([t('abc'), t('feat/x'), t('main')], 'feat/x')).toBe('main');
    expect(pickRemeasureBranch([t('abc'), t('master')])).toBe('master');
    expect(pickRemeasureBranch([t('abc'), t('feat/x')], 'feat/x')).toBe('feat/x');
    expect(pickRemeasureBranch([t('abc')])).toBe('abc');
    expect(pickRemeasureBranch([])).toBeUndefined();
    // 页面确实用这条判定选分支
    expect(read('pages/PerfPage.tsx')).toContain('pickRemeasureBranch(data.targets');
  });
});

describe('一个接口都没计入时', () => {
  const snap = (at: number, level: 1 | 2, source: 'agent' | 'cds', count: number, failed: number) =>
    ({ id: `s${at}`, at, label: '', level, source, actor: '', branch: 'main', count, failed });
  const ep = (key: string, extra: Record<string, unknown> = {}) => ({ key, method: 'GET', path: key.slice(4), category: 'list', status: 'uncounted', level: 1,
    history: [null, null], levels: [1, null], self: { p75: 300, n: 6, at: 1 }, ...extra });
  const view = (endpoints: unknown[], snapshots = [snap(1, 1, 'agent', 3, 0), snap(2, 2, 'cds', 2, 2)]) => ({
    projectId: 'p', standardVersion: 'v1', categories: [], rules: [], snapshots, endpoints, rulings: [], rounds: [], revision: 1,
    job: null, targets: [], permissions: ['read'], monitorStatus: null,
  }) as unknown as PerfProjectView;

  it('说明最近一次 CDS 复测测了几个、没测到的按 CDS 记下的原因合并', () => {
    const login = { at: 2, level: 2, ok: false, reason: '需要登录（HTTP 401）' };
    const u = uncounted(buildBoard(view([ep('GET /a', { lastCdsRun: login }), ep('GET /b', { lastCdsRun: login }), ep('GET /c')])));
    expect(u).toEqual({ total: 3, run: { at: 2, branch: 'main', tried: 2, failed: 2 }, reasons: [{ text: '需要登录（HTTP 401）', n: 2 }] });
  });

  it('从没复测过时不编造原因；旧服务端没带逐个结果时只给次数', () => {
    expect(uncounted(buildBoard(view([ep('GET /a')], [snap(1, 1, 'agent', 1, 0)])))).toEqual({ total: 1, reasons: [] });
    expect(uncounted(buildBoard(view([ep('GET /a')])))?.reasons).toEqual([]);
  });

  it('有任何一个接口计入就不再出这段说明', () => {
    const ok = ep('GET /a', { status: 'ok', level: 2, history: [null, 200], levels: [1, 2], current: { p50: 150, p75: 200, p95: 300, n: 12, at: 2, level: 2 } });
    expect(uncounted(buildBoard(view([ok, ep('GET /b')])))).toBeNull();
  });
});
