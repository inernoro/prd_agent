// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UsersOverviewTab } from './UsersOverviewTab';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { getUserInsightsOverview } = vi.hoisted(() => ({ getUserInsightsOverview: vi.fn() }));
vi.mock('@/services', () => ({ getUserInsightsOverview }));

const days = Array.from({ length: 28 }, (_, i) => `2026-11-${String(9 + i).padStart(2, '0')}`.replace('2026-11-31', '2026-12-01'));
const zeros = Array(28).fill(0);
const person = (id: string, name: string) => ({ userId: id, username: id, displayName: name, userType: 'Human', createdAt: '2026-11-20T00:00:00Z', lastActiveAt: null });

function overview() {
  return {
    generatedAt: '2026-12-06T07:00:00Z',
    dates: days,
    members: { humans: 38, bots: 3, new30: 2, active7: 18, idle30: 9, never: 2, noPermission: 4, noSso: 0, disabled: 1, locked: 1 },
    active: { daily: [...zeros.slice(0, 26), 11, 7], today: 7, yesterday: 11, last7: 20, prev7: 26 },
    llm: { dailyCalls: zeros, dailyFailed: zeros, dailyCostUsd: zeros, last7Calls: 1480, prev7Calls: 1777, last7CostUsd: 81.3, prev7CostUsd: 92.6, unpricedCalls: 12 },
    features: [{ module: 'defect-agent', label: '缺陷管理', users: 25, actions: 111, daily: zeros, topUsers: [{ userId: 'u1', count: 30 }] }],
    topLlmUsers: [{ userId: 'u1', count: 710 }],
    newcomers: ['u2'],
    idleUsers: ['u2'],
    adminOps: [],
    people: { u1: person('u1', '冯悦'), u2: person('u2', '罗涛') },
  };
}

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.clearAllMocks();
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });

describe('用户管理概况', () => {
  it('数字来自接口，和上一段比较，计数点进对应名单', async () => {
    getUserInsightsOverview.mockResolvedValue({ success: true, data: overview() });
    const onOpenScope = vi.fn();
    const onOpenFeed = vi.fn();
    await act(async () => { root.render(<UsersOverviewTab onOpenScope={onOpenScope} onOpenUser={vi.fn()} onOpenFeed={onOpenFeed} />); });

    const text = host.textContent ?? '';
    expect(text).toContain('近 7 天在用');
    expect(text).toContain('-23%'); // 20 对 26
    expect(text).toContain('1,480');
    expect(text).toContain('$81.30');
    expect(text).toContain('12 次缺单价未计入');
    expect(text).toContain('缺陷管理');
    expect(text).toContain('冯悦 做得最多（30 次）');

    const locked = [...host.querySelectorAll('button')].find((b) => b.textContent?.includes('登录锁定'))!;
    await act(async () => locked.click());
    expect(onOpenScope).toHaveBeenCalledWith('locked');

    // 取最里层那一个（卡片的标题行），点击会冒泡到卡片本身；外层网格的文字也以它开头
    const card = [...host.querySelectorAll('div')].filter((d) => d.textContent?.startsWith('缺陷管理')).pop()!;
    await act(async () => card.click());
    expect(onOpenFeed).toHaveBeenCalledWith('defect-agent');
  });

  it('读取失败时说清楚并能重试，不显示空的数字', async () => {
    getUserInsightsOverview.mockResolvedValueOnce({ success: false, error: { message: '统计服务暂时不可用' } });
    await act(async () => { root.render(<UsersOverviewTab onOpenScope={vi.fn()} onOpenUser={vi.fn()} onOpenFeed={vi.fn()} />); });
    expect(host.querySelector('[role=alert]')?.textContent).toContain('统计服务暂时不可用');
    expect(host.textContent).not.toContain('近 7 天在用');

    getUserInsightsOverview.mockResolvedValueOnce({ success: true, data: overview() });
    const retry = [...host.querySelectorAll('button')].find((b) => b.textContent === '重试')!;
    await act(async () => retry.click());
    expect(host.textContent).toContain('近 7 天在用');
  });
});
