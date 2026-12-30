// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TeamDashboard } from './TeamDashboard';
import { useReportAgentStore } from '@/stores/reportAgentStore';
import { useAuthStore } from '@/stores/authStore';
import type { ReportTeam } from '@/services/contracts/reportAgent';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const { readTeam, readIssues } = vi.hoisted(() => ({ readTeam: vi.fn(), readIssues: vi.fn() }));
vi.mock('@/services', () => ({ getTeamReportsView: readTeam, getTeamIssuesView: readIssues }));
vi.mock('@/hooks/useBreakpoint', async (original) => ({
  ...await original<typeof import('@/hooks/useBreakpoint')>(), useIsMobile: vi.fn(() => false),
}));
vi.mock('@/components/mobile/MobileBottomSheet', () => ({
  MobileBottomSheet: ({ open, children }: { open: boolean; children: ReactNode }) => open ? <div>{children}</div> : null,
  MobileSheetRow: () => null,
}));
vi.mock('./RichTextMarkdownContent', () => ({ RichTextMarkdownContent: ({ content }: { content: string }) => <p>{content}</p> }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn() } }));
vi.mock('./WeekNavRail', () => ({ WeekNavRail: ({ teamName }: { teamName?: string }) => <div>导航团队:{teamName}</div> }));
vi.mock('./ShareTeamWeekDialog', () => ({ ShareTeamWeekDialog: () => null }));
vi.mock('./MemberReportInlineView', () => ({ MemberReportInlineView: () => null }));
const managed: ReportTeam = { id: 'managed-a', name: '管理甲团队', leaderUserId: 'owner', myRole: 'leader', relationType: 'managed', createdAt: '', updatedAt: '' };
const joined: ReportTeam = { id: 'joined-b', name: '加入乙团队', leaderUserId: 'other-owner', myRole: 'member', relationType: 'joined', createdAt: '', updatedAt: '' };
let host: HTMLDivElement;
let root: Root;
function View() { const l = useLocation(); return <><output>{l.search}</output><TeamDashboard /></>; }
beforeEach(() => {
  vi.mocked(useIsMobile).mockReturnValue(false);
  vi.clearAllMocks(); vi.stubGlobal('IntersectionObserver', class { observe() {} unobserve() {} disconnect() {} });
  readTeam.mockResolvedValue({ success: true, data: { members: [], stats: { totalMembers: 0, overdueCount: 0, pendingCount: 0, submittedCount: 0 }, canManageMembers: false, canGenerateSummary: false } });
  useReportAgentStore.setState({ teams: [managed, joined], teamsLoaded: true, loadTeams: async () => {} });
  useAuthStore.setState({ user: { userId: 'owner', username: 'owner', displayName: '本人', role: 'PM' } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); });
async function mount(query: string) { await act(async () => root.render(<MemoryRouter initialEntries={['/report-agent?' + query]}><View /></MemoryRouter>)); }
it.each(['', '&scope=managed', '&scope=joined'])('按目标团队真实关系进入加入视图，不替换成无关管理团队%s', async (scope) => {
  await mount('teamId=joined-b&weekYear=2026&weekNumber=46' + scope);
  expect(host.querySelector('output')?.textContent).toContain('teamId=joined-b');
  expect(host.textContent).toContain('加入乙团队');
  expect(readTeam.mock.calls.every(([q]) => q.teamId === 'joined-b')).toBe(true);
});
it('团队关系尚未加载时保留目标，加载后再校验，不提前清空入口', async () => {
  useReportAgentStore.setState({ teams: [], teamsLoaded: false });
  await mount('teamId=joined-b');
  expect(host.querySelector('output')?.textContent).toContain('teamId=joined-b');
  expect(readTeam).not.toHaveBeenCalled();
  await act(async () => useReportAgentStore.setState({ teams: [joined], teamsLoaded: true }));
  expect(host.querySelector('output')?.textContent).toContain('teamId=joined-b');
  expect(host.textContent).toContain('加入乙团队');
});
it('目标已不可访问时明确失败，不静默跳到另一个团队', async () => {
  await mount('teamId=unavailable-team');
  expect(host.querySelector('output')?.textContent).toContain('teamId=unavailable-team');
  expect(host.textContent).toContain('该团队不可用');
  expect(readTeam).not.toHaveBeenCalled();
});

it('手机从管理团队切到加入团队时保留问题页，清除旧筛选，失败后能重试', async () => {
  vi.mocked(useIsMobile).mockReturnValue(true);
  readTeam.mockImplementation(async ({ teamId, weekYear, weekNumber }) => ({
    success: true, data: { team: { id: teamId }, weekYear, weekNumber, members: [], items: [],
      stats: { totalMembers: 0, overdueCount: 0, pendingCount: 0, submittedCount: 0 } },
  }));
  readIssues.mockImplementation(async ({ teamId }) => ({
    success: true, data: {
      categories: [{ key: 'build', label: '研发' }], statuses: [], totalCount: 1,
      items: [{ userId: 'member', reportId: 'report', sectionIndex: 0, itemIndex: 0,
        sectionTitle: '本周问题', categoryKey: 'build', content: teamId === managed.id ? '甲的问题' : '乙的问题' }],
    },
  }));
  const tap = async (name: string) => {
    const target = [...host.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') || b.textContent) === name);
    expect(target, name).toBeDefined();
    await act(async () => target!.click());
  };
  await mount('teamId=managed-a&weekYear=2026&weekNumber=46');
  await tap('问题');
  await tap('选择问题分类');
  await tap('研发');
  expect(readIssues).toHaveBeenLastCalledWith(expect.objectContaining({ teamId: managed.id, categoryKey: 'build' }));
  expect(host.textContent).toContain('甲的问题');
  readIssues.mockRejectedValueOnce(new Error('GET failed'));
  await tap('选择团队');
  await tap('加入乙团队');
  expect(readIssues).toHaveBeenCalledTimes(3);
  expect(readIssues).toHaveBeenLastCalledWith({
    teamId: joined.id, weekYear: 2026, weekNumber: 46, categoryKey: undefined, statusKey: undefined,
  });
  expect(host.textContent).not.toContain('甲的问题');
  expect(host.textContent).not.toContain('暂无');
  await tap('重新加载问题');
  expect(host.textContent).toContain('乙的问题');
});
