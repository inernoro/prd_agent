import { prefersReducedMotion } from '@/lib/themeApplier';
import { resolveThemeMode, type MobileThemeMode } from '@/stores/mobileThemeStore';

type ViewTransitionLike = {
  ready: Promise<void>;
  finished: Promise<void>;
  skipTransition?: () => void;
};

type ViewTransitionDocument = Document & {
  startViewTransition?: (update: () => void) => ViewTransitionLike;
};

export type ThemeTransitionOrigin = {
  clientX?: number;
  clientY?: number;
  currentTarget?: EventTarget | null;
  /** 日食开关的换色起点。入夜跟随月面接触，天亮跟随星轨收拢。 */
  revealDelay?: number;
  signal?: AbortSignal;
};

type ThemeModeTransitionOptions = {
  mode: MobileThemeMode;
  pathname: string;
  origin?: ThemeTransitionOrigin;
  commit: (mode: MobileThemeMode) => void;
};

const SELF_MANAGED_THEME_PATHS = ['/daily-post'];
let activeTransition: { cancel: () => void; dawn: boolean } | null = null;
let pendingDawn: { mode: MobileThemeMode; pathname: string; cancel: () => void } | null = null;

export function isSelfManagedThemePath(pathname: string): boolean {
  return SELF_MANAGED_THEME_PATHS.some(
    (path) => pathname === path || pathname.startsWith(`${path}/`),
  );
}

/**
 * 把全局明暗偏好落到 DOM。返回 false 表示当前页面自己持有 data-theme，
 * 壳层和全局切换入口都不应越权覆盖。
 */
export function applyDocumentThemeMode(mode: MobileThemeMode, pathname: string): boolean {
  if (typeof document === 'undefined') return false;

  // 'system' 是偏好不是结论——这里统一收敛成 light / dark 再落 DOM。
  const light = resolveThemeMode(mode) === 'light';
  if (pendingDawn) {
    // 开关和偏好已经更新。壳层同步同一笔偏好时，保留夜色直到收轨。
    if (light && pendingDawn.mode === mode && pendingDawn.pathname === pathname) return true;
    pendingDawn.cancel();
  }
  if (isSelfManagedThemePath(pathname)) return false;
  if (light) document.documentElement.setAttribute('data-theme', 'light');
  else document.documentElement.removeAttribute('data-theme');
  return true;
}

export function getThemeTransitionRadius(
  x: number,
  y: number,
  viewportWidth: number,
  viewportHeight: number,
): number {
  const horizontal = Math.max(x, viewportWidth - x);
  const vertical = Math.max(y, viewportHeight - y);
  return Math.hypot(horizontal, vertical);
}

function resolveOrigin(origin?: ThemeTransitionOrigin): { x: number; y: number } {
  const target = origin?.currentTarget;
  if (target instanceof Element) {
    const rect = target.getBoundingClientRect();
    const isKeyboardActivation = origin?.clientX === 0 && origin?.clientY === 0;
    if (isKeyboardActivation || origin?.clientX == null || origin?.clientY == null) {
      return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
    }
  }

  return {
    x: origin?.clientX ?? window.innerWidth / 2,
    y: origin?.clientY ?? window.innerHeight / 2,
  };
}

/**
 * CDS 同款圆形水波主题切换：新主题从触发点向最远角扩散。
 * 不支持 View Transition API 或开启“减少动态效果”时，立即切换且不改变功能语义。
 */
export function transitionThemeMode({ mode, pathname, origin, commit }: ThemeModeTransitionOptions): void {
  if (typeof document === 'undefined' || typeof window === 'undefined') {
    commit(mode);
    return;
  }

  const light = resolveThemeMode(mode) === 'light';
  // 收轨前反向时仍是夜色，不让下一次快照先捕获白天。
  const backToNight = !light && (pendingDawn !== null || activeTransition?.dawn);
  pendingDawn?.cancel();
  activeTransition?.cancel();
  const apply = () => {
    applyDocumentThemeMode(mode, pathname);
    commit(mode);
  };
  const transitionDocument = document as ViewTransitionDocument;
  if (backToNight || !transitionDocument.startViewTransition || prefersReducedMotion()) {
    apply();
    return;
  }

  const signal = origin?.signal;
  if (light && origin?.revealDelay && signal && !signal.aborted && !isSelfManagedThemePath(pathname)) {
    // 空关键帧与星轨共用浏览器时间线。停留时不绘制、不占用页面快照，页面仍可点击。
    const sourcePath = window.location.pathname;
    const hold = document.documentElement.animate([], { duration: origin.revealDelay });
    const cancel = () => {
      pendingDawn = null;
      signal.removeEventListener('abort', showDay);
      hold.onfinish = null;
      hold.cancel();
    };
    // skipTransition 后浏览器仍会调用更新回调。保留这次请求直到真正换色，
    // 同页跳过时立即完成，新页面接管后迟到的回调不再写入。
    const showDay = () => {
      if (pendingDawn?.cancel !== cancel) return;
      cancel();
      if (window.location.pathname === sourcePath) applyDocumentThemeMode(mode, pathname);
    };
    pendingDawn = { mode, pathname, cancel };
    signal.addEventListener('abort', showDay, { once: true });
    hold.onfinish = () => revealTheme(origin, showDay, true);
    commit(mode);
    return;
  }
  revealTheme(origin, apply, false);
}

function revealTheme(origin: ThemeTransitionOrigin | undefined, apply: () => void, dawn: boolean) {
  const { x, y } = resolveOrigin(origin);
  const radius = getThemeTransitionRadius(x, y, window.innerWidth, window.innerHeight);
  const root = document.documentElement;
  root.classList.add('theme-transition-snapshotting');

  try {
    // skipTransition 仍可能执行尚未运行的更新回调。只有后一次选择能取代这一笔偏好。
    let superseded = false;
    const transition = (document as ViewTransitionDocument).startViewTransition!(() => {
      if (!superseded) apply();
    });
    let reveal: Animation | undefined;
    const skip = () => transition.skipTransition?.();
    const current = {
      dawn,
      cancel() {
        superseded = true;
        skip();
      },
    };
    activeTransition = current;
    origin?.signal?.addEventListener('abort', skip, { once: true });

    void transition.ready
      .then(() => {
        if (superseded || activeTransition !== current) return;
        root.classList.remove('theme-transition-snapshotting');
        // 以太阳为中心，让半影跟随星轨到达最远角。其他主题入口保留原有圆形水波。
        const penumbra = radius / 0.72;
        const wave = origin?.revealDelay && CSS.supports('mask-image', 'radial-gradient(black, transparent)')
          ? [0, penumbra].map((size) => ({
              maskImage: 'radial-gradient(closest-side, black 72%, transparent 100%)',
              maskRepeat: 'no-repeat',
              maskSize: `${2 * size}px ${2 * size}px`,
              maskPosition: `${x - size}px ${y - size}px`,
            }))
          : { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] };
        const delay = dawn ? 0 : origin?.revealDelay;
        reveal = root.animate(wave, {
          duration: dawn ? 2000 : 520,
          ...(delay ? { delay, fill: 'backwards' as const } : {}),
          easing: dawn
            ? 'cubic-bezier(.38, .06, .48, 1)'
            : delay ? 'cubic-bezier(.32, .18, .36, 1)' : 'cubic-bezier(.16, 1, .3, 1)',
          pseudoElement: '::view-transition-new(root)',
        });
      })
      .catch(() => {
        if (activeTransition === current) root.classList.remove('theme-transition-snapshotting');
      });

    void transition.finished.finally(() => {
      // 连续切换时 skipTransition 不会停止手动创建的扩散动画。
      origin?.signal?.removeEventListener('abort', skip);
      reveal?.cancel();
      if (activeTransition !== current) return;
      root.classList.remove('theme-transition-snapshotting');
      activeTransition = null;
    });
  } catch {
    root.classList.remove('theme-transition-snapshotting');
    apply();
  }
}
