// @vitest-environment jsdom
import { act, createRef } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApplyDocumentTheme } from '@/hooks/useApplyDocumentTheme';
import { transitionThemeMode } from '@/lib/themeTransition';
import { DaylightSwitch, type DaylightSwitchHandle } from './DaylightSwitch';
import { eclipseMs, nightSkyMs, revealAt, tile } from './eclipse/motion';

let root: Root;
let host: HTMLDivElement;
const select = vi.fn();
const handle = createRef<DaylightSwitchHandle>();
const originalAnimate = HTMLElement.prototype.animate;
const animations: Array<{
  target: HTMLElement;
  frames: Keyframe[];
  timing: KeyframeAnimationOptions;
  cancel: () => void;
  onfinish: (() => void) | null;
}> = [];

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  HTMLElement.prototype.animate = function (frames, timing) {
    const animation = {
      target: this,
      frames: frames as Keyframe[],
      timing: timing as KeyframeAnimationOptions,
      effect: { getComputedTiming: () => ({ progress: 0.4 }) },
      cancel: vi.fn(),
      onfinish: null,
    };
    animations.push(animation);
    return animation as unknown as Animation;
  };
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, 20, 99, 44));
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  if (originalAnimate) HTMLElement.prototype.animate = originalAnimate;
  else Reflect.deleteProperty(HTMLElement.prototype, 'animate');
  Reflect.deleteProperty(document, 'activeViewTransition');
  Reflect.deleteProperty(document, 'startViewTransition');
  document.documentElement.removeAttribute('data-theme');
  animations.length = 0;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function PageTheme({ pathname, dark }: { pathname: string; dark: boolean }) {
  useApplyDocumentTheme(pathname, dark ? 'dark' : 'light');
  return null;
}

function render(dark = false, pathname?: string) {
  act(() => root.render(
    <>
      <DaylightSwitch ref={handle} compact dark={dark} onSelectMode={select} />
      {pathname && <PageTheme pathname={pathname} dark={dark} />}
    </>,
  ));
  const button = host.querySelector('button')!;
  button.setPointerCapture = vi.fn();
  return button;
}

function pointer(button: HTMLElement, type: string, clientX: number) {
  const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 42, detail: 1 });
  Object.assign(event, { isPrimary: true, pointerId: 1 });
  button.dispatchEvent(event);
}

it('初始静止，点按和方向键都以右侧太阳为中心，月面只在原轨道内移动', () => {
  const button = render();
  const image = button.querySelector('img')!;
  expect(animations).toHaveLength(0);
  expect(button.getAttribute('aria-checked')).toBe('false');
  button.click();
  expect(select).toHaveBeenCalledWith(
    'dark',
    expect.objectContaining({
      clientX: 117,
      clientY: 42,
      revealDelay: revealAt(true),
    }),
  );
  render(true);
  expect(button.getAttribute('aria-checked')).toBe('true');
  expect(button.querySelector('img')).toBe(image);
  expect(document.querySelector('canvas')).toBeNull();
  const roll = animations.find((a) => a.target === image)!;
  expect(roll.timing).toMatchObject({ duration: 466, delay: 0 });
  expect(roll.frames).toHaveLength(36);
  expect(roll.frames[0].transform).toBe(tile(0));
  expect(roll.frames.at(-1)?.transform).toBe(tile(1));
  expect(
    roll.frames.every((f) => f.easing === 'steps(1, end)' && String(f.transform).startsWith('translate(')),
  ).toBe(true);
  const dust = animations.find((a) => a.target.className === 'eclipse-dust')!;
  expect(dust.timing).toMatchObject({ duration: nightSkyMs, direction: 'normal' });
  dust.onfinish!();
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(image.style.transform).toBe(tile(1));
  button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
  expect(select).toHaveBeenLastCalledWith(
    'light',
    expect.objectContaining({ clientX: 117, revealDelay: revealAt(false) }),
  );
  render(false);
  expect(animations.filter((a) => a.target === image).at(-1)?.timing).toMatchObject({
    duration: 466,
    delay: 535,
  });
  const fade = animations.find((a) => a.target.className === 'eclipse-trails')!;
  expect(fade.timing).toMatchObject({ delay: 2300, duration: 2600, direction: 'reverse' });
  expect(fade.frames[0].opacity).toBe(0);
  expect(fade.frames.at(-1)?.opacity).toBe(1);
  expect(animations.at(-1)?.timing.direction).toBe('reverse');
  expect(
    animations.filter((a) => a.target.className === 'eclipse-dust' && a.onfinish).at(-1)?.timing.duration,
  ).toBe(4900);
});

it('短轨减速到星核落点，星空原尺寸停留后单独淡出，清理时移除图层', () => {
  render().click();
  render(true);
  const field = document.querySelector<HTMLElement>('.eclipse-dust')!;
  const still = animations.find((a) => a.target === field && a.onfinish)!;
  const motion = animations.find((a) => a.target === field && !a.onfinish)!;
  const cool = animations.find((a) => a.target === document.querySelector('.eclipse-trails img:last-child'))!;
  expect(motion.timing.duration).toBe(cool.timing.duration);
  expect(motion.frames.map((f) => f.offset)).toEqual(cool.frames.map((f) => f.offset));
  expect(motion.frames.at(-1)?.transform).toBe('rotate(0deg) scale(1)');
  expect(cool.frames.at(-1)?.opacity).toBe(0);
  const settled = Number(motion.frames.at(-1)?.offset) * eclipseMs;
  const plateau = still.frames.filter((f) => f.opacity === 1).map((f) => Number(f.offset) * nightSkyMs);
  expect(plateau[0]).toBeCloseTo(settled);
  expect(plateau[1] - plateau[0]).toBeCloseTo(2200);
  expect(nightSkyMs - plateau[1]).toBeCloseTo(2000);
  expect(still.frames.at(-1)?.opacity).toBe(0);
  expect(decodeURIComponent(field.style.backgroundImage)).toContain('<circle');
  still.onfinish!();
  expect(field.style.backgroundImage).toBe('');
  expect(field.isConnected).toBe(false);
});

it('入夜落定后少数亮星错峰明灭，中途反向接续当前亮度和闪烁相位', () => {
  render().click();
  const button = render(true);
  const dust = document.querySelector<HTMLElement>('.eclipse-dust')!;
  const twinkles = animations.filter((a) => a.target.parentElement === dust);
  expect(twinkles.length).toBeGreaterThan(1);
  expect(twinkles.length).toBeLessThanOrEqual(18);
  expect(new Set(twinkles.map((a) => a.timing.delay)).size).toBeGreaterThan(1);
  expect(new Set(twinkles.map((a) => a.timing.duration)).size).toBeGreaterThan(1);
  for (const { timing, frames } of twinkles) {
    expect(timing.delay).toBeGreaterThanOrEqual(1870);
    expect(Number(timing.delay) + Number(timing.duration) * Number(timing.iterations)).toBeLessThan(nightSkyMs);
    expect(frames.map((f) => f.opacity)).toEqual([1, expect.any(Number), 1]);
    expect(Number(frames[1].opacity)).toBeGreaterThan(0);
    expect(Number(frames[1].opacity)).toBeLessThan(0.5);
    expect(frames.every((f) => !f.transform)).toBe(true);
  }
  const night = animations.find((a) => a.target === dust && a.onfinish)!;
  Object.assign(night, { currentTime: 5000 });
  dust.style.opacity = '0.55';
  Object.assign(animations.find((a) => a.target.className === 'eclipse-light')!, { playState: 'finished' });
  button.click();
  render(false);
  for (const a of twinkles) expect(a.cancel).toHaveBeenCalledOnce();
  const dawn = animations.find((a) => a.target === dust && a.onfinish)!;
  expect(dawn.frames[0].opacity).toBeCloseTo(0.55);
  const resumed = animations.filter((a) => a.target.parentElement === dust);
  expect(resumed.length).toBe(twinkles.length);
  resumed.forEach(({ timing }, i) => {
    const prior = twinkles[i].timing;
    expect(timing.duration).toBe(prior.duration);
    const elapsed = 5000 - Number(prior.delay);
    const cycle = Number(prior.duration);
    if (elapsed < 2 * cycle) expect(timing.delay).toBe(-elapsed);
    else expect(Number(timing.delay) % cycle).toBeCloseTo(0);
    expect(Number(timing.delay) + cycle * Number(timing.iterations)).toBeGreaterThanOrEqual(2300);
  });
  dawn.onfinish!();
  expect(dust.childElementCount).toBe(0);
});

it('在夜色里原位闪烁，冷暖星轨、星点和反光延后同步收回', () => {
  host.dataset.eclipseSurface = '';
  render(true).click();
  render(false);
  const dust = document.querySelector('.eclipse-dust')!;
  const glints = animations.filter((a) => a.target.parentElement === dust);
  expect(glints.length).toBeGreaterThan(1);
  expect(glints.length).toBeLessThanOrEqual(18);
  for (const { timing } of glints) {
    expect(Number(timing.duration)).toBeGreaterThanOrEqual(1100);
    const finish = Number(timing.delay) + Number(timing.duration) * Number(timing.iterations);
    expect(finish).toBeGreaterThanOrEqual(2300);
  }
  expect(new Set(glints.map((a) => a.timing.delay)).size).toBeGreaterThan(1);
  const fade = animations.find((a) => a.target === dust && a.onfinish)!;
  const motion = animations.find((a) => a.target === dust && !a.onfinish)!;
  const short = animations.find((a) => a.target === document.querySelector('.eclipse-trails img:last-child'))!;
  expect(fade.timing).toMatchObject({ direction: 'normal', duration: 4900 });
  expect(fade.frames[0].opacity).toBe(0);
  expect(fade.frames.at(-1)?.opacity).toBe(0);
  expect(motion.timing).toMatchObject({ direction: 'reverse', delay: 2300, duration: 2600 });
  expect(animations.find((a) => a.target.className === 'eclipse-wave')?.timing).toEqual(motion.timing);
  expect(short.timing).toEqual(motion.timing);
  expect(short.frames.map((f) => f.offset)).toEqual(motion.frames.map((f) => f.offset));
  const warm = animations.find((a) => a.target === document.querySelector('.eclipse-trails img:first-of-type'))!;
  expect(warm.timing).toEqual(motion.timing);
  expect(warm.frames.at(-1)?.opacity).toBe(0);
  const plateau = fade.frames
    .filter((f) => f.opacity === 1)
    .map((f) => Number(f.offset) * Number(fade.timing.duration));
  expect(plateau[0]).toBeCloseTo(320);
  expect(plateau[1]).toBeCloseTo(Number(motion.timing.delay));
  expect(short.frames.at(-1)?.offset).toBe(1);
  expect(short.frames.at(-1)?.opacity).toBe(0);
  expect(motion.frames.at(-1)?.transform).toBe('rotate(0deg) scale(1)');
  expect(animations.find((a) => a.target.className === 'eclipse-light')?.timing.duration).toBe(1300);
  expect(document.querySelector<HTMLElement>('.eclipse-shade')?.hidden).toBe(true);
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
  fade.onfinish!();
  expect(dust.isConnected).toBe(false);
});

function setupTransition() {
  vi.stubGlobal('CSS', { supports: () => true });
  const skipTransition = vi.fn();
  const finished = new Promise<void>((resolve) => skipTransition.mockImplementation(resolve));
  const start = vi.fn((apply: () => void) => {
    apply();
    return { ready: Promise.resolve(), finished, skipTransition };
  });
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true,
    value: start,
  });
  return { start, skipTransition, finished };
}

it('月面按原速滚动，星轨开始收回时才从开关处慢慢天亮，跳过时取消换色', async () => {
  const { start, skipTransition, finished } = setupTransition();
  render(true).click();
  const [mode, origin] = select.mock.calls[0];
  const commit = vi.fn(() => render(false, '/settings'));
  transitionThemeMode({ mode, origin, pathname: '/settings', commit });
  expect(commit).toHaveBeenCalledWith('light');
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
  const hold = animations.find((a) => a.target === document.documentElement && a.onfinish)!;
  const trails = animations.find((a) => a.target.className === 'eclipse-trails')!;
  expect(hold.timing.duration).toBe(trails.timing.delay);
  expect(animations.find((a) => a.target.closest('.daylight-orbit'))?.timing).toMatchObject({
    delay: 535,
    duration: 466,
  });
  hold.onfinish!();
  await Promise.resolve();
  expect(start).toHaveBeenCalledOnce();
  expect(commit).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.theme).toBe('light');
  const reveal = animations.find((a) => a.timing.pseudoElement === '::view-transition-new(root)')!;
  expect(reveal.timing.delay ?? 0).toBe(0);
  expect(reveal.timing.duration).toBe(2000);
  expect(Number(reveal.timing.duration)).toBeLessThanOrEqual(Number(trails.timing.duration));
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  await finished;
  expect(skipTransition).toHaveBeenCalledOnce();
  expect(reveal.cancel).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.theme).toBe('light');
});

it('星空仍在闪烁时可以立刻切回黑夜，取消收轨并保持暗色', () => {
  const { start } = setupTransition();
  render(true).click();
  const pathname = '/';
  const [mode, origin] = select.mock.calls[0];
  transitionThemeMode({ mode, pathname, origin, commit: () => render(false) });
  const dawn = animations.slice();
  Object.assign(dawn.find((a) => a.target.className === 'eclipse-light')!, { playState: 'finished' });
  host.querySelector('button')!.click();
  expect(select).toHaveBeenLastCalledWith('dark', expect.objectContaining({ revealDelay: 334 }));
  transitionThemeMode({ mode: 'dark', pathname, origin: select.mock.calls[1][1], commit: () => render(true) });
  expect(start).not.toHaveBeenCalled();
  expect(document.documentElement.dataset.theme).toBeUndefined();
  for (const animation of dawn) expect(animation.cancel).toHaveBeenCalledOnce();
  expect(document.querySelector('.daylight-eclipse.dawn')).toBeNull();
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
});

it('收轨的第一帧反向时，迟到的换色回调不会闪白', async () => {
  const { start, finished, skipTransition } = setupTransition();
  start.mockImplementationOnce(() => ({ ready: finished, finished, skipTransition }));
  const pathname = '/';
  const origin = { revealDelay: revealAt(false), signal: new AbortController().signal };
  transitionThemeMode({ mode: 'light', pathname, origin, commit: vi.fn() });
  animations.find((a) => a.onfinish)!.onfinish!();
  transitionThemeMode({ mode: 'dark', pathname, commit: vi.fn() });
  start.mock.calls[0][0]();
  await finished;
  expect(start).toHaveBeenCalledOnce();
  expect(document.documentElement.dataset.theme).toBeUndefined();
});

it('闪烁时跳过直接显示白天', () => {
  const { start } = setupTransition();
  const controller = new AbortController();
  const origin = { revealDelay: revealAt(false), signal: controller.signal };
  transitionThemeMode({ mode: 'light', pathname: '/', origin, commit: vi.fn() });
  controller.abort();
  expect(document.documentElement.dataset.theme).toBe('light');
  expect(start).not.toHaveBeenCalled();
  for (const animation of animations) expect(animation.onfinish).toBeNull();
});

it.each(['开关滚出视口', '月面无法播放'])('%s时分段切换不留下延迟换色', (reason) => {
  const { start } = setupTransition();
  const button = render(true);
  if (reason === '开关滚出视口') {
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(new DOMRect(40, -50, 99, 44));
  } else {
    Object.defineProperty(button.querySelector('img')!, 'animate', { value: undefined });
  }
  handle.current!.selectMode('light');
  const [mode, origin] = select.mock.calls[0];
  transitionThemeMode({ mode, origin, pathname: '/', commit: () => render(false) });
  expect(document.documentElement.dataset.theme).toBe('light');
  act(() => root.render(null));
  expect(animations.some((a) => a.onfinish)).toBe(false);
  expect(start).not.toHaveBeenCalled();
});

it('地址已切换但新页面还未挂载时，卸载旧开关不会把新页面提前点亮', () => {
  setupTransition();
  render(true).click();
  const [mode, origin] = select.mock.calls[0];
  const { pathname, href } = window.location;
  transitionThemeMode({ mode, origin, pathname, commit: () => render(false) });
  try {
    window.history.replaceState(null, '', '/recording/result/example');
    act(() => root.render(null));
    expect(document.documentElement.dataset.theme).toBeUndefined();
    expect(animations.some((a) => a.target === document.documentElement && a.onfinish)).toBe(false);
  } finally {
    window.history.replaceState(null, '', href);
  }
});

it('收轨已开始但快照更新尚未执行时，导航后迟到的回调不再换色', async () => {
  const { start, finished, skipTransition } = setupTransition();
  start.mockImplementationOnce(() => ({ ready: finished, finished, skipTransition }));
  render(true).click();
  const [mode, origin] = select.mock.calls[0];
  transitionThemeMode({ mode, origin, pathname: '/', commit: () => render(false) });
  animations.find((a) => a.target === document.documentElement && a.onfinish)!.onfinish!();
  act(() => root.render(<PageTheme pathname="/recording/result/example" dark />));
  expect(origin.signal.aborted).toBe(true);
  start.mock.calls[0][0]();
  await finished;
  expect(document.documentElement.dataset.theme).toBeUndefined();
});

it('离开页面后旧动画不能覆盖独立主题', () => {
  const { start } = setupTransition();
  const controller = new AbortController();
  const origin = { revealDelay: revealAt(false), signal: controller.signal };
  transitionThemeMode({ mode: 'light', pathname: '/', origin, commit: vi.fn() });
  act(() => root.render(<PageTheme pathname="/daily-post" dark={false} />));
  controller.abort();
  expect(document.documentElement.dataset.theme).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
  for (const animation of animations) expect(animation.onfinish).toBeNull();
});

it('星轨慢放不延长月面，余辉中再点击仍按正常速度切换', () => {
  const button = render();
  button.click();
  render(true);
  const shade = animations.find((a) => a.target.className === 'eclipse-shade')!;
  expect(shade.timing.duration).toBe(1300);
  const trails = animations.filter((a) => a.target.closest('.eclipse-trails') && a.target.tagName === 'IMG');
  expect(trails).toHaveLength(2);
  const start = Number(trails[0].frames[0].offset) * Number(trails[0].timing.duration);
  const end = Number(trails[1].frames.at(-1)?.offset) * Number(trails[1].timing.duration);
  expect(start).toBeCloseTo(306);
  expect(end - start).toBeGreaterThan(1500);
  Object.assign(animations.find((a) => a.target.className === 'eclipse-light')!, { playState: 'finished' });
  button.click();
  expect(select).toHaveBeenLastCalledWith('light', expect.objectContaining({ revealDelay: 2300 }));
  render(false);
  expect(animations.filter((a) => a.target === button.querySelector('img')).at(-1)?.timing).toMatchObject({
    duration: 466,
    delay: 535,
  });
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
});

it('星轨避让可见卡片，反光仅投在特效层，不改变原有表面', () => {
  const button = render();
  const card = document.createElement('div');
  card.dataset.eclipseSurface = '';
  card.style.cssText = 'background:var(--bg-card);border-top-left-radius:12px';
  card.getBoundingClientRect = () => new DOMRect(200, 10, 225, 80);
  const outside = card.cloneNode() as HTMLElement;
  outside.getBoundingClientRect = () => new DOMRect(120, window.innerHeight + 40, 151, 20);
  host.append(card, outside);
  const original = card.outerHTML;
  button.click();
  render(true);
  const trails = document.querySelector<HTMLElement>('.eclipse-trails')!;
  const reflection = document.querySelector<HTMLElement>('.eclipse-reflection')!;
  for (const layer of [trails, reflection]) {
    const mask = decodeURIComponent(layer.style.maskImage);
    expect(mask).toContain('x="200" y="10" width="225" height="80" rx="12"');
    expect(mask).not.toContain('width="151"');
  }
  expect(animations.some((a) => a.target === card)).toBe(false);
  expect(animations.find((a) => a.target.className === 'eclipse-wave')?.timing.duration).toBe(eclipseMs);
  expect(card.outerHTML).toBe(original);
  window.dispatchEvent(new Event('scroll'));
  expect(trails.isConnected).toBe(false);
  expect(reflection.style.maskImage).toBe('');
  expect(card.outerHTML).toBe(original);
});

it('拖动跟手，半程前回弹，跨过半程只提交一次，取消时复位', () => {
  const button = render();
  const image = button.querySelector('img')!;
  pointer(button, 'pointerdown', 62);
  pointer(button, 'pointermove', 84);
  expect(image.style.transform).toBe(tile(0.4));
  pointer(button, 'pointercancel', 84);
  expect(image.style.transform).toBe(tile(0));
  for (const x of [80, 106]) {
    pointer(button, 'pointerdown', 62);
    pointer(button, 'pointerup', x);
    pointer(button, 'click', x);
  }
  expect(select).toHaveBeenCalledOnce();
  expect(select).toHaveBeenCalledWith('dark', expect.objectContaining({ revealDelay: revealAt(true) }));
});

it('快照截走点击时只接回本组原位连点，反向取消星轨和旧快照', () => {
  Object.defineProperty(document, 'activeViewTransition', { configurable: true, value: {} });
  render().click();
  const signal = select.mock.calls[0][1].signal;
  select.mockClear();
  const button = render(true);
  expect(document.querySelectorAll('.daylight-eclipse')).toHaveLength(1);
  pointer(document.documentElement, 'click', 210);
  expect(select).not.toHaveBeenCalled();
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledWith('light', expect.objectContaining({ revealDelay: 0 }));
  render(false);
  expect(signal.aborted).toBe(true);
  expect(button.getAttribute('aria-checked')).toBe('false');
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(animations.at(-1)?.timing.duration).toBeLessThan(250);
  expect(animations.at(-1)?.frames[0].transform).toBe(tile(0.4));
  pointer(document.documentElement, 'click', 104);
  expect(select).toHaveBeenCalledOnce();
});

it('分段按钮从开关太阳位置放出星轨，跳过后显示新主题，外部同步不重播', () => {
  render();
  handle.current!.selectMode('dark');
  const button = render(true);
  const sky = document.querySelector<HTMLElement>('.daylight-eclipse')!;
  expect(sky.style.getPropertyValue('--sun-x')).toBe('117px');
  expect(sky.style.getPropertyValue('--sun-y')).toBe('42px');
  expect(sky.querySelectorAll('img')).toHaveLength(2);
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  expect(sky.isConnected).toBe(false);
  expect(button.querySelector('img')!.style.transform).toBe(tile(1));
  render(false);
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(button.querySelector('img')!.style.transform).toBe(tile(0));
});

it('卸载开关释放所有动画和事件监听', () => {
  render().click();
  render(true);
  act(() => root.render(null));
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
  expect(select.mock.calls[0][1].signal.aborted).toBe(true);
  for (const a of animations) expect(a.cancel).toHaveBeenCalledOnce();
});

it('减少动态效果时偏好和开关直接进入终态', () => {
  vi.stubGlobal('matchMedia', () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
  const button = render();
  button.click();
  expect(select).toHaveBeenCalledOnce();
  render(true);
  expect(button.querySelector('img')!.style.transform).toBe(tile(1));
  expect(animations).toHaveLength(0);
  expect(document.querySelector('.daylight-eclipse')).toBeNull();
});
