// @vitest-environment jsdom
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmergenceFlowNode, type EmergenceNodeData } from '../EmergenceNode';

vi.mock('@xyflow/react', () => ({
  Handle: () => null,
  Position: { Top: 'top', Bottom: 'bottom' },
}));

const nodeProps = {
  id: 'generation-slot',
  type: 'emergence',
  dragging: false,
  selected: false,
  draggable: false,
  selectable: false,
  deletable: false,
  isConnectable: false,
  zIndex: 0,
  positionAbsoluteX: 0,
  positionAbsoluteY: 0,
} satisfies Omit<ComponentProps<typeof EmergenceFlowNode>, 'data'>;

const placeholder = {
  label: '',
  description: '',
  dimension: 1,
  nodeType: 'capability',
  valueScore: 0,
  difficultyScore: 0,
  status: 'idea',
  groundingContent: '',
  bridgeAssumptions: [],
  missingCapabilities: [],
  tags: [],
  isPlaceholder: true,
} satisfies EmergenceNodeData;

describe('涌现生成卡反馈', () => {
  let root: Root;
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers({ toFake: ['performance', 'setInterval', 'clearInterval'] });
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function render(data: EmergenceNodeData) {
    act(() => root.render(<EmergenceFlowNode {...nodeProps} data={data} />));
  }

  it('无流式内容时立即显示阶段，逐秒更新等待时间，阶段变化不重置计时', () => {
    const generationProgress = { startedAt: performance.now(), stageMessage: '正在连接生成服务…' };
    render({ ...placeholder, generationProgress });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在连接生成服务…');
    expect(host.textContent).toContain('估时数据积累中');
    for (const elapsed of [1, 2, 3]) {
      act(() => vi.advanceTimersByTime(1000));
      expect(host.textContent).toContain(`已等待 ${elapsed} 秒`);
    }

    render({ ...placeholder, generationProgress: { ...generationProgress, stageMessage: '正在基于现实锚点探索子能力…' } });
    expect(host.querySelector('[role="status"]')?.textContent).toBe('正在基于现实锚点探索子能力…');
    expect(host.textContent).toContain('已等待 3 秒');
  });

  it('流式思考和节点预览保留计时，超过近期估时后继续更新，结束时释放计时器', () => {
    const generationProgress = { startedAt: performance.now(), stageMessage: '正在进行三维幻想涌现…', estimatedSeconds: 5 };
    const data = { ...placeholder, dimension: 3 as const, generationProgress };
    render({ ...data, liveThinking: '正在构建组合' });
    expect(host.textContent).toContain('正在构建组合');
    expect(host.textContent).toContain('同类近期约 5 秒');

    act(() => vi.advanceTimersByTime(6000));
    render({ ...data, liveText: '[{"title":"组合节点"}' });
    expect(host.textContent).toContain('组合节点');
    expect(host.textContent).toContain('已等待 6 秒');
    expect(host.textContent).toContain('已超过近期估时');

    act(() => root.render(null));
    expect(vi.getTimerCount()).toBe(0);
  });
});
