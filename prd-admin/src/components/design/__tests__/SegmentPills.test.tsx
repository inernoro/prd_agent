// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SegmentPills } from '../SegmentPills';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('SegmentPills', () => {
  let host: HTMLDivElement;
  let root: Root;
  beforeEach(() => { host = document.createElement('div'); document.body.append(host); root = createRoot(host); });
  afterEach(() => { act(() => root.unmount()); host.remove(); });
  const options = [{ value: 'a', label: '甲', badge: 3 }, { value: 'b', label: '乙', iconOnly: true, icon: <i /> }];

  it('只有当前值那段是选中态，点别的段会回传它的值', () => {
    const onChange = vi.fn();
    act(() => root.render(<SegmentPills ariaLabel="分区" options={options} value="a" onChange={onChange} />));
    const [first, second] = [...host.querySelectorAll('button')];
    expect(first.getAttribute('aria-pressed')).toBe('true');
    expect(second.getAttribute('aria-pressed')).toBe('false');
    expect(first.textContent).toBe('甲3');
    expect(second.textContent).toBe('');
    expect(second.getAttribute('aria-label')).toBe('乙');
    act(() => second.click());
    expect(onChange.mock.calls[0][0]).toBe('b');
  });

  it('切换时只移动底色，减弱动画模式立即切换', () => {
    const select = (value: string) => act(() => root.render(<SegmentPills options={options} value={value} onChange={vi.fn()} />));
    const animate = vi.fn(() => ({ cancel: vi.fn() }));
    const original = HTMLElement.prototype.animate;
    try {
      Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: animate });
      vi.stubGlobal('matchMedia', () => ({ matches: false }));
      select('a');
      const [first, second] = [...host.querySelectorAll('button')];
      first.getBoundingClientRect = () => new DOMRect(0, 0, 90, 40);
      second.getBoundingClientRect = () => new DOMRect(92, 0, 48, 40);
      select('b');
      expect(animate).toHaveBeenCalledOnce();
      expect(second.querySelector('.surface-segment-marker')).not.toBeNull();
      expect(first.querySelector('.surface-segment-marker')).toBeNull();
      vi.stubGlobal('matchMedia', () => ({ matches: true }));
      select('a');
      expect(animate).toHaveBeenCalledOnce();
      expect(first.getAttribute('aria-pressed')).toBe('true');
    } finally {
      if (original) Object.defineProperty(HTMLElement.prototype, 'animate', { configurable: true, value: original });
      else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
      vi.unstubAllGlobals();
    }
  });

  it('可用宽度缩窄时只滚动分段栏，让选中项留在视口内', () => {
    let resize = () => {};
    const disconnect = vi.fn();
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) { resize = callback; }
      observe() {}
      disconnect = disconnect;
    });
    try {
      act(() => root.render(<SegmentPills options={options} value="b" onChange={vi.fn()} />));
      const group = host.querySelector<HTMLElement>('[role="group"]')!;
      group.getBoundingClientRect = () => new DOMRect(0, 0, 120, 34);
      group.querySelector('button[aria-pressed="true"]')!.getBoundingClientRect = () => new DOMRect(90, 0, 60, 34);
      resize();
      expect(group.scrollLeft).toBe(30);
      expect(host.scrollLeft).toBe(0);
      act(() => root.render(null));
      expect(disconnect).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('值不在选项里时整条都不选中；页签语义走 aria-selected', () => {
    act(() => root.render(<SegmentPills semantics="tabs" ariaLabel="分区" options={options} value={null} onChange={() => {}} />));
    expect(host.querySelector('[role="tablist"]')).not.toBeNull();
    expect(host.querySelectorAll('[aria-selected="true"]')).toHaveLength(0);
    expect(host.querySelectorAll('[aria-pressed]')).toHaveLength(0);
  });
});

/*
 * 页头分区只许有一种长相。各页自己写一份下划线页签或描边胶囊时什么都不会红，
 * 只有用户在页面之间切换时才看得出来，所以按文件点名。
 */
describe('页头分区统一用分段控件', () => {
  const src = resolve(__dirname, '../../..');
  it.each([
    'components/design/TabBar.tsx',
    'components/design/PageHeader.tsx',
    'components/web-hosting/SharesWorkspace.tsx',
    'pages/report-agent/components/ReportMainView.tsx',
    'pages/ai-toolbox/AiToolboxPage.tsx',
    'pages/ExecutiveDashboardPage.tsx',
    'pages/marketplace/MarketplacePage.tsx',
    'pages/DesktopAssetsPage.tsx',
    'pages/WebPagesPage.tsx',
    'pages/team-activity/TimeRangePicker.tsx',
    'pages/team-activity/TeamActivityPage.tsx',
  ])('%s', (file) => {
    expect(readFileSync(resolve(src, file), 'utf8')).toMatch(/<SegmentPills[\s<]/);
  });
});
