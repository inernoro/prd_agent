/**
 * 持续优化的接线。这些线断了不会有任何页面报错，只会变成没有数据或入口找不到，所以钉在这里。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDestination, projectDestinations } from '../../web/src/lib/projectNavigation';
import { fasterBy, impactOf, laneLayout, laneX, nameOf, overBar, overText, splitPath } from '../../web/src/pages/perf/speed-view';
import type { SpeedItem } from '../../src/shared/speed.js';
import { resolveFixture } from '../../scripts/fixtures/mobile-layout-fixtures.mjs';

const CDS = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file: string) => fs.readFileSync(path.join(CDS, file), 'utf8');

describe('持续优化入口', () => {
  it('项目入口、侧栏和旧地址都到 /perf，并带着项目', () => {
    expect(projectDestinations.find(item => item.label === '持续优化')?.area).toBe('perf');
    expect(projectDestination('perf', 'map')).toBe('/perf?project=map');
    const shell = read('web/src/components/layout/AppShell.tsx');
    expect(shell).toMatch(/<Link to=\{projectDestination\('perf', projectId\)\}[^>]*aria-label="持续优化"/);
    expect(shell).toMatch(/pathname === '\/perf'\) return 'improvements'/);
    const app = read('web/src/App.tsx');
    expect(app).toMatch(/<Route path="\/perf" element=\{<PerfPage \/>\} \/>/);
    expect(app).toMatch(/<Route path="\/improvements" element=\{<ImprovementsMovedRoute \/>\} \/>/);
    expect(read('web/src/components/layout/MonitorViewNav.tsx')).not.toContain('持续优化');
  });

  it('线上真的把存储交给了页面：少了这一行，页面永远显示没在记录', () => {
    expect(read('src/index.ts')).toContain('speedStore: activeHttpLogStore?.speedStore');
  });

  it('两种转发方式都把网站带给计时，少一处那个网站的数据就会混进主站', () => {
    const forwarder = read('src/forwarder/proxy-handler.ts');
    expect(forwarder).toMatch(/speed\?\.page\([^;]*route\.site\)/);
    expect(forwarder).toMatch(/site: route\.site/);
    const proxy = read('src/services/proxy.ts');
    expect(proxy).toContain('svcTarget.profileId, svcTarget.site)');
    expect(proxy).toContain('trackAccess: !isProbeRequest, profileId, site }');
    expect(proxy).toContain('site: branchCtx.site');
    expect(proxy).toMatch(/speed\?\.page\(entry\.id, raw, named\?\.site\)/);
  });

  it('离线验收夹具提供完整的 /api/speed 空态，页面也对缺字段响应做数组兜底', () => {
    const fixture = resolveFixture('/api/speed') as { projects?: unknown; items?: unknown; curve?: unknown; standards?: unknown } | null;
    expect(fixture).not.toBeNull();
    expect(Array.isArray(fixture?.projects)).toBe(true);
    expect(Array.isArray(fixture?.items)).toBe(true);
    expect(Array.isArray(fixture?.curve)).toBe(true);
    expect(fixture?.standards).toBeTruthy();
    const perfPage = read('web/src/pages/PerfPage.tsx');
    expect(perfPage).toContain('Array.isArray(data?.projects)');
    expect(perfPage).toContain('Array.isArray(data?.items)');
  });
});

describe('列表画法', () => {
  it('改好一个慢接口带动多少，跟着当前页面的范围算；快了多少按原来的耗时算', () => {
    const item = (key: string, state: SpeedItem['state'], kind: SpeedItem['kind'] = 'read') => ({ projectId: 'p', key, kind, state, std: 500, now: { n: 20, p50: 1, p75: 100, p95: 1 } }) as SpeedItem;
    const items = [item('GET /a', 'slow'), item('GET /b', 'ok'), item('GET /c', 'fixed'), item('GET /d', 'slow', 'login'), item('GET /few', 'few')];
    expect(impactOf(items[0], { name: 'MAP', items })).toEqual([{ name: '加载数据', from: 66, to: 100 }, { name: 'MAP', from: 50, to: 75 }]);
    expect(fasterBy({ ...items[2], was: 400 })).toBe(75);
    expect(nameOf('llmgw GET /gw/logs').path).toBe(nameOf('GET /gw/logs').path);
  });

  it('超过 100 个同值和超出横轴上限的样本仍能分辨，后面的点会复用空闲行', () => {
    for (const [width, size] of [[320, 8], [950, 11]]) {
      const ratios = Array.from({ length: 160 }, (_, i) => i % 2 ? 8 + i : 8);
      const { dots, height } = laneLayout([...ratios, ...ratios.map(() => 0.4)], width, size);
      expect(new Set(dots.map(p => p.x + ',' + p.y)).size).toBe(320);
      expect(dots[0].x).toBe(width - size);
      expect(dots[160].y).toBe(0);
      expect(height).toBeLessThan(165 * size);
      const ys = dots.slice(0, 160).map(p => p.y).sort((a, b) => a - b);
      expect(ys.slice(1).every((y, i) => y - ys[i] >= size)).toBe(true);
    }
  });

  it('慢接口的条从标准线出发：越慢越长，刚过线也看得见，极端值封顶，刻度落在条的同一把尺上', () => {
    const { width, ticks } = overBar([1.05, 1.4, 6.5, 120]);
    expect(width(1.0001)).toBeGreaterThan(1);
    expect(width(1.4)).toBeGreaterThan(width(1.05));
    expect(width(120)).toBe(100);
    expect(ticks.map(t => t.name)).toEqual(['2 倍', '5 倍']);
    expect(ticks[0].at).toBeCloseTo(width(2));
    expect(overBar([1.2]).ticks).toEqual([]);
    expect(overText(1.386)).toBe('超 39%');
    expect(overText(1.001)).toBe('超 1%');
    expect(overText(6.54)).toBe('标准的 6.5 倍');
  });
  it('路径只淡化公共前缀，两段拼回来还是原路径', () => {
    expect(splitPath('/health-api/api/acceptance_orders/:id')).toEqual(['/health-api/api/', 'acceptance_orders/:id']);
    expect(splitPath('/vendor/api/portal/tasks')).toEqual(['/vendor/api/', 'portal/tasks']);
    expect(splitPath('/login')).toEqual(['', '/login']);
    for (const p of ['/', '/a/api', '/a/b/api', '/a/b/:id', '/api/v1/api/v2', '/a/b/']) expect(splitPath(p).join('')).toBe(p);
  });
  it('GET 不写方法，页面写「打开页面」', () => {
    expect(nameOf('GET /a/:id')).toEqual({ path: '/a/:id', tag: '' });
    expect(nameOf('PAGE /login')).toEqual({ path: '/login', tag: '打开页面' });
    expect(nameOf('POST /a').tag).toBe('POST');
  });
  it('密集与稀疏区间交替时，半行与同行分别到期，仍和原始接口一一对应', () => {
    const ratios = Array.from({ length: 260 }, (_, i) => 0.01 * (1.023 ** ((i * 157) % 260)));
    for (const [width, size] of [[300, 8], [740, 11]]) {
      const { dots } = laneLayout(ratios, width, size);
      dots.forEach(({ x, y }, i) => {
        expect(x).toBeCloseTo(laneX(ratios[i]) * width);
        expect(dots.slice(i + 1).every(p => Math.hypot(p.x - x, p.y - y) >= size - 1e-8)).toBe(true);
      });
    }
  });
  it('泳道里过标准的点一定画在标准线右边，点与点不重叠，也不出界', () => {
    for (const width of [320, 1050]) {
      const ratios = [...Array.from({ length: 90 }, () => 0.3), 0.0001, 0.99, 1.05, 1.3, 400];
      const { dots, height } = laneLayout(ratios, width, 8);
      const line = laneX(1) * width;
      ratios.forEach((r, i) => { if (r > 1) expect(dots[i].x).toBeGreaterThan(line); else expect(dots[i].x).toBeLessThan(line); });
      for (const [i, a] of dots.entries()) {
        expect(a.x).toBeGreaterThanOrEqual(8); expect(a.x).toBeLessThanOrEqual(width - 8);
        expect(Math.abs(a.y) + 4).toBeLessThanOrEqual(height / 2);
        for (const b of dots.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThan(7.99);
      }
    }
  });

  it('趋势变化、多维排序、三层影响与项目总览权限接线完整', async () => {
    const view = await import('../../web/src/pages/perf/speed-view');
    expect(view.trendDelta([{ day: '2026-12-20', ok: 8, slow: 2 }, { day: '2026-12-27', ok: 9, slow: 1 }])).toMatchObject({ delta: 10, tone: 'up' });
    expect(view.trendDelta([{ day: '2026-12-20', ok: 9, slow: 1 }, { day: '2026-12-27', ok: 8, slow: 2 }])).toMatchObject({ delta: -10, tone: 'down' });
    expect(view.fmtVisits(12_500)).toBe('1.3 万');
    const highFreq = { projectId: 'p', key: 'GET /hot', kind: 'read', state: 'slow', std: 500, visits30d: 20_000, now: { n: 20, p50: 1200, p75: 1500, p95: 2000 } } as SpeedItem;
    const lowFreq = { projectId: 'p', key: 'GET /rare', kind: 'read', state: 'slow', std: 500, visits30d: 6, now: { n: 6, p50: 1400, p75: 1800, p95: 1900 } } as SpeedItem;
    expect(view.sortSlowItems([lowFreq, highFreq], 'impact').map(i => i.key)).toEqual(['GET /hot', 'GET /rare']);
    expect(view.sortSlowItems([lowFreq, highFreq], 'ratio').map(i => i.key)).toEqual(['GET /rare', 'GET /hot']);
    const server = read('src/server.ts');
    expect(server).toContain('读取项目性能总览');
    expect(server).toContain('/^\\/speed\\/(?:overview|endpoint|report)$/');
  });
});
