/**
 * 移动端首页（<768px）。
 *
 * 创作与托管 → 继续上次 → 常用应用 → 大家最近做的 → 近 7 日 → 别人在做什么 → 更多。
 * 创作入口位置固定，最近工作到达时不会把用户正要点的入口挤走。
 * 全部真实数据（useMobileHomeData / BUILTIN_TOOLS），取不到就说取不到，不拿 0 充数。
 */
import type { ReactNode } from 'react';
import { useMemo } from 'react';
import {
  ChevronRight,
  FolderOpen,
  GraduationCap,
  Landmark,
  Library,
  Megaphone,
  Moon,
  Share2,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { AgentCardArtwork, getAgentCardTask, hasAgentCardArtwork } from '@/components/agent-shell/AgentCardArtwork';
import { ColleagueWorks } from '@/components/showcase/ColleagueWorks';
import { useColleagueWorks } from '@/components/showcase/useColleagueWorks';
import { AppGrid, AppIcon } from '@/components/mobile/AppIcon';
import { accentFor } from '@/lib/agentAccent';
import { isMobileCreationTool, MOBILE_APPS, mobileCreationTools, type MobileEntry } from '@/lib/mobileEntries';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { transitionThemeMode } from '@/lib/themeTransition';
import { useTrackedNavigate } from '@/lib/useTrackedNavigate';
import { VideoShelf } from '@/pages/video-library/VideoShelf';
import { useAuthStore } from '@/stores/authStore';
import { useMobileThemeStore, useResolvedThemeMode } from '@/stores/mobileThemeStore';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';
import {
  formatCompactNumber,
  formatRelativeTime,
  normalizeFeedTitle,
  recentAgentMetaFor,
  useMobileHomeData,
} from '@/pages/mobile-home/shared';
import '@/pages/mobile-home/mobile-home.css';

/** 偶尔才去的地方。藏书阁在手机上只有这里能进（2026-09-11 视觉验收记的 P1），不能去掉。 */
const MORE_ROWS: Array<{ key: string; title: string; route: string; Icon: LucideIcon }> = [
  { key: 'changelog', title: '更新中心', route: '/changelog', Icon: Megaphone },
  { key: 'bookshelf', title: '藏书阁', route: '/bookshelf', Icon: Library },
  { key: 'library', title: '智识殿堂', route: '/library', Icon: Landmark },
  { key: 'learning-center', title: '学习中心', route: '/learning-center', Icon: GraduationCap },
  { key: 'my-assets', title: '我的资产', route: '/my-assets', Icon: FolderOpen },
  { key: 'my-shares', title: '我的分享', route: '/my/shares', Icon: Share2 },
];

export default function MobileHomePage() {
  // 打开智能体一律走带记账的出口，否则手机上的启动不计入「你常用的」
  const openRoute = useTrackedNavigate();
  const permissions = useAuthStore((s) => s.permissions);
  const isRoot = useAuthStore((s) => s.isRoot);
  const creation = mobileCreationTools(BUILTIN_TOOLS, permissions, isRoot);
  const openApp = (app: MobileEntry) => openRoute(app.route, { id: app.key, agentKey: app.key, name: app.title });
  const data = useMobileHomeData();
  const colleagueWorks = useColleagueWorks(4);
  const setThemeMode = useMobileThemeStore((st) => st.setMode);
  // 用解析后的明暗，不用偏好本身：选了「随系统」时偏好既不是 dark 也不是 light
  const isDark = useResolvedThemeMode() === 'dark';

  const recent = data.recentWork.slice(0, 3);
  // 能直接用、手机上能用、上面两行里没有的智能体
  const agents = useMemo(
    () => BUILTIN_TOOLS.filter((t) => !t.wip && t.routePath && hasAgentCardArtwork(t.agentKey)
      && resolveMobileCompat(t.routePath)?.level !== 'pc-only'
      && !isMobileCreationTool(t)
      && !MOBILE_APPS.some((a) => a.route === t.routePath)
      && !MORE_ROWS.some((row) => row.route === t.routePath)).slice(0, 6),
    [],
  );

  // 近 7 日：聚合数 + 真实按日序列（后端 /api/mobile/stats 的 daily，按用户时区切日）
  const daily = data.stats?.daily ?? [];
  const stats = [
    { label: 'AI 调用', value: data.stats?.aiCalls ?? 0, series: daily.map((d) => d.aiCalls ?? 0) },
    { label: '生图', value: data.stats?.imageGenerations ?? 0, series: daily.map((d) => d.imageGenerations) },
    { label: '缺陷', value: data.stats?.defects ?? 0, series: daily.map((d) => d.defects ?? 0) },
    { label: 'Token', value: data.stats?.totalTokens ?? 0, series: daily.map((d) => d.tokens) },
  ];
  // 取不到 ≠ 为零。服务挂了还显示四个 0，等于当着老用户面说他什么都没干过（判据在 lib/homePulse）。
  const statsUnavailable = data.statsFailed && !data.stats;
  const showStats = data.statsFailed || stats.some((s) => s.value > 0);
  // 三种「不正常」各有出口，且都不能被说成空态
  const feedNotice = data.feedFailed
    ? (data.feed.length === 0 ? '动态暂时取不到（网络或服务不可用）。' : '没能刷新，这份是上一次取到的。')
    : data.feedDegraded
      ? (data.feed.length === 0 ? '动态暂时取不到（部分来源不可用）。' : '有来源没取到，这份可能不全。')
      : null;

  return (
    <div className="mobile-home no-scrollbar">
      {creation.length > 0 && (
        <nav className="mx-auto mb-5 flex max-w-[720px] gap-3" aria-label="创作与托管">
          {creation.map(({ app }) => (
            <button key={app.key} type="button" data-mobile-entry={app.key} onClick={() => openApp(app)}
              className="mh-block flex min-h-14 min-w-0 flex-1 items-center justify-center gap-2 text-[15px] font-medium active:opacity-60">
              <AppIcon Icon={app.Icon} hue={app.hue} size={36} inCard />
              {app.title}
            </button>
          ))}
        </nav>
      )}
      {recent.length > 0 && (
        <Section title="继续上次">
          <div className="mh-block">
            {recent.map((item, index) => {
              const meta = recentAgentMetaFor(item.agentKey);
              return (
                <button key={`${item.route}-${item.lastActiveAt}-${item.progressLabel ?? ''}`} type="button" className="mh-row" data-lead={index === 0 || undefined}
                  onClick={() => openRoute(item.route, { id: item.agentKey, agentKey: item.agentKey, name: meta.label })}>
                  <AppIcon Icon={meta.Icon} hue={meta.hue} size={40} inCard />
                  <span className="min-w-0 flex-1">
                    <span className="mh-row-title">{item.title || '未命名工作'}</span>
                    <span className="mh-row-meta">{[meta.label, item.progressLabel, formatRelativeTime(item.lastActiveAt)].filter(Boolean).join(' · ')}</span>
                    {/* 只有带状态机的条目有 progress（如缺陷），没有就不画 */}
                    {index === 0 && item.progress != null && (
                      <span aria-hidden className="mh-progress"><span style={{ width: `${Math.round(Math.max(0, Math.min(1, item.progress)) * 100)}%` }} /></span>
                    )}
                  </span>
                  <ChevronRight size={16} className="shrink-0 text-token-muted" />
                </button>
              );
            })}
          </div>
        </Section>
      )}

      <Section title="常用应用" headless={recent.length === 0}>
        <AppGrid items={MOBILE_APPS} onOpen={openApp} />
      </Section>

      {/* 自己做过的事上面已经有了；还没有人公开作品时才退回自己的动态 */}
      {colleagueWorks === null || colleagueWorks.length > 0 ? (
        <Section title="大家最近做的" action={{ label: '作品广场', onClick: () => openRoute('/showcase') }}>
          {colleagueWorks ? <ColleagueWorks items={colleagueWorks} /> : <p className="mh-note">正在看看大家在做什么…</p>}
        </Section>
      ) : <Section title="我的动态" action={data.feed.length > 0 ? { label: '全部', onClick: () => openRoute('/my-assets') } : undefined}>
        {data.feed.length === 0 && feedNotice ? (
          <p className="mh-note">{feedNotice}<button type="button" onClick={data.reload}>重试</button></p>
        ) : data.feed.length === 0 ? (
          <p className="mh-note">{data.loading ? '正在读取你的动态…' : '生成配图、创作文章或提交缺陷后，动态会出现在这里'}</p>
        ) : data.feed.slice(0, 4).map((item) => (
          <button key={item.id} type="button" className="mh-line" onClick={() => openRoute(item.navigateTo)}>
            <span className="min-w-0 flex-1 truncate">{normalizeFeedTitle(item)}</span>
            <span className="shrink-0 text-[12px] text-token-muted">{formatRelativeTime(item.updatedAt)}</span>
          </button>
        ))}
        {/* 留着上一轮的列表时也得说清它是旧的 */}
        {feedNotice && data.feed.length > 0 && (
          <p className="mh-note">{feedNotice}<button type="button" onClick={data.reload}>重试</button></p>
        )}
      </Section>}

      {showStats && (
        <Section title="近 7 日">
          <div className="mh-stats">
            {stats.map((s) => (
              <div key={s.label} title={statsUnavailable ? '用量数据没取到，不代表用量为零' : undefined}>
                <strong>{statsUnavailable ? '--' : formatCompactNumber(s.value)}</strong>
                <MiniBars series={s.series} />
                <span>{s.label}</span>
              </div>
            ))}
          </div>
          {/* 两个端点各自成败，用量单独挂了也要能自己救回来 */}
          {data.statsFailed && (
            <p className="mh-note">{statsUnavailable ? '用量暂时取不到（网络或服务不可用）。' : '这份用量可能不是最新。'}<button type="button" onClick={data.reload}>重试</button></p>
          )}
        </Section>
      )}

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
          {MORE_ROWS.map((row) => (
            <button key={row.key} type="button" className="mh-row" onClick={() => openRoute(row.route)}>
              <row.Icon size={18} className="shrink-0 text-token-secondary" />
              <span className="mh-row-title flex-1">{row.title}</span>
              {row.key === 'changelog' && data.changelogUnread > 0 && <span className="text-[13px] text-token-muted">{data.changelogUnread} 条新内容</span>}
              <ChevronRight size={16} className="shrink-0 text-token-muted" />
            </button>
          ))}
          <button type="button" className="mh-row" aria-label={isDark ? '切换到浅色' : '切换到暗色'}
            onClick={(event) => transitionThemeMode({ mode: isDark ? 'light' : 'dark', pathname: window.location.pathname, origin: event, commit: setThemeMode })}>
            {isDark ? <Moon size={18} className="shrink-0 text-token-secondary" /> : <Sun size={18} className="shrink-0 text-token-secondary" />}
            <span className="mh-row-title flex-1">外观</span>
            <span className="text-[13px] text-token-muted">{isDark ? '深色' : '浅色'}</span>
          </button>
        </div>
      </Section>
    </div>
  );
}

/** 七天七根，从底部升起；平方根缩放让小值也看得见。真实数据，没有就不画。 */
function MiniBars({ series }: { series: number[] }) {
  const max = Math.max(...series, 0);
  if (max === 0) return <i aria-hidden className="mh-bars" />;
  return (
    <i aria-hidden className="mh-bars">
      {series.map((value, index) => <b key={index} style={{ height: value > 0 ? `${Math.max(16, Math.round(Math.sqrt(value / max) * 100))}%` : 2 }} data-zero={value === 0 || undefined} />)}
    </i>
  );
}

function Section({ title, action, headless = false, children }: {
  title: string;
  action?: { label: string; onClick: () => void };
  /** 它就是第一段时不写标题，图标自己说明白了 */
  headless?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="mh-section" aria-label={title}>
      {!headless && (
        <div className="mh-heading">
          <h2>{title}</h2>
          {action && <button type="button" onClick={action.onClick}>{action.label}</button>}
        </div>
      )}
      {children}
    </section>
  );
}
