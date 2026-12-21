// @vitest-environment jsdom
import { act, StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { beginEntryArrival, finishEntryArrival, useEntryArrival } from '@/components/effects/entryArrival';
import { AskViewport } from '@/components/context-ask/AskViewport';
import { NotificationToast } from './NotificationToast';
import { useNotificationToast } from './useNotificationToast';
import { needsAttention, notificationToastKey } from '@/lib/notificationPresentation';
import type { AdminNotificationItem } from '@/services/contracts/notifications';

const error: AdminNotificationItem = { id: 'urgent', title: '线路失败', level: 'error', status: 'open', pushEpisode: 0, toastVersion: '0:error:active', createdAt: '2026-11-13T00:00:00Z', updatedAt: '2026-11-13T00:00:00Z' };
const allow = async () => true;
const info = { ...error, id: 'new-info', title: '周报可读', level: 'info', createdAt: '2026-11-13T01:00:00Z' };

it('同批严重事件先展示，超时不吞未展示项；旧批不接力弹出，复发升级唤醒且遵守免打扰', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const host = document.createElement('div'); document.body.append(host); const root = createRoot(host);
  const consumed: string[] = [];
  function Probe({ items, snoozed = false }: { items: AdminNotificationItem[]; snoozed?: boolean }) {
    const [dismissed, setDismissed] = useState(new Set<string>());
    const [collapsed, setCollapsed] = useState(false);
    const current = useNotificationToast({ viewer: 'a', claim: allow, notifications: items, dismissed, collapsed, snoozed, paused: false,
      onCollapsedChange: setCollapsed, onDismiss: key => { consumed.push(key); setDismissed(previous => new Set(previous).add(key)); } });
    return <div>{collapsed || snoozed ? '铃铛' : current?.title}</div>;
  }
  try {
    await act(async () => root.render(<Probe items={[info, error]} />));
    expect(host.textContent).toBe(error.title);
    await act(async () => vi.advanceTimersByTime(12000));
    expect(host.textContent).toBe('铃铛');
    expect(consumed).toEqual([notificationToastKey(error)]);
    await act(async () => { root.render(<Probe items={[{ ...info }, { ...error, occurrenceCount: 182 }]} />); vi.advanceTimersByTime(60000); });
    expect(host.textContent).toBe('铃铛');
    expect(consumed).not.toContain(notificationToastKey(info));
    const recurrence = { ...error, pushEpisode: 1, toastVersion: '1:error:active' };
    await act(async () => root.render(<Probe items={[info, recurrence]} />));
    expect(host.textContent).toBe(error.title);
    await act(async () => vi.advanceTimersByTime(12000));
    const upgrade = { ...info, level: 'error' };
    await act(async () => root.render(<Probe items={[upgrade, recurrence]} snoozed />));
    expect(host.textContent).toBe('铃铛');
    await act(async () => { vi.advanceTimersByTime(60000); root.render(<Probe items={[upgrade, recurrence]} />); });
    expect(host.textContent).toBe(info.title);
    expect(consumed).not.toContain(notificationToastKey(upgrade));
  } finally { act(() => root.unmount()); host.remove(); vi.useRealTimers(); }
});

it('入场期间不消费未显示的通知，结束后保留同一条并重新计时', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const host = document.createElement('div'); const root = createRoot(host);
  const dismiss = vi.fn(); const collapse = vi.fn(); const dismissed = new Set<string>();
  function Probe() {
    const paused = useEntryArrival();
    const current = useNotificationToast({ viewer: 'a', claim: allow, notifications: [error], dismissed, collapsed: false, snoozed: false, paused,
      onCollapsedChange: collapse, onDismiss: dismiss });
    return <div>{paused ? '入场中' : current?.title}</div>;
  }
  try {
    beginEntryArrival(); await act(async () => root.render(<Probe />));
    await act(async () => vi.advanceTimersByTime(8000));
    expect(dismiss).not.toHaveBeenCalled(); expect(host.textContent).toBe('入场中');
    await act(async () => finishEntryArrival());
    expect(host.textContent).toBe(error.title);
    await act(async () => vi.advanceTimersByTime(11999)); expect(dismiss).not.toHaveBeenCalled();
    await act(async () => vi.advanceTimersByTime(1)); expect(dismiss).toHaveBeenCalledWith(notificationToastKey(error));
  } finally { await act(async () => root.unmount()); finishEntryArrival(); vi.useRealTimers(); }
});

it('不用动手的通知不弹：周报可读、共享警告只在铃铛上计数', () => {
  expect(needsAttention(info)).toBe(false);
  expect(needsAttention({ ...info, level: 'success', targetUserId: 'me' })).toBe(false);
  expect(needsAttention({ ...info, level: 'warning' })).toBe(false);
  expect(needsAttention({ ...info, level: 'warning', targetUserId: 'me' })).toBe(true);
  expect(needsAttention(error)).toBe(true);
});

it('额度提醒只在前台申请一次，换账号、无权限、其他窗口已取得展示权时不弹', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const claim = vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false);
  const dismissed = new Set<string>();
  const quota = { ...error, source: 'llm-gateway-quota' };
  function Probe({ viewer = 'a', version = quota.toastVersion, paused = false }: {
    viewer?: string; version?: string | null; paused?: boolean;
  }) {
    const current = useNotificationToast({ viewer, claim, notifications: [{ ...quota, toastVersion: version }],
      dismissed, paused, collapsed: false, snoozed: false, onDismiss: vi.fn(), onCollapsedChange: vi.fn() });
    return <div>{current?.title}</div>;
  }
  try {
    await act(async () => root.render(<Probe version={null} />));
    await act(async () => root.render(<Probe paused />));
    const visibility = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); root.render(<Probe />); });
    expect(claim).not.toHaveBeenCalled();
    expect(host.textContent).toBe('');
    visibility.mockRestore();
    await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
    await act(async () => root.render(<Probe />));
    await act(async () => root.render(<Probe />));
    expect(host.textContent).toBe(error.title);
    expect(claim).toHaveBeenCalledTimes(1);
    await act(async () => root.render(<Probe viewer="b" />));
    expect(host.textContent).toBe('');
    expect(claim).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Probe key="reopen" />));
    expect(host.textContent).toBe('');
  } finally { vi.restoreAllMocks(); act(() => root.unmount()); }
});

it('鼠标停在提醒上时刷新移除已展示项，后续新事件仍可提示', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const host = document.createElement('div');
  const root = createRoot(host);
  const dismissed = new Set<string>();
  const claim = vi.fn(allow);
  function Probe({ items }: { items: AdminNotificationItem[] }) {
    const [hovering, setHovering] = useState(false);
    const current = useNotificationToast({ viewer: 'a', claim, notifications: items,
      dismissed, paused: hovering, collapsed: false, snoozed: false,
      onDismiss: vi.fn(), onCollapsedChange: vi.fn() });
    return current && <NotificationToast item={current} others={0} busy={false}
      onOpen={vi.fn()} onShowAll={vi.fn()} onDismiss={vi.fn()} onHover={setHovering} />;
  }
  try {
    await act(async () => root.render(<Probe items={[error]} />));
    const toast = document.querySelector('[role="alert"]');
    expect(toast?.textContent).toContain(error.title);
    await act(async () => { toast?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); });
    // 列表刷新时当前窗口仍在阅读，只有它能继续显示这条提醒。
    const claimed = { ...error, toastVersion: null, toastClaimedVersion: error.toastVersion };
    await act(async () => root.render(<Probe items={[claimed]} />));
    expect(document.querySelector('[role="alert"]')).toBe(toast);
    expect(claim).toHaveBeenCalledTimes(1);
    // 撤权后不能保留，也不能让悬停状态阻塞下一条。
    const seen = { ...error, toastVersion: null, toastClaimedVersion: null };
    await act(async () => root.render(<Probe items={[seen]} />));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    const next = { ...error, id: 'second-alert', title: '新的待处理事件' };
    await act(async () => root.render(<Probe items={[seen, next]} />));
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(next.title);
    expect(claim).toHaveBeenCalledTimes(2);
    await act(async () => root.render(<Probe key="new-window" items={[claimed]} />));
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(claim).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); }
});

it('网页与文档的输入区可见时暂缓右下角提醒，不占用新通知或丢弃正在显示的提醒', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement('div'));
  const root = createRoot(host);
  const claim = vi.fn(allow), dismiss = vi.fn();
  const dismissed = new Set<string>();
  const items = [error];
  function Notice() {
    const current = useNotificationToast({ viewer: 'a', notifications: items, dismissed, claim,
      paused: false, snoozed: false, collapsed: false, onDismiss: dismiss, onCollapsedChange: () => {} });
    return <div>{current?.title}</div>;
  }
  const show = (visible: boolean, second = false) => act(async () => {
    root.render(<StrictMode>
      <Notice />
      <AskViewport visible={visible}><textarea /></AskViewport>
      {second && <AskViewport><textarea /></AskViewport>}
    </StrictMode>);
  });
  try {
    await show(true);
    expect(claim).not.toHaveBeenCalled();
    await show(false);
    expect(host.textContent).toBe(error.title);
    await show(true, true);
    expect(host.textContent).toBe('');
    await show(false, true);
    await act(async () => { vi.advanceTimersByTime(15000); });
    expect(host.textContent).toBe('');
    expect(dismiss).not.toHaveBeenCalled();
    await show(false);
    expect(host.textContent).toBe(error.title);
    expect(claim).toHaveBeenCalledTimes(1);
    await act(async () => { vi.advanceTimersByTime(12000); });
    expect(dismiss).toHaveBeenCalledWith(notificationToastKey(error));
  } finally {
    act(() => root.unmount());
    host.remove();
    vi.useRealTimers();
  }
});
