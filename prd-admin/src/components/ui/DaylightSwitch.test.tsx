// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DaylightSwitch, type DaylightSwitchHandle } from './DaylightSwitch';
import { dragFrame, eclipseMotion, rest, zoomInMs } from './eclipse/motion';
import { paintEclipse } from './eclipse/paint';

vi.mock('./eclipse/paint', () => ({ paintEclipse: vi.fn(), createStage: vi.fn(() => ({})) }));

let root: Root;
let host: HTMLDivElement;
const select = vi.fn();
const handle = createRef<DaylightSwitchHandle>();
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
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function render(dark = false) {
  act(() => root.render(<DaylightSwitch ref={handle} compact dark={dark} onSelectMode={select} />));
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
    revealDelay: zoomInMs,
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
  expect(select.mock.calls[0][1].revealDelay).toBe(zoomInMs);
});

it('页面快照期间允许原位反向，卸载时清掉特写和监听', () => {
  render().click();
  select.mockClear();
  const button = render(true);
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
  expect(button.querySelector('canvas')!.style.visibility).toBe('hidden');
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledWith('light', expect.anything());
  render();
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
  act(() => root.render(null));
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledOnce();
  expect(cancel).toHaveBeenCalledWith(7);
});

it('分段按钮也走日食特写，跳过后显示新主题；系统自行变更不会打断当前页面', () => {
  render();
  handle.current!.selectMode('dark');
  expect(select).toHaveBeenLastCalledWith('dark', expect.objectContaining({ revealDelay: zoomInMs }));
  const button = render(true);
  expect(document.querySelector('.daylight-eclipse')).not.toBeNull();
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(button.querySelector('canvas')!.style.visibility).toBe('');
  expect(vi.mocked(paintEclipse).mock.lastCall?.[3]).toEqual(rest(true));
  render(false);
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(vi.mocked(paintEclipse).mock.lastCall?.[3]).toEqual(rest(false));
});

it('点击特写的空白处只跳过动画，不切换偏好', () => {
  render().click();
  render(true);
  pointer(document.querySelector('.daylight-eclipse')!, 'click', 210);
  expect(select).toHaveBeenCalledOnce();
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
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

it('特写先铺满视口，月球合拢后金色星轨向外延伸，镜头最后回到原位', () => {
  const forward = eclipseMotion(rest(false), true);
  expect(forward.at(160).pos).toBeGreaterThan(0);
  expect(forward.at(160).energy).toBe(0);
  expect(forward.at(zoomInMs).zoom).toBe(1);
  expect(forward.at(zoomInMs).night).toBe(0);
  const middle = forward.at(1100);
  expect(middle.pos).toBe(1);
  expect(middle.night).toBe(1);
  expect(middle.energy).toBe(1);
  expect(forward.at(1640).t).toBeGreaterThan(middle.t);
  expect(forward.at(2260).zoom).toBeLessThan(1);
  expect(forward.at(forward.duration)).toEqual(rest(true));
  const back = eclipseMotion(rest(true), false);
  expect(back.at(650).t).toBeGreaterThan(back.at(1350).t);
  expect(back.at(650).energy).toBe(1);
  expect(back.at(650).night).toBe(1);
  expect(back.at(1900).pos).toBe(0);
  expect(back.at(back.duration)).toEqual(rest(false));
});

it('中途反向从当前帧收回，不重播整段；拖动回弹不放大', () => {
  const middle = eclipseMotion(rest(false), true).at(1100);
  const back = eclipseMotion(middle, false);
  expect(back.at(0)).toEqual(middle);
  expect(back.at(200).zoom).toBeLessThan(1);
  expect(back.duration).toBeLessThan(600);
  expect(back.at(back.duration)).toEqual(rest(false));
  const rebound = eclipseMotion(dragFrame(0.4), false, false);
  expect(rebound.at(115).zoom).toBe(0);
  expect(rebound.at(115).energy).toBe(0);
  expect(rebound.at(rebound.duration)).toEqual(rest(false));
});
