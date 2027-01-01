import { useSyncExternalStore } from 'react';
import { useAuthStore } from '@/stores/authStore';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { SidebarResizeHandle, type SidebarSize } from '@/components/ui/SidebarResizeHandle';
import './contextAsk.css';

// 仅存设备上的宽度偏好。网页、分享页和文档共用，布局变窄只限制当前显示，不覆盖上次选择。
// 分享访客沿用旧入口的会话键，不将匿名偏好带给这台设备上的其他用户。
const guestKey = 'web-page-ask-width';
const storage = (key: string) => key.startsWith(guestKey) ? sessionStorage : localStorage;
const widths = new Map<string, number | undefined>();
const updates = new Set<() => void>();
function notify() { updates.forEach(update => update()); }
function changed(event: StorageEvent) {
  if (event.key == null) widths.clear();
  else if (!widths.delete(event.key)) return;
  notify();
}
function subscribe(update: () => void) {
  if (!updates.size) window.addEventListener('storage', changed);
  updates.add(update);
  return () => {
    updates.delete(update);
    if (!updates.size) window.removeEventListener('storage', changed);
  };
}
function current(key: string) {
  if (!widths.has(key)) {
    try {
      const saved = Number(storage(key).getItem(key));
      widths.set(key, saved >= (/:(?:history|details)$/.test(key) ? 200 : 320) && saved <= 960 ? saved : undefined);
    } catch { widths.set(key, undefined); }
  }
  return widths.get(key);
}

export function usePreferredReaderWidth(purpose?: 'history' | 'details') {
  const owner = useAuthStore(s => s.user?.userId ? 'map:reader-width:' + s.user.userId : guestKey);
  const key = purpose ? `${owner}:${purpose}` : owner;
  const width = useSyncExternalStore(subscribe, () => current(key), () => undefined);
  const set = (value?: number) => {
    if (current(key) === value) return;
    widths.set(key, value);
    try {
      if (value == null) storage(key).removeItem(key);
      else storage(key).setItem(key, String(value));
    } catch { /* 禁止本地存储时，同一页面内仍能调整和复用。 */ }
    notify();
  };
  return [width, set] as const;
}

export function readerWidthBounds(space: number, reserve?: number) {
  const minWidth = 320;
  const maxWidth = Math.max(minWidth, Math.floor(Math.min(960, space - (reserve ?? Math.min(480, space * .45)))));
  return { minWidth, maxWidth };
}

export function useReaderSidebar(space?: number, reserve?: number, fallback?: number): SidebarSize {
  const { width: viewport } = useBreakpoint();
  const [preferred, set] = usePreferredReaderWidth();
  const { minWidth, maxWidth } = readerWidthBounds(space || viewport, reserve);
  const defaultWidth = fallback ?? Math.max(380, Math.min(440, Math.round(viewport * .3)));
  const clamp = (n: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(n)));
  return { width: clamp(preferred ?? defaultWidth), minWidth, maxWidth, setWidth: n => set(clamp(n)), reset: () => set() };
}

/** 左侧会话列表与右侧问答正文使用独立的偏好，缩窄列表不会挤小回答。 */
export function useHistorySidebar(purpose: 'history' | 'details' = 'history', available = Infinity): SidebarSize {
  const [preferred, set] = usePreferredReaderWidth(purpose);
  const minWidth = purpose === 'history' ? 200 : 260;
  const maxWidth = Math.max(minWidth, Math.min(purpose === 'history' ? 420 : 620, Math.floor(available)));
  const clamp = (n: number) => Math.min(maxWidth, Math.max(minWidth, Math.round(n)));
  return { width: clamp(preferred ?? (purpose === 'history' ? 232 : 320)), minWidth, maxWidth, setWidth: n => set(clamp(n)), reset: () => set() };
}

export function ReaderResizeHandle(size: SidebarSize) {
  return <SidebarResizeHandle {...size} className="reader-resize-handle" label="调整提问侧栏宽度" />;
}
