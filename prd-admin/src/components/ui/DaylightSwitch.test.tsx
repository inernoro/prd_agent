// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaylightSwitch } from './DaylightSwitch';
import { dragFrame, eclipseMotion, rest } from './eclipse/motion';
import { paintEclipse } from './eclipse/paint';

vi.mock('./eclipse/paint', () => ({ paintEclipse: vi.fn() }));

let root: Root;
let host: HTMLDivElement;
const select = vi.fn();
const schedule = vi.fn(() => 7);
const cancel = vi.fn();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('requestAnimationFrame', schedule);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({} as CanvasRenderingContext2D);
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 99, 44));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  Reflect.deleteProperty(document, 'activeViewTransition');
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function render(dark = false) {
  act(() => root.render(<DaylightSwitch compact dark={dark} onSelectMode={select} />));
  const button = host.querySelector('button')!;
  button.setPointerCapture = vi.fn();
  return button;
}

function pointer(button: HTMLElement, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 42, detail: 1 });
  Object.assign(event, { isPrimary: true, pointerId: 1 });
  button.dispatchEvent(event);
}

it('初次渲染不播放，点击和方向键都以右侧太阳为扩散中心', () => {
  const button = render();
  expect(schedule).not.toHaveBeenCalled();
  expect(button.getAttribute('aria-checked')).toBe('false');
  button.click();
  expect(select).toHaveBeenCalledWith('dark', {
    clientX: 117,
    clientY: 42,
    revealDelay: expect.closeTo(236.6),
  });
  render(true);
  expect(button.getAttribute('aria-checked')).toBe('true');
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  expect(select).toHaveBeenLastCalledWith('light', expect.objectContaining({ clientX: 117 }));
});

it('拖动跟手，半程前回弹，跨过半程只提交一次，取消时复位', () => {
  const button = render();
  pointer(button, 'pointerdown', 62);
  pointer(button, 'pointermove', 84);
  expect(vi.mocked(paintEclipse).mock.lastCall?.[3].pos).toBeCloseTo(0.4);
  pointer(button, 'pointercancel', 84);
  expect(vi.mocked(paintEclipse).mock.lastCall?.[3]).toEqual(rest(false));
  for (const x of [80, 106]) {
    pointer(button, 'pointerdown', 62);
    pointer(button, 'pointerup', x);
    pointer(button, 'click', x);
  }
  expect(select).toHaveBeenCalledOnce();
  expect(select).toHaveBeenCalledWith('dark', expect.objectContaining({ revealDelay: expect.any(Number) }));
  expect(select.mock.calls[0][1].revealDelay).toBeLessThan(236);
});

it('页面快照拦截连点时只接回本开关范围内的点击，卸载后释放监听和动画', () => {
  render();
  render(true);
  Object.defineProperty(document, 'activeViewTransition', { value: {}, configurable: true });
  pointer(document.documentElement, 'click', 210);
  expect(select).not.toHaveBeenCalled();
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledWith('light', expect.anything());
  act(() => root.render(null));
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith(7);
});

it('减少动态效果时偏好和绘制同步到终态，无逐帧动画', () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const button = render();
  button.click();
  expect(select).toHaveBeenCalledOnce();
  render(true);
  expect(vi.mocked(paintEclipse).mock.lastCall?.[3]).toEqual(rest(true));
  expect(schedule).not.toHaveBeenCalled();
});

it('入夜时月球先滚动再放出星轨，反向切换从当前帧出发并停在白天', () => {
  const forward = eclipseMotion(rest(false), true);
  expect(forward.at(160).pos).toBeGreaterThan(0);
  expect(forward.at(160).energy).toBe(0);
  const middle = forward.at(410);
  expect(middle.t).toBeGreaterThan(0);
  expect(middle.energy).toBe(1);
  expect(forward.at(455).pos).toBe(1);
  expect(forward.at(forward.duration)).toEqual(rest(true));
  const back = eclipseMotion(middle, false);
  expect(back.at(0).pos).toBe(middle.pos);
  expect(back.at(0).night).toBe(middle.night);
  expect(back.at(400).t).toBeLessThan(back.at(200).t);
  expect(back.at(back.duration)).toEqual(rest(false));
  const rebound = eclipseMotion(dragFrame(0.4), false, false);
  expect(rebound.at(115).energy).toBe(0);
  expect(rebound.at(rebound.duration)).toEqual(rest(false));
});
