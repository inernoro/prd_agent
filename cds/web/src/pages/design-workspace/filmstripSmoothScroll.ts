/**
 * 演示模式底部放映小地图（Filmstrip）真 60fps 临界阻尼弹簧滚动引擎。
 *
 * 经实拍录屏逐帧定位，旧版 `easeOutQuart(240ms)` + 实时时钟差存在三类「一跳一跳」根因：
 * 1. `1-(1-t)^4` 过于前置爆发（前 60ms 走完 68%），单帧跨度可达 42-107px；
 * 2. 切页挂载新 iframe 导致主线程偶发 30-100ms 停顿，用 `now - startedAt` 直接快进造成单帧瞬移；
 * 3. 连按方向键每次把初速度清零再猛冲，产生明显顿挫。
 *
 * 方案：解析临界阻尼弹簧（Critically-Damped Spring，无超调、起速连续）+ 单帧时间上限 `dt <= 20ms`：
 * - 从 `v = 0` 柔顺起步，单帧位移平滑起伏（166px 切页峰值 ~14px，316px 跨纸峰值 ~26px，绝不 100px 跳帧）；
 * - 连续快速切页直接继承当前速度平滑改道，合成一条连续丝滑流带；
 * - 即使主线程挂载大 iframe 偶发掉帧，单步 `dt` 封顶 20ms，永不快进瞬移；
 * - 独立维护浮点 `pos` 避免整数像素量化死循环，同时检测外部滚位变更立即让权。
 */

export function clampScrollLeft(value: number, maxScroll: number): number {
  const safeMax = Math.max(0, maxScroll);
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(safeMax, value));
}

/**
 * 解析临界阻尼弹簧单步积分（zeta = 1，绝对稳定、零过冲回弹）。
 * x(t) = target + (x0 + (v0 + w*x0)*t) * e^(-w*t)
 * v(t) = (v0 - (v0 + w*x0)*w*t) * e^(-w*t)
 */
export function stepCriticallyDampedSpring(params: {
  pos: number;
  vel: number;
  target: number;
  omega: number;
  dtSec: number;
}): { pos: number; vel: number } {
  const { pos, vel, target, omega, dtSec } = params;
  const x0 = pos - target;
  const exp = Math.exp(-omega * dtSec);
  const coeff = vel + omega * x0;
  const nextPos = target + (x0 + coeff * dtSec) * exp;
  const nextVel = (vel - coeff * omega * dtSec) * exp;
  return { pos: nextPos, vel: nextVel };
}

/**
 * 重定目标时将沿目标方向继承的速度封顶在 `omega * |target - pos|`，
 * 保证临界阻尼弹簧系数 `vel + omega * (pos - target)` 不反转符号，从而数学上严格零过冲。
 */
function clampRetargetVelocity(pos: number, vel: number, nextTarget: number, omega: number): number {
  const dist = nextTarget - pos;
  if (Math.abs(dist) < 0.01) return 0;
  const dir = Math.sign(dist);
  if (Math.sign(vel) !== dir) return 0;
  const maxSafeSpeed = omega * Math.abs(dist);
  return dir * Math.min(Math.abs(vel), maxSafeSpeed);
}

export function easeOutQuart(t: number): number {
  const x = Math.max(0, Math.min(1, t));
  return 1 - (1 - x) ** 4;
}

export function computeReelGlideDuration(distancePx: number): number {
  const dist = Math.abs(distancePx);
  return Math.round(Math.min(520, Math.max(360, 340 + dist * 0.18)));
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

/** 切页居中弹簧角频率（rad/s）：~440-480ms 利落柔顺落位、零过冲、起步无猛冲。 */
const GLIDE_SPRING_OMEGA = 10.8;
/** 滚轮追随弹簧角频率（rad/s）：比切页略跟手，同时完全抹平滚轮格感。 */
const WHEEL_SPRING_OMEGA = 14.0;
/** 单帧最大积分步长（ms）：防大 iframe 挂载掉帧后瞬间快进跳跃。 */
const MAX_STEP_MS = 20;

export function createReelMotionController(
  getTrack: () => HTMLElement | null,
  onPositionChanged?: (track: HTMLElement) => void,
): ReelMotionController {
  let rafId: number | null = null;
  let mode: 'idle' | 'spring' | 'coast' = 'idle';
  let springKind: 'glide' | 'wheel' = 'glide';
  let springOmega = GLIDE_SPRING_OMEGA;
  let pos = 0;
  let vel = 0; // px / sec
  let target = 0;
  let lastNow = 0;
  let lastWrittenActual = 0;

  const stop = () => {
    if (rafId !== null && typeof window !== 'undefined') {
      window.cancelAnimationFrame(rafId);
    }
    rafId = null;
    mode = 'idle';
    vel = 0;
  };

  const applyLeft = (track: HTMLElement, nextLeft: number) => {
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const clamped = clampScrollLeft(nextLeft, maxScroll);
    track.scrollLeft = clamped;
    onPositionChanged?.(track);
    return track.scrollLeft;
  };

  const runSpringLoop = () => {
    if (rafId !== null) return;
    lastNow = 0;

    const tick = (now: number) => {
      if (mode !== 'spring') return;
      const liveTrack = getTrack();
      if (!liveTrack || !liveTrack.isConnected) {
        stop();
        return;
      }
      // 键盘焦点或外部脚本直接改变了滚位时，立刻让权绝不反向拉扯
      if (Math.abs(liveTrack.scrollLeft - lastWrittenActual) > 1.5) {
        stop();
        onPositionChanged?.(liveTrack);
        return;
      }

      // 首帧以 16ms 温和起步（不把点击前的 iframe 挂载耗时算进已过时间）
      const dtMs = lastNow === 0 ? 16 : Math.min(MAX_STEP_MS, Math.max(4, now - lastNow));
      lastNow = now;

      const liveMax = Math.max(0, liveTrack.scrollWidth - liveTrack.clientWidth);
      target = clampScrollLeft(target, liveMax);

      const stepped = stepCriticallyDampedSpring({
        pos,
        vel,
        target,
        omega: springOmega,
        dtSec: dtMs / 1000,
      });
      pos = clampScrollLeft(stepped.pos, liveMax);
      vel = stepped.vel;

      const remaining = Math.abs(target - pos);
      if (remaining <= 0.5 && Math.abs(vel) <= 18) {
        pos = target;
        vel = 0;
        lastWrittenActual = applyLeft(liveTrack, target);
        rafId = null;
        mode = 'idle';
        return;
      }

      lastWrittenActual = applyLeft(liveTrack, pos);
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
  };

  const glideTo = (rawTarget: number, options?: { immediate?: boolean }) => {
    const track = getTrack();
    if (!track) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    const nextTarget = clampScrollLeft(rawTarget, maxScroll);
    const liveLeft = track.scrollLeft;

    if (Math.abs(nextTarget - liveLeft) < 1 && mode === 'idle') {
      onPositionChanged?.(track);
      return;
    }

    if (options?.immediate || prefersReducedMotion() || typeof window === 'undefined') {
      stop();
      pos = nextTarget;
      target = nextTarget;
      lastWrittenActual = applyLeft(track, nextTarget);
      return;
    }

    // 若已在弹簧滑动中（如连续快速按右方向键），保留当前位置与受限速度平滑改道，绝不越过新中心
    if (mode === 'spring' && rafId !== null && Math.abs(liveLeft - lastWrittenActual) <= 1.5) {
      springKind = 'glide';
      springOmega = GLIDE_SPRING_OMEGA;
      vel = clampRetargetVelocity(pos, vel, nextTarget, springOmega);
      target = nextTarget;
      return;
    }

    stop();
    mode = 'spring';
    springKind = 'glide';
    springOmega = GLIDE_SPRING_OMEGA;
    pos = liveLeft;
    vel = 0;
    target = nextTarget;
    lastWrittenActual = liveLeft;
    runSpringLoop();
  };

  const impulseWheel = (deltaPx: number) => {
    const track = getTrack();
    if (!track || !Number.isFinite(deltaPx) || deltaPx === 0) return;
    const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
    if (maxScroll <= 0) return;

    const liveLeft = track.scrollLeft;
    // 仅连续滚轮输入累加旧滚轮目标；若正在切页自动居中，滚轮立即接管并以当前实际滚位为基准
    const inActiveWheelSpring =
      mode === 'spring' &&
      springKind === 'wheel' &&
      rafId !== null &&
      Math.abs(liveLeft - lastWrittenActual) <= 1.5;
    const base = inActiveWheelSpring ? target : liveLeft;
    const nextTarget = clampScrollLeft(base + deltaPx, maxScroll);

    if (prefersReducedMotion() || typeof window === 'undefined') {
      stop();
      pos = nextTarget;
      target = nextTarget;
      lastWrittenActual = applyLeft(track, nextTarget);
      return;
    }

    if (inActiveWheelSpring) {
      springOmega = WHEEL_SPRING_OMEGA;
      vel = clampRetargetVelocity(pos, vel, nextTarget, springOmega);
      target = nextTarget;
      return;
    }

    stop();
    mode = 'spring';
    springKind = 'wheel';
    springOmega = WHEEL_SPRING_OMEGA;
    pos = liveLeft;
    vel = 0;
    target = nextTarget;
    lastWrittenActual = liveLeft;
    runSpringLoop();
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
    lastWrittenActual = track.scrollLeft;
    let lastAt = 0;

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
      const dt = lastAt === 0 ? 16 : Math.min(MAX_STEP_MS, Math.max(4, now - lastAt));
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
