// @vitest-environment jsdom
import { act, type ComponentType } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Edge, Node } from '@xyflow/react';
import type { Delivery } from '../builderDelivery';
import { BuilderListWorks, BuilderShelfProvider } from '../BuilderShelf';
import { DirectionMap } from '../DirectionMap';
import { DirectionPanel } from '../DirectionPanel';
import { panelDrafts } from '../drafts';
import { useWorkbench } from '../store';
import type { Direction, Session } from '../model';
import { layoutTree, openingView, shelfOf } from '../treeLayout';

// 只替代依赖浏览器几何尺寸的画布外壳，实际节点和连线由 DirectionMap 生成。
vi.mock('@xyflow/react', async load => ({
  ...await load<object>(),
  Handle: () => null,
  ReactFlow: ({ nodes, edges, nodeTypes }: { nodes: Node[]; edges: Edge[]; nodeTypes: { shelf: ComponentType<{ data: Node['data'] }> } }) =>
    <div>{nodes.filter(n => n.type === 'shelf').map(n => <nodeTypes.shelf key={n.id} data={n.data} />)}
      {edges.map(e => <i key={e.id} data-edge={e.source + '>' + e.target} />)}</div>,
}));
vi.mock('../hero/motion', () => ({ isStill: () => true, useStill: () => true }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => false, useBreakpoint: () => ({ isMobile: false }) }));

const direction = (id: string, parentId = 'origin'): Direction => ({
  id, parentId, title: id, description: '', audience: '', task: '', unknown: '', value: 2, difficulty: 1, status: 'idea', refs: [], notes: [], inherited: [],
});
const [a, b, child] = [direction('a'), direction('b'), direction('child', 'b')];
const board: Delivery['board'] = {
  boardId: 'BRD-9', revision: 4, frames: [
    { id: 'left', title: '左稿', html: '<html><body>原始左页<script>void 0</script><img src="https://static.example.org/image.jpg" /></body></html>' },
    { id: 'right', title: '右稿', html: '<html><body>原始右页</body></html>' },
  ],
};
const delivery: Delivery = {
  board,
  design: { designId: 'DSN-7', version: 2, frameId: 'right', html: '<html><body>设计原文</body></html>', checks: [{ rule: '确认', status: 'passed' }] },
  confirmed: true, previewUrl: 'https://preview.example.org/actual?flag=1', previewHtml: '<html><body>成品原文</body></html>',
};
const open = vi.fn();
const session: Session = {
  ...useWorkbench.getInitialState().session, id: 'tree', origin: { title: '原点', refs: [], notes: [] }, directions: [a, b, child],
  works: [{ id: 'work', treeId: 'tree', nodeId: 'a', kind: 'poster', state: 'done', stateLabel: '已完成', title: '现有海报', imageUrl: '/poster.jpg', createdAt: '' }],
};
let root: Root, host: HTMLElement;
const find = (id: string, node = 'a') => host.querySelector<HTMLButtonElement>(`[data-testid="${id}"][data-node-id="${node}"]`);
const show = (index: Map<string, Delivery>, current = a, capture = false) => act(async () => {
  root.render(<MemoryRouter><BuilderShelfProvider index={index} onOpen={open}>
    <DirectionMap session={session} capture={capture ? { nodes: new Set(['a', shelfOf('a')]), onFramed: vi.fn() } : undefined} />
    <DirectionPanel key={current.id} direction={current} onClose={vi.fn()} onDevelop={() => open(current.id)} />
    <BuilderListWorks nodeId={current.id} />
  </BuilderShelfProvider></MemoryRouter>);
});
beforeEach(() => {
  panelDrafts.setState(new Map(), true);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  useWorkbench.setState({ session, selected: undefined, expandAll: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useWorkbench.setState(useWorkbench.getInitialState());
  open.mockClear();
  vi.unstubAllGlobals();
});

it('开发入口只看当前方向，其他方向的页面不能改变按钮的含义', async () => {
  const index = new Map([['a', delivery]]);
  const start = () => host.querySelector<HTMLButtonElement>('[data-testid=builder-direction]')!;
  await show(index, b);
  expect(start().textContent).toBe('为当前方向出页面');
  start().click();
  await show(index, a);
  expect(start().textContent).toBe('查看当前方向的页面');
  start().click();
  expect(open.mock.calls).toEqual([['b'], ['a']]);
});

it('海报和开发成果只占一个作品架，画板两版、设计和预览使用真实缩略页，点开时携带所属方向', async () => {
  await show(new Map([['a', delivery], ['b', { board }]]));
  const shelf = find('shelf')!;
  expect(shelf.dataset.many).toBe('true');
  expect(shelf.querySelectorAll('button')).toHaveLength(4);
  expect(shelf.querySelector('[data-kind=poster] img')?.getAttribute('src')).toBe('/poster.jpg');
  const pages = [...shelf.querySelectorAll('iframe')];
  expect(pages).toHaveLength(4);
  ['原始左页', '原始右页', '设计原文', '成品原文'].forEach((text, i) => {
    expect(pages[i].srcdoc).toContain(text);
    expect(pages[i].srcdoc).toContain('Content-Security-Policy');
    expect(pages[i].srcdoc).not.toMatch(/<script|static\.example\.org/);
    expect(pages[i].getAttribute('sandbox')).toBe('');
    expect(pages[i].hasAttribute('src')).toBe(false);
  });
  expect(find('builder-shelf-design')?.textContent).toContain('V2 · 已定稿');
  expect(find('builder-shelf-board')?.textContent).toContain('选 B');
  expect(find('builder-shelf-preview')?.textContent).toContain('来自 V2');
  expect(find('builder-shelf-preview')?.title).toContain('preview.example.org');
  expect(find('builder-shelf-design', 'b')).toBeNull();
  expect(host.querySelector('[data-edge="b>shelf-b"]')).not.toBeNull();
  expect(host.querySelector('[data-edge="shelf-b>child"]')).not.toBeNull();
  find('builder-shelf-board', 'b')!.click();
  find('builder-panel-design')!.click();
  find('builder-list-preview')!.click();
  expect(open.mock.calls).toEqual([['b', 'board'], ['a', 'design'], ['a', 'preview']]);
});

it('没有海报也能在详情和手机打开指定成果，只有链接时不自动访问外站', async () => {
  await show(new Map([['b', { ...delivery, confirmed: false, previewHtml: undefined }]]), b);
  expect(find('builder-panel-design', 'b')!.textContent).toContain('待定稿');
  expect(find('builder-list-board', 'b')!.textContent).toContain('R4');
  expect(find('builder-shelf-preview', 'b')!.textContent).toContain('preview.example.org');
  expect(find('builder-panel-preview', 'b')!.querySelector('iframe')).toBeNull();
  expect(open).not.toHaveBeenCalled();
  await show(new Map([['b', {}], ['child', { confirmed: true }]]), b);
  expect(find('shelf', 'b')).toBeNull();
  expect(find('shelf', 'child')).toBeNull();
  expect(host.querySelector('[aria-label="已经做出来的"]')).toBeNull();
  expect(host.querySelectorAll('[data-testid^="builder-list-"]')).toHaveLength(0);
  expect(find('shelf')!.querySelector('[data-kind=poster]')).not.toBeNull();
});

it('捕获别的历史树时不混入当前成果', async () => {
  await show(new Map([['a', delivery]]), a, true);
  expect(find('builder-shelf-board')).toBeNull();
  expect(find('shelf')!.querySelectorAll('button')).toHaveLength(1);
});

it('仅开发成果也按实际高度撑开下一层，重复索引不重复占位', () => {
  const tall = (id: string) => id === shelfOf('b') ? 210 : 100;
  const boxes = layoutTree({ ...session, builderNodeIds: ['b', 'b', 'child'] }, undefined, tall, undefined, true);
  expect(boxes.get(shelfOf('b'))!.y).toBeGreaterThan(boxes.get('b')!.y + 100);
  expect(boxes.get('child')!.y).toBeGreaterThan(boxes.get(shelfOf('b'))!.y + 210);
  expect(boxes.has(shelfOf('child'))).toBe(true);
  expect([...boxes.keys()].filter(k => k.startsWith('shelf-'))).toHaveLength(3);
});

it('短屏首排取景一起露出方向下的成果', () => {
  const ids = ['a', 'b', 'c'];
  const sizes = (id: string) => id.startsWith('shelf-') ? 128 : 255;
  const boxes = layoutTree({ directions: ids.map(id => direction(id)), works: [], builderNodeIds: ['b'] }, undefined, sizes);
  const screen = { width: 1024, height: 528, over: [], below: 14 };
  const view = openingView(boxes, sizes, { ...screen, dense: true, card: { width: 150, height: 110 } }, 'b', { ids, screen });
  expect((boxes.get('b')!.y - 44) * view.zoom + view.y).toBeGreaterThanOrEqual(14);
  expect((boxes.get('shelf-b')!.y + sizes('shelf-b')) * view.zoom + view.y).toBeLessThanOrEqual(screen.height - screen.below);
});
