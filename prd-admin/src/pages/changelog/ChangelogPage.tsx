import { Button } from '@/components/design/Button';
import { SegmentPills } from '@/components/design/SegmentPills';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles, RefreshCw, X, FileText, Github, GitCommit, Brain, Wand2, Radio, UserCheck, Bug, FileCheck2, Eye } from 'lucide-react';
import { useChangelogStore } from '@/stores/changelogStore';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { SseTypingBlock } from '@/components/sse/SseTypingBlock';
import { getChangelogGitHubLogs, getChangelogGitHubPendingReview, getChangelogGitHubHotfixes, postChangelogAiSummary } from '@/services';
import type {
  ChangelogEntry,
  ChangelogRelease,
  GitHubLinkedDefect,
  GitHubLogsView,
  GitHubPendingReviewView,
  GitHubHotfixEntry,
  GitHubHotfixesView,
} from '@/services';
import { resolveAvatarUrl, resolveNoHeadAvatarUrl } from '@/lib/avatar';
import { api } from '@/services/api';
import { useSseStream } from '@/lib/useSseStream';
import { TabBar } from '@/components/design/TabBar';
import {
  WeeklyReportsTab,
  WeeklyReportSourceChips,
  WeeklyReportSourceDialog,
} from './components/WeeklyReportsTab';
import { WeeklyReportSourcesProvider } from './components/weeklyReportSourcesContext';
import { AiNewsTimeline } from '@/components/ai-news/AiNewsTimeline';
import { groupGitHubLogsByWeek } from './lib/groupGitHubLogsByWeek';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { useReaderChromeStore } from '@/stores/readerChromeStore';


/** 改动类型的中文名；写在前面的排在筛选前面 */
const TYPE_LABELS: Record<string, string> = {
  feat: '新功能',
  fix: '修复',
  perf: '优化',
  refactor: '重构',
  docs: '文档',
  chore: '杂项',
  test: '测试',
  ci: '构建',
  build: '构建',
  release: '发布',
  security: '安全',
  ops: '运维',
  style: '样式',
  polish: '润色',
  rule: '规范',
  merge: '合并',
  revert: '回滚',
};

function typeLabel(type: string) {
  return TYPE_LABELS[type.toLowerCase()] ?? '其他';
}

function isUnarchivedRelease(release: ChangelogRelease): boolean {
  return release.version === '未发布' || release.sourceScope === 'changelog-unreleased-block';
}

interface FlatEntry extends ChangelogEntry {
  date: string;
  /** ISO 8601 秒级时间（仅 github 源可用） */
  commitTimeUtc?: string | null;
  source: 'release' | 'fragment';
  releaseVersion?: string;
}

type HistorySubtab = 'releases' | 'fragments' | 'github_logs' | 'github_pending_review' | 'hotfix';

const HISTORY_TABS: { value: HistorySubtab; label: string }[] = [
  { value: 'releases', label: '版本记录' },
  { value: 'fragments', label: '待发版' },
  { value: 'github_logs', label: '代码提交' },
  { value: 'github_pending_review', label: '待审核' },
  { value: 'hotfix', label: '缺陷修复' },
];
const HISTORY_TAB_SOURCE: Record<HistorySubtab, string> = {
  releases: '按版本查看更新说明和历史改动',
  fragments: '当前分支尚未纳入版本的改动',
  github_logs: '最近一周的提交，35 秒自动同步一次',
  github_pending_review: '还在等审核的合并请求',
  hotfix: '为同事上报的缺陷做的修复，点编号看缺陷',
};
type HistorySummaryStatus = 'idle' | 'loading' | 'ready' | 'error';

// v4：新增 repoTotalCommitCount / matched* / coAuthors 字段，bump key 使旧缓存自然失效
const GITHUB_LOGS_CACHE_KEY = 'changelog:github-logs:v4';
const GITHUB_LOGS_CACHE_TTL_MS = 5 * 60 * 1000;
/** 首屏只拉 80 条（与 visible=80 对齐），后续走 cursor 续接 */
const GITHUB_LOGS_INITIAL_FETCH = 80;
/** 续接每批拉 80 条 */
const GITHUB_LOGS_PAGE_SIZE = 80;
const GITHUB_LOGS_LIVE_POLL_MS = 35 * 1000;
const GITHUB_LOGS_NEW_HIGHLIGHT_MS = 5200;
const RELEASES_INITIAL_VISIBLE = 4;
const RELEASES_VISIBLE_STEP = 3;
const FRAGMENT_GROUPS_INITIAL_VISIBLE = 6;
const FRAGMENT_GROUPS_VISIBLE_STEP = 5;
const GITHUB_LOGS_INITIAL_VISIBLE = 80;
const GITHUB_LOGS_VISIBLE_STEP = 80;

interface GitHubLogsCachePayload {
  cachedAt: number;
  data: GitHubLogsView;
}

interface HistorySummaryResult {
  title: string;
  headline: string;
  bullets: string[];
  stats: string[];
  insight: string;
  thinkingTrace: string;
  generatedAt: number;
}

interface PublishedTimelineGroup {
  date: string;
  versionEvents: string[];
  rows: FlatEntry[];
}

function formatLocalDateValue(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function formatLocalDateTimeValue(d: Date): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${formatLocalDateValue(d)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function parseIsoDate(iso?: string | null): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatDisplayDate(date: string, commitTimeUtc?: string | null): string {
  const d = parseIsoDate(commitTimeUtc);
  return d ? formatLocalDateValue(d) : date;
}

function formatCommitDateTime(commitTimeUtc?: string | null): string | null {
  const d = parseIsoDate(commitTimeUtc);
  return d ? formatLocalDateTimeValue(d) : null;
}

function formatRelativeTime(iso?: string | null): string {
  const d = parseIsoDate(iso);
  if (!d) return '';
  const diff = Math.max(0, Date.now() - d.getTime());
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  return `${days} 天前`;
}

function readGitHubLogsCache(): GitHubLogsView | null {
  if (typeof window === 'undefined') return null;
  try {
    const raw = sessionStorage.getItem(GITHUB_LOGS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as GitHubLogsCachePayload;
    if (!parsed || typeof parsed.cachedAt !== 'number' || !parsed.data) return null;
    if (Date.now() - parsed.cachedAt > GITHUB_LOGS_CACHE_TTL_MS) {
      sessionStorage.removeItem(GITHUB_LOGS_CACHE_KEY);
      return null;
    }
    return parsed.data;
  } catch {
    return null;
  }
}

function writeGitHubLogsCache(data: GitHubLogsView) {
  if (typeof window === 'undefined') return;
  try {
    const payload: GitHubLogsCachePayload = { cachedAt: Date.now(), data };
    sessionStorage.setItem(GITHUB_LOGS_CACHE_KEY, JSON.stringify(payload));
  } catch {
    // ignore cache write failures
  }
}

function useIncrementalVisible(
  enabled: boolean,
  total: number,
  initial: number,
  step: number,
  rootRef: { current: HTMLElement | null }
) {
  const [visibleCount, setVisibleCount] = useState(initial);
  const sentinelRef = useRef<HTMLDivElement>(null);

  // 关键：total 增长（瀑布加载新批次）时**保留**当前 visibleCount，不重置回 initial，
  // 否则用户滚动到第 8 组后触发的 backend loadMore 会把视图缩回第 6 组。
  useEffect(() => {
    setVisibleCount((current) => Math.min(Math.max(current, initial), total));
  }, [enabled, initial, total]);

  useEffect(() => {
    if (!enabled || visibleCount >= total) return;
    const sentinel = sentinelRef.current;
    if (!sentinel) return;

    const observer = new IntersectionObserver(
      (entries) => {
        if (!entries.some((entry) => entry.isIntersecting)) return;
        setVisibleCount((current) => Math.min(total, current + step));
      },
      {
        root: rootRef.current,
        rootMargin: '420px 0px',
        threshold: 0.01,
      }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [enabled, rootRef, step, total, visibleCount]);

  return {
    visibleCount: Math.min(visibleCount, total),
    sentinelRef,
    hasMore: visibleCount < total,
  };
}

export default function ChangelogPage() {
  const isMobile = useIsMobile();
  // 移动端沉浸阅读：周报正文打开时 DocBrowser 接管顶栏，本页 TabBar 行让位
  const readerImmersive = useReaderChromeStore((s) => !!s.override);
  const currentWeek = useChangelogStore((s) => s.currentWeek);
  const releases = useChangelogStore((s) => s.releases);
  const loadingCurrent = useChangelogStore((s) => s.loadingCurrent);
  const loadingReleases = useChangelogStore((s) => s.loadingReleases);
  const error = useChangelogStore((s) => s.error);
  const loadCurrentWeek = useChangelogStore((s) => s.loadCurrentWeek);
  const loadMoreFragments = useChangelogStore((s) => s.loadMoreFragments);
  const loadReleases = useChangelogStore((s) => s.loadReleases);
  const loadReleaseDetail = useChangelogStore((s) => s.loadReleaseDetail);
  const markAsSeen = useChangelogStore((s) => s.markAsSeen);

  const [typeFilter, setTypeFilter] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<string>('update_center');
  const [historySubtab, setHistorySubtab] = useState<HistorySubtab>('releases');
  const [githubLogs, setGitHubLogs] = useState<GitHubLogsView | null>(() => readGitHubLogsCache());
  const [loadingGitHubLogs, setLoadingGitHubLogs] = useState(false);
  const [gitHubLogsError, setGitHubLogsError] = useState<string | null>(null);
  const [githubPendingReview, setGitHubPendingReview] = useState<GitHubPendingReviewView | null>(null);
  const [loadingGitHubPendingReview, setLoadingGitHubPendingReview] = useState(false);
  const [gitHubPendingReviewError, setGitHubPendingReviewError] = useState<string | null>(null);
  const [newGitHubLogShas, setNewGitHubLogShas] = useState<Set<string>>(() => new Set());
  const [liveFetchedAt, setLiveFetchedAt] = useState<string | null>(() => githubLogs?.fetchedAt ?? null);
  const [githubHotfixes, setGitHubHotfixes] = useState<GitHubHotfixesView | null>(null);
  const [loadingGitHubHotfixes, setLoadingGitHubHotfixes] = useState(false);
  const [gitHubHotfixesError, setGitHubHotfixesError] = useState<string | null>(null);
  const [summaryCache, setSummaryCache] = useState<Record<HistorySubtab, HistorySummaryResult | null>>({
    releases: null,
    fragments: null,
    github_logs: null,
    github_pending_review: null,
    hotfix: null,
  });
  const [summaryStatus, setSummaryStatus] = useState<Record<HistorySubtab, HistorySummaryStatus>>({
    releases: 'idle',
    fragments: 'idle',
    github_logs: 'idle',
    github_pending_review: 'idle',
    hotfix: 'idle',
  });
  const [summaryThinking, setSummaryThinking] = useState<Record<HistorySubtab, string>>({
    releases: '',
    fragments: '',
    github_logs: '',
    github_pending_review: '',
    hotfix: '',
  });
  const [summaryError, setSummaryError] = useState<Record<HistorySubtab, string | null>>({
    releases: null,
    fragments: null,
    github_logs: null,
    github_pending_review: null,
    hotfix: null,
  });
  /** 各子 tab 独立世代，避免切 tab 后先发起的请求被后一次全局 runId 误判为过期而永久卡在 loading */
  const summaryRunByTab = useRef<Record<HistorySubtab, number>>({
    releases: 0,
    fragments: 0,
    github_logs: 0,
    github_pending_review: 0,
    hotfix: 0,
  });
  const scrollRootRef = useRef<HTMLDivElement>(null);
  const githubLogsRef = useRef<GitHubLogsView | null>(githubLogs);
  const githubLogsRefreshInFlightRef = useRef(false);
  // 在途刷新期间又被请求一次（如 35s 轮询在跑时 SSE update 到达）→ 标记 pending，
  // 在途请求结束后补跑一次，避免「服务器 push 的更新被在途请求吞掉」（Bugbot #722 Medium）。
  // pendingForce 取或：保留在途期间任一次硬刷新意图，补跑不把 force=true 降级为只读重读。
  const githubLogsPendingRef = useRef(false);
  const githubLogsPendingForceRef = useRef(false);
  const refreshGitHubLogsRef = useRef<((opts?: { force?: boolean; foreground?: boolean; showError?: boolean }) => Promise<void>) | null>(null);
  const refreshGitHubPendingReviewRef = useRef<((opts?: { force?: boolean; foreground?: boolean; showError?: boolean }) => Promise<void>) | null>(null);
  const newGitHubLogClearTimerRef = useRef<number | null>(null);

  /**
   * NEW 徽章 cutoff：用户上次打开更新中心那天的 23:59:59.999。
   * useState 惰性初始化只跑一次，拿到的一定是"进入本次页面之前"的值——
   * ChangelogPage 进页后 markAsSeen() 会把 store 里的 lastSeenAt 更新为当前，
   * 但本 hook 冻结在 mount 瞬间的旧值，整场 session 稳定不变。
   */
  const [newBadgeCutoff] = useState<number | null>(() => {
    const iso = useChangelogStore.getState().lastSeenAt;
    if (!iso) return null;
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return null;
    d.setHours(23, 59, 59, 999);
    return d.getTime();
  });

  // 进入页面：瀑布式首屏三件套
  // - currentWeek 只拉 4 个日期组（daysLimit=4），更多走 loadMoreFragments 增量补
  // - releases 走 summary 模式：只元数据 + 计数，体积 <5kB；每个版本详情靠 IntersectionObserver 进入视口时按需补
  // - githubLogs 只拉首批 80 条，cursor 分页续接
  useEffect(() => {
    void loadCurrentWeek({ daysLimit: 4 });
    void loadReleases({ limit: 100, summary: true });
    markAsSeen();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // releases summary 到位后：只对【第一个版本】立刻拉详情；
  // 其余 release 走 IntersectionObserver — 滚动到可视区才拉，避免一次性 700kB 详情压栈
  //
  // 注意：不再用本地 triggeredRef 缓存「已请求」状态。SSE / 刷新会重新调用
  // loadReleases({summary:true})，把所有版本的 days 清空（entriesOmitted=true），
  // 若 ref 还记着「已请求过」就永远不会重拉，卡片留空（Bugbot #2）。
  // 改为：以 `release.entriesOmitted` 本身作为「是否需要拉」的信号；store 端
  // 用 `loadingReleaseVersions` 做并发去重，本端无需再缓存。
  useEffect(() => {
    if (!releases || (releases.releases?.length ?? 0) === 0) return;
    const firstUnarchived = (releases.releases ?? []).find(isUnarchivedRelease);
    const firstPublished = (releases.releases ?? []).find((release) => !isUnarchivedRelease(release));
    for (const release of [firstUnarchived, firstPublished]) {
      if (release?.entriesOmitted) void loadReleaseDetail(release.version);
    }
  }, [releases, loadReleaseDetail]);

  // 其他 release：IntersectionObserver 监视 data-release-version 元素，进视口才拉
  useEffect(() => {
    if (activeTab !== 'update_center' || historySubtab !== 'releases') return;
    if (!releases) return;
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const v = (entry.target as HTMLElement).dataset.releaseVersion;
          if (!v) continue;
          // 让 store 自己判断「是否需要拉」+ 并发去重（loadingReleaseVersions / entriesOmitted）
          void loadReleaseDetail(v);
        }
      },
      { rootMargin: '300px 0px', threshold: 0.01 },
    );
    const nodes = document.querySelectorAll<HTMLElement>('[data-release-version]');
    nodes.forEach((n) => observer.observe(n));
    return () => observer.disconnect();
  }, [activeTab, historySubtab, releases, loadReleaseDetail]);

  // GitHub logs：首屏拉一次 80 条让 chip 计数准确（不是 0），不进入轮询
  useEffect(() => {
    if (githubLogsRef.current) return; // sessionStorage cache 已有，跳过
    void refreshGitHubLogs({ force: false, foreground: false, showError: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 待审核 PR：首屏后台拉一次，让 chip 计数能反映尚未 merge 的修复分支。
  useEffect(() => {
    void refreshGitHubPendingReview({ force: false, foreground: false, showError: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 热修复：首屏后台拉一次，让 chip 计数反映累计缺陷修复数。
  useEffect(() => {
    void refreshGitHubHotfixes({ force: false, foreground: false, showError: false });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    githubLogsRef.current = githubLogs;
  }, [githubLogs]);

  // 离开 GitHub 提交子 tab 或离开更新中心主 tab 时清错误，返回时可重新拉取
  useEffect(() => {
    if (activeTab !== 'update_center' || historySubtab !== 'github_logs') {
      setGitHubLogsError(null);
    }
  }, [activeTab, historySubtab]);

  useEffect(() => {
    if (activeTab !== 'update_center' || historySubtab !== 'github_pending_review') {
      setGitHubPendingReviewError(null);
    }
  }, [activeTab, historySubtab]);

  // 进入热修复子 tab：前台拉一次（若尚无数据则显 loading）；离开时清错误
  useEffect(() => {
    if (activeTab !== 'update_center' || historySubtab !== 'hotfix') {
      setGitHubHotfixesError(null);
      return;
    }
    void refreshGitHubHotfixes({ force: false, foreground: !githubHotfixes, showError: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, historySubtab]);

  const refreshGitHubLogs = useCallback(async ({
    force = false,
    foreground = false,
    showError = false,
  }: {
    force?: boolean;
    foreground?: boolean;
    showError?: boolean;
  } = {}) => {
    if (githubLogsRefreshInFlightRef.current) {
      // 在途时不丢弃：记一个 pending，待在途请求结束后补跑一次（拿到 SSE push 的最新数据）。
      // force 取或：保留在途期间任一次硬刷新意图。
      githubLogsPendingRef.current = true;
      githubLogsPendingForceRef.current = githubLogsPendingForceRef.current || force;
      return;
    }
    githubLogsRefreshInFlightRef.current = true;
    if (foreground) {
      setLoadingGitHubLogs(true);
      setGitHubLogsError(null);
    }

    try {
      const previous = githubLogsRef.current;
      // 刷新永远只拉首批 80 条（最新的）。续接更老的走 loadMoreGitHubLogs（cursor）。
      const res = await getChangelogGitHubLogs({ limit: GITHUB_LOGS_INITIAL_FETCH, force });
      if (res.success) {
        // 成功就清错误横幅（无论 foreground/trailing/SSE 触发）：否则前一次前台失败留下的
        // 红色「注意」横幅会在后台成功更新后仍挂着，与实际状态不符（Bugbot Medium）。
        setGitHubLogsError(null);
        const newShas = new Set(res.data.logs.map((log) => log.sha));
        const previousShas = new Set((previous?.logs ?? []).map((log) => log.sha));
        const insertedShas = previous
          ? res.data.logs.filter((log) => !previousShas.has(log.sha)).map((log) => log.sha)
          : [];

        // 保留用户已通过 cursor 续接到的更老 logs（不在 newShas 里的）。
        // 否则 35s 轮询 / 手动刷新 / SSE 会用 first-page 80 条覆盖整个列表，
        // 用户正在看的更老内容直接消失（Bugbot #3 + Codex P2）。
        const preservedTail = (previous?.logs ?? []).filter((log) => !newShas.has(log.sha));
        // 注意：合并 tail 时也要保留 previous 的 hasMore / nextCursor。
        // 否则用 res.data 的 nextCursor（first-page 最后一条 sha）去续接，
        // 会拉回已经在 preservedTail 里的同一批，产生重复（Bugbot High #1 + Codex P2）
        const merged: GitHubLogsView = preservedTail.length > 0 && previous
          ? {
              ...res.data,
              logs: [...res.data.logs, ...preservedTail],
              hasMore: previous.hasMore,
              nextCursor: previous.nextCursor,
            }
          : res.data;

        setGitHubLogs(merged);
        setLiveFetchedAt(res.data.fetchedAt);
        writeGitHubLogsCache(merged);

        if (insertedShas.length > 0) {
          setNewGitHubLogShas((current) => new Set([...current, ...insertedShas]));
          if (newGitHubLogClearTimerRef.current !== null) {
            window.clearTimeout(newGitHubLogClearTimerRef.current);
          }
          newGitHubLogClearTimerRef.current = window.setTimeout(() => {
            setNewGitHubLogShas(new Set());
            newGitHubLogClearTimerRef.current = null;
          }, GITHUB_LOGS_NEW_HIGHLIGHT_MS);
        }
      } else {
        if (showError) setGitHubLogsError(res.error?.message || '加载 GitHub 提交失败');
      }
    } catch (error: unknown) {
      if (showError) {
        setGitHubLogsError(error instanceof Error ? error.message : '加载 GitHub 提交失败');
      }
    } finally {
      githubLogsRefreshInFlightRef.current = false;
      if (foreground) setLoadingGitHubLogs(false);
      // 在途期间被合并掉的请求补跑一次（trailing-edge），确保 SSE push 的更新最终落到页面，
      // 保留 force 意图（避免用户硬刷新被降级为只读重读）
      if (githubLogsPendingRef.current) {
        githubLogsPendingRef.current = false;
        const f = githubLogsPendingForceRef.current;
        githubLogsPendingForceRef.current = false;
        void refreshGitHubLogsRef.current?.({ force: f });
      }
    }
  }, []);

  // refreshGitHubLogs 自身稳定（[] deps）；用 ref 持有它，供 finally 里的 trailing-edge 补跑调用，
  // 避免 useCallback 自引用导致的依赖环。
  useEffect(() => {
    refreshGitHubLogsRef.current = refreshGitHubLogs;
  }, [refreshGitHubLogs]);

  const refreshGitHubPendingReview = useCallback(async ({
    force = false,
    foreground = false,
    showError = false,
  }: {
    force?: boolean;
    foreground?: boolean;
    showError?: boolean;
  } = {}) => {
    if (foreground) {
      setLoadingGitHubPendingReview(true);
      setGitHubPendingReviewError(null);
    }
    try {
      const res = await getChangelogGitHubPendingReview({ limit: 50, force });
      if (res.success && res.data) {
        setGitHubPendingReview(res.data);
        setGitHubPendingReviewError(null);
      } else if (showError) {
        setGitHubPendingReviewError(res.error?.message || '加载 GitHub 待审核提交失败');
      }
    } catch (error: unknown) {
      if (showError) {
        setGitHubPendingReviewError(error instanceof Error ? error.message : '加载 GitHub 待审核提交失败');
      }
    } finally {
      if (foreground) setLoadingGitHubPendingReview(false);
    }
  }, []);

  useEffect(() => {
    refreshGitHubPendingReviewRef.current = refreshGitHubPendingReview;
  }, [refreshGitHubPendingReview]);

  const refreshGitHubHotfixes = useCallback(async ({
    force = false,
    foreground = false,
    showError = false,
  }: {
    force?: boolean;
    foreground?: boolean;
    showError?: boolean;
  } = {}) => {
    if (foreground) {
      setLoadingGitHubHotfixes(true);
      setGitHubHotfixesError(null);
    }
    try {
      const res = await getChangelogGitHubHotfixes({ limit: 200, force });
      if (res.success && res.data) {
        setGitHubHotfixes(res.data);
        setGitHubHotfixesError(null);
      } else if (showError) {
        setGitHubHotfixesError(res.error?.message || '加载热修复失败');
      }
    } catch (error: unknown) {
      if (showError) {
        setGitHubHotfixesError(error instanceof Error ? error.message : '加载热修复失败');
      }
    } finally {
      if (foreground) setLoadingGitHubHotfixes(false);
    }
  }, []);

  // cursor 分页续接 GitHub 提交（向更老的方向）
  const loadingMoreLogsRef = useRef(false);
  const loadMoreGitHubLogs = useCallback(async () => {
    if (loadingMoreLogsRef.current) return;
    const startSnapshot = githubLogsRef.current;
    if (!startSnapshot || !startSnapshot.hasMore || !startSnapshot.nextCursor) return;
    loadingMoreLogsRef.current = true;
    const requestedCursor = startSnapshot.nextCursor;
    try {
      const res = await getChangelogGitHubLogs({
        limit: GITHUB_LOGS_PAGE_SIZE,
        before: requestedCursor,
      });
      if (!res.success || !res.data) return;
      // 注意：读最新 ref，而不是用 startSnapshot，refresh 可能在我们等待期间到达。
      // 若 latest 已不包含 requestedCursor（=refresh 已用新数据完全覆盖），
      // 本次返回的旧 cursor 数据是过时的，直接丢弃，避免用 stale 数据覆盖新列表（Bugbot #2）。
      const latest = githubLogsRef.current;
      if (!latest) return;
      const latestHasCursor = latest.logs.some((l) => l.sha === requestedCursor);
      if (!latestHasCursor) return;
      const merged: GitHubLogsView = {
        ...res.data,
        // 累积保留头部已展示的（最新），追加新批次（更老）
        logs: [...latest.logs, ...res.data.logs],
      };
      setGitHubLogs(merged);
      writeGitHubLogsCache(merged);
    } finally {
      loadingMoreLogsRef.current = false;
    }
  }, []);

  // 只在用户进入「GitHub 提交」子 tab 时才启动 35s 轮询；
  // 默认子 tab 是「版本记录」，否则首屏 mount 时 requestIdleCallback 会与初始渲染抢主线程
  // 实时性兜底：handleServerUpdate (SSE push) 仍在常驻，后端有更新会主动推。
  useEffect(() => {
    if (activeTab !== 'update_center') return;
    if (historySubtab !== 'github_logs') return;
    let stopped = false;

    const run = () => {
      if (stopped || document.visibilityState !== 'visible') return;
      void refreshGitHubLogs({
        force: true,
        foreground: !githubLogsRef.current,
        showError: true,
      });
    };

    if ('requestIdleCallback' in window) {
      const idleId = window.requestIdleCallback(run, { timeout: 1500 });
      const intervalId = window.setInterval(run, GITHUB_LOGS_LIVE_POLL_MS);
      return () => {
        stopped = true;
        window.cancelIdleCallback(idleId);
        window.clearInterval(intervalId);
      };
    }

    const timerId = globalThis.setTimeout(run, 800);
    const intervalId = globalThis.setInterval(run, GITHUB_LOGS_LIVE_POLL_MS);
    return () => {
      stopped = true;
      globalThis.clearTimeout(timerId);
      globalThis.clearInterval(intervalId);
    };
  }, [activeTab, historySubtab, refreshGitHubLogs]);

  useEffect(() => () => {
    if (newGitHubLogClearTimerRef.current !== null) {
      window.clearTimeout(newGitHubLogClearTimerRef.current);
    }
  }, []);

  const handleRefresh = () => {
    void loadCurrentWeek({ daysLimit: 4, force: true });
    void loadReleases({ limit: 100, summary: true, force: true });
    void refreshGitHubLogs({ force: true, foreground: historySubtab === 'github_logs', showError: historySubtab === 'github_logs' });
    void refreshGitHubPendingReview({
      force: true,
      foreground: historySubtab === 'github_pending_review',
      showError: historySubtab === 'github_pending_review',
    });
    void refreshGitHubHotfixes({
      force: true,
      foreground: historySubtab === 'hotfix',
      showError: historySubtab === 'hotfix',
    });
  };

  // ── 实时推送（SSE）：服务器后台刷新有更新时主动推到本页，无需用户手动刷新 ──
  // 设计：加载只读存量（绝不空白），服务器固定周期刷新，有更新 push 过来后只做后台静默重读。
  const [refreshIntervalHours, setRefreshIntervalHours] = useState<number>(4);
  const [liveConnected, setLiveConnected] = useState(false);
  const [justUpdatedAt, setJustUpdatedAt] = useState<number | null>(null);
  // 最近一次收到服务器信号（meta/ping/update）的时间戳，watchdog 据此判断连接是否静默掉线
  const lastBeatRef = useRef<number>(Date.now());

  const handleServerUpdate = useCallback((data: unknown) => {
    lastBeatRef.current = Date.now();
    const viewType = (data as { viewType?: string })?.viewType;
    // 服务器已把新数据落库，这里只做 force=false 的后台静默重读（读存量，不打 GitHub、不闪 loading）
    if (viewType === 'current-week') void loadCurrentWeek({ daysLimit: 4 });
    else if (viewType === 'releases') void loadReleases({ limit: 100, summary: true });
    else if (viewType === 'github-logs') void refreshGitHubLogs({ force: false });
    else if (viewType === 'github-pending-review') void refreshGitHubPendingReviewRef.current?.({ force: false });
    setJustUpdatedAt(Date.now());
  }, [loadCurrentWeek, loadReleases, refreshGitHubLogs]);

  const { start: startChangelogStream, abort: abortChangelogStream, phase: changelogStreamPhase } = useSseStream({
    url: api.changelog.stream(),
    onEvent: {
      meta: (d) => {
        lastBeatRef.current = Date.now();
        const h = (d as { refreshIntervalHours?: number })?.refreshIntervalHours;
        if (typeof h === 'number' && h > 0) setRefreshIntervalHours(h);
        setLiveConnected(true);
      },
      update: handleServerUpdate,
      ping: () => { lastBeatRef.current = Date.now(); },
    },
    onError: () => setLiveConnected(false),
  });

  // 流「干净结束」（代理超时/网络掉线但没触发 onError，hook 把 phase 置 done）或出错（phase error）时，
  // 都说明连接已断：立刻清掉「实时同步」徽标（不虚标连接健康，Bugbot #722 Low），
  // 并把 lastBeat 清零，让 watchdog 下一个 tick 立即重连。
  useEffect(() => {
    if (changelogStreamPhase === 'done' || changelogStreamPhase === 'error') {
      setLiveConnected(false);
      lastBeatRef.current = 0;
    }
  }, [changelogStreamPhase]);

  // 进页面即建立实时连接，离开时断开（仅断本订阅，不影响服务器后台刷新任务）。
  // watchdog：心跳 15s/次，若 45s 内无任何信号则判定掉线并自动重连（start 内部会 abort 旧连接）。
  useEffect(() => {
    void startChangelogStream();
    lastBeatRef.current = Date.now();
    const watchdog = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      if (Date.now() - lastBeatRef.current > 45000) {
        setLiveConnected(false);
        lastBeatRef.current = Date.now();
        void startChangelogStream();
      }
    }, 20000);
    return () => {
      window.clearInterval(watchdog);
      abortChangelogStream();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 「已更新」短暂高亮 3 秒后回落为「实时同步」
  useEffect(() => {
    if (justUpdatedAt == null) return;
    const t = window.setTimeout(() => setJustUpdatedAt(null), 3000);
    return () => window.clearTimeout(t);
  }, [justUpdatedAt]);

  const summarizeCurrentTab = async () => {
    const tab = historySubtab;
    // 热修复子 tab 无 AI 总结（后端 subtab 枚举未含），且按钮已隐藏；此处兜底 narrow 类型。
    if (tab === 'hotfix') return;
    summaryRunByTab.current[tab] += 1;
    const runId = summaryRunByTab.current[tab];
    setSummaryError((prev) => ({ ...prev, [tab]: null }));
    setSummaryStatus((prev) => ({ ...prev, [tab]: 'loading' }));
    setSummaryThinking((prev) => ({
      ...prev,
      [tab]: '正在请求服务端：ILlmGateway · prd-admin.changelog.aiSummary::chat …',
    }));

    try {
      const res = await postChangelogAiSummary({
        subtab: tab,
        typeFilter: typeFilter ?? undefined,
      });
      if (summaryRunByTab.current[tab] !== runId) return;
      if (!res.success || !res.data) {
        throw new Error(res.error?.message || 'AI 总结失败');
      }
      const data = res.data;
      const completed: HistorySummaryResult = {
        title: data.title,
        headline: data.headline,
        bullets: data.bullets,
        stats: data.stats,
        insight: data.insight,
        thinkingTrace: data.thinkingTrace,
        generatedAt: data.generatedAt,
      };
      setSummaryCache((prev) => ({ ...prev, [tab]: completed }));
      setSummaryThinking((prev) => ({ ...prev, [tab]: data.thinkingTrace || '' }));
      setSummaryStatus((prev) => ({ ...prev, [tab]: 'ready' }));
    } catch (error) {
      if (summaryRunByTab.current[tab] !== runId) return;
      setSummaryStatus((prev) => ({ ...prev, [tab]: 'error' }));
      setSummaryError((prev) => ({
        ...prev,
        [tab]: error instanceof Error ? error.message : '总结失败',
      }));
      setSummaryThinking((prev) => ({ ...prev, [tab]: '' }));
    }
  };

  const counts = useMemo(() => {
    const released = releases?.totalEntries
      ?? (releases?.releases ?? []).reduce((sum, release) => (
        sum + (release.entryCount ?? (release.days ?? []).reduce((daySum, day) => daySum + (day.entries?.length ?? 0), 0))
      ), 0)
      ?? 0;
    const unpublished = currentWeek?.totalEntries
      ?? (currentWeek?.fragments ?? []).reduce((sum, fragment) => sum + (fragment.entries?.length ?? 0), 0)
      ?? 0;
    // chip 显示仓库全历史提交总数（用户关心的是「这个仓库一共提交了多少次」），
    // 统计失败时降级为「最近一周」窗口内条数
    const logs = githubLogs?.repoTotalCommitCount ?? githubLogs?.totalCount ?? githubLogs?.logs.length ?? 0;
    const pendingReview = githubPendingReview?.totalCount ?? githubPendingReview?.items.length ?? 0;
    const hotfix = githubHotfixes?.totalCount ?? githubHotfixes?.items.length ?? 0;
    return {
      releases: released,
      fragments: unpublished,
      github_logs: logs,
      github_pending_review: pendingReview,
      hotfix,
    };
  }, [currentWeek, githubLogs, githubPendingReview, githubHotfixes, releases]);

  // 收集 release / fragment 中出现过的 type 用于筛选 chip
  const { availableTypes } = useMemo(() => {
    const types = new Set<string>();
    if (releases) {
      for (const r of releases.releases ?? []) {
        for (const d of r.days ?? []) {
          for (const e of d.entries ?? []) {
            if (e.type) types.add(e.type.toLowerCase());
          }
        }
      }
    }
    if (currentWeek) {
      for (const fragment of currentWeek.fragments ?? []) {
        for (const entry of fragment.entries ?? []) {
          if (entry.type) types.add(entry.type.toLowerCase());
        }
      }
    }
    return { availableTypes: Object.keys(TYPE_LABELS).filter((type) => types.has(type)) };
  }, [currentWeek, releases]);

  const matchFilter = useCallback((e: ChangelogEntry): boolean => {
    if (typeFilter && e.type.toLowerCase() !== typeFilter) return false;
    return true;
  }, [typeFilter]);

  const allReleaseRenderItems = useMemo(() => {
    if (!releases) return [];
    // 去重：CHANGELOG.md 文末有第二个 `## [未发布]` 模板锚点，parser 会重复匹配
    const seenVersions = new Set<string>();
    return (releases.releases ?? [])
      .filter((r) => {
        if (seenVersions.has(r.version)) return false;
        seenVersions.add(r.version);
        return true;
      })
      .map((release) => {
        const visibleDays = (release.days ?? [])
          .map((d) => ({
            ...d,
            entries: (d.entries ?? []).filter(matchFilter),
          }))
          .filter((d) => d.entries.length > 0);
        const totalCount = visibleDays.reduce((s, d) => s + d.entries.length, 0);
        // summary 模式（entriesOmitted=true）下 days 故意为空——仍然要渲染卡片，让 IntersectionObserver
        // 能挂到 dom 上触发详情拉取。只有当 release 真的「无 entries + 无 highlights + 非 summary」时才隐藏。
        if (totalCount === 0 && (release.highlights?.length ?? 0) === 0 && !release.entriesOmitted) {
          return null;
        }
        const entryCount = release.entryCount ?? (release.days ?? []).reduce((sum, day) => sum + (day.entries?.length ?? 0), 0);
        return { release, visibleDays, totalCount, entryCount };
      })
      .filter((item): item is NonNullable<typeof item> => item !== null);
  }, [releases, matchFilter]);

  const publishedTimelineGroups = useMemo(() => {
    const groups = new Map<string, PublishedTimelineGroup>();
    const ensureGroup = (date: string) => {
      const existing = groups.get(date);
      if (existing) return existing;
      const created: PublishedTimelineGroup = { date, versionEvents: [], rows: [] };
      groups.set(date, created);
      return created;
    };

    for (const { release, visibleDays } of allReleaseRenderItems) {
      if (!isUnarchivedRelease(release) && release.releaseDate) {
        ensureGroup(release.releaseDate).versionEvents.push(`v${release.version}`);
      }
      for (const day of visibleDays) {
        const group = ensureGroup(day.date);
        group.rows.push(...(day.entries ?? []).map((entry) => ({
          ...entry,
          date: day.date,
          commitTimeUtc: day.commitTimeUtc ?? null,
          source: 'release' as const,
          releaseVersion: release.version,
        })));
      }
    }

    return Array.from(groups.values()).sort((a, b) => b.date.localeCompare(a.date));
  }, [allReleaseRenderItems]);

  const fragmentGroups = useMemo(() => {
    if (!currentWeek) return [];
    return (currentWeek.fragments ?? []).reduce<Array<{
      date: string;
      rows: Array<FlatEntry & { fileName: string }>;
    }>>((acc, fragment) => {
      const visibleEntries = (fragment.entries ?? []).filter(matchFilter);
      if (visibleEntries.length === 0) return acc;
      const bucket = acc.find((item) => item.date === fragment.date);
      const rows = visibleEntries.map((entry) => ({
        ...entry,
        date: fragment.date,
        commitTimeUtc: null,
        source: 'fragment' as const,
        fileName: fragment.fileName,
      }));
      if (bucket) bucket.rows.push(...rows);
      else acc.push({ date: fragment.date, rows });
      return acc;
    }, []);
  }, [currentWeek, matchFilter]);

  const githubLogRows = githubLogs?.logs ?? [];
  const githubPendingReviewRows = githubPendingReview?.items ?? [];
  const githubHotfixRows = githubHotfixes?.items ?? [];
  const releaseList = useIncrementalVisible(
    activeTab === 'update_center' && historySubtab === 'releases',
    publishedTimelineGroups.length,
    RELEASES_INITIAL_VISIBLE,
    RELEASES_VISIBLE_STEP,
    scrollRootRef
  );
  const fragmentList = useIncrementalVisible(
    activeTab === 'update_center' && historySubtab === 'fragments',
    fragmentGroups.length,
    FRAGMENT_GROUPS_INITIAL_VISIBLE,
    FRAGMENT_GROUPS_VISIBLE_STEP,
    scrollRootRef
  );
  const githubLogList = useIncrementalVisible(
    activeTab === 'update_center' && historySubtab === 'github_logs',
    githubLogRows.length,
    GITHUB_LOGS_INITIAL_VISIBLE,
    GITHUB_LOGS_VISIBLE_STEP,
    scrollRootRef
  );

  const githubLogVisibleCount = githubLogList.visibleCount;
  const githubLogWeekGroups = useMemo(
    () => groupGitHubLogsByWeek((githubLogs?.logs ?? []).slice(0, githubLogVisibleCount)),
    [githubLogs, githubLogVisibleCount],
  );

  useEffect(() => {
    if (activeTab !== 'update_center' || historySubtab !== 'releases') return;
    if (!releases) return;
    const visibleDates = new Set(
      publishedTimelineGroups.slice(0, releaseList.visibleCount).map((group) => group.date)
    );
    for (const release of releases.releases ?? []) {
      if (!release.entriesOmitted) continue;
      if (release.releaseDate && visibleDates.has(release.releaseDate)) {
        void loadReleaseDetail(release.version);
      }
    }
  }, [activeTab, historySubtab, loadReleaseDetail, publishedTimelineGroups, releaseList.visibleCount, releases]);

  // ── 瀑布式 backend loadMore 触发器 ──
  // 当用户已渲染到本地数据末尾 1 组之内 且 backend 还有更多 → preemptive fetch 下一批
  useEffect(() => {
    if (activeTab !== 'update_center') return;
    if (historySubtab !== 'fragments') return;
    if (!currentWeek?.hasMore) return;
    if (fragmentList.visibleCount < fragmentGroups.length - 1) return;
    void loadMoreFragments();
  }, [activeTab, historySubtab, currentWeek, fragmentList.visibleCount, fragmentGroups.length, loadMoreFragments]);

  useEffect(() => {
    if (activeTab !== 'update_center') return;
    if (historySubtab !== 'github_logs') return;
    if (!githubLogs?.hasMore) return;
    if (githubLogList.visibleCount < githubLogRows.length - 10) return;
    void loadMoreGitHubLogs();
  }, [activeTab, historySubtab, githubLogs, githubLogList.visibleCount, githubLogRows.length, loadMoreGitHubLogs]);

  // 数据源标签 + 拉取时间显示（github / local / none）
  const sourceLabel = (() => {
    const source = currentWeek?.source ?? releases?.source ?? 'none';
    if (source === 'github') return { text: 'GitHub', color: 'var(--semantic-success-text)' };
    if (source === 'local') return { text: '本地仓库', color: 'var(--semantic-info-text)' };
    return null;
  })();
  const fetchedAt = currentWeek?.fetchedAt || releases?.fetchedAt || '';
  const fetchedAtRelative = (() => {
    if (!fetchedAt) return '';
    try {
      const diff = Date.now() - new Date(fetchedAt).getTime();
      const minutes = Math.floor(diff / 60000);
      if (minutes < 1) return '刚刚拉取';
      if (minutes < 60) return `${minutes} 分钟前拉取`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours} 小时前拉取`;
      const days = Math.floor(hours / 24);
      return `${days} 天前拉取`;
    } catch {
      return '';
    }
  })();
  const liveFetchedAtRelative = (() => {
    if (!liveFetchedAt) return '';
    try {
      const diff = Date.now() - new Date(liveFetchedAt).getTime();
      const seconds = Math.floor(diff / 1000);
      if (seconds < 45) return '刚刚同步';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes} 分钟前同步`;
      const hours = Math.floor(minutes / 60);
      return `${hours} 小时前同步`;
    } catch {
      return '';
    }
  })();
  const activeSummary = summaryCache[historySubtab];
  const activeSummaryStatus = summaryStatus[historySubtab];
  const activeSummaryThinking = summaryThinking[historySubtab];
  const activeSummaryError = summaryError[historySubtab];
  const activeSummaryLabel = historySubtab === 'releases'
    ? '版本记录'
    : historySubtab === 'fragments'
      ? '待发版'
      : historySubtab === 'github_logs'
        ? 'GitHub 提交'
        : historySubtab === 'github_pending_review'
          ? 'GitHub 待审核提交'
          : '热修复';


  const anyLoading = loadingReleases || loadingCurrent || loadingGitHubLogs || loadingGitHubPendingReview || loadingGitHubHotfixes;

  return (
    <WeeklyReportSourcesProvider>
    <div data-tour-id="changelog-tour-root" className={`${isMobile ? 'gap-3' : 'gap-5'} flex flex-col h-full min-h-0`}>
      {/* ── 顶部切换导航（周报 tab 下把来源 chip 合并到右侧 actions 槽，省一行）。
          移动端沉浸阅读（周报正文打开时）整行隐藏，顶栏由 readerChromeStore 接管。 ── */}
      {!(isMobile && readerImmersive) && (
      <TabBar
        items={[
          { key: 'update_center', label: isMobile ? '更新' : '更新中心', icon: <Sparkles size={14} /> },
          { key: 'weekly_reports', label: '周报', icon: <FileText size={14} /> },
          { key: 'ai_news', label: 'AI 大事', icon: <Radio size={14} /> },
        ]}
        activeKey={activeTab}
        actionsFit={isMobile && activeTab === 'update_center'}
        onChange={setActiveTab}
        actions={
          activeTab === 'weekly_reports' ? (
            <WeeklyReportSourceChips />
          ) : isMobile && activeTab === 'update_center' ? (
            // 手机端：状态/刷新行压缩成 TabBar 行内图标（绿点 = 实时连接已建立），省一条控制条
            <button
              type="button"
              data-tour-id="changelog-status"
              onClick={handleRefresh}
              disabled={anyLoading}
              className="mobile-tap-target relative h-8 w-8 shrink-0 rounded-full inline-flex items-center justify-center transition-colors disabled:opacity-50"
              style={{
                border: '1px solid var(--border-secondary)',
                color: 'var(--text-secondary)',
                background: 'var(--bg-card)',
              }}
              title={`${sourceLabel?.text ?? '本地仓库'} · ${liveConnected ? (justUpdatedAt != null ? '已更新' : '实时同步') : '缓存数据'}${fetchedAtRelative ? ` · 更新于 ${fetchedAtRelative}` : ` · 每 ${refreshIntervalHours} 小时自动刷新`} · 点击刷新`}
              aria-label="刷新"
            >
              {anyLoading ? <MapSpinner size={13} /> : <RefreshCw size={13} />}
              {liveConnected && (
                <span className="absolute top-0 right-0 h-1.5 w-1.5 rounded-full bg-emerald-400" aria-hidden />
              )}
            </button>
          ) : activeTab === 'update_center' ? (
            <span data-tour-id="changelog-status" className="flex items-center gap-3">
              <span
                className="inline-flex items-center gap-1.5 text-[12px] text-token-muted"
                title={`每 ${refreshIntervalHours} 小时自动刷新${liveConnected ? '，有更新会自动推送到本页' : ''}`}
              >
                {liveConnected && <span aria-hidden className="h-1.5 w-1.5 rounded-full" style={{ background: 'var(--accent-fg-success)' }} />}
                {justUpdatedAt != null ? '刚刚更新' : fetchedAtRelative ? `更新于 ${fetchedAtRelative}` : ''}
              </span>
              <Button size="sm" onClick={handleRefresh} disabled={anyLoading}>
                {anyLoading ? <MapSpinner size={14} /> : <RefreshCw size={14} />}刷新
              </Button>
            </span>
          ) : undefined
        }
      />
      )}
      <WeeklyReportSourceDialog />

      {activeTab === 'update_center' && (
      <div ref={scrollRootRef} className={`${isMobile ? 'gap-3 pr-0' : 'gap-5 pr-1'} flex flex-col flex-1 min-h-0 overflow-y-auto`}
        style={{ overscrollBehavior: 'contain' }}>
      {/* 数据源不可用提示 */}
      {currentWeek && !currentWeek.dataSourceAvailable && (
        <div
          className="rounded-xl px-4 py-3 text-[12px]"
          style={{
            background: 'var(--semantic-orange-soft)',
            border: '1px solid var(--semantic-orange-border)',
            color: 'var(--semantic-orange-text)',
          }}
        >
          注意：本地仓库与 GitHub 都没拉到数据。可能是网络受限、GitHub API 限流，或仓库未配置正确的 owner/repo/branch（详见后端 <code>Changelog:GitHub*</code> 配置项）。
        </div>
      )}

      {/* 全局错误 */}
      {error && (
        <div
          className="rounded-xl px-4 py-3 text-[12px]"
          style={{
            background: 'var(--semantic-danger-soft)',
            border: '1px solid var(--semantic-danger-border)',
            color: 'var(--semantic-danger-text)',
          }}
        >
          注意：{error}
        </div>
      )}

      <section>
        <div className="mb-4 flex items-center gap-2 overflow-x-auto no-scrollbar sm:flex-wrap">
          {isMobile ? (
            <select
              className="toolbar-fill h-9 min-w-0 flex-1 px-2 text-[13px] text-token-secondary"
              aria-label="更新来源"
              value={historySubtab}
              onChange={(e) => setHistorySubtab(e.target.value as HistorySubtab)}
            >
              {HISTORY_TABS.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          ) : (
            <SegmentPills<HistorySubtab>
              ariaLabel="更新来源"
              options={HISTORY_TABS.map(({ value, label }) => ({
                value,
                label,
                badge: !counts[value] ? undefined : <span className="text-[11px] tabular-nums opacity-60">{counts[value]}</span>,
                title: HISTORY_TAB_SOURCE[value],
              }))}
              value={historySubtab}
              onChange={setHistorySubtab}
            />
          )}
          {availableTypes.length > 0 && (historySubtab === 'releases' || historySubtab === 'fragments') && (
            <select
              data-tour-id="changelog-filter"
              aria-label="类型"
              value={typeFilter ?? ''}
              onChange={(e) => setTypeFilter(e.target.value || null)}
              className="toolbar-fill h-[34px] shrink-0 px-3 text-[13px] text-token-secondary max-md:min-w-0 max-md:flex-1 max-md:px-2"
            >
              <option value="">全部类型</option>
              {availableTypes.map((t) => <option key={t} value={t}>{typeLabel(t)}</option>)}
            </select>
          )}
          {historySubtab === 'github_logs' && liveFetchedAtRelative && <span className="shrink-0 text-[12px] text-token-muted max-md:max-w-24 max-md:text-center">最近一周 · {liveFetchedAtRelative}</span>}
          {historySubtab !== 'hotfix' && (
            <Button
              size="sm"
              variant="secondary"
              className="shrink-0 sm:ml-auto"
              onClick={() => { void summarizeCurrentTab(); }}
              disabled={activeSummaryStatus === 'loading'}
              title="总结当前页签的更新内容"
            >
              {activeSummaryStatus === 'loading' ? <MapSpinner size={14} /> : <Wand2 size={14} />}
              {activeSummaryStatus === 'loading' ? '总结中' : 'AI 总结'}
            </Button>
          )}
        </div>

        {(activeSummaryStatus !== 'idle' || activeSummary) && (
          <div
            className={isMobile ? 'mb-3 rounded-xl px-3 py-3' : 'mb-4 rounded-2xl px-4 py-4'}
            style={{
              background: 'color-mix(in srgb, var(--selection-bg) 72%, var(--bg-card))',
              border: '1px solid var(--selection-border)',
              boxShadow: 'var(--shadow-surface)',
            }}
          >
            <div className="flex items-start justify-between gap-4 flex-wrap">
              <div>
                <div
                  className="inline-flex items-center gap-2 px-2.5 py-1 rounded-full text-[11px] font-semibold mb-2"
                  style={{
                    background: 'var(--nested-block-bg)',
                    border: '1px solid transparent',
                    color: 'var(--selection-text)',
                  }}
                >
                  <Wand2 size={12} />
                  AI 总结 · {activeSummaryLabel}
                </div>
                <div className="text-[18px] font-semibold text-token-primary">
                  {activeSummary?.title ?? `正在总结 ${activeSummaryLabel}`}
                </div>
                <div className="text-[13px] mt-1 leading-relaxed text-token-secondary">
                  {activeSummaryStatus === 'loading'
                    ? '正在通过网关生成摘要（非本地规则拼装）。'
                    : activeSummary?.headline}
                </div>
              </div>
              <div
                className="inline-flex items-center gap-2 text-[12px] text-token-muted"
              >
                <Brain size={13} />
                {activeSummaryStatus === 'loading' && (
                  <>
                    <MapSpinner size={12} />
                    <span>思考中…</span>
                  </>
                )}
                {activeSummaryStatus === 'ready' && activeSummary && (
                  <span>{new Date(activeSummary.generatedAt).toLocaleTimeString()}</span>
                )}
              </div>
            </div>

            {activeSummaryThinking && (
              <div className="mt-3">
                <SseTypingBlock
                  label={activeSummaryStatus === 'loading' ? '思考过程' : '分析轨迹'}
                  text={activeSummaryThinking}
                  tailChars={800}
                  maxHeight={140}
                  showCursor={activeSummaryStatus === 'loading'}
                />
              </div>
            )}

            {activeSummaryStatus === 'error' && activeSummaryError && (
              <div
                className="mt-3 rounded-xl px-3 py-2 text-[12px]"
                style={{
                  background: 'var(--semantic-danger-soft)',
                  border: '1px solid var(--semantic-danger-border)',
                  color: 'var(--semantic-danger-text)',
                }}
              >
                注意：{activeSummaryError}
              </div>
            )}

            {activeSummaryStatus === 'ready' && activeSummary && (
              <div className="mt-3 flex flex-col gap-3">
                <div className="flex flex-wrap gap-2">
                  {activeSummary.stats.map((stat) => (
                    <span
                      key={stat}
                      className="px-2.5 py-1 rounded-full text-[11px] font-medium bg-token-nested border border-token-nested text-token-secondary"
                    >
                      {stat}
                    </span>
                  ))}
                </div>
                <div className="grid gap-2">
                  {activeSummary.bullets.map((bullet, index) => (
                    <div
                      key={`${activeSummary.title}-${index}`}
                      className="rounded-xl px-3 py-2 text-[13px] leading-relaxed bg-token-nested border border-token-nested text-token-secondary"
                    >
                      {bullet}
                    </div>
                  ))}
                </div>
                <div
                  className="rounded-xl px-3 py-2 text-[12px] leading-relaxed"
                  style={{
                    background: 'var(--semantic-indigo-soft)',
                    border: '1px solid var(--semantic-indigo-border)',
                    color: 'var(--semantic-indigo-text)',
                  }}
                >
                  {activeSummary.insight}
                </div>
              </div>
            )}
          </div>
        )}

        {historySubtab === 'releases' && (
          <>
            {loadingReleases && !releases && <MapSectionLoader text="正在加载版本记录…" />}

            {!loadingReleases && releases && publishedTimelineGroups.length === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">
                暂无版本记录
              </div>
            )}

            {releases && publishedTimelineGroups.length > 0 && (
              <div className="flex flex-col gap-6">
                {publishedTimelineGroups.slice(0, releaseList.visibleCount).map((group, groupIdx) => (
                    <div
                      key={group.date}
                      {...(groupIdx === 0 ? { 'data-tour-id': 'changelog-latest' } : {})}
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-2">
                        <h3 className="text-[14px] font-semibold text-token-primary">{group.date}</h3>
                        <span className="text-[12px] text-token-muted">{group.rows.length} 条</span>
                        {group.versionEvents.map((version) => (
                          <span
                            key={version}
                            className="text-[12px] text-token-muted"
                          >
                            {version}
                          </span>
                        ))}
                      </div>
                      {group.rows.length > 0 && (
                        <div className="flex flex-col">
                          {group.rows.map((entry, idx) => (
                            <EntryRow
                              key={`${group.date}-${entry.releaseVersion ?? ''}-${idx}`}
                              entry={entry}
                              newCutoff={newBadgeCutoff}
                            />
                          ))}
                        </div>
                      )}
                      {group.rows.length === 0 && group.versionEvents.length > 0 && (
                        <div
                          className="rounded-xl px-4 py-3 text-[12px]"
                          style={{
                            background: 'var(--semantic-indigo-soft)',
                            border: '1px dashed var(--semantic-indigo-border)',
                            color: 'var(--text-muted)',
                          }}
                        >
                          该版本详情按需加载中，继续滚动会补齐同一流水中的改动条目。
                        </div>
                      )}
                    </div>
                  ))}
                <IncrementalSentinel
                  refEl={releaseList.sentinelRef}
                  show={releaseList.hasMore}
                  text={`继续加载版本记录 ${Math.min(RELEASES_VISIBLE_STEP, publishedTimelineGroups.length - releaseList.visibleCount)} 个日期…`}
                />
              </div>
            )}
          </>
        )}

        {historySubtab === 'fragments' && (
          <>
            {!currentWeek && <MapSectionLoader text="正在加载待发版改动…" />}

            {currentWeek && (currentWeek.fragments?.length ?? 0) === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">
                暂无待发版改动
              </div>
            )}

            {currentWeek && (currentWeek.fragments?.length ?? 0) > 0 && fragmentGroups.length === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">
                当前筛选条件下暂无待发版改动
              </div>
            )}

            {currentWeek && fragmentGroups.length > 0 && (
              <div className="flex flex-col gap-4">
                {fragmentGroups.slice(0, fragmentList.visibleCount).map((group) => (
                    <div
                      key={group.date}
                    >
                      <div className="mb-2 flex flex-wrap items-center gap-2">
                        <h3 className="text-[14px] font-semibold text-token-primary">{group.date}</h3>
                        <span className="text-[12px] text-token-muted">{group.rows.length} 条</span>
                      </div>
                      <div className="flex flex-col">
                        {group.rows.map((entry, idx) => (
                          <EntryRow
                            key={`${group.date}-${entry.fileName}-${idx}`}
                            entry={entry}
                            newCutoff={newBadgeCutoff}
                          />
                        ))}
                      </div>
                    </div>
                  ))}
                <IncrementalSentinel
                  refEl={fragmentList.sentinelRef}
                  show={fragmentList.hasMore || (currentWeek?.hasMore ?? false)}
                  text={
                    fragmentList.hasMore
                      ? `继续加载待发版日期 ${Math.min(FRAGMENT_GROUPS_VISIBLE_STEP, fragmentGroups.length - fragmentList.visibleCount)} 组…`
                      : `从服务器加载更多日期组…`
                  }
                />
              </div>
            )}
          </>
        )}

        {historySubtab === 'github_logs' && (
          <>
            {loadingGitHubLogs && !githubLogs && <MapSectionLoader text="正在加载 GitHub 提交…" />}

            {gitHubLogsError && (
              <div
                className="rounded-xl px-4 py-3 text-[12px]"
                style={{
                  background: 'var(--semantic-danger-soft)',
                  border: '1px solid var(--semantic-danger-border)',
                  color: 'var(--semantic-danger-text)',
                }}
              >
                注意：{gitHubLogsError}
              </div>
            )}

            {!loadingGitHubLogs && githubLogs && githubLogs.logs.length === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">
                暂无 GitHub 提交
              </div>
            )}

            {githubLogs && githubLogRows.length > 0 && (
              <div className="flex flex-col gap-4">
                {githubLogWeekGroups.map((group) => (
                  <div
                    key={group.weekStart}
                    className="pb-2"
                  >
                    <div className="mb-2 flex flex-wrap items-center gap-2">
                      <h3 className="text-[14px] font-semibold text-token-primary">{group.label}</h3>
                      <span className="text-[12px] text-token-muted">{group.logs.length} 条提交</span>
                    </div>
                    <div className="flex flex-col gap-2">
                      {group.logs.map((log) => (
                        <CommitRow
                          key={log.sha}
                          title={log.message}
                          hint={[log.shortSha, formatCommitDateTime(log.commitTimeUtc) ?? log.commitTimeUtc, `GitHub 作者：${log.authorName}`].join(' · ')}
                          person={[log.matchedDisplayName ?? log.authorName, ...(log.coAuthors ?? []).map((co) => co.matchedDisplayName ?? co.name)].join('、')}
                          avatarUrl={log.authorAvatarUrl}
                          time={formatRelativeTime(log.commitTimeUtc) || formatDisplayDate('', log.commitTimeUtc)}
                          defects={log.linkedDefects ?? []}
                          href={log.htmlUrl}
                          isNew={newGitHubLogShas.has(log.sha)}
                        />
                      ))}
                    </div>
                  </div>
                ))}
                <IncrementalSentinel
                  refEl={githubLogList.sentinelRef}
                  show={githubLogList.hasMore || (githubLogs.hasMore ?? false)}
                  text={
                    githubLogList.hasMore
                      ? `继续加载 GitHub 提交 ${Math.min(GITHUB_LOGS_VISIBLE_STEP, githubLogRows.length - githubLogList.visibleCount)} 条…`
                      : `从服务器加载更多日志…`
                  }
                />
              </div>
            )}
          </>
        )}

        {historySubtab === 'github_pending_review' && (
          <>
            {loadingGitHubPendingReview && !githubPendingReview && <MapSectionLoader text="正在加载 GitHub 待审核提交…" />}

            {gitHubPendingReviewError && (
              <div
                className="rounded-xl px-4 py-3 text-[12px]"
                style={{
                  background: 'var(--semantic-danger-soft)',
                  border: '1px solid var(--semantic-danger-border)',
                  color: 'var(--semantic-danger-text)',
                }}
              >
                注意：{gitHubPendingReviewError}
              </div>
            )}

            {!loadingGitHubPendingReview && githubPendingReview && githubPendingReviewRows.length === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">
                暂无 GitHub 待审核提交
              </div>
            )}

            {githubPendingReviewRows.length > 0 && (
              <div
                className="pb-2"
              >
                <div className="flex flex-col">
                  {githubPendingReviewRows.map((item) => (
                    <CommitRow
                      key={item.number}
                      title={item.title}
                      hint={`#${item.number} · ${item.headBranch} → ${item.baseBranch}`}
                      person={item.authorName}
                      avatarUrl={item.authorAvatarUrl}
                      note={item.isDraft ? '草稿' : undefined}
                      time={formatRelativeTime(item.updatedAtUtc) || formatDisplayDate('', item.updatedAtUtc)}
                      defects={item.linkedDefects ?? []}
                      href={item.htmlUrl}
                    />
                  ))}
                </div>
              </div>
            )}
          </>
        )}

        {historySubtab === 'hotfix' && (
          <>
            {loadingGitHubHotfixes && !githubHotfixes && <MapSectionLoader text="正在加载热修复…" />}

            {gitHubHotfixesError && (
              <div
                className="rounded-xl px-4 py-3 text-[12px]"
                style={{
                  background: 'var(--semantic-danger-soft)',
                  border: '1px solid var(--semantic-danger-border)',
                  color: 'var(--semantic-danger-text)',
                }}
              >
                注意：{gitHubHotfixesError}
              </div>
            )}

            {!loadingGitHubHotfixes && githubHotfixes && githubHotfixRows.length === 0 && (
              <div className="py-20 text-center text-[13px] text-token-muted">还没有缺陷修复。有人修好同事上报的缺陷后，会列在这里。</div>
            )}

            {githubHotfixRows.length > 0 && (
              <div
                className="pb-2"
              >
                <div className="flex flex-col">
                  {githubHotfixRows.map((item) => <HotfixRow key={item.traceId} item={item} />)}
                </div>
              </div>
            )}
          </>
        )}
      </section>
      </div>
      )}

      {activeTab === 'weekly_reports' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <WeeklyReportsTab />
        </div>
      )}

      {activeTab === 'ai_news' && (
        <div className="flex-1 min-h-0 flex flex-col">
          <AiNewsTimeline />
        </div>
      )}

    </div>
    </WeeklyReportSourcesProvider>
  );
}

function IncrementalSentinel({
  refEl,
  show,
  text,
}: {
  refEl: RefObject<HTMLDivElement>;
  show: boolean;
  text: string;
}) {
  return (
    <div
      ref={refEl}
      className="h-12 flex items-center justify-center text-[12px]"
      style={{
        color: 'var(--text-muted)',
        opacity: show ? 0.78 : 0,
        pointerEvents: 'none',
      }}
      aria-hidden={!show}
    >
      {show && (
        <span className="inline-flex items-center gap-2">
          <MapSpinner size={12} />
          {text}
        </span>
      )}
    </div>
  );
}

/** 单行更新条目：改了什么最重要，类型和模块只是旁注 */
function EntryRow({ entry, newCutoff }: { entry: FlatEntry; newCutoff: number | null }) {
  const committedAt = entry.commitTimeUtc ? Date.parse(entry.commitTimeUtc) : NaN;
  const isFresh = newCutoff !== null && committedAt > newCutoff;
  return (
    <div className="flex items-baseline gap-3 rounded-lg px-2 py-2 hover-bg-soft">
      <span className="w-12 shrink-0 whitespace-nowrap text-[12px] text-token-muted">{typeLabel(entry.type)}</span>
      <span className="line-clamp-2 min-w-0 flex-1 text-[14px] leading-relaxed text-token-primary sm:line-clamp-1" title={entry.description}>{entry.description}</span>
      {isFresh && <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--semantic-success-text)' }} title="上次打开之后新增的">新</span>}
      <span className="hidden w-[110px] shrink-0 truncate text-right text-[12px] text-token-muted sm:block">{entry.module}</span>
    </div>
  );
}

interface PublishStatusMeta {
  label: string;
  color: string;
  bg: string;
  border: string;
}

function getPublishStatusMeta(status?: string | null): PublishStatusMeta {
  if (status === 'published') {
    return {
      label: '已发布',
      color: 'var(--semantic-success-text)',
      bg: 'var(--semantic-success-soft)',
      border: 'var(--semantic-success-border)',
    };
  }
  if (status === 'pending') {
    return {
      label: '需要真人审核发布',
      color: 'var(--semantic-warning-text)',
      bg: 'var(--semantic-warning-soft)',
      border: 'var(--semantic-warning-border)',
    };
  }
  return {
    label: '需要真人审核发布',
    color: 'var(--semantic-neutral-text)',
    bg: 'var(--semantic-neutral-soft)',
    border: 'var(--semantic-neutral-border)',
  };
}

function resolveLinkedDefectStatus(defects: GitHubLinkedDefect[]): PublishStatusMeta | null {
  if (defects.length === 0) return null;
  if (defects.every((defect) => defect.publishStatus === 'published')) {
    return getPublishStatusMeta('published');
  }
  if (defects.some((defect) => defect.publishStatus === 'pending')) {
    return getPublishStatusMeta('pending');
  }
  return getPublishStatusMeta('unknown');
}

function buildDefectDetailUrl(defect: GitHubLinkedDefect): string {
  const params = new URLSearchParams({ defectId: defect.defectId });
  if (defect.traceId) params.set('traceId', defect.traceId);
  return `/defect-agent?${params.toString()}`;
}

function LinkedDefectsPopover({ defects }: { defects: GitHubLinkedDefect[] }) {
  const [open, setOpen] = useState(false);
  const status = resolveLinkedDefectStatus(defects);
  if (defects.length === 0 || !status) return null;

  const hasMine = defects.some((defect) => defect.isSubmittedByMe);
  const mineCount = defects.filter((defect) => defect.isSubmittedByMe).length;
  const badgeCount = hasMine ? mineCount : defects.length;
  const buttonMeta = hasMine
    ? {
        label: '我的缺陷',
        color: 'var(--semantic-purple-text)',
        bg: 'var(--semantic-purple-soft)',
        border: 'var(--semantic-purple-border)',
        icon: UserCheck,
      }
    : {
        label: '关联缺陷',
        color: status.color,
        bg: status.bg,
        border: status.border,
        icon: Bug,
      };
  const ButtonIcon = buttonMeta.icon;

  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((current) => !current)}
        className="inline-flex items-center gap-1.5 h-[26px] px-2 rounded-md text-[12px] transition-colors"
        style={{
          color: buttonMeta.color,
          background: buttonMeta.bg,
          border: `1px solid ${buttonMeta.border}`,
        }}
        title={hasMine ? '查看我提交且关联此更新的缺陷' : '查看该更新关联的缺陷'}
      >
        <ButtonIcon size={11} />
        {buttonMeta.label} {badgeCount}
        <span style={{ color: buttonMeta.color, opacity: 0.86 }}>{status.label}</span>
      </button>
      {open && (
        <div
          className="surface-popover absolute right-0 top-[32px] z-40 w-[420px] max-w-[calc(100vw-48px)] rounded-lg p-3"
        >
          <div className="surface-panel-header flex items-center justify-between gap-3 pb-2">
            <div className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-token-primary">
              {hasMine ? <UserCheck size={13} /> : <Bug size={13} />}
              {hasMine ? '我的关联缺陷' : '关联缺陷'}
            </div>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="hover-bg-soft h-6 w-6 inline-flex items-center justify-center rounded-md text-token-secondary"
              title="关闭"
            >
              <X size={13} />
            </button>
          </div>
          <div className="mt-2 space-y-2">
            {defects.map((defect) => (
              <div
                key={defect.traceId}
                className="rounded-md p-2"
                style={{
                  background: defect.isSubmittedByMe ? 'var(--semantic-purple-soft)' : 'var(--nested-block-bg)',
                  border: `1px solid ${defect.isSubmittedByMe ? 'var(--semantic-purple-border)' : 'var(--nested-block-border)'}`,
                }}
              >
                <div className="flex items-start justify-between gap-2">
                  <a
                    href={buildDefectDetailUrl(defect)}
                    className="text-[13px] font-medium hover:underline"
                    style={{ color: 'var(--semantic-info-text)' }}
                  >
                    {defect.defectNo ? `#${defect.defectNo}` : '缺陷'} {defect.defectTitle || '未命名缺陷'}
                  </a>
                  <div className="shrink-0 inline-flex items-center gap-1">
                    {defect.isSubmittedByMe && (
                      <span
                        className="rounded px-1.5 py-0.5 text-[11px]"
                        style={{
                          color: 'var(--semantic-purple-text)',
                          background: 'var(--semantic-purple-soft)',
                          border: '1px solid var(--semantic-purple-border)',
                        }}
                      >
                        我提交的
                      </span>
                    )}
                    <span
                      className="rounded px-1.5 py-0.5 text-[11px]"
                      style={{
                        color: getPublishStatusMeta(defect.publishStatus).color,
                        background: getPublishStatusMeta(defect.publishStatus).bg,
                        border: `1px solid ${getPublishStatusMeta(defect.publishStatus).border}`,
                      }}
                    >
                      {getPublishStatusMeta(defect.publishStatus).label}
                    </span>
                  </div>
                </div>
                {defect.reporterName && (
                  <div className="mt-1 text-[11px] text-token-muted">
                    提交人：{defect.reporterName}
                  </div>
                )}
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <a
                    href={buildDefectDetailUrl(defect)}
                    className="inline-flex items-center gap-1 text-[12px] hover:underline text-token-secondary"
                  >
                    <Eye size={11} />
                    查看缺陷
                  </a>
                  {defect.commitSha && (
                    <span
                      className="inline-flex items-center gap-1 text-[12px] text-token-muted"
                    >
                      <GitCommit size={11} />
                      {defect.commitSha.slice(0, 7)}
                    </span>
                  )}
                  {defect.pullRequestUrl && (
                    <a
                      href={defect.pullRequestUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[12px] hover:underline text-token-secondary"
                    >
                      <Github size={11} />
                      {defect.pullRequestNumber ? `PR #${defect.pullRequestNumber}` : 'PR'}
                    </a>
                  )}
                  {defect.previewUrl && (
                    <a
                      href={defect.previewUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[12px] hover:underline text-token-secondary"
                    >
                      <Eye size={11} />
                      验收地址
                    </a>
                  )}
                  {defect.visualReportUrl && (
                    <a
                      href={defect.visualReportUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[12px] hover:underline text-token-secondary"
                    >
                      <FileCheck2 size={11} />
                      验收报告
                    </a>
                  )}
                  {defect.knowledgeBaseUrl && (
                    <a
                      href={defect.knowledgeBaseUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-[12px] hover:underline text-token-secondary"
                    >
                      <FileText size={11} />
                      知识库
                    </a>
                  )}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

/** 提交、待审核共用的一行：说明在前，人和时间是旁注，编号放进悬停提示 */
function CommitRow({ title, hint, person, avatarUrl, note, time, defects, href, isNew }: {
  title: string; hint: string; person: string; avatarUrl?: string | null; note?: string; time: string;
  defects: GitHubLinkedDefect[]; href: string; isNew?: boolean;
}) {
  return (
    <div className="flex items-center gap-3 rounded-lg px-2 py-2 hover-bg-soft" title={hint}>
      {avatarUrl
        ? <img src={avatarUrl} alt="" className="h-5 w-5 shrink-0 rounded-full" referrerPolicy="no-referrer" loading="lazy" />
        : <span aria-hidden className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-token-nested text-[10px] text-token-secondary">{(person.trim()[0] || '?').toUpperCase()}</span>}
      <a href={href} target="_blank" rel="noreferrer" className="line-clamp-2 min-w-0 flex-1 text-[14px] leading-relaxed text-token-primary no-underline hover:underline sm:line-clamp-1">{title}</a>
      {isNew && <span className="shrink-0 text-[11px] font-medium" style={{ color: 'var(--semantic-success-text)' }}>新</span>}
      {note && <span className="shrink-0 text-[12px] text-token-muted">{note}</span>}
      <LinkedDefectsPopover defects={defects} />
      <span className="hidden max-w-[160px] shrink-0 truncate text-[12px] text-token-muted sm:block">{person}</span>
      <span className="w-[72px] shrink-0 text-right text-[12px] tabular-nums text-token-muted">{time}</span>
    </div>
  );
}

const HOTFIX_MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

/** 一条缺陷修复：标题进缺陷详情，下面一行是谁提的、改在哪、怎么验收 */
function HotfixRow({ item }: { item: GitHubHotfixEntry }) {
  const defectUrl = `/defect-agent?defectId=${encodeURIComponent(item.defectId)}`;
  const reporterAvatar = resolveAvatarUrl({ avatarFileName: item.reporterAvatarFileName ?? undefined });
  return (
    <div className="flex flex-col gap-1 rounded-lg px-2 py-2.5 hover-bg-soft">
      <div className="flex min-w-0 items-center gap-3">
        <Link to={defectUrl} className="line-clamp-2 min-w-0 flex-1 text-[14px] leading-relaxed text-token-primary hover:underline sm:line-clamp-1" title={item.defectNo ? `缺陷 ${item.defectNo}` : undefined}>
          {item.defectTitle || '未命名缺陷'}
        </Link>
        <span className="shrink-0 text-[12px] text-token-muted">{getPublishStatusMeta(item.publishStatus).label}</span>
        <span className="w-[72px] shrink-0 text-right text-[12px] tabular-nums text-token-muted" title={item.createdAt ? new Date(item.createdAt).toLocaleString() : undefined}>{formatRelativeTime(item.createdAt)}</span>
      </div>

      {/* 次行：提交人 + 修复 commit / PR + 验收链接 */}
      <div className="flex items-center gap-x-3 gap-y-1.5 flex-wrap text-[12px] text-token-muted">
        {item.reporterName && (
          <span className="inline-flex items-center gap-1.5">
            <img
              src={reporterAvatar}
              alt=""
              className="h-4 w-4 rounded-full object-cover"
              onError={(e) => {
                e.currentTarget.onerror = null;
                e.currentTarget.src = resolveNoHeadAvatarUrl();
              }}
            />
            提交人 {item.reporterName}
            {item.isSubmittedByMe && (
              <span>（我提交的）</span>
            )}
          </span>
        )}
        {item.shortSha && (
          item.commitUrl ? (
            <a href={item.commitUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline" style={{ color: 'var(--text-secondary)', fontFamily: HOTFIX_MONO }} title="查看修复 commit">
              <GitCommit size={11} />
              {item.shortSha}
            </a>
          ) : (
            <span className="inline-flex items-center gap-1" style={{ fontFamily: HOTFIX_MONO }}>
              <GitCommit size={11} />
              {item.shortSha}
            </span>
          )
        )}
        {item.pullRequestUrl && (
          <a href={item.pullRequestUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline text-token-secondary" title="查看 GitHub PR">
            <Github size={11} />
            {item.pullRequestNumber ? `PR #${item.pullRequestNumber}` : 'PR'}
          </a>
        )}
        {item.previewUrl && (
          <a href={item.previewUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline text-token-secondary">
            <Eye size={11} />
            验收地址
          </a>
        )}
        {item.visualReportUrl && (
          <a href={item.visualReportUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline text-token-secondary">
            <FileCheck2 size={11} />
            验收报告
          </a>
        )}
        {item.knowledgeBaseUrl && (
          <a href={item.knowledgeBaseUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 hover:underline text-token-secondary">
            <FileText size={11} />
            知识库
          </a>
        )}
      </div>
    </div>
  );
}
