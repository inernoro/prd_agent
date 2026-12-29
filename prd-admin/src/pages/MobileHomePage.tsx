import { DaylightSwitch } from '@/components/ui/DaylightSwitch';
import { MobileToolShortcuts } from '@/components/mobile/MobileToolShortcuts';
import { useContext, useImperativeHandle, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowRight, ChevronRight, GraduationCap, Landmark, Moon, Share2, Sun } from 'lucide-react';
import mountain from '@/assets/shanye/mountain.jpg';
import { AgentCardArtwork, getAgentCardTask, hasAgentCardArtwork } from '@/components/agent-shell/AgentCardArtwork';
import { AppGrid, HomeIcon } from '@/components/mobile/AppIcon';
import { MobileBottomSheet } from '@/components/mobile/MobileBottomSheet';
import { ColleagueWorks } from '@/components/showcase/ColleagueWorks';
import { useColleagueWorks } from '@/components/showcase/useColleagueWorks';
import { MobileHomeDock } from '@/components/mobile/createSlot';
import { accentFor } from '@/lib/agentAccent';
import { HOME_APPS, type MobileEntry } from '@/lib/mobileEntries';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { transitionThemeMode } from '@/lib/themeTransition';
import { useTrackedNavigate } from '@/lib/useTrackedNavigate';
import type { RecentWorkItemDto } from '@/services';
import { useAuthStore } from '@/stores/authStore';
import { useMobileThemeStore, useResolvedThemeMode } from '@/stores/mobileThemeStore';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';
import { VideoShelf } from '@/pages/video-library/VideoShelf';
import { EditApps, QuickCreate, useHomeApps } from './mobile-home/HomeApps';
import { homeMetrics, metricText, MiniBars, StatsDetail } from './mobile-home/HomeStats';
import { formatRelativeTime, recentAgentMetaFor, useMobileHomeData } from './mobile-home/shared';
import './mobile-home/mobile-home.css';

const MORE_ROWS = [
  { title: '智识殿堂', route: '/library', Icon: Landmark },
  { title: '学习中心', route: '/learning-center', Icon: GraduationCap },
  { title: '我的分享', route: '/my/shares', Icon: Share2 },
];

const FEED_APPS = {
  'visual-workspace': 'visual-agent',
  'literary-workspace': 'literary-agent',
  defect: 'defect-agent',
  'prd-session': 'document-store',
};

type Sheet = '最近工作' | '我的动态' | '编辑常用应用' | '浏览应用' | '快速创建' | '近 7 日用量';

export default function MobileHomePage() {
  const userId = useAuthStore((s) => s.user?.userId);
  return userId ? <Home key={userId} userId={userId} /> : null;
}

function Home({ userId }: { userId: string }) {
  const openRoute = useTrackedNavigate();
  const data = useMobileHomeData();
  const apps = useHomeApps(userId);
  const colleagueWorks = useColleagueWorks(4);
  const setThemeMode = useMobileThemeStore((st) => st.setMode);
  const isDark = useResolvedThemeMode() === 'dark';
  const scroll = useRef<HTMLDivElement>(null);
  // 退出动效结束前保留内容高度，避免关闭时面板先塌成一行。
  const [sheet, setSheet] = useState<Sheet>();
  const [open, setOpen] = useState(false);
  function showSheet(next: Sheet) {
    setSheet(next);
    setOpen(true);
  }
  const [metric, setMetric] = useState(0);
  const lead = data.recentWork[0];
  const { canOpen } = apps;
  const agents = useMemo(
    () => BUILTIN_TOOLS.filter((t) => !t.wip && t.routePath && hasAgentCardArtwork(t.agentKey)
      && resolveMobileCompat(t.routePath)?.level !== 'pc-only' && canOpen(t.routePath)
      && !HOME_APPS.some((a) => a.route.split('?')[0] === t.routePath)
      && !MORE_ROWS.some((row) => row.route === t.routePath)).slice(0, 6),
    [canOpen],
  );
  const stats = homeMetrics(data.stats);
  const statsUnavailable = data.statsFailed && !data.stats;
  const feedNotice = data.feedFailed
    ? (data.feed.length === 0 ? '动态暂时取不到（网络或服务不可用）。' : '没能刷新，这份是上一次取到的。')
    : data.feedDegraded
      ? (data.feed.length === 0 ? '动态暂时取不到（部分来源不可用）。' : '有来源没取到，这份可能不全。')
      : null;

  const browse = () => showSheet('浏览应用');
  const dock = useContext(MobileHomeDock);
  useImperativeHandle(dock, () => ({
    browse, create: () => showSheet('快速创建'), scrollTop: () => scroll.current?.scrollTo(0, 0),
  }));
  const edit = () => showSheet('编辑常用应用');
  function showStats(index: number) {
    setMetric(index);
    showSheet('近 7 日用量');
  }
  function openApp(app: MobileEntry) {
    openRoute(app.route, { id: app.key, agentKey: app.key, name: app.title });
  }
  function resume(item: RecentWorkItemDto) {
    openRoute(item.route, { id: item.agentKey, agentKey: item.agentKey, name: recentAgentMetaFor(item.agentKey).label });
  }

  const feed = data.feed.map((item) => {
    const key = FEED_APPS[item.type];
    const label = HOME_APPS.find((app) => app.key === key)?.title;
    return (
      <WorkRow key={item.id} icon={key} title={item.title} onClick={() => openRoute(item.navigateTo)}
        meta={[label, formatRelativeTime(item.updatedAt)].filter(Boolean).join(' · ')} />
    );
  });

  return (
    <>
      <div ref={scroll} className="mobile-home no-scrollbar">
        <Section title={lead || data.recentLoading || data.recentFailed ? '继续上次' : '开始工作'}
          action={lead ? { label: '最近工作', onClick: () => showSheet('最近工作') } : undefined}>
          <button type="button" className="mh-block mh-work" disabled={data.recentLoading}
            onClick={() => lead ? resume(lead) : data.recentFailed ? data.reloadRecent() : browse()}>
            <img src={mountain} alt="" />
            <span>
              {lead ? <>
                <small>{recentAgentMetaFor(lead.agentKey).label} · {formatRelativeTime(lead.lastActiveAt)}</small>
                <b>{lead.title || '未命名工作'}</b>
                {lead.progressLabel && <small>{lead.progressLabel}</small>}
                <Progress value={lead.progress} />
              </> : <b>{data.recentLoading ? '正在读取最近工作…' : data.recentFailed ? '暂时取不到最近工作' : '选择一个应用'}</b>}
              {!data.recentLoading && <span className="mh-pill">{lead ? '继续' : data.recentFailed ? '重试' : '浏览应用'}<ArrowRight size={15} /></span>}
            </span>
          </button>
        </Section>

        {apps.favorites.length > 0 && <Section title="常用应用" action={{ label: '编辑', onClick: edit }}>
          <AppGrid illustrated items={apps.favorites} onOpen={openApp} unread={data.changelogUnread} />
          {apps.temporary && <p className="mh-note">浏览器没有保存本次调整，刷新后会恢复。</p>}
        </Section>}

        {(data.stats || statsUnavailable) && (
          <Section title="近 7 日" action={data.stats ? { label: '详情', onClick: () => showStats(0) } : undefined}>
            <div className="mh-block mh-stats">
              {stats.map((item, index) => (
                <button key={item.label} type="button" data-metric={index} disabled={statsUnavailable} onClick={() => showStats(index)}>
                  <small>{item.label}</small>
                  <strong>{metricText(item.value)}</strong>
                  <MiniBars series={item.series} />
                </button>
              ))}
            </div>
            {data.statsFailed && (
              <p className="mh-note">{statsUnavailable ? '用量暂时取不到（网络或服务不可用）。' : '这份用量可能不是最新。'}<button type="button" onClick={data.reload}>重试</button></p>
            )}
          </Section>
        )}

        <Section title="我的动态" action={feed.length ? { label: '全部', onClick: () => showSheet('我的动态') } : undefined}>
          {data.feed.length === 0 && feedNotice ? (
            <p className="mh-note">{feedNotice}<button type="button" onClick={data.reload}>重试</button></p>
          ) : data.feed.length === 0 ? (
            <p className="mh-note">{data.loading ? '正在读取你的动态…' : '生成配图、创作文章或提交缺陷后，动态会出现在这里'}</p>
          ) : feed.slice(0, 4)}
          {feedNotice && data.feed.length > 0 && (
            <p className="mh-note">{feedNotice}<button type="button" onClick={data.reload}>重试</button></p>
          )}
        </Section>

        {apps.more.length > 0 && <Section title="更多应用" action={{ label: '全部', onClick: browse }}>
          <AppGrid illustrated items={apps.more} onOpen={openApp} unread={data.changelogUnread} />
        </Section>}

        {/* 作品详情独立于列表加载，刷新、前进时即使列表为空也能恢复。 */}
        <ColleagueWorks items={colleagueWorks ?? []} renderList={(list) => (
          colleagueWorks?.length === 0 ? null : (
            <Section title="大家最近做的" action={{ label: '作品广场', onClick: () => openRoute('/showcase') }}>
              {colleagueWorks ? list : <p className="mh-note">正在看看大家在做什么…</p>}
            </Section>
          )
        )} />
        <VideoShelf scope="showcase" compact hideWhenEmpty className="mh-section" />

        {agents.length > 0 && (
          <Section title="试试这些智能体" action={{ label: '全部', onClick: () => openRoute('/ai-toolbox') }}>
            <div className="mh-shelf no-scrollbar">
              {agents.map((t) => (
                <button key={t.id} type="button" onClick={() => openRoute(t.routePath!, { id: t.id, agentKey: t.agentKey, name: t.name, icon: t.icon })}>
                  <span className="mh-shelf-art"><AgentCardArtwork agentKey={t.agentKey} tint={accentFor(t.agentKey).from} /></span>
                  <span className="mh-row-title">{t.name}</span>
                  <span className="mh-row-meta">{getAgentCardTask(t.agentKey)}</span>
                </button>
              ))}
            </div>
          </Section>
        )}

        <Section title="更多">
          <div className="mh-block">
            {MORE_ROWS.filter((row) => canOpen(row.route)).map((row) => (
              <button key={row.route} type="button" className="mh-row" onClick={() => openRoute(row.route)}>
                <row.Icon size={18} />
                <span className="mh-row-title flex-1">{row.title}</span>
                <ChevronRight size={16} />
              </button>
            ))}
            <div className="mh-row">
              {isDark ? <Moon size={18} /> : <Sun size={18} />}
              <span className="mh-row-title flex-1">外观</span>
              <DaylightSwitch compact dark={isDark} onSelectMode={(mode, event) =>
                transitionThemeMode({ mode, pathname: window.location.pathname, origin: event, commit: setThemeMode })} />
            </div>
          </div>
        </Section>
      </div>

      <MobileBottomSheet variant="home" open={open} title={sheet} onClose={() => setOpen(false)}>
        {sheet === '浏览应用' && <>
          <AppGrid illustrated items={apps.available} onOpen={openApp} unread={data.changelogUnread} />
          <button type="button" className="mh-primary" onClick={edit}>编辑常用应用</button>
          <button type="button" className="mh-link" onClick={() => openRoute('/ai-toolbox')}>全部工具<ChevronRight size={16} /></button>
        </>}
        {sheet === '编辑常用应用' && <EditApps items={apps.available} favorites={apps.favorites} onSave={(keys) => { apps.save(keys); setOpen(false); }} />}
        {sheet === '快速创建' && <>
          <QuickCreate canOpen={canOpen} onOpen={openApp} />
          <MobileToolShortcuts onClose={() => setOpen(false)} />
        </>}
        {sheet === '近 7 日用量' && data.stats && <StatsDetail stats={data.stats} initial={metric} />}
        {sheet === '最近工作' && <div className="mh-block">{data.recentWork.map((item) => (
          <WorkRow key={item.route} title={item.title} icon={item.agentKey} progress={item.progress} onClick={() => resume(item)}
            meta={[HOME_APPS.find((app) => app.key === item.agentKey)?.title ?? recentAgentMetaFor(item.agentKey).label, item.progressLabel, formatRelativeTime(item.lastActiveAt)].filter(Boolean).join(' · ')} />
        ))}</div>}
        {sheet === '我的动态' && <>
          {feedNotice && <p>{feedNotice}</p>}
          <div className="mh-block">{feed}</div>
          <button type="button" className="mh-primary" onClick={() => openRoute('/my-assets')}>我的资产</button>
        </>}
      </MobileBottomSheet>
    </>
  );
}

function Progress({ value }: { value?: number | null }) {
  if (value == null) return null;
  return <progress className="mh-progress" aria-label="工作进度" value={value} max={1} />;
}

function WorkRow({ icon, title, meta, progress, onClick }: {
  icon: string; title: string; meta: string; progress?: number | null; onClick: () => void;
}) {
  return (
    <button type="button" className="mh-row" onClick={onClick}>
      <HomeIcon entryKey={icon} size={38} />
      <span className="min-w-0 flex-1">
        <span className="mh-row-title">{title || '未命名工作'}</span>
        <span className="mh-row-meta">{meta}</span>
        <Progress value={progress} />
      </span>
      <ChevronRight size={16} />
    </button>
  );
}

function Section({ title, action, children }: {
  title: string; action?: { label: string; onClick: () => void }; children: ReactNode;
}) {
  return (
    <section className="mh-section" aria-label={title}>
      <div className="mh-heading">
        <h2>{title}</h2>
        {action && <button type="button" onClick={action.onClick}>{action.label}<ChevronRight size={14} /></button>}
      </div>
      {children}
    </section>
  );
}
