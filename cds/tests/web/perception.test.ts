import { createRequire } from 'node:module';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { createElement } from 'react';
import { renderToPipeableStream, renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { AppRail } from '../../web/src/components/layout/AppShell';
import { layout } from '../../web/src/pages/perception/ink';
import { isConsoleHref } from '../../web/src/components/layout/RouteMotion';
import { loadingSceneForPath } from '../../web/src/components/skeletons/loadingScenes';
import { pageSkeletonForPath } from '../../web/src/components/skeletons/PageSkeletons';
import { PerceptionPage } from '../../web/src/pages/PerceptionPage';
import { createNetwork } from '../../web/src/pages/perception/replayNetwork';
import { describeSample } from '../../web/src/pages/perception/ReadingDetails';
import { ports } from '../../web/src/pages/perception/ports';
import { frame, duration, slot } from '../../web/src/pages/perception/story';

const { MemoryRouter } = createRequire(path.resolve('web/package.json'))('react-router-dom');

// 首次静态渲染只包含 Suspense 轮廓。等真实的记录模块就绪后再检查画布和可访问名称。
function renderReady(url: string) {
  return new Promise<string>((resolve, reject) => {
    const output = new PassThrough();
    let html = '';
    output.setEncoding('utf8');
    output.on('data', (chunk: string) => { html += chunk; });
    output.on('end', () => resolve(html));
    output.on('error', reject);
    const stream = renderToPipeableStream(
      createElement(MemoryRouter, { initialEntries: [url] }, createElement(PerceptionPage)),
      { onAllReady: () => stream.pipe(output), onError: reject },
    );
  });
}

describe('感知独立入口', () => {
  it('管理员在监控下方看到感知，进入后只高亮感知，项目成员不显示此项', () => {
    const renderRail = (owner: boolean) =>
      renderToStaticMarkup(
        createElement(
          MemoryRouter,
          { initialEntries: ['/perception'] },
          createElement(AppRail, {
            active: 'perception',
            canManageSettings: owner,
            canLogout: false,
            logoutState: 'idle',
            onLogout() {},
            onAgentAccess() {},
            onBugReport() {},
          }),
        ),
      );
    const owner = renderRail(true);
    const visible = owner.match(/<a\b[^>]+>/g) ?? [];
    const index = visible.findIndex((link) => link.includes('href="/perception"'));
    expect(index).toBeGreaterThan(0);
    expect(visible[index - 1]).toContain('href="/status"');
    expect(visible[index]).toContain('aria-label="感知"');
    expect(visible[index]).toContain('aria-current="page"');
    expect(visible.filter((link) => link.includes('data-active="true"'))).toEqual([visible[index]]);
    expect(renderRail(false)).not.toContain('href="/perception"');
  });

  it.each([
    [1366, 700],
    [378, 784],
    [772, 324],
  ])('在 %i × %i 可视区保留信号图、触手和回放时间轴', (w, h) => {
    const view = layout(w, h);
    expect((view.gh * w) / view.w).toBeGreaterThan(180);
    expect(view.tableY + view.tables + view.foot).toBeCloseTo(view.h);
    expect((view.tabs * w) / view.w / (view.phone ? 2 : 1)).toBeGreaterThan(32);
  });

  it('挂在控制台外壳里，可从独立地址进入，与监控和自愈分开', async () => {
    expect(isConsoleHref('/perception')).toBe(true);
    expect(loadingSceneForPath('/perception/')).toMatchObject({ name: '感知', workspace: 'bleed' });
    expect(renderToStaticMarkup(pageSkeletonForPath('/perception'))).toContain('正在载入感知网络');
    const pending = renderToStaticMarkup(
      createElement(MemoryRouter, { initialEntries: ['/perception'] }, createElement(PerceptionPage)),
    );
    expect(pending).toContain('正在载入感知网络');
    const live = await renderReady('/perception');
    expect(live).toContain('aria-label="感知数据来源"');
    expect(live).toContain('实时感知');
    expect(live).toContain('部署回放');
    expect(live).not.toContain('MAP 测试部署信号网络');
    const html = await renderReady('/perception?view=history');
    expect(html).not.toContain('正在载入感知网络');
    expect(html).toContain('aria-label="MAP 测试部署信号网络"');
    expect(html).not.toMatch(/<iframe|自愈中心|监控总览/);
    expect(isConsoleHref('/status?view=healing')).toBe(true);
  });
});

describe('感知读取同一份部署记录', () => {
  it.each([0, 1, 2])('回放 %i 按实际时间推进，每个可点节点都能追到对应证据', (id) => {
    const model = createNetwork(id);
    const { samples, facts, graph, totals } = model;
    expect(graph.atoms).toHaveLength(facts.length);
    expect(totals).toEqual(totals.map((_, i) => facts.filter((f) => f.ch === i).length));
    const visited = new Set<number>();
    let previous = 0;
    for (let j = 0; j <= duration * 60; j++) {
      const s = frame(model, j / 60);
      if (s.now < previous) throw new Error('回放时钟倒退');
      previous = s.now;
      if (s.intro) continue;
      if (s.idx >= 0 && !s.inGap) visited.add(s.idx);
      if (s.signal !== slot(facts, s.now, (f) => f.at) + 1) throw new Error('信号日志与时间不符');
      for (const group of ports(model, s)) {
        for (const port of group) {
          if (port.on !== !!port.fact) throw new Error('没有证据却点亮了节点');
          if (!port.fact) continue;
          const f = port.fact;
          if (s.inGap || f.at > s.now || f.key !== port.key) throw new Error('引用缺失、未来或错误的证据');
          if (!s.wide && ((port.ch === 2 && f.key.endsWith('.wait')) || f.key === 'memory.free') && f.row !== s.idx) {
            throw new Error('沿用了其他时间的采样');
          }
        }
      }
    }
    expect(visited.size).toBe(samples.length);
    for (const row of samples) {
      const s = frame(model, model.fromAt(row.at), null, row.at);
      expect(s.idx).toBe(row.i);
      const signals = facts.filter((f) => f.row === row.i);
      expect(signals.filter((f) => f.ch === 2)).toHaveLength(row.n);
      expect(signals.find((f) => f.key === 'other.wait')?.value).toBe(row.total - row.n + ' 项');
      expect(signals.some((f) => f.key === 'memory.gap')).toBe(row.free === null);
    }
  });

  it('同单受阻与部署失败分开计时，不把回放推断当成已送达的预警', () => {
    const model = createNetwork(0);
    const { deployment, samples, facts, first, confirm } = model;
    expect(samples).toHaveLength(106);
    expect(facts).toHaveLength(1280);
    expect(first.n).toBe(3);
    expect(confirm).toMatchObject({ n: 5, other: 10 });
    expect(deployment.confirmedAt - deployment.since).toBe(10972);
    expect(deployment.ended - deployment.confirmedAt).toBe(1191420);
    expect(facts.some((f) => f.key === 'warn.write')).toBe(false);
    const detail = describeSample(model, { type: 'sample', index: first.i, at: first.at, gap: false });
    expect(detail.rows).toContainEqual(['启动缺口', '531 MB']);
    expect(detail.rows).toContainEqual(['受阻确认', '未确认']);
    expect(detail.rows.some(([name]) => name === '原单结果')).toBe(false);
    const end = describeSample(model, { type: 'sample', index: samples.length - 1, at: deployment.ended, gap: false });
    expect(end.rows).toContainEqual(['早于原单失败', '19 分 51.420 秒']);
  });

  it('两次留存之间的空档显示未知，预算归零与缺测也分开展示', () => {
    const model = createNetwork(0);
    const { samples, gap, zero } = model;
    const at = samples[gap - 1].at + 5000;
    const interval = frame(model, model.fromAt(at));
    expect(interval.inGap).toBe(true);
    expect(
      ports(model, interval)
        .flat()
        .every((p) => !p.on),
    ).toBe(true);
    const details = describeSample(model, { type: 'sample', index: gap - 1, at, gap: true });
    expect(details.reading).toBe('区间状态未知');
    expect(details.rows.some(([name]) => name === '预算内可用')).toBe(false);
    expect(describeSample(model, { type: 'sample', index: zero, at: samples[zero].at, gap: false }).rows).toContainEqual([
      '预算内可用',
      '0 MB',
    ]);
    const recovery = createNetwork(1);
    const missing = describeSample(recovery, { type: 'sample', index: 42, at: recovery.samples[42].at, gap: false });
    expect(missing.reading).toBe('内存读数缺失');
    expect(missing.rows.some(([name]) => name === '预警关闭')).toBe(false);
  });

  it('区分原单自行恢复和镜像故障，离队本身不能证明部署成功', () => {
    const recovered = createNetwork(1);
    expect(recovered.facts.filter((f) => f.key === 'warn.write')).toHaveLength(1);
    expect(recovered.facts.filter((f) => f.key === 'warn.close')).toHaveLength(1);
    expect(frame(recovered, duration).alert).toBe('已恢复');
    const failed = createNetwork(2);
    expect(failed.facts.some((f) => f.key === 'warn.close')).toBe(false);
    expect(frame(failed, duration).alert).toBe('镜像故障');
  });
});
