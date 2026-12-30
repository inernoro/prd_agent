import { useShallow } from 'zustand/react/shallow';
import './mobile-report.css';
import { MobilePageTitle } from '@/components/mobile/pageTitle';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { ReportChoiceRows } from './components/MobileReportControls';
import { useContext, useLayoutEffect, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useSearchParams } from 'react-router-dom';
import { FileText, Users, Settings, RefreshCw, CalendarCheck, CalendarRange } from 'lucide-react';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { GlassCard } from '@/components/design/GlassCard';
import { TabBar } from '@/components/design/TabBar';
import { Button } from '@/components/design/Button';
import { useReportAgentStore } from '@/stores/reportAgentStore';
import { useAuthStore } from '@/stores/authStore';
import { ReportMainView } from './components/ReportMainView';
import { TeamDashboard } from './components/TeamDashboard';
import { SettingsPanel } from './components/SettingsPanel';
import { DailyLogInline } from './components/DailyLogInline';
import { MonthlyReportListView } from './monthly/MonthlyReportListView';
import { ZoomControl, ZOOM_SCALE, type ZoomLevel } from './components/ZoomControl';
import { ThemeControl } from './components/ThemeControl';
import { getMyDefaultTab } from '@/services';
import type { DefaultTabKey } from '@/services/contracts/reportAgent';
import { useIsMobile } from '@/hooks/useBreakpoint';

const ZOOM_STORAGE_KEY = 'report-agent:zoom';

function readZoomFromStorage(): ZoomLevel {
  if (typeof window === 'undefined') return 'normal';
  const raw = window.sessionStorage.getItem(ZOOM_STORAGE_KEY);
  if (raw === 'large' || raw === 'extra') return raw;
  return 'normal';
}

/**
 * v3.0 周报系统 — 奥卡姆剃刀重设计
 *
 * 8 tabs → 3 tabs:
 *   周报 = 我的周报 + 每日打点 + 数据统计 (合并为一个完整工作区)
 *   团队 = 团队面板（区分我管理/我加入）
 *   设置 = 我的数据源 + 模板管理 + 团队管理 + 数据源管理 (一次性配置)
 */
export default function ReportAgentPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const location = useLocation();
  const appliedTarget = useRef<{ tab: string; key: string } | null>(null);
  const notificationId = location.state?.notificationId;
  const requestedTab = searchParams.get('tab');
  const {
    loading,
    teamsLoaded,
    error,
    activeTab,
    setActiveTab,
    setSelectedReportId,
    setShowReportEditor,
    showReportEditor,
    loadAll,
    teams,
  } = useReportAgentStore(useShallow((s) => ({ loading: s.loading, teamsLoaded: s.teamsLoaded, error: s.error, activeTab: s.activeTab, setActiveTab: s.setActiveTab, setSelectedReportId: s.setSelectedReportId, setShowReportEditor: s.setShowReportEditor, showReportEditor: s.showReportEditor, loadAll: s.loadAll, teams: s.teams })));

  const userId = useAuthStore((s) => s.user?.userId);
  const isMobile = useIsMobile();
  const [zoom, setZoom] = useState<ZoomLevel>(readZoomFromStorage);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    window.sessionStorage.setItem(ZOOM_STORAGE_KEY, zoom);
  }, [zoom]);
  const hasTeamWorkspace = useMemo(() => {
    if (!userId) return false;
    return teams.some((t) => {
      const role = t.myRole ?? (t.leaderUserId === userId ? 'leader' : undefined);
      return !!role;
    });
  }, [teams, userId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  // 自定义登录页偏好仅在「从外部进入」时应用一次：
  //   - 用户在周报 Agent 内部 navigate（如打开周报详情子路由 → back 回来）：保持当前 tab，不强制跳转
  //   - 用户从其他 Agent / 首页 / 直接刷新进入 `/report-agent`：应用偏好
  // 用 sessionStorage 标记本次浏览会话已经登录过周报 Agent，离开 `/report-agent` 主路径（包含所有子路由）时清除。
  // 这样能精确区分「外部进入」与「内部跳转/back」，避免 location.key 每次 navigate 变化导致的误触发。
  const [defaultTabPref, setDefaultTabPref] = useState<DefaultTabKey | null | undefined>(undefined);
  useEffect(() => {
    let active = true;
    void getMyDefaultTab().then(res => {
      const initial = res.success ? res.data?.tab ?? null : null;
      if (active) setDefaultTabPref(prev => prev === undefined ? initial : prev);
    }).catch(() => {
      if (active) setDefaultTabPref(prev => prev ?? null);
    });
    return () => { active = false; };
  }, []);
  useEffect(() => {
    // 通知的明确目标优先于用户的通用落地偏好，已有报告编辑器由 report query 恢复。
    if (requestedTab === 'report' || requestedTab === 'team' || requestedTab === 'dailyLog') {
      const previous = appliedTarget.current;
      if (!previous || previous.tab !== requestedTab || (notificationId && previous.key !== location.key)) {
        appliedTarget.current = { tab: requestedTab, key: location.key };
        window.sessionStorage.setItem('report-agent:session-landed', '1');
        setActiveTab(requestedTab);
      }
      return;
    }
    appliedTarget.current = null;
    if (!teamsLoaded) return;
    if (defaultTabPref === undefined) return; // 等偏好拉完
    if (typeof window === 'undefined') return;
    const SESSION_KEY = 'report-agent:session-landed';
    const landed = window.sessionStorage.getItem(SESSION_KEY) === '1';
    if (landed) return; // 本会话已经登录过周报 Agent，保持当前 tab（处理子路由 back 等内部跳转）
    window.sessionStorage.setItem(SESSION_KEY, '1');
    if (defaultTabPref) {
      setActiveTab(defaultTabPref);
    } else {
      setActiveTab(hasTeamWorkspace ? 'team' : 'report');
    }
  }, [teamsLoaded, hasTeamWorkspace, setActiveTab, defaultTabPref, requestedTab, location.key, notificationId]);

  // 离开周报 Agent（包括所有子路由 `/report-agent/*`）时清除会话标记，
  // 这样用户从其他 Agent 切回来才会再次被视为「外部进入」并应用偏好。
  useEffect(() => {
    return () => {
      if (typeof window === 'undefined') return;
      // unmount 时 react-router 已切到新 location；只有真正离开 /report-agent 主路径或子路由时才清除。
      // 用 `=== '/report-agent' || startsWith('/report-agent/')` 严格匹配，避免 /report-agent2 等假阳性命中。
      const pn = window.location.pathname;
      const stillInReportAgent = pn === '/report-agent' || pn.startsWith('/report-agent/');
      if (!stillInReportAgent) {
        window.sessionStorage.removeItem('report-agent:session-landed');
        // 编辑对象由 report 参数恢复，离开后不把“正在编辑”带到下次首页点周报。
        setShowReportEditor(false);
        setSelectedReportId(null);
      }
    };
  }, [setShowReportEditor, setSelectedReportId]);

  // 兼容旧 tab key —— 如果用户通过外部导航到旧 tab, 映射到新 tab
  useEffect(() => {
    const oldToNew: Record<string, string> = {
      'my-reports': 'report',
      'daily-log': 'dailyLog',
      'my-sources': 'settings',
      'trends': 'report',
      'templates': 'settings',
      'teams': 'settings',
      'data-sources': 'settings',
      'team-dashboard': 'team',
    };
    if (oldToNew[activeTab]) {
      setActiveTab(oldToNew[activeTab] as typeof activeTab);
    }
  }, [activeTab, setActiveTab]);

  // 切换离开“周报”标签时，重置编辑态，避免再次回到周报时直接落在创建页
  useEffect(() => {
    if (activeTab === 'report' || !showReportEditor) return;
    setShowReportEditor(false);
    setSelectedReportId(null);
  }, [activeTab, setSelectedReportId, setShowReportEditor, showReportEditor]);

  const tabItems = useMemo(() => {
    const items = [
      { key: 'dailyLog', label: '日常记录', icon: <CalendarCheck size={14} /> },
      { key: 'report', label: '周报', icon: <FileText size={14} /> },
      { key: 'monthly', label: '月报', icon: <CalendarRange size={14} /> },
    ];
    if (hasTeamWorkspace) {
      items.push({ key: 'team', label: '团队', icon: <Users size={14} /> });
    }
    items.push({ key: 'settings', label: '设置', icon: <Settings size={14} /> });
    return items;
  }, [hasTeamWorkspace]);

  const usageGuideActions = (
    <div className="flex items-center gap-2 ml-auto">
      <ZoomControl value={zoom} onChange={setZoom} />
      <ThemeControl />
    </div>
  );

  // Resolve current tab — default to 'report' if current tab not in items
  const currentTab = tabItems.find((t) => t.key === activeTab) ? activeTab : 'report';

  const setHeader = useContext(MobilePageTitle);
  const [sectionsOpen, setSectionsOpen] = useState(false);
  const title = tabItems.find(item => item.key === currentTab)?.label ?? '周报';
  const editorOpen = currentTab === 'report' && showReportEditor;
  // 前进、通知或换到另一个栏目时，旧页面打开的菜单不能跟到新页面。
  useLayoutEffect(() => { setSectionsOpen(false); }, [editorOpen, currentTab, isMobile, location.key]);
  useLayoutEffect(() => {
    if (!isMobile || !setHeader) return;
    setHeader({
      title,
      switcher: editorOpen ? undefined : {
        label: `切换报告栏目，当前${title}`, run: () => setSectionsOpen(true), expanded: sectionsOpen,
      },
    });
    return () => setHeader(null);
  }, [isMobile, setHeader, title, sectionsOpen, editorOpen]);

  const handleDefaultTabChange = (tab: DefaultTabKey) => {
    // 保存的是下次进入时的栏目。初始请求晚到或跨过手机断点时，都留在当前设置页。
    window.sessionStorage.setItem('report-agent:session-landed', '1');
    setDefaultTabPref(tab);
  };

  const selectTab = (key: string) => {
    setSectionsOpen(false);
    setActiveTab(key as typeof activeTab);
    if (searchParams.has('tab') || (key !== 'report' && searchParams.has('report'))) {
      const next = new URLSearchParams(searchParams);
      next.delete('tab');
      if (key !== 'report') next.delete('report');
      setSearchParams(next, { replace: true });
    }
  };

  return (
    <div className="mobile-report h-full min-h-0 min-w-0 flex flex-col md:gap-4">
      {isMobile && setHeader ? (
        <MobileBottomSheet open={sectionsOpen && !editorOpen} onClose={() => setSectionsOpen(false)} title="报告栏目">
          <ReportChoiceRows items={tabItems} value={currentTab} onChange={selectTab} />
        </MobileBottomSheet>
      ) : (
        <TabBar items={tabItems} activeKey={currentTab} onChange={selectTab} actions={isMobile ? undefined : usageGuideActions} />
      )}

      {error && (
        <GlassCard className="py-2 px-3">
          <div className="flex items-center justify-between">
            <div className="text-[12px]" style={{ color: 'var(--text-secondary)' }}>{error}</div>
            <Button variant="secondary" size="sm" onClick={() => loadAll()}>
              <RefreshCw size={12} /> 重试
            </Button>
          </div>
        </GlassCard>
      )}

      {loading && !error && (
        <GlassCard className="py-3 px-3">
          <div className="text-[12px] flex items-center gap-2" style={{ color: 'var(--text-secondary)' }}>
            <MapSpinner size={12} />
            加载中...
          </div>
        </GlassCard>
      )}

      <div
        className="flex-1 min-h-0 min-w-0 max-md:overflow-y-auto max-md:overscroll-contain"
        style={{ zoom: isMobile ? undefined : ZOOM_SCALE[zoom] }}
      >
        {currentTab === 'dailyLog' && <DailyLogInline />}
        {currentTab === 'report' && <ReportMainView />}
        {currentTab === 'monthly' && <MonthlyReportListView />}
        {currentTab === 'team' && <TeamDashboard />}
        {currentTab === 'settings' && <SettingsPanel defaultTab={defaultTabPref === null ? hasTeamWorkspace ? 'team' : 'report' : defaultTabPref} onDefaultTabChange={handleDefaultTabChange} />}
      </div>
    </div>
  );
}
