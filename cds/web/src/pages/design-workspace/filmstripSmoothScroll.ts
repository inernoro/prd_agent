/**
 * 演示模式底部放映小地图（Filmstrip）丝滑横向滚动物理引擎。
 *
 * 解决三类卡顿/跳动根因：
 * 1. 旧实现直接赋值 `strip.scrollLeft = ...` 导致切页瞬间生硬瞬移；
 * 2. 快速连按方向键或点击边缘卡片时，浏览器焦点滚屏与脚本居中叠加导致「一跳一跳」；
 * 3. Windows 滚轮每格 `+= deltaY` 呈离散大步进，无惯性缓冲。
 *
 * 方案：统一收口到单条 rAF 状态机——
 * - 切页自动居中：四次方缓出（easeOutQuart），连续快速切页直接从当前插值位无缝改道；
 * - 鼠标竖滚轮横滑：目标累加 + 指数追随插值，保留丝滑阻尼手感；
 * - 鼠标按住拖移：6px 防误触阈值 + 释放后轻惯性滑行；
 * - 触摸板原生双指横滑：立即让出控制权，不与系统 120fps 惯性抢夺。
 */

export function clampScrollLeft(value: number, maxScroll: number): number {
  const safeMax = Math.max(0, maxScroll);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(safeMax, value));
}

export function easeOutQuart(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return 1 - (1 - x) ** 4;
}

export function computeReelGlideDuration(distancePx: number): number {
  const dist = Math.abs(distancePx);
  return Math.round(Math.min(420, Math.max(240, 220 + dist * 0.14)));
}

export function computeCenteredReelScrollLeft(params: {
  cardLeft: number;
  cardWidth: number;
  trackLeft: number;
  trackWidth: number;
  currentScrollLeft: number;
  scrollWidth: number;
}): number {
  const { cardLeft, cardWidth, trackLeft, trackWidth, currentScrollLeft, scrollWidth } = params;
  const maxScroll = Math.max(0, scrollWidth - trackWidth);
  const delta = cardLeft + cardWidth / 2 - (trackLeft + trackWidth / 2);
  return clampScrollLeft(currentScrollLeft + delta, maxScroll);
}

export interface ReelMotionController {
  glideTo(targetLeft: number, options?: { immediate?: boolean }): void;
  impulseWheel(deltaPx: number): void;
  startCoast(velocityPxPerMs: number): void;
  cancel(): void;
  dispose(): void;
}

function prefersReducedMotion(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches
  );
}

export function createReelMotionController(
  getTrack: () => HTMLElement | null,
  onPositionChanged?: (track: HTMLElement) => void,
): ReelMotionController {
  let rafId: number | null = null;
  let mode: 'idle' | 'glide' | 'wheel' | 'coast' = 'idle';
  let wheelTarget = 0;
  let wheelPos = 0;

  const stop = () => {
    if (rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
    mode = 'idle';
  };

  const applyLeft = (track: HTMLElement, nextLeft: number) => {
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const clamped = clampScrollLeft(nextLeft, maxScroll);
    track.scrollLeft = clamped;
    onPositionChanged?.(track);
    return track.scrollLeft;
  };

  const glideTo = (rawTarget: number, options?: { immediate?: boolean }) => {
    const track = getTrack();
    if (!track) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const target = clampScrollLeft(rawTarget, maxScroll);
    const start = track.scrollLeft;
    const delta = target - start;

    if (Math.abs(delta) < 1) {
      stop();
      onPositionChanged?.(track);
      return;
    }

    if (options?.immediate || prefersReducedMotion() || typeof window === 'undefined') {
      stop();
      applyLeft(track, target);
      return;
    }

    stop();
    mode = 'glide';
    const duration = computeReelGlideDuration(delta);
    const startedAt = performance.now();
    let lastWrittenActual = start;

    const tick = (now: number) => {
      if (mode !== 'glide') return;
      const liveTrack = getTrack();
      if (!liveTrack || !liveTrack.isConnected) {
        stop();
        return;
      }
      if (Math.abs(liveTrack.scrollLeft - lastWrittenActual) > 1.5) {
        stop();
        onPositionChanged?.(liveTrack);
        return;
      }
      const elapsed = now - startedAt;
      const progress = Math.min(1, elapsed / duration);
      const eased = easeOutQuart(progress);
      lastWrittenActual = applyLeft(liveTrack, start + delta * eased);
      if (progress < 1) {
        rafId = window.requestAnimationFrame(tick);
      } else {
        stop();
      }
    };

    rafId = window.requestAnimationFrame(tick);
  };

  const impulseWheel = (deltaPx: number) => {
    const track = getTrack();
    if (!track || !Number.isFinite(deltaPx) || deltaPx === 0) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    if (maxScroll <= 0) return;

    const base = mode === 'wheel' ? wheelTarget : track.scrollLeft;
    wheelTarget = clampScrollLeft(base + deltaPx, maxScroll);

    if (prefersReducedMotion() || typeof window === 'undefined') {
      stop();
      wheelPos = wheelTarget;
      applyLeft(track, wheelTarget);
      return;
    }

    if (mode === 'wheel' && rafId !== null) return;

    stop();
    mode = 'wheel';
    wheelPos = track.scrollLeft;
    let lastWrittenActual = track.scrollLeft;

    const tick = () => {
      if (mode !== 'wheel') return;
      const liveTrack = getTrack();
      if (!liveTrack || !liveTrack.isConnected) {
        stop();
        return;
      }
      // 若键盘焦点 / 外部脚本改变了实际滚位，立即终止缓动绝不反向拉回
      if (Math.abs(liveTrack.scrollLeft - lastWrittenActual) > 1.5) {
        stop();
        onPositionChanged?.(liveTrack);
        return;
      }
      const liveMax = Math.max(0, liveTrack.scrollWidth - liveTrack.clientWidth);
      wheelTarget = clampScrollLeft(wheelTarget, liveMax);
      const diff = wheelTarget - wheelPos;
      if (Math.abs(diff) <= 0.6) {
        wheelPos = wheelTarget;
        lastWrittenActual = applyLeft(liveTrack, wheelTarget);
        stop();
        return;
      }
      wheelPos += diff * 0.22;
      lastWrittenActual = applyLeft(liveTrack, wheelPos);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  };

  const startCoast = (velocityPxPerMs: number) => {
    const track = getTrack();
    if (!track || Math.abs(velocityPxPerMs) < 0.08 || prefersReducedMotion() || typeof window === 'undefined') {
      stop();
      return;
    }
    stop();
    mode = 'coast';
    let velocity = Math.max(-2.6, Math.min(2.6, velocityPxPerMs));
    let coastPos = track.scrollLeft;
    let lastWrittenActual = track.scrollLeft;
    let lastAt = performance.now();

    const tick = (now: number) => {
      if (mode !== 'coast') return;
      const liveTrack = getTrack();
      if (!liveTrack || !liveTrack.isConnected) {
        stop();
        return;
      }
      if (Math.abs(liveTrack.scrollLeft - lastWrittenActual) > 1.5) {
        stop();
        onPositionChanged?.(liveTrack);
        return;
      }
      const dt = Math.min(32, Math.max(4, now - lastAt));
      lastAt = now;
      const liveMax = Math.max(0, liveTrack.scrollWidth - liveTrack.clientWidth);
      const nextPos = clampScrollLeft(coastPos + velocity * dt, liveMax);
      const moved = Math.abs(nextPos - coastPos);
      coastPos = nextPos;
      lastWrittenActual = applyLeft(liveTrack, coastPos);
      const decay = 0.92 ** (dt / 16);
      velocity *= decay;
      if (Math.abs(velocity) < 0.04 || moved < 0.05) {
        stop();
        return;
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  };

  return {
    glideTo,
    impulseWheel,
    startCoast,
    cancel: stop,
    dispose: stop,
  };
}
