import { MobileBottomSheet, MobileSheetRow } from '@/components/mobile/MobileBottomSheet';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MobileSubmissionProgress } from './MobileSubmissionProgress';
import { ReportChoice } from './MobileReportControls';
import { useShallow } from 'zustand/react/shallow';
import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { createPortal } from 'react-dom';
import {
  AlertCircle,
  ChevronDown,
  Ellipsis,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileText,
  LogOut,
  Share2,
  Sparkles,
  UserMinus,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { UserAvatar } from '@/components/ui/UserAvatar';
import { resolveAvatarUrl } from '@/lib/avatar';
import { GlassCard } from '@/components/design/GlassCard';
import { Button } from '@/components/design/Button';
import { toast } from '@/lib/toast';
import { useReportAgentStore } from '@/stores/reportAgentStore';
import { useAuthStore } from '@/stores/authStore';
import {
  batchAddReportTeamMembers,
  generateTeamSummary,
  getTeamReportsView,
  getTeamSummaryView,
  leaveReportTeam,
  removeReportTeamMember,
} from '@/services';
import { ReportTeamRole, WeeklyReportStatus } from '@/services/contracts/reportAgent';
import type { TeamDashboardMember, TeamReportsViewData, TeamSummaryViewData } from '@/services/contracts/reportAgent';
import { UserMultiSearchSelect } from '@/components/UserMultiSearchSelect';
import { ShareTeamWeekDialog } from './ShareTeamWeekDialog';
import { WeekNavRail } from './WeekNavRail';
import { MemberReportInlineView } from './MemberReportInlineView';
import { TeamIssuesPanel } from './TeamIssuesPanel';
import { useDataTheme } from '../hooks/useDataTheme';
import { formatWeekDateRange } from '../utils/weekRange';

function getISOWeek(date: Date): { weekYear: number; weekNumber: number } {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const dayNum = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - dayNum);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const weekNumber = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return { weekYear: d.getUTCFullYear(), weekNumber };
}

const summaryColors = ['rgba(59,130,246,.9)', 'rgba(34,197,94,.9)', 'rgba(168,85,247,.9)', 'rgba(249,115,22,.9)'];
const DRAWER_CLOSE_MS = 220;
const DRAWER_ENTER_EASING = 'cubic-bezier(0.22, 1, 0.36, 1)';

function buildStatusConfig(isLight: boolean): Record<string, { label: string; color: string; bg: string; icon: typeof CheckCircle2 }> {
  // 浅色模式:文字色升级到 600/700 色阶 alpha 1.0 (WCAG 4.5:1+),底色 alpha 0.10
  if (isLight) {
    return {
      [WeeklyReportStatus.NotStarted]: { label: '未开始', color: 'rgba(71,85,105,1)',  bg: 'rgba(71,85,105,.10)',  icon: Clock },
      [WeeklyReportStatus.Draft]:      { label: '草稿',   color: 'rgba(71,85,105,1)',  bg: 'rgba(71,85,105,.10)',  icon: Clock },
      [WeeklyReportStatus.Submitted]:  { label: '待审阅', color: 'rgba(29,78,216,1)',  bg: 'rgba(29,78,216,.10)',  icon: AlertCircle },
      [WeeklyReportStatus.Reviewed]:   { label: '已审阅', color: 'rgba(22,101,52,1)',  bg: 'rgba(22,101,52,.10)',  icon: CheckCircle2 },
      [WeeklyReportStatus.Returned]:   { label: '已打回', color: 'rgba(185,28,28,1)',  bg: 'rgba(185,28,28,.10)',  icon: AlertCircle },
      [WeeklyReportStatus.Overdue]:    { label: '逾期',   color: 'rgba(185,28,28,1)',  bg: 'rgba(185,28,28,.10)',  icon: AlertCircle },
      [WeeklyReportStatus.Viewed]:     { label: '已查看', color: 'rgba(3,105,161,1)',  bg: 'rgba(3,105,161,.10)',  icon: CheckCircle2 },
    };
  }
  return {
    [WeeklyReportStatus.NotStarted]: { label: '未开始', color: 'rgba(156,163,175,.82)', bg: 'rgba(156,163,175,.08)', icon: Clock },
    [WeeklyReportStatus.Draft]:      { label: '草稿',   color: 'rgba(156,163,175,.92)', bg: 'rgba(156,163,175,.08)', icon: Clock },
    [WeeklyReportStatus.Submitted]:  { label: '待审阅', color: 'var(--accent-fg-blue)',   bg: 'rgba(59,130,246,.08)',  icon: AlertCircle },
    [WeeklyReportStatus.Reviewed]:   { label: '已审阅', color: 'var(--accent-fg-success)',    bg: 'rgba(34,197,94,.08)',   icon: CheckCircle2 },
    [WeeklyReportStatus.Returned]:   { label: '已打回', color: 'var(--accent-fg-danger)',    bg: 'rgba(239,68,68,.08)',   icon: AlertCircle },
    [WeeklyReportStatus.Overdue]:    { label: '逾期',   color: 'var(--accent-fg-danger)',    bg: 'rgba(239,68,68,.08)',   icon: AlertCircle },
    [WeeklyReportStatus.Viewed]:     { label: '已查看', color: 'var(--accent-fg-blue)',   bg: 'rgba(14,165,233,.08)',  icon: CheckCircle2 },
  };
}

function getMemberRoleLabel(role?: string | null): string {
  if (role === ReportTeamRole.Leader) return '负责人';
  if (role === ReportTeamRole.Deputy) return '副负责人';
  return '成员';
}

function getMemberPriority(status?: string): number {
  if (status === WeeklyReportStatus.Submitted) return 0;
  if (status === WeeklyReportStatus.Returned || status === WeeklyReportStatus.Overdue) return 1;
  if (status === WeeklyReportStatus.Reviewed || status === WeeklyReportStatus.Viewed) return 2;
  if (status === WeeklyReportStatus.Draft) return 3;
  return 4;
}

type ViewMode = 'report_list' | 'ai_summary' | 'issues';

export function TeamDashboard() {
  const mobile = useIsMobile();
  const [panel, setPanel] = useState<'week' | 'actions' | null>(null);
  const { teams, teamsLoaded, loadTeams } = useReportAgentStore(useShallow((s) => ({ teams: s.teams, teamsLoaded: s.teamsLoaded, loadTeams: s.loadTeams })));
  const userId = useAuthStore((s) => s.user?.userId);
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const dataTheme = useDataTheme();
  const isLight = dataTheme === 'light';
  const statusConfig = useMemo(() => buildStatusConfig(isLight), [isLight]);

  const now = useMemo(() => getISOWeek(new Date()), []);
  const selectedTeamId = searchParams.get('teamId') ?? '';
  const weekYear = (() => {
    const v = Number.parseInt(searchParams.get('weekYear') ?? '', 10);
    return Number.isFinite(v) && v >= 2000 && v <= 2100 ? v : now.weekYear;
  })();
  const weekNumber = (() => {
    const v = Number.parseInt(searchParams.get('weekNumber') ?? '', 10);
    return Number.isFinite(v) && v >= 1 && v <= 53 ? v : now.weekNumber;
  })();
  const selectedMemberUserId = searchParams.get('memberUserId') || null;

  const updateParams = useCallback(
    (patch: Record<string, string | number | null | undefined>) => {
      setSearchParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(patch)) {
            if (v === null || v === undefined || v === '') next.delete(k);
            else next.set(k, String(v));
          }
          return next;
        },
        { replace: true }
      );
    },
    [setSearchParams]
  );

  const setTeamScope = useCallback(
    (scope: 'managed' | 'joined') => {
      updateParams({ scope: scope === 'managed' ? null : scope, teamId: null, memberUserId: null });
    },
    [updateParams]
  );

  const setSelectedTeamId = useCallback(
    (id: string) => {
      updateParams({ teamId: id || null, memberUserId: null });
    },
    [updateParams]
  );

  const setSelectedMemberUserId = useCallback(
    (userId: string | null) => {
      updateParams({ memberUserId: userId || null });
    },
    [updateParams]
  );

  const jumpToWeek = useCallback(
    (y: number, w: number) => {
      updateParams({ weekYear: y, weekNumber: w, memberUserId: null });
    },
    [updateParams]
  );

  const [viewMode, setViewMode] = useState<ViewMode>('report_list');

  const [memberDrawerVisible, setMemberDrawerVisible] = useState(false);
  const [memberDrawerOpen, setMemberDrawerOpen] = useState(false);
  const drawerCloseTimerRef = useRef<number | null>(null);

  const [reportsView, setReportsView] = useState<TeamReportsViewData | null>(null);
  const [reportsLoading, setReportsLoading] = useState(false);
  const [summaryView, setSummaryView] = useState<TeamSummaryViewData | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const [generatingSummary, setGeneratingSummary] = useState(false);

  // Per-week cache: 键 "teamId|year|week" → { members, fetchedAt }
  type WeekCacheEntry = { members: TeamDashboardMember[]; fetchedAt: number };
  const weekCacheRef = useRef<Map<string, WeekCacheEntry>>(new Map());
  const [cacheTick, setCacheTick] = useState(0); // 用于触发 currentWeekMembers 重新 memoize

  const [memberFormOpen, setMemberFormOpen] = useState(false);
  const [memberUserIds, setMemberUserIds] = useState<string[]>([]);
  const [memberRole, setMemberRole] = useState<string>(ReportTeamRole.Member);
  const [memberJobTitle, setMemberJobTitle] = useState('');
  const [memberSaving, setMemberSaving] = useState(false);
  const [pendingRemoveUserId, setPendingRemoveUserId] = useState<string | null>(null);
  const [removingUserId, setRemovingUserId] = useState<string | null>(null);
  const [shareDialogOpen, setShareDialogOpen] = useState(false);

  const closeMemberDrawer = useCallback((immediate = false) => {
    if (drawerCloseTimerRef.current) {
      window.clearTimeout(drawerCloseTimerRef.current);
      drawerCloseTimerRef.current = null;
    }
    setMemberDrawerOpen(false);
    if (immediate) {
      setMemberDrawerVisible(false);
      return;
    }
    drawerCloseTimerRef.current = window.setTimeout(() => {
      setMemberDrawerVisible(false);
      drawerCloseTimerRef.current = null;
    }, DRAWER_CLOSE_MS);
  }, []);

  const openMemberDrawer = useCallback(() => {
    if (drawerCloseTimerRef.current) {
      window.clearTimeout(drawerCloseTimerRef.current);
      drawerCloseTimerRef.current = null;
    }
    setMemberDrawerVisible(true);
    window.requestAnimationFrame(() => {
      setMemberDrawerOpen(true);
    });
  }, []);

  const managedTeams = useMemo(
    () =>
      teams.filter((team) => {
        const myRole = team.myRole ?? (team.leaderUserId === userId ? ReportTeamRole.Leader : undefined);
        return team.relationType === 'managed' || myRole === ReportTeamRole.Leader || myRole === ReportTeamRole.Deputy;
      }),
    [teams, userId]
  );

  const joinedTeams = useMemo(
    () =>
      teams.filter((team) => {
        const myRole = team.myRole ?? (team.leaderUserId === userId ? ReportTeamRole.Leader : undefined);
        return team.relationType === 'joined' || myRole === ReportTeamRole.Member;
      }),
    [teams, userId]
  );

  // 通知目标优先按当前用户的真实团队关系定位，不能被默认管理视图替换。
  const requestedManaged = managedTeams.some((team) => team.id === selectedTeamId);
  const requestedJoined = joinedTeams.some((team) => team.id === selectedTeamId);
  const teamScope: 'managed' | 'joined' = requestedManaged !== requestedJoined
    ? (requestedJoined ? 'joined' : 'managed')
    : (searchParams.get('scope') === 'joined' ? 'joined' : 'managed');
  const scopedTeams = teamScope === 'managed' ? managedTeams : joinedTeams;
  const selectedTeam = useMemo(() => teams.find((team) => team.id === selectedTeamId) ?? null, [teams, selectedTeamId]);
  const hasScopedTeams = scopedTeams.length > 0;
  const canLeaveSelectedTeam = !!selectedTeam?.canLeave;

  const canManageMembers = !!reportsView?.canManageMembers;
  const canAccessTeamAiSummary = teamScope === 'managed' && !!reportsView?.canGenerateSummary;

  const reportsRequest = useRef(0);
  const loadReportsView = useCallback(async () => {
    const request = ++reportsRequest.current;
    if (!teamsLoaded || !selectedTeam) {
      setReportsLoading(false);
      setReportsView(null);
      return;
    }
    setReportsLoading(true);
    const res = await getTeamReportsView({ teamId: selectedTeamId, weekYear, weekNumber });
    if (request !== reportsRequest.current) return;
    if (res.success && res.data) {
      setReportsView(res.data);
      const key = `${selectedTeamId}|${weekYear}|${weekNumber}`;
      weekCacheRef.current.set(key, { members: res.data.members, fetchedAt: Date.now() });
      setCacheTick((t) => t + 1);
    } else {
      setReportsView(null);
      if (res.error?.message) toast.error(res.error.message);
    }
    setReportsLoading(false);
  }, [teamsLoaded, selectedTeam, selectedTeamId, weekYear, weekNumber]);

  // 切换团队时清空 per-week 缓存
  useEffect(() => {
    weekCacheRef.current.clear();
    setCacheTick((t) => t + 1);
  }, [selectedTeamId]);

  // 监听 ReportDetailPage 审阅/退回事件,局部 mutate reportsView + 周缓存,避免回到列表后还要等下次拉接口
  const lastReportMutation = useReportAgentStore((s) => s.lastReportMutation);
  const clearReportMutation = useReportAgentStore((s) => s.clearReportMutation);
  useEffect(() => {
    if (!lastReportMutation) return;
    const m = lastReportMutation;
    let consumed = false;

    setReportsView((prev) => {
      if (!prev) return prev;
      const itemHit = prev.items.some((it) => it.reportId === m.reportId);
      const memberHit = prev.members.some((mb) => mb.reportId === m.reportId);
      if (!itemHit && !memberHit) return prev;
      consumed = true;
      return {
        ...prev,
        items: prev.items.map((it) =>
          it.reportId === m.reportId
            ? { ...it, status: m.status, submittedAt: m.submittedAt ?? it.submittedAt }
            : it
        ),
        members: prev.members.map((mb) =>
          mb.reportId === m.reportId
            ? { ...mb, reportStatus: m.status, submittedAt: m.submittedAt ?? mb.submittedAt }
            : mb
        ),
      };
    });

    // 同步 per-week 缓存,保证 currentWeekMembers memo 也拿到最新 status
    let cacheChanged = false;
    weekCacheRef.current.forEach((entry) => {
      const idx = entry.members.findIndex((mb) => mb.reportId === m.reportId);
      if (idx >= 0) {
        const next = [...entry.members];
        next[idx] = { ...next[idx], reportStatus: m.status, submittedAt: m.submittedAt ?? next[idx].submittedAt };
        entry.members = next;
        cacheChanged = true;
      }
    });
    if (cacheChanged) setCacheTick((t) => t + 1);

    if (consumed || cacheChanged) clearReportMutation();
  }, [lastReportMutation, clearReportMutation]);

  const currentWeekMembers = useMemo<TeamDashboardMember[]>(() => {
    if (!selectedTeamId) return [];
    const key = `${selectedTeamId}|${weekYear}|${weekNumber}`;
    const cached = weekCacheRef.current.get(key);
    if (cached) return cached.members;
    return reportsView?.members ?? [];
    // 读 cacheTick 触发重新计算，即使 ref.current 自身变化
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedTeamId, weekYear, weekNumber, reportsView, cacheTick]);

  const loadSummaryView = useCallback(async () => {
    if (!selectedTeamId) {
      setSummaryView(null);
      return;
    }
    setSummaryLoading(true);
    const res = await getTeamSummaryView({ teamId: selectedTeamId, weekYear, weekNumber });
    if (res.success && res.data) {
      setSummaryView(res.data);
    } else {
      setSummaryView(null);
      if (res.error?.message) toast.error(res.error.message);
    }
    setSummaryLoading(false);
  }, [selectedTeamId, weekYear, weekNumber]);

  const reloadListAndSummaryIfNeeded = useCallback(async () => {
    await loadReportsView();
    if (viewMode === 'ai_summary') {
      await loadSummaryView();
    }
  }, [loadReportsView, loadSummaryView, viewMode]);

  useEffect(() => {
    if (!teamsLoaded) return;
    if (selectedTeamId && !selectedTeam) {
      setReportsView(null);
      setSummaryView(null);
      closeMemberDrawer(true);
      return;
    }
    if (!hasScopedTeams) {
      setReportsView(null);
      setSummaryView(null);
      closeMemberDrawer(true);
      return;
    }
    if (!scopedTeams.some((team) => team.id === selectedTeamId)) {
      setSelectedTeamId(scopedTeams[0].id);
    }
  }, [closeMemberDrawer, teamsLoaded, selectedTeam, hasScopedTeams, scopedTeams, selectedTeamId, setSelectedTeamId]);

  // 手机切换团队时保留“问题”视图。单纯跨越桌面断点不应打断浏览。
  const lastTeam = useRef({ teamScope, selectedTeamId });
  useEffect(() => {
    if (lastTeam.current.teamScope === teamScope && lastTeam.current.selectedTeamId === selectedTeamId) return;
    lastTeam.current = { teamScope, selectedTeamId };
    setViewMode(current => mobile && current === 'issues' ? current : 'report_list');
    closeMemberDrawer(true);
    setMemberFormOpen(false);
    setPendingRemoveUserId(null);
  }, [closeMemberDrawer, teamScope, selectedTeamId, mobile]);

  useEffect(() => {
    void loadReportsView();
  }, [loadReportsView]);

  useEffect(() => {
    if (viewMode === 'ai_summary' && canAccessTeamAiSummary) {
      void loadSummaryView();
    }
  }, [canAccessTeamAiSummary, loadSummaryView, viewMode]);

  useEffect(() => {
    if (viewMode === 'ai_summary' && !canAccessTeamAiSummary) {
      setViewMode('report_list');
    }
  }, [canAccessTeamAiSummary, viewMode]);

  useEffect(() => {
    return () => {
      if (drawerCloseTimerRef.current) {
        window.clearTimeout(drawerCloseTimerRef.current);
        drawerCloseTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!memberDrawerVisible) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') closeMemberDrawer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeMemberDrawer, memberDrawerVisible]);

  const members = useMemo(() => {
    const list = reportsView?.members ?? [];
    return list.slice().sort((a, b) => {
      const byStatus = getMemberPriority(a.reportStatus) - getMemberPriority(b.reportStatus);
      if (byStatus !== 0) return byStatus;
      return (a.userName || '').localeCompare(b.userName || '');
    });
  }, [reportsView]);

  const selectedMember = useMemo<TeamDashboardMember | null>(() => {
    if (!selectedMemberUserId) return null;
    return currentWeekMembers.find((m) => m.userId === selectedMemberUserId) ?? null;
  }, [selectedMemberUserId, currentWeekMembers]);

  const handleSelectMember = useCallback(
    (member: TeamDashboardMember) => {
      setSelectedMemberUserId(member.userId);
    },
    [setSelectedMemberUserId]
  );

  const handleBackFromMember = useCallback(() => {
    setSelectedMemberUserId(null);
  }, [setSelectedMemberUserId]);

  const handleSelectSiblingFromDetail = useCallback(
    (_reportId: string, userId: string) => {
      if (userId) setSelectedMemberUserId(userId);
    },
    [setSelectedMemberUserId]
  );

  const handleEnterSummary = async () => {
    if (!canAccessTeamAiSummary) {
      toast.warning('当前视角不支持团队周报AI分析');
      return;
    }
    setViewMode('ai_summary');
    await loadSummaryView();
  };

  const handleGenerateSummary = async () => {
    if (!selectedTeamId) return;
    setGeneratingSummary(true);
    const res = await generateTeamSummary({ teamId: selectedTeamId, weekYear, weekNumber });
    setGeneratingSummary(false);
    if (!res.success) {
      toast.error(res.error?.message || '生成汇总失败');
      return;
    }
    toast.success('团队汇总已生成');
    await loadSummaryView();
  };

  const handleLeaveSelectedTeam = async () => {
    if (!selectedTeamId || !window.confirm('确认退出该团队？')) return;
    const res = await leaveReportTeam({ teamId: selectedTeamId });
    if (!res.success) {
      toast.error(res.error?.message || '退出失败');
      return;
    }
    toast.success('你已退出该团队');
    await loadTeams();
    closeMemberDrawer();
  };

  const handleAddMember = async () => {
    if (!selectedTeamId || memberUserIds.length === 0) {
      toast.error('请选择要添加的成员');
      return;
    }
    setMemberSaving(true);
    const res = await batchAddReportTeamMembers({
      teamId: selectedTeamId,
      userIds: memberUserIds,
      role: memberRole,
      jobTitle: memberJobTitle.trim() || undefined,
    });
    setMemberSaving(false);
    if (!res.success) {
      toast.error(res.error?.message || '添加失败');
      return;
    }
    const addedCount = res.data.added.length;
    const skippedCount = res.data.skipped.length;
    if (skippedCount > 0) {
      toast.success(`已添加 ${addedCount} 名成员，${skippedCount} 人已在团队中`);
    } else {
      toast.success(`已添加 ${addedCount} 名成员`);
    }
    setMemberFormOpen(false);
    setMemberUserIds([]);
    setMemberRole(ReportTeamRole.Member);
    setMemberJobTitle('');
    await loadTeams();
    await reloadListAndSummaryIfNeeded();
  };

  const handleRemoveMember = async (targetUserId: string) => {
    if (!selectedTeamId) return;
    if (pendingRemoveUserId !== targetUserId) {
      setPendingRemoveUserId(targetUserId);
      return;
    }
    setRemovingUserId(targetUserId);
    const res = await removeReportTeamMember({ teamId: selectedTeamId, userId: targetUserId });
    setRemovingUserId(null);
    if (!res.success) {
      toast.error(res.error?.message || '移除失败');
      return;
    }
    toast.success('成员已移除');
    setPendingRemoveUserId(null);
    await loadTeams();
    await reloadListAndSummaryIfNeeded();
  };

  const pendingMembers = useMemo(() => {
    if (!reportsView?.members) return [];
    const submittedSet = new Set<string>([
      WeeklyReportStatus.Submitted,
      WeeklyReportStatus.Reviewed,
      WeeklyReportStatus.Viewed,
    ]);
    return reportsView.members.filter(
      (m) => m.role !== ReportTeamRole.Leader && !m.isExcused && !submittedSet.has(m.reportStatus)
    );
  }, [reportsView?.members]);

  const pendingChipRef = useRef<HTMLSpanElement | null>(null);
  const [pendingPopoverOpen, setPendingPopoverOpen] = useState(false);
  const [pendingPopoverPos, setPendingPopoverPos] = useState<{ left: number; top: number } | null>(null);
  const pendingHoverTimerRef = useRef<number | null>(null);
  const cancelPendingClose = useCallback(() => {
    if (pendingHoverTimerRef.current) {
      window.clearTimeout(pendingHoverTimerRef.current);
      pendingHoverTimerRef.current = null;
    }
  }, []);
  const openPendingPopover = useCallback(() => {
    cancelPendingClose();
    if (pendingChipRef.current) {
      const rect = pendingChipRef.current.getBoundingClientRect();
      setPendingPopoverPos({ left: rect.left, top: rect.bottom + 6 });
    }
    setPendingPopoverOpen(true);
  }, [cancelPendingClose]);
  const schedulePendingClose = useCallback(() => {
    cancelPendingClose();
    pendingHoverTimerRef.current = window.setTimeout(() => {
      setPendingPopoverOpen(false);
    }, 120);
  }, [cancelPendingClose]);
  useEffect(() => () => cancelPendingClose(), [cancelPendingClose]);

  // 超时人员以后端 isOverdue 为准:截止前没完成首次提交即超时,补交后仍保留(不随待提交归 0)。
  // 旧后端未返回 isOverdue 时退回原口径(已过截止 && 待提交)。
  const overdueMembers = useMemo(() => {
    if (!reportsView?.members) return [];
    const hasServerFlag = reportsView.members.some((m) => typeof m.isOverdue === 'boolean');
    if (hasServerFlag) return reportsView.members.filter((m) => m.isOverdue === true);
    if (!reportsView.isPastDeadline) return [];
    return pendingMembers;
  }, [reportsView?.members, reportsView?.isPastDeadline, pendingMembers]);
  const overdueCount = reportsView?.stats.overdueCount ?? overdueMembers.length;

  const overdueChipRef = useRef<HTMLSpanElement | null>(null);
  const [overduePopoverOpen, setOverduePopoverOpen] = useState(false);
  const [overduePopoverPos, setOverduePopoverPos] = useState<{ left: number; top: number } | null>(null);
  const overdueHoverTimerRef = useRef<number | null>(null);
  const cancelOverdueClose = useCallback(() => {
    if (overdueHoverTimerRef.current) {
      window.clearTimeout(overdueHoverTimerRef.current);
      overdueHoverTimerRef.current = null;
    }
  }, []);
  const openOverduePopover = useCallback(() => {
    cancelOverdueClose();
    if (overdueChipRef.current) {
      const rect = overdueChipRef.current.getBoundingClientRect();
      setOverduePopoverPos({ left: rect.left, top: rect.bottom + 6 });
    }
    setOverduePopoverOpen(true);
  }, [cancelOverdueClose]);
  const scheduleOverdueClose = useCallback(() => {
    cancelOverdueClose();
    overdueHoverTimerRef.current = window.setTimeout(() => {
      setOverduePopoverOpen(false);
    }, 120);
  }, [cancelOverdueClose]);
  useEffect(() => () => cancelOverdueClose(), [cancelOverdueClose]);


  const openReportDetail = (reportId: string) => {
    if (!selectedTeamId) {
      navigate(`/report-agent/report/${reportId}`);
      return;
    }
    const params = new URLSearchParams({
      teamId: selectedTeamId,
      weekYear: String(weekYear),
      weekNumber: String(weekNumber),
      scope: teamScope,
    });
    navigate(`/report-agent/report/${reportId}?${params.toString()}`);
  };

  if (teamsLoaded && selectedTeamId && !selectedTeam) {
    return (
      <GlassCard className="p-4">
        <p>该团队不可用或你没有查看权限，请刷新团队列表后重试。</p>
        <div className="mt-3 flex gap-2">
          <Button variant="secondary" onClick={() => void loadTeams()}>刷新团队列表</Button>
          <Button variant="secondary" onClick={() => setSelectedTeamId('')}>返回团队列表</Button>
        </div>
      </GlassCard>
    );
  }

  const calendar = (
      <WeekNavRail
        selectedYear={weekYear}
        selectedWeek={weekNumber}
        selectedMemberUserId={selectedMemberUserId}
        currentWeekMembers={currentWeekMembers}
        currentWeekLoading={reportsLoading}
        hasTeam={!!selectedTeamId}
        teamName={selectedTeam?.name}
        onSelectWeek={(year, week) => { jumpToWeek(year, week); setPanel(null); }}
        onSelectMember={member => { handleSelectMember(member); setPanel(null); }}
      />
  );

  return (
    <div className="h-full min-h-0 flex flex-col gap-3 lg:flex-row lg:gap-4 max-md:gap-1 max-md:px-2">
      {mobile ? !selectedMemberUserId && (
        <div className="flex shrink-0 items-center gap-3">
          <ReportChoice title="选择团队" className="mr-auto font-medium text-token-primary"
            value={teamScope + ':' + selectedTeamId}
            items={[
              ...managedTeams.map(t => ({ key: 'managed:' + t.id, label: t.name, group: '我管理的团队' })),
              ...joinedTeams.map(t => ({ key: 'joined:' + t.id, label: t.name, group: '我加入的团队' })),
            ]}
            onChange={key => updateParams({
              scope: key.startsWith('joined:') ? 'joined' : null, teamId: key.slice(key.indexOf(':') + 1), memberUserId: null,
            })} />
          <button type="button" aria-label="团队周次" aria-haspopup="dialog"
            className="flex min-h-11 shrink-0 items-center gap-1 text-sm text-token-secondary" onClick={() => setPanel('week')}>
            {formatWeekDateRange({ weekYear, weekNumber })}<ChevronDown size={14} />
          </button>
          {selectedTeamId && <button type="button" className="grid size-11 shrink-0 place-items-center text-token-primary"
            aria-label="团队更多" aria-haspopup="dialog" onClick={() => setPanel('actions')}><Ellipsis size={20} /></button>}
          <MobileBottomSheet open={panel === 'week'} onClose={() => setPanel(null)} title="团队周次">
            {calendar}
          </MobileBottomSheet>
          <MobileBottomSheet open={panel === 'actions'} onClose={() => setPanel(null)} title="团队操作">
            <MobileSheetRow icon={<Users size={17} />} label="团队成员" onClick={() => { setPanel(null); openMemberDrawer(); }} />
            {canAccessTeamAiSummary && <>
              <MobileSheetRow icon={<Share2 size={17} />} label="分享" onClick={() => { setPanel(null); setShareDialogOpen(true); }} />
              <MobileSheetRow icon={<Sparkles size={17} />} label="团队周报 AI 分析" onClick={() => { setPanel(null); void handleEnterSummary(); }} />
            </>}
          </MobileBottomSheet>
        </div>
      ) : calendar}
      <div
        className="flex-1 min-w-0 min-h-0 flex flex-col gap-4 max-md:gap-2 overflow-y-auto lg:pr-1"
        style={{ overscrollBehavior: 'contain' }}
      >
      {memberDrawerVisible && selectedTeam && createPortal(
        <div className="fixed inset-0 z-[100] flex justify-end" onClick={() => closeMemberDrawer()}>
          <div
            className="absolute inset-0 backdrop-blur-sm transition-opacity duration-200"
            style={{
              opacity: memberDrawerOpen ? 1 : 0,
              background: isLight ? 'var(--modal-overlay)' : 'var(--modal-overlay)',
            }}
          />
          <div
            className="surface-popover relative h-full flex-none p-0 overflow-y-auto overflow-x-hidden"
            style={{
              width: 'min(560px, 92vw)',
              minWidth: 'min(560px, 92vw)',
              maxWidth: 'min(560px, 92vw)',
              opacity: memberDrawerOpen ? 1 : 0,
              transform: memberDrawerOpen ? 'translateX(0)' : 'translateX(20px)',
              transition: `transform 240ms ${DRAWER_ENTER_EASING}, opacity ${DRAWER_CLOSE_MS}ms ease`,
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="sticky top-0 z-10 surface-inset px-4 py-3 flex items-center justify-between"
              style={{
                boxShadow: isLight
                  ? 'var(--shadow-card-hover)'
                  : '0 8px 24px -18px rgba(0,0,0,0.55)',
              }}
            >
              <div>
                <div
                  className="text-[15px] font-semibold"
                  style={{ letterSpacing: isLight ? '-0.01em' : undefined }}
                >
                  团队成员
                </div>
                <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>{selectedTeam.name}</div>
              </div>
              <Button variant="ghost" size="sm" onClick={() => closeMemberDrawer()}><X size={14} /></Button>
            </div>
            <div className="p-4 space-y-3">
              {!reportsView?.canViewAllMembers && (
                <div className="surface-inset rounded-xl px-3 py-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                  当前团队未公开成员周报，仅展示你本人信息。
                </div>
              )}
              <div className="flex items-center justify-between">
                <div className="text-[12px]" style={{ color: 'var(--text-muted)' }}>成员数：{members.length}</div>
                {canManageMembers && (
                  <Button variant="secondary" size="sm" onClick={() => setMemberFormOpen((v) => !v)}>
                    <UserPlus size={12} /> 添加成员
                  </Button>
                )}
              </div>
              {canManageMembers && memberFormOpen && (
                <div className="surface-inset rounded-xl p-3 space-y-3">
                  <div className="text-[12px] font-medium" style={{ color: 'var(--text-secondary)' }}>新增成员</div>
                  <UserMultiSearchSelect
                    value={memberUserIds}
                    onChange={setMemberUserIds}
                    excludeUserIds={(reportsView?.members ?? []).map((m) => m.userId)}
                    placeholder="搜索并选择成员..."
                  />
                  <select className="surface-inset w-full rounded-xl px-3 py-2.5 text-[13px]" value={memberRole} onChange={(e) => setMemberRole(e.target.value)}>
                    <option value={ReportTeamRole.Member}>成员</option>
                    <option value={ReportTeamRole.Deputy}>副负责人</option>
                    <option value={ReportTeamRole.Leader}>负责人</option>
                  </select>
                  <input className="surface-inset w-full rounded-xl px-3 py-2.5 text-[13px]" placeholder="岗位（可选）" value={memberJobTitle} onChange={(e) => setMemberJobTitle(e.target.value)} />
                  <div className="flex justify-end gap-2">
                    <Button variant="ghost" size="sm" onClick={() => setMemberFormOpen(false)}>取消</Button>
                    <Button variant="primary" size="sm" onClick={handleAddMember} disabled={memberSaving || memberUserIds.length === 0}>
                      {memberSaving ? '添加中...' : memberUserIds.length > 1 ? `添加 ${memberUserIds.length} 人` : '确认添加'}
                    </Button>
                  </div>
                </div>
              )}
              {members.map((member) => {
                const cfg = statusConfig[member.reportStatus] || statusConfig[WeeklyReportStatus.NotStarted];
                const StatusIcon = cfg.icon;
                const isLeader = member.role === ReportTeamRole.Leader;
                const isExcused = !!member.isExcused;
                const canRemove = canManageMembers && reportsView?.canViewAllMembers && !isLeader;
                return (
                  <div key={member.userId} className="surface-row rounded-xl px-3 py-3 flex items-center justify-between">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium truncate">{member.userName || member.userId}</div>
                      <div className="mt-1 flex items-center flex-wrap gap-2">
                        <span className="surface-inset rounded-full px-2 py-0.5 text-[11px]">{getMemberRoleLabel(member.role)}</span>
                        {(isLeader || isExcused) ? (
                          <span
                            className="text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1"
                            style={{ color: 'var(--text-muted)', background: 'var(--bg-tertiary)' }}
                            title={isLeader ? '团队负责人默认免提交' : '该成员已被设为免提交'}
                          >
                            免提交
                          </span>
                        ) : (
                          <span className="text-[11px] px-2 py-0.5 rounded-full flex items-center gap-1" style={{ color: cfg.color, background: cfg.bg }}>
                            <StatusIcon size={10} />
                            {cfg.label}
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {canRemove && (
                        pendingRemoveUserId === member.userId ? (
                          <>
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() => setPendingRemoveUserId(null)}
                              disabled={removingUserId === member.userId}
                            >
                              取消
                            </Button>
                            <Button
                              variant="ghost"
                              size="sm"
                              onClick={() => handleRemoveMember(member.userId)}
                              disabled={removingUserId === member.userId}
                              className="hover:text-red-300"
                            >
                              {removingUserId === member.userId ? '移除中...' : '确认移除'}
                            </Button>
                          </>
                        ) : (
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => handleRemoveMember(member.userId)}
                            className="hover:text-red-300"
                            title="移除成员"
                          >
                            <UserMinus size={12} />
                          </Button>
                        )
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>,
        document.body
      )}

      {selectedMemberUserId && selectedTeamId ? (
        <MemberReportInlineView
          reportId={selectedMember?.reportId}
          teamId={selectedTeamId}
          weekYear={weekYear}
          weekNumber={weekNumber}
          memberName={selectedMember?.userName}
          memberUserId={selectedMemberUserId}
          onBack={handleBackFromMember}
          onSelectSibling={handleSelectSiblingFromDetail}
        />
      ) : (
      <>
      {!mobile && <GlassCard variant="subtle" className="px-5 py-3 max-md:!px-1 max-md:!py-0 max-md:shrink-0">
        <div className="flex items-center justify-between gap-3 flex-wrap max-md:gap-2">
          <div className="surface-inset rounded-xl p-1 flex items-center gap-1 max-md:w-full">
            <button
              className="px-3 py-1.5 rounded-lg text-[12px] font-medium transition-all duration-200 max-md:flex-1 max-md:px-1"
              style={{
                background: teamScope === 'managed' ? (isLight ? 'rgba(59,130,246,.18)' : 'rgba(59,130,246,.15)') : 'transparent',
                color: teamScope === 'managed' ? (isLight ? 'rgba(29,78,216,1)' : 'rgba(59,130,246,.95)') : 'var(--text-secondary)',
              }}
              onClick={() => setTeamScope('managed')}
            >
              我管理的团队 ({managedTeams.length})
            </button>
            <button
              className="px-3 py-1.5 rounded-lg text-[12px] font-medium transition-all duration-200 max-md:flex-1 max-md:px-1"
              style={{
                background: teamScope === 'joined' ? (isLight ? 'rgba(34,197,94,.18)' : 'rgba(34,197,94,.15)') : 'transparent',
                color: teamScope === 'joined' ? (isLight ? 'rgba(22,101,52,1)' : 'rgba(34,197,94,.95)') : 'var(--text-secondary)',
              }}
              onClick={() => setTeamScope('joined')}
            >
              我加入的团队 ({joinedTeams.length})
            </button>
          </div>

          <div className="flex items-center gap-2.5 flex-wrap justify-end max-md:gap-1 max-md:w-full">
            <select
              className="surface-inset px-3 py-2 rounded-xl text-[13px] min-w-[220px] max-md:min-w-0 max-md:w-full"
              aria-label="选择团队"
              value={selectedTeamId}
              onChange={(e) => setSelectedTeamId(e.target.value)}
              disabled={!hasScopedTeams}
            >
              {hasScopedTeams
                ? scopedTeams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)
                : <option value="">暂无团队</option>}
            </select>
            <span className="text-[13px] font-semibold whitespace-nowrap max-md:mr-auto max-md:text-xs" style={{ color: 'var(--text-secondary)' }}>
              {formatWeekDateRange({ weekYear, weekNumber })} · W{String(weekNumber).padStart(2, '0')}
            </span>
            {selectedTeamId && (
              <Button variant="secondary" size="sm" onClick={openMemberDrawer}>
                <Users size={13} />
                团队成员
              </Button>
            )}
            {selectedTeamId && canAccessTeamAiSummary && (
              <Button variant="secondary" size="sm" onClick={() => setShareDialogOpen(true)}>
                <Share2 size={13} />
                分享
              </Button>
            )}
          </div>
        </div>
      </GlassCard>}

      {selectedTeamId && selectedTeam && (
        <ShareTeamWeekDialog
          open={shareDialogOpen}
          teamId={selectedTeamId}
          teamName={selectedTeam.name}
          weekYear={weekYear}
          weekNumber={weekNumber}
          onClose={() => setShareDialogOpen(false)}
        />
      )}

      {!hasScopedTeams && (
        <GlassCard variant="subtle" className="py-10 text-center">
          <div className="text-[13px]" style={{ color: 'var(--text-muted)' }}>
            {teamScope === 'managed' ? '暂无你管理的团队' : '暂无你加入的团队'}
          </div>
        </GlassCard>
      )}

      {teamScope === 'joined' && hasScopedTeams && selectedTeam && (
        <GlassCard variant="subtle" className="p-5">
          <div className="surface-inset rounded-2xl px-4 py-4 flex items-start justify-between gap-4">
            <div>
              <div
                className="text-[16px] font-semibold mb-1"
                style={{ letterSpacing: isLight ? '-0.01em' : undefined }}
              >
                {selectedTeam.name}
              </div>
              <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                负责人：{selectedTeam.leaderName || selectedTeam.leaderUserId}
              </div>
              <div className="text-[12px] mt-1" style={{ color: 'var(--text-muted)' }}>
                你的角色：{getMemberRoleLabel(selectedTeam.myRole)}
              </div>
            </div>
            <Button variant="secondary" size="sm" onClick={handleLeaveSelectedTeam} disabled={!canLeaveSelectedTeam}>
              <LogOut size={13} />
              退出团队
            </Button>
          </div>
        </GlassCard>
      )}

      {hasScopedTeams && selectedTeamId && (viewMode === 'report_list' || viewMode === 'issues') && (
        <GlassCard mobileFlush variant="subtle" className="p-0 overflow-hidden flex-1 min-h-0 flex flex-col max-md:flex-none">
          {mobile ? (
            <div>
              <div className="flex items-center gap-5">
                {(['report_list', 'issues'] as const).map(key => (
                  <button type="button" key={key} aria-pressed={viewMode === key} onClick={() => setViewMode(key)}
                    className={`min-h-11 min-w-11 text-left text-base ${viewMode === key ? 'font-semibold text-token-primary' : 'text-token-muted'}`}>
                    {key === 'report_list' ? '团队周报' : '问题'}
                  </button>
                ))}
              </div>
              {viewMode === 'report_list' && !reportsLoading && reportsView?.team.id === selectedTeamId &&
                reportsView.weekYear === weekYear && reportsView.weekNumber === weekNumber && (
                <MobileSubmissionProgress kind="周报" key={`${selectedTeamId}-${weekYear}-${weekNumber}`}
                  period={`${reportsView.team.name} · ${weekYear} 年第 ${weekNumber} 周`}
                  pending={reportsView.stats.pendingCount} total={reportsView.stats.totalMembers}
                  expected={reportsView.stats.expectedCount} submitted={reportsView.stats.submittedCount}
                  overdue={reportsView.submissionDeadline ? overdueCount : undefined}
                  members={reportsView.canViewAllMembers ? pendingMembers.map(m => ({
                    ...m, statusLabel: statusConfig[m.reportStatus]?.label,
                  })) : undefined} />
              )}
            </div>
          ) : <div className="px-5 py-4 flex items-center justify-between gap-3 flex-wrap max-md:px-1 max-md:py-2" style={{ borderBottom: '1px solid var(--border-primary)' }}>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                {viewMode === 'issues' ? <AlertCircle size={16} /> : <FileText size={16} />}
                <span
                  className="text-[16px] font-semibold tracking-tight"
                  style={{ letterSpacing: isLight ? '-0.01em' : undefined }}
                >
                  {viewMode === 'issues' ? '团队问题视图' : '团队周报列表'}
                </span>
              </div>
              <div className="mt-2 flex items-center flex-wrap gap-2 text-[11px]">
                <span className="surface-inset rounded-full px-2 py-0.5" style={{ color: 'var(--text-secondary)' }}>
                  团队人数 {reportsView?.stats.totalMembers ?? 0}
                </span>
                {typeof reportsView?.stats.expectedCount === 'number' && (
                  <span
                    className="surface-inset rounded-full px-2 py-0.5"
                    style={{ color: 'var(--text-secondary)' }}
                    title="全部成员剔除免提交(负责人默认免提交)"
                  >
                    应交人数 {reportsView.stats.expectedCount}
                  </span>
                )}
                <span className="surface-inset rounded-full px-2 py-0.5" style={{ color: isLight ? 'rgba(22,101,52,1)' : 'rgba(34,197,94,.95)' }}>
                  已提交 {reportsView?.stats.submittedCount ?? 0}
                </span>
                <span
                  ref={pendingChipRef}
                  className="surface-inset rounded-full px-2 py-0.5 cursor-default"
                  style={{ color: isLight ? 'rgba(154,52,18,1)' : 'rgba(249,115,22,.95)' }}
                  onMouseEnter={openPendingPopover}
                  onMouseLeave={schedulePendingClose}
                >
                  待提交 {reportsView?.stats.pendingCount ?? 0}
                </span>
                {reportsView?.submissionDeadline && (
                  <span
                    ref={overdueChipRef}
                    className="surface-inset rounded-full px-2 py-0.5 cursor-default"
                    style={{
                      color: overdueCount > 0
                        ? (isLight ? 'rgba(185,28,28,1)' : 'rgba(239,68,68,.95)')
                        : 'var(--text-muted)',
                    }}
                    onMouseEnter={openOverduePopover}
                    onMouseLeave={scheduleOverdueClose}
                  >
                    超时 {overdueCount}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              {/* 周报 / 问题 视图切换 */}
              <div
                className="inline-flex items-center p-0.5 rounded-lg"
                style={{
                  background: isLight ? 'rgba(15, 23, 42, 0.05)' : 'var(--bg-tertiary)',
                  border: isLight ? '1px solid var(--hairline)' : '1px solid var(--border-primary)',
                }}
              >
                {([
                  { key: 'report_list' as const, label: '周报' },
                  { key: 'issues' as const, label: '问题' },
                ]).map((opt) => {
                  const active = viewMode === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      className="whitespace-nowrap px-3 py-1 rounded-md text-[12px] font-medium transition-all duration-200"
                      style={{
                        color: active ? 'var(--text-primary)' : 'var(--text-muted)',
                        background: active ? (isLight ? 'var(--bg-card)' : 'var(--nested-block-bg)') : 'transparent',
                        boxShadow: active && isLight ? '0 1px 2px rgba(15, 23, 42, 0.06), inset 0 0 0 1px rgba(15, 23, 42, 0.08)' : 'none',
                      }}
                      onClick={() => setViewMode(opt.key)}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
              {canAccessTeamAiSummary && (
                <Button variant="secondary" size="sm" onClick={handleEnterSummary}>
                  <Sparkles size={13} />
                  团队周报AI分析
                </Button>
              )}
            </div>
          </div>}
          <div
            className="px-5 py-4 flex-1 min-h-0 overflow-y-auto max-md:flex-none max-md:px-1 max-md:py-2"
            style={{ overscrollBehavior: 'contain' }}
          >
            {viewMode === 'issues' ? (
              <TeamIssuesPanel key={`${selectedTeamId}:${weekYear}:${weekNumber}`}
                teamId={selectedTeamId} weekYear={weekYear} weekNumber={weekNumber} />
            ) : reportsLoading ? (
              <div className="text-[12px] text-center py-10" style={{ color: 'var(--text-muted)' }}>加载中...</div>
            ) : (
              <div className="flex flex-col gap-3">
                {reportsView?.message && (
                  <div className="surface-inset rounded-xl px-3 py-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {reportsView.message}
                  </div>
                )}
                {(reportsView?.items ?? []).length === 0 ? (
                  <div className="surface-inset rounded-xl px-4 py-8 text-center text-[12px] max-md:py-14 max-md:text-sm max-md:bg-transparent!" style={{ color: 'var(--text-muted)' }}>
                    本周暂无可查看的已提交周报
                  </div>
                ) : (
                  reportsView?.items.map((item) => {
                    const cfg = statusConfig[item.status] || statusConfig[WeeklyReportStatus.Submitted];
                    const StatusIcon = cfg.icon;
                    return (
                      <button
                        key={item.reportId}
                        className="surface-row rounded-xl px-4 py-3 text-left flex items-center justify-between"
                        onClick={() => openReportDetail(item.reportId)}
                      >
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium truncate">{item.userName || item.userId}</div>
                          <div className="mt-1 flex items-center flex-wrap gap-2 text-[11px]">
                            <span className="flex items-center gap-1 px-2 py-0.5 rounded-full font-medium" style={{ color: cfg.color, background: cfg.bg }}>
                              <StatusIcon size={10} />
                              {cfg.label}
                            </span>
                            <span style={{ color: 'var(--text-muted)' }}>
                              提交于 {item.submittedAt ? new Date(item.submittedAt).toLocaleString() : '-'}
                            </span>
                          </div>
                        </div>
                        <Button variant="secondary" size="sm" onClick={(e) => { e.stopPropagation(); openReportDetail(item.reportId); }}>
                          <ExternalLink size={13} />
                          查看
                        </Button>
                      </button>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </GlassCard>
      )}

      {hasScopedTeams && selectedTeamId && viewMode === 'ai_summary' && canAccessTeamAiSummary && (
        <GlassCard variant="subtle" className="p-0 overflow-hidden">
          <div className="px-5 py-4 flex items-center justify-between gap-3" style={{ borderBottom: '1px solid var(--border-primary)' }}>
            <div className="min-w-0">
              <div className="flex items-center gap-2.5">
                <Sparkles size={16} />
                <span
                  className="text-[16px] font-semibold tracking-tight"
                  style={{ letterSpacing: isLight ? '-0.01em' : undefined }}
                >
                  团队周报AI分析
                </span>
              </div>
              <div className="mt-2 flex items-center flex-wrap gap-2 text-[11px]">
                <span className="surface-inset rounded-full px-2 py-0.5" style={{ color: 'var(--text-secondary)' }}>
                  {formatWeekDateRange({ weekYear, weekNumber })} · W{String(weekNumber).padStart(2, '0')}
                </span>
                <span className="surface-inset rounded-full px-2 py-0.5" style={{ color: 'var(--text-secondary)' }}>
                  {summaryView?.visibilityScope === 'self_only' ? '个人汇总视图' : '团队汇总视图'}
                </span>
                {summaryView?.summary && (
                  <span className="surface-inset rounded-full px-2 py-0.5" style={{ color: 'var(--text-muted)' }}>
                    更新于 {new Date(summaryView.summary.updatedAt).toLocaleString()}
                  </span>
                )}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => setViewMode('report_list')}>
                返回周报列表
              </Button>
              {summaryView?.canGenerateSummary && (
                <Button variant="primary" size="sm" onClick={handleGenerateSummary} disabled={generatingSummary}>
                  {generatingSummary ? <MapSpinner size={13} /> : <Sparkles size={13} className="mr-1" />}
                  {summaryView?.summary ? '重新生成' : '生成汇总'}
                </Button>
              )}
            </div>
          </div>
          <div className="px-5 py-4 max-h-[540px] overflow-auto">
            {summaryLoading ? (
              <div className="text-[12px] text-center py-10" style={{ color: 'var(--text-muted)' }}>加载中...</div>
            ) : summaryView?.summary ? (
              <div className="flex flex-col gap-4">
                {summaryView.message && (
                  <div className="surface-inset rounded-xl px-3 py-2 text-[12px]" style={{ color: 'var(--text-secondary)' }}>
                    {summaryView.message}
                  </div>
                )}
                {summaryView.summary.sections.map((section, idx) => (
                  <div key={idx} className="surface-inset rounded-xl p-3">
                    <div className="flex items-center gap-2.5 mb-2">
                      <div
                        className="w-5 h-5 rounded flex items-center justify-center text-[10px] font-bold text-token-primary"
                        style={{
                          background: isLight
                            ? summaryColors[idx % summaryColors.length].replace('.9)', '1)')
                            : summaryColors[idx % summaryColors.length],
                        }}
                      >
                        {idx + 1}
                      </div>
                      <span className="text-[13px] font-semibold">{section.title}</span>
                    </div>
                    {section.items.length === 0 ? (
                      <div className="text-[12px] ml-7" style={{ color: 'var(--text-muted)' }}>（无内容）</div>
                    ) : (
                      <ul className="ml-7 space-y-1.5">
                        {section.items.map((item, itemIdx) => <li key={itemIdx} className="text-[12px] leading-relaxed">{item}</li>)}
                      </ul>
                    )}
                  </div>
                ))}
              </div>
            ) : (
              <div className="text-center py-12">
                <div className="text-[13px]" style={{ color: 'var(--text-muted)' }}>
                  {summaryView?.message || '暂无汇总内容'}
                </div>
              </div>
            )}
          </div>
        </GlassCard>
      )}
      </>
      )}
      </div>
      {overduePopoverOpen && overduePopoverPos && reportsView?.submissionDeadline && createPortal(
        <div
          className={"surface-popover rounded-xl"}
          style={{
            position: 'fixed',
            left: overduePopoverPos.left,
            top: overduePopoverPos.top,
            zIndex: 100,
            minWidth: 240,
            maxWidth: 340,
            maxHeight: 380,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            padding: 10,
            boxShadow: isLight
              ? '0 12px 28px rgba(89, 65, 50, 0.10), 0 3px 8px rgba(89, 65, 50, 0.05)'
              : undefined,
          }}
          onMouseEnter={cancelOverdueClose}
          onMouseLeave={scheduleOverdueClose}
        >
          <div className="px-1 pb-2 flex flex-col gap-1" style={{ borderBottom: '1px solid var(--border-primary)' }}>
            <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
              截止时间 · {new Date(reportsView.submissionDeadline).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', weekday: 'short', hour: '2-digit', minute: '2-digit' })}
            </div>
            <div className="text-[11px]" style={{
              color: overdueCount > 0
                ? (isLight ? 'rgba(185,28,28,1)' : 'rgba(239,68,68,.95)')
                : 'var(--text-secondary)',
            }}>
              {reportsView.isPastDeadline
                ? (overdueCount > 0
                    ? `超时 · ${overdueCount} 人（其中仍未提交 ${overdueMembers.filter((m) => !m.firstSubmittedAt).length} 人）`
                    : '已过截止 · 全员按时提交')
                : '尚未到截止时间'}
            </div>
          </div>
          {overdueMembers.length > 0 ? (
            <div className="flex flex-col gap-1 mt-2">
              {overdueMembers.map((m) => (
                <div key={m.userId} className="flex items-center gap-2 px-1 py-1 rounded-md surface-row">
                  <UserAvatar
                    src={resolveAvatarUrl({ avatarFileName: m.avatarFileName })}
                    alt={m.userName || m.userId}
                    className="w-6 h-6 rounded-full object-cover flex-none"
                  />
                  <span className="text-[12px] truncate" style={{ color: 'var(--text-primary)' }}>
                    {m.userName || m.userId}
                  </span>
                  <span className="ml-auto flex items-center gap-1 flex-none">
                    {m.role === ReportTeamRole.Deputy && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full" style={{ color: 'var(--text-muted)', background: 'var(--bg-tertiary)' }}>副</span>
                    )}
                    {m.firstSubmittedAt ? (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-full whitespace-nowrap"
                        style={{ color: 'var(--accent-fg-warning)', background: 'var(--bg-tertiary)' }}
                        title="截止后才提交，仍计入超时"
                      >
                        迟交 · {new Date(m.firstSubmittedAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}
                      </span>
                    ) : (
                      <span
                        className="text-[10px] px-1.5 py-0.5 rounded-full whitespace-nowrap"
                        style={{ color: 'var(--accent-fg-danger)', background: 'var(--bg-tertiary)' }}
                      >
                        未提交
                      </span>
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : (
            <div className="text-[11px] text-center mt-3 mb-1" style={{ color: 'var(--text-muted)' }}>
              {reportsView.isPastDeadline
                ? (overdueCount > 0 ? '你当前只能看到自己的提交状态' : '没有超时成员')
                : '到截止前未提交者将出现在此'}
            </div>
          )}
        </div>,
        document.body
      )}
      {pendingPopoverOpen && pendingPopoverPos && pendingMembers.length > 0 && createPortal(
        <div
          className={"surface-popover rounded-xl"}
          style={{
            position: 'fixed',
            left: pendingPopoverPos.left,
            top: pendingPopoverPos.top,
            zIndex: 100,
            minWidth: 220,
            maxWidth: 320,
            maxHeight: 360,
            overflowY: 'auto',
            overscrollBehavior: 'contain',
            padding: 10,
            boxShadow: isLight
              ? '0 12px 28px rgba(89, 65, 50, 0.10), 0 3px 8px rgba(89, 65, 50, 0.05)'
              : undefined,
          }}
          onMouseEnter={cancelPendingClose}
          onMouseLeave={schedulePendingClose}
        >
          <div className="px-1 pb-2 text-[11px]" style={{ color: 'var(--text-muted)' }}>
            待提交成员 · {pendingMembers.length}
          </div>
          <div className="flex flex-col gap-1">
            {pendingMembers.map((m) => (
              <div key={m.userId} className="flex items-center gap-2 px-1 py-1 rounded-md surface-row">
                <UserAvatar
                  src={resolveAvatarUrl({ avatarFileName: m.avatarFileName })}
                  alt={m.userName || m.userId}
                  className="w-6 h-6 rounded-full object-cover flex-none"
                />
                <span className="text-[12px] truncate" style={{ color: 'var(--text-primary)' }}>
                  {m.userName || m.userId}
                </span>
                {m.role === ReportTeamRole.Deputy && (
                  <span className="ml-auto text-[10px] px-1.5 py-0.5 rounded-full" style={{ color: 'var(--text-muted)', background: 'var(--bg-tertiary)' }}>副</span>
                )}
              </div>
            ))}
          </div>
        </div>,
        document.body
      )}
    </div>
  );
}
