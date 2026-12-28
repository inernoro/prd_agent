/**
 * 持续优化的接线。这些线断了不会有任何页面报错，只会变成没有数据或入口找不到，所以钉在这里。
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { projectDestination, projectDestinations } from '../../web/src/lib/projectNavigation';
import { barScale, laneLayout, laneX, nameOf } from '../../web/src/pages/perf/speed-view';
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
    expect(read('web/src/components/layout/MonitorViewNav.tsx')).toContain('<Link to="/perf">持续优化</Link>');
  });

  it('线上真的把存储交给了页面：少了这一行，页面永远显示没在记录', () => {
    expect(read('src/index.ts')).toContain('speedStore: activeHttpLogStore?.speedStore');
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

  const item = (p75: number, std: number) => ({ std, now: { n: 9, p50: p75, p75, p95: p75 } });
  it('同组标准线在同一位置，刚过线的条一定越过标准线，极端值封顶', () => {
    const s = barScale([item(900, 500), item(60_000, 500)]);
    expect(s.standard).toBe(20);
    expect(s.width(1.05)).toBeGreaterThan(s.standard);
    expect(s.width(120)).toBe(100);
    const ok = barScale([item(100, 500)]);
    expect(ok.width(0.2)).toBeLessThan(ok.standard);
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
});
