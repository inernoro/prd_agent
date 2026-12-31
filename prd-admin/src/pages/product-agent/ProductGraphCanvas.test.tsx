// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ProductGraphCanvas } from './ProductGraphCanvas';
import { arrangeTrace, traceGroup } from './traceLayout';
import sample from './__fixtures__/traceGraph.json';

vi.mock('@/services/real/productAgent', () => ({
  getOverviewGraph: async () => ({ success: true, data: sample }),
}));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSectionLoader: () => null }));

const pathIds = new Set(sample.edges.flatMap(e => [e.source, e.target]));

it('桌面图谱用主题色呈现三个缩放按钮，点击缺陷追溯到版本、产品和客户，取消后还原', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1; m11 = 1; m41 = 0; m42 = 0; });
  const host = document.createElement('div');
  const style = document.createElement('style');
  style.textContent = readFileSync('src/pages/product-agent/product-appearance.css', 'utf8');
  document.head.append(style);
  document.body.append(host);
  const root = createRoot(host);
  const click = async (el: Element) => {
    await act(async () => { el.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
  };
  try {
    await act(async () => root.render(<ProductGraphCanvas overview />));
    const controls = host.querySelector('.react-flow__controls')!;
    const css = getComputedStyle(controls);
    expect(css.getPropertyValue('--xy-controls-button-color')).toBe('var(--text-primary)');
    expect(css.getPropertyValue('--xy-controls-button-background-color')).toBe('var(--panel-solid)');
    expect(css.getPropertyValue('--xy-controls-button-color-hover')).toBe('var(--text-primary)');
    expect(Array.from(controls.querySelectorAll('button'), el => el.getAttribute('aria-label')))
      .toEqual(['放大', '缩小', '适应画布']);

    await click(Array.from(host.querySelectorAll('button')).find(b => b.textContent?.trim() === '追溯模式')!);
    const defect = () => host.querySelector('.react-flow__node[data-id="defect:d1"]')!;
    await click(defect());
    const active = () => new Set(Array.from(host.querySelectorAll('.pa-graph-active'), n => n.getAttribute('data-id')));
    expect(active()).toEqual(pathIds);
    expect(host.querySelector('.pa-trace-group')).not.toBeNull();
    await click(defect());
    expect(active().size).toBe(0);
    expect(host.querySelector('.pa-trace-group')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    style.remove();
    vi.unstubAllGlobals();
  }
});

it('双向进入同一条分叉路径，保留无关产品的位置，长标题上下仍能读出关系', () => {
  const nodes = sample.nodes.map(n => ({
    id: n.id, data: { label: n.label }, position: { x: 0, y: 0 },
    measured: { width: 128, height: n.type === 'requirement' ? 150 : 48 },
  }));
  const visible = new Set(nodes.map(n => n.id));
  for (const id of ['defect:d1', 'product:sample']) {
    const group = traceGroup(id, pathIds, visible)!;
    const arranged = arrangeTrace(nodes, sample.edges, group);
    const byId = new Map(arranged.map(n => [n.id, n]));
    expect(byId.get('product:other')).toBe(nodes.at(-1));
    for (const { source, target } of sample.edges) {
      const from = byId.get(source)!;
      expect(byId.get(target)!.position.y - from.position.y - from.measured!.height!).toBeGreaterThanOrEqual(32);
    }
  }
  expect(traceGroup(null, pathIds, visible)).toBeUndefined();
  visible.delete('requirement:r1');
  expect(traceGroup('defect:d1', pathIds, visible)).toBeUndefined();
  const incomplete = nodes.slice(1);
  expect(arrangeTrace(incomplete, sample.edges, pathIds)).toBe(incomplete);
});
