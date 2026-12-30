// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MobileCreateSlot } from '@/components/mobile/createSlot';
import { useReportAgentStore } from '@/stores/reportAgentStore';
import { MonthlyReportListView } from './MonthlyReportListView';
import { currentYearMonth } from './monthlyMeta';

const { list, create } = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn() }));
vi.mock('@/services', () => ({ listMonthlyReports: list, createMonthlyReport: create }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('@/hooks/useBreakpoint', () => ({ useIsMobile: () => true }));
vi.mock('./MonthlyTeamView', () => ({ MonthlyTeamView: () => null }));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
const host = document.createElement('div');
const dock = document.createElement('div');
const team = { id: 'one', name: '项目组', myRole: 'member', leaderUserId: 'lead', createdAt: '', updatedAt: '' };

function Screen() {
  const location = useLocation();
  return <MobileCreateSlot.Provider value={dock}>
    <MonthlyReportListView />
    <output>{location.pathname}</output>
  </MobileCreateSlot.Provider>;
}

beforeEach(() => {
  useReportAgentStore.setState({ teams: [team] });
  document.body.append(host, dock);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  dock.remove();
  vi.clearAllMocks();
});

async function show() {
  await act(async () => root.render(<MemoryRouter><Screen /></MemoryRouter>));
}

it('已有本月草稿直接续写，历史记录不重复，不重复创建', async () => {
  const draft = { ...currentYearMonth(), id: 'draft', teamId: team.id, teamName: team.name,
    status: 'draft', weeklyLinks: [], partners: [], updatedAt: new Date().toISOString() };
  list.mockResolvedValue({ success: true, data: { items: [draft, { ...draft, id: 'old', year: draft.year - 1 }] } });
  await show();
  const rows = host.querySelectorAll<HTMLElement>('[data-testid=monthly-report-card]');
  expect(rows).toHaveLength(2);
  expect(dock.querySelector('button')).toBeNull();
  await act(async () => rows[0].click());
  expect(host.querySelector('output')?.textContent).toBe('/report-agent/monthly/draft/edit');
  expect(create).not.toHaveBeenCalled();
});

it('读取失败时只提供重试，重试成功后按当前团队和月份创建', async () => {
  list.mockResolvedValueOnce({ success: false }).mockResolvedValue({ success: true, data: { items: [] } });
  create.mockResolvedValue({ success: true, data: { report: { id: 'fresh' } } });
  await show();
  const button = (label: string) => [...host.querySelectorAll('button')].find(el => el.textContent?.includes(label));
  expect(button(`写 ${currentYearMonth().month} 月月报`)).toBeUndefined();
  await act(async () => button('重试')!.click());
  expect(dock.querySelectorAll('button')).toHaveLength(1);
  await act(async () => button(`写 ${currentYearMonth().month} 月月报`)!.click());
  expect(create).toHaveBeenCalledTimes(1);
  expect(create).toHaveBeenCalledWith({ teamId: team.id, ...currentYearMonth() });
  expect(host.querySelector('output')?.textContent).toBe('/report-agent/monthly/fresh/edit');
});
