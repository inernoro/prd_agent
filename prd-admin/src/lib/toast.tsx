import { create } from 'zustand';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

export type ToastAction = {
  /** 按钮文案，例如 "撤销" */
  label: string;
  /** 点击回调；点击后 toast 会自动关闭 */
  onClick: () => void;
};

export type Toast = {
  id: string;
  type: ToastType;
  title: string;
  message?: string;
  /** 毫秒；Infinity 表示一直留着，由用户关掉 */
  duration: number;
  /** 正在退场：先播 300ms 动画再从列表移除 */
  leaving?: boolean;
  action?: ToastAction;
  loading?: boolean;
};

type ToastState = {
  toasts: Toast[];
  addToast: (toast: Omit<Toast, 'id'>) => string;
  removeToast: (id: string) => void;
  /** 就地改写一条已存在的 toast（长任务推进度用，避免弹一串新条）。 */
  patchToast: (id: string, patch: Partial<Omit<Toast, 'id'>>) => void;
};

/** 失败原因要留给人看完、照着改，所以不自动消失；最多同时留几条，免得连环失败铺满屏幕。 */
const MAX_STICKY = 3;
const EXIT_MS = 300;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const stopTimer = (id: string) => { clearTimeout(timers.get(id)); timers.delete(id); };
const startTimer = (id: string, duration: number) => {
  stopTimer(id);
  if (Number.isFinite(duration)) timers.set(id, setTimeout(() => toast.close(id), Math.max(0, duration - EXIT_MS)));
};

export const useToastStore = create<ToastState>((set, get) => ({
  toasts: [],
  addToast: (toast) => {
    // 相同的失败反馈在可见期间只显示一次；保留带操作或进度提示的独立生命周期。
    const existing = (toast.type === 'error' || toast.type === 'warning') && !toast.action && !toast.loading
      ? get().toasts.find((item) => item.type === toast.type && item.title === toast.title &&
          item.message === toast.message && !item.action && !item.loading && !item.leaving)
      : undefined;
    if (existing) return existing.id;
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const newToast = { ...toast, id };
    
    const sticky = get().toasts.filter((item) => !Number.isFinite(item.duration));
    const dropped = Number.isFinite(toast.duration) ? undefined : sticky[sticky.length - MAX_STICKY];
    set((state) => ({
      toasts: [...state.toasts.filter((item) => item.id !== dropped?.id), newToast],
    }));
    startTimer(id, toast.duration);
    return id;
  },
  removeToast: (id) => {
    stopTimer(id);
    set((state) => ({
      toasts: state.toasts.filter((t) => t.id !== id),
    }));
  },
  patchToast: (id, patch) => {
    set((state) => ({
      toasts: state.toasts.map((t) => (t.id === id ? { ...t, ...patch } : t)),
    }));
  },
}));

/** 进度提示由任务自己收，正在退场的不能被鼠标拦住，一直留着的没有倒计时 */
const countsDown = (id: string) => {
  const item = useToastStore.getState().toasts.find((entry) => entry.id === id);
  return !!item && !item.leaving && !item.loading && Number.isFinite(item.duration);
};

// Toast API
export const toast = {
  success: (title: string, message?: string, duration = 3000) => {
    useToastStore.getState().addToast({
      type: 'success',
      title,
      message,
      duration,
    });
  },

  /** 带原因的失败一直留着，等用户关掉；只有一句标题的（例如「请输入用户名」）8 秒后消失。 */
  error: (title: string, message?: string) => {
    return useToastStore.getState().addToast({
      type: 'error',
      title,
      message,
      duration: message ? Infinity : 8000,
    });
  },

  info: (title: string, message?: string, duration = 3000) => {
    useToastStore.getState().addToast({
      type: 'info',
      title,
      message,
      duration,
    });
  },

  warning: (title: string, message?: string, duration = 8000) => {
    useToastStore.getState().addToast({
      type: 'warning',
      title,
      message,
      duration,
    });
  },

  /**
   * 带操作按钮的 toast（撤销/重试等）。
   * 默认 duration 5000ms；点击 action.onClick 后会自动关闭 toast。
   */
  action: (
    title: string,
    options: { action: ToastAction; message?: string; duration?: number; type?: ToastType }
  ) => {
    useToastStore.getState().addToast({
      type: options.type ?? 'info',
      title,
      message: options.message,
      duration: options.duration ?? 5000,
      action: options.action,
    });
  },

  /** 显示持续加载提示，返回 toastId 用于后续 dismiss */
  loading: (title: string, message?: string): string => {
    const id = `toast-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
    const store = useToastStore.getState();
    store.addToast({ type: 'info' as ToastType, title, message, duration: 60_000, loading: true });
    // addToast 内部生成 id，这里用最新添加的 toast id
    const toasts = useToastStore.getState().toasts;
    return toasts[toasts.length - 1]?.id ?? id;
  },

  /**
   * 就地更新加载提示的文案。
   * 长任务（分层、批量生成）要让用户看见进度在动——静止的「加载中」超过 2 秒就是体验缺陷，
   * 而每推一步弹一条新 toast 又会刷屏，所以改写同一条。
   */
  update: (id: string, patch: { title?: string; message?: string }) => {
    useToastStore.getState().patchToast(id, patch);
  },

  /** 播完退场动画再移除 */
  close: (id: string) => {
    useToastStore.getState().patchToast(id, { leaving: true });
    timers.set(id, setTimeout(() => useToastStore.getState().removeToast(id), EXIT_MS));
  },

  /** 鼠标停在上面时不计时，移开后再留 2 秒 */
  hold: (id: string) => {
    if (countsDown(id)) stopTimer(id);
  },
  release: (id: string) => {
    if (countsDown(id)) startTimer(id, 2000 + EXIT_MS);
  },

  /** 移除指定 toast */
  dismiss: (id: string) => {
    useToastStore.getState().removeToast(id);
  },
};
