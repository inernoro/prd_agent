/**
 * 全站零滚动条 + 动态末尾隐没阴影 + 演示底栏丝滑缓动引擎回归守卫。
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  computeFadeXState,
  computeFadeYState,
} from '../../web/src/lib/scrollEdgeFade';
import {
  clampScrollLeft,
  computeCenteredReelScrollLeft,
  computeReelGlideDuration,
  createReelMotionController,
  easeOutQuart,
  stepCriticallyDampedSpring,
} from '../../web/src/pages/design-workspace/filmstripSmoothScroll';

const WEB_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../web/src');
const read = (rel: string): string => readFileSync(path.join(WEB_SRC, rel), 'utf8');

function walkFiles(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkFiles(full, exts));
    } else if (exts.some(ext => entry.endsWith(ext))) {
      out.push(full);
    }
  }
  return out;
}

describe('全站动态滚动边缘隐没状态计算', () => {
  it('横向溢出按位置准确输出 null / right / both / left', () => {
    expect(computeFadeXState(0, 600, 600)).toBeNull();
    expect(computeFadeXState(0, 600, 602)).toBeNull();
    expect(computeFadeXState(0, 600, 900)).toBe('right');
    expect(computeFadeXState(120, 600, 900)).toBe('both');
    expect(computeFadeXState(300, 600, 900)).toBe('left');
  });

  it('纵向溢出支持 bottomOnly 模式，防止吸顶工具栏被顶部淡化', () => {
    expect(computeFadeYState(0, 500, 500, false)).toBeNull();
    expect(computeFadeYState(0, 500, 1200, false)).toBe('bottom');
    expect(computeFadeYState(150, 500, 1200, false)).toBe('both');
    expect(computeFadeYState(700, 500, 1200, false)).toBe('top');
    // 带 sticky 顶栏的容器（如 .cds-main）滚下后只淡化底部，绝不淡化顶部
    expect(computeFadeYState(150, 500, 1200, true)).toBe('bottom');
    expect(computeFadeYState(700, 500, 1200, true)).toBeNull();
  });
});

describe('演示底栏丝滑缓动数学函数', () => {
  it('四次方缓出曲线严格单调递增且起止对齐 0 -> 1', () => {
    expect(easeOutQuart(0)).toBe(0);
    expect(easeOutQuart(1)).toBe(1);
    const mid = easeOutQuart(0.5);
    expect(mid).toBeGreaterThan(0.85);
    expect(mid).toBeLessThan(1);
    expect(easeOutQuart(0.25)).toBeLessThan(mid);
  });

  it('目标居中滚位准确夹逼在 [0, maxScroll]', () => {
    expect(clampScrollLeft(-40, 500)).toBe(0);
    expect(clampScrollLeft(900, 500)).toBe(500);
    expect(
      computeCenteredReelScrollLeft({
        cardLeft: 900,
        cardWidth: 160,
        trackLeft: 0,
        trackWidth: 800,
        currentScrollLeft: 200,
        scrollWidth: 2400,
      }),
    ).toBe(780);
  });

  it('滑动时长在 360ms - 520ms 之间自适应距离，临界阻尼弹簧零过冲平滑收敛', () => {
    expect(computeReelGlideDuration(20)).toBe(360);
    expect(computeReelGlideDuration(600)).toBeGreaterThan(420);
    expect(computeReelGlideDuration(5000)).toBe(520);

    // 临界阻尼弹簧从 0 -> 316px（跨纸大跳距），每 16ms 帧峰值位移 <= 25px，零过冲
    let pos = 0;
    let vel = 0;
    let maxStep = 0;
    for (let i = 0; i < 60; i += 1) {
      const next = stepCriticallyDampedSpring({ pos, vel, target: 316, omega: 9.0, dtSec: 0.016 });
      maxStep = Math.max(maxStep, Math.abs(next.pos - pos));
      expect(next.pos).toBeLessThanOrEqual(316.01);
      pos = next.pos;
      vel = next.vel;
    }
    expect(maxStep).toBeLessThan(28);
    expect(Math.abs(316 - pos)).toBeLessThan(1);
  });

  it('在整数像素量化 scrollLeft 与主线程掉帧环境下，弹簧循环可平滑收敛、不单帧猛跳且外部改滚位时立即让出', () => {
    let actualLeft = 0;
    const fakeTrack = {
      isConnected: true,
      clientWidth: 400,
      scrollWidth: 2000,
      get scrollLeft() {
        return actualLeft;
      },
      set scrollLeft(v: number) {
        // 模拟部分浏览器/缩放下 scrollLeft 截断到整数像素
        actualLeft = Math.trunc(Math.max(0, Math.min(1600, v)));
      },
    } as unknown as HTMLElement;

    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        callbacks.delete(id);
      },
      matchMedia: () => ({ matches: false }),
    });

    try {
      const controller = createReelMotionController(() => fakeTrack);
      // 模拟点击切页后主线程被新 iframe 卡住 140ms 才进首帧 rAF
      controller.glideTo(316);
      let frames = 0;
      let maxJump = 0;
      let ts = 140;
      while (callbacks.size > 0 && frames < 120) {
        const prev = actualLeft;
        const entries = [...callbacks.entries()];
        callbacks.clear();
        // 第 3 帧再模拟一次 90ms 主线程掉帧，单帧步长应被 MAX_STEP_MS 封顶，绝不 100px 跳帧
        ts += frames === 3 ? 90 : 16;
        for (const [, cb] of entries) cb(ts);
        maxJump = Math.max(maxJump, Math.abs(actualLeft - prev));
        frames += 1;
      }
      expect(callbacks.size).toBe(0);
      expect(frames).toBeGreaterThan(15);
      expect(frames).toBeLessThan(80);
      expect(maxJump).toBeLessThan(35);
      expect(actualLeft).toBe(316);

      // 缓动中途被外部焦点/脚本跳转滚位时，下一帧立即终止并不覆写外部滚位
      controller.impulseWheel(200);
      expect(callbacks.size).toBe(1);
      actualLeft = 650;
      const entries = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of entries) cb(ts + 16);
      expect(callbacks.size).toBe(0);
      expect(actualLeft).toBe(650);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('切页自动居中途被滚轮反向接管时，以当前实际滚位为基准，绝不叠加到旧的居中目标', () => {
    let actualLeft = 500;
    const fakeTrack = {
      isConnected: true,
      clientWidth: 400,
      scrollWidth: 4000,
      get scrollLeft() {
        return actualLeft;
      },
      set scrollLeft(v: number) {
        actualLeft = Math.trunc(Math.max(0, Math.min(3600, v)));
      },
    } as unknown as HTMLElement;

    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        callbacks.delete(id);
      },
      matchMedia: () => ({ matches: false }),
    });

    try {
      const controller = createReelMotionController(() => fakeTrack);
      controller.glideTo(3000);
      let ts = 16;
      // 跑 1 帧后位置约 535，此时用户向上/左滚轮 -115
      const first = [...callbacks.entries()];
      callbacks.clear();
      for (const [, cb] of first) cb(ts);
      const liveWhenWheel = actualLeft;
      expect(liveWhenWheel).toBeGreaterThan(500);
      expect(liveWhenWheel).toBeLessThan(650);

      controller.impulseWheel(-115);
      let guard = 0;
      while (callbacks.size > 0 && guard < 120) {
        const entries = [...callbacks.entries()];
        callbacks.clear();
        ts += 16;
        for (const [, cb] of entries) cb(ts);
        guard += 1;
      }
      expect(actualLeft).toBe(liveWhenWheel - 115);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('高速滑行中途改向更近的目标卡片时，限速封顶严格零过冲回弹', () => {
    let actualLeft = 0;
    const fakeTrack = {
      isConnected: true,
      clientWidth: 400,
      scrollWidth: 4000,
      get scrollLeft() {
        return actualLeft;
      },
      set scrollLeft(v: number) {
        actualLeft = Math.trunc(Math.max(0, Math.min(3600, v)));
      },
    } as unknown as HTMLElement;

    let nextId = 1;
    const callbacks = new Map<number, FrameRequestCallback>();
    vi.stubGlobal('window', {
      requestAnimationFrame: (cb: FrameRequestCallback) => {
        const id = nextId++;
        callbacks.set(id, cb);
        return id;
      },
      cancelAnimationFrame: (id: number) => {
        callbacks.delete(id);
      },
      matchMedia: () => ({ matches: false }),
    });

    try {
      const controller = createReelMotionController(() => fakeTrack);
      controller.glideTo(1500);
      let ts = 0;
      for (let i = 0; i < 6; i++) {
        const entries = [...callbacks.entries()];
        callbacks.clear();
        ts += 16;
        for (const [, cb] of entries) cb(ts);
      }
      // 高速向右滑行中途改为点击一个很近的卡片
      const nearerTarget = actualLeft + 40;
      controller.glideTo(nearerTarget);
      let maxReached = actualLeft;
      let guard = 0;
      while (callbacks.size > 0 && guard < 120) {
        const entries = [...callbacks.entries()];
        callbacks.clear();
        ts += 16;
        for (const [, cb] of entries) cb(ts);
        maxReached = Math.max(maxReached, actualLeft);
        guard += 1;
      }
      expect(maxReached).toBeLessThanOrEqual(nearerTarget);
      expect(actualLeft).toBe(nearerTarget);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('全站零滚动条 + 末尾隐没阴影 + 演示底栏契约', () => {
  it('index.css 全局隐藏原生滚动条且全站源码不残留 scrollbar-width: thin 覆写', () => {
    const indexCss = read('index.css');
    expect(indexCss).toContain('scrollbar-width: none;');
    expect(indexCss).toContain('*::-webkit-scrollbar');

    const offenders: string[] = [];
    for (const file of walkFiles(WEB_SRC, ['.css', '.tsx', '.ts'])) {
      const content = readFileSync(file, 'utf8');
      if (/scrollbar-width\s*:\s*thin|\[scrollbar-width:thin\]/.test(content)) {
        offenders.push(path.relative(WEB_SRC, file));
      }
    }
    expect(offenders).toEqual([]);
  });

  it('main.tsx 启动时自动挂载全站动态隐没阴影，样式提供四向 mask-image 规则', () => {
    const mainTsx = read('main.tsx');
    expect(mainTsx).toContain('installScrollEdgeFades');

    const surfaceCss = read('styles/cds-borderless-surface.css');
    expect(surfaceCss).toContain("[data-cds-fade-x='right']");
    expect(surfaceCss).toContain("[data-cds-fade-x='left']");
    expect(surfaceCss).toContain("[data-cds-fade-x='both']");
    expect(surfaceCss).toContain("[data-cds-fade-y='bottom']");
    expect(surfaceCss).toContain('[data-cds-fade-x][data-cds-fade-y]');
    expect(surfaceCss).toContain(".cds-app-shell[data-main-fade-bottom='true']::after");

    const fadeTs = read('lib/scrollEdgeFade.ts');
    expect(fadeTs).toContain("el.classList.contains('cds-main')");
    expect(fadeTs).toContain('start instanceof Element');
  });

  it('演示顶栏改用自然措辞「全部 / 当前」，修复未定义 --db-inset 与分隔标签省略号', () => {
    const canvasTsx = read('pages/design-workspace/DesignBoardCanvas.tsx');
    expect(canvasTsx).not.toContain('>本纸<');
    expect(canvasTsx).not.toContain('仅看本纸');
    expect(canvasTsx).toContain('createReelMotionController');
    expect(canvasTsx).toContain('db-present-reel-sheet-sep-label');
    expect(canvasTsx).toContain("'放映中'");

    const boardCss = read('pages/design-workspace/design-board.css');
    expect(boardCss).toMatch(/--db-inset:\s*#[0-9a-fA-F]{6}/);
    expect(boardCss).toContain('.db-present-reel-dock[data-fade-right=\'true\']::after');
    expect(boardCss).toContain('.db-present-theater .db-present-reel-sheet-sep-label');
  });
});
