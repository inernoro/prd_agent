import { Activity, AlertCircle, ArrowUpLeft, Bell, Check, Clock, Edit3, Folder, FolderPlus, Grid2X2, Hash, Layers, LayoutGrid, Link2, List, Lock, Maximize, MessageSquare, MoreHorizontal, Plus, Search, Sparkles, Trash2, Users, X } from 'lucide-react';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { cardSnapshot } from '@/components/layout/CardVisit';
import { SurfaceCard } from '@/components/layout/SurfaceCard';
import { useEffect, useRef, useState, type DragEvent as ReactDragEvent, type ReactNode } from 'react';
import { cdsHoleImage } from '../../../../src/shared/cds-hole';
import type { DesignComment, DesignEntry, DesignModuleRef, DesignTeamGroup, DesignTheme, DesignVersion, DesignViewerState, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { charterOf, FrameworkBadge, FrameworkPreview, FrameworkStatus, frameworkTabs, frameworkUses } from './DesignFrameworkCards';
import { FolderCover } from './FolderCover';
import { DesignFrameworkHub } from './DesignPanels';
import { DesignRequirementList } from './DesignRequirements';
import { designWayLibraryPath } from './DesignQuestionView';
import { controlShort } from './DesignControl';
import { adoptedFrameworkVersion, latestDesignRecordAt } from '../../../../src/shared/design-workspace';
import { designArtifact, designDate, designFeedbackAwaitsViewer, designPublisherLabel, designStatus, failedBaseline, isNewDesignRequirement, latestDesign, legacyRequirementGroup, newDesignLabel, openReviews, scopeKey, statusNames, type DesignCommand } from './design-ui';
import {
  canActorManageBoardOwnership,
  canActorMutateBoard,
  effectiveBoardVisibility,
  extractBoardFramePreviewMeta,
  isAgentAuthoredBoard,
  isBoardOwnedByActor,
  MAX_BOARD_TAGS,
  normalizeBoardTagToken,
  sourceBoardIdOfVersion,
  type DesignBoardEntry,
} from '../../../../src/shared/design-board';

export const libraryStatuses = [
  ['all', '全部状态'], ['attention', '等你处理'], ['unassigned', '待认领需求'],
  ['review', statusNames.review], ['failed', statusNames.failed],
  ['draft', statusNames.draft], ['passed', statusNames.passed],
] as const;
const legacyStatuses: Record<string, string> = { active: '原筛选 · 实现中', signed: '原筛选 · 已验收', frozen: '原筛选 · 已定稿' };
export const libraryStatus = (value: string | null) =>
  value && (libraryStatuses.some(([id]) => id === value) || Object.hasOwn(legacyStatuses, value)) ? value : '';

export type LibraryKindFilter = 'all' | 'design' | 'board';

type LibraryQuery = {
  search: string; group: string; status: string; tag: string; framework: string; system: string; module: string;
  view?: string; team?: string; focus?: string;
};

export interface BoardMetaPatch {
  group?: string | null;
  scope?: DesignModuleRef | null;
  visibility?: 'personal' | 'team';
  teamId?: string | null;
  teamLabel?: string | null;
  tags?: string[] | null;
}

type DraggedDesignItem = {
  kind: 'board' | 'design';
  id: string;
  title: string;
  currentFolder?: string;
};

/**
 * 原生中文拼音输入法（IME）与 Delete / Backspace 零阻塞受控搜索输入框：
 * 本地 draft 态同步响应每一次击键与删除，不在 composition 进行中触发路由 startTransition 回写覆盖 DOM value。
 */
function CompositionSearchInput({
  value,
  placeholder,
  ariaLabel,
  onCommit,
}: {
  value: string;
  placeholder: string;
  ariaLabel: string;
  onCommit: (next: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const composingRef = useRef(false);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!composingRef.current && (!focusedRef.current || value === '')) {
      setDraft(value);
    }
  }, [value]);

  return (
    <label className="dw-search db-search-box">
      <Search />
      <input
        type="text"
        data-testid="design-library-search-input"
        aria-label={ariaLabel}
        placeholder={placeholder}
        value={draft}
        onFocus={() => {
          focusedRef.current = true;
        }}
        onBlur={() => {
          focusedRef.current = false;
          if (!composingRef.current && draft !== value) {
            onCommit(draft);
          }
        }}
        onCompositionStart={() => {
          composingRef.current = true;
        }}
        onCompositionEnd={event => {
          composingRef.current = false;
          const next = event.currentTarget.value;
          setDraft(next);
          onCommit(next);
        }}
        onChange={event => {
          const next = event.target.value;
          setDraft(next);
          if (!composingRef.current) {
            onCommit(next);
          }
        }}
        onKeyDown={event => {
          event.stopPropagation();
          if (event.key === 'Escape' && !composingRef.current && draft) {
            event.preventDefault();
            setDraft('');
            onCommit('');
          }
        }}
      />
      {draft.length > 0 && (
        <button
          type="button"
          className="db-search-clear"
          data-testid="design-library-search-clear"
          aria-label="清空搜索词"
          onMouseDown={event => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={event => {
            event.preventDefault();
            event.stopPropagation();
            composingRef.current = false;
            setDraft('');
            onCommit('');
          }}
        >
          <X size={13} />
        </button>
      )}
    </label>
  );
}
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();
const isPrototypeBuild = () =>
  Boolean(typeof document !== 'undefined' && document?.querySelector?.('meta[name="cds-prototype-build"]'));

function entryWasMovedToRoot(entry: DesignEntry, aliases: Record<string, string | null>): boolean {
  if (entry.groupOverride === null) return true;
  const orig = (entry.groupOverride ?? latestDesign(entry).group)?.trim();
  if (orig && Object.hasOwn(aliases, orig) && aliases[orig] === null) return true;
  return false;
}

function parseTimestampMs(value?: string): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function compareTimestampsDesc(a?: string, b?: string): number {
  const diff = parseTimestampMs(b) - parseTimestampMs(a);
  if (diff !== 0) return diff;
  return (b ?? '').localeCompare(a ?? '');
}

export function designEntryUpdatedAt(entry: DesignEntry): string {
  let latest = latestDesign(entry).createdAt;
  let latestMs = parseTimestampMs(latest);
  const consider = (candidate?: string) => {
    if (!candidate) return;
    const ms = parseTimestampMs(candidate);
    if (ms > latestMs || (ms === latestMs && candidate > latest)) {
      latest = candidate;
      latestMs = ms;
    }
  };
  for (const v of entry.versions) consider(v.createdAt);
  consider(latestDesignRecordAt(entry));
  for (const run of entry.runs) {
    consider(run.createdAt);
    consider(run.signed?.at);
  }
  for (const freeze of entry.freezes ?? []) consider(freeze.at);
  consider(entry.control?.lastActiveAt);
  consider(entry.control?.control?.accepted?.at);
  consider(entry.control?.control?.givenAt);
  return latest;
}

const shanghaiDayFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const shanghaiTimeFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});
const shanghaiFullFmt = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
});

function designUpdatedTimeLabel(value?: string): string {
  const ms = parseTimestampMs(value);
  if (!ms || !value) return '时间未记录';
  const date = new Date(ms);
  if (shanghaiDayFmt.format(date) === shanghaiDayFmt.format(new Date())) {
    return `今天 ${shanghaiTimeFmt.format(date)}`;
  }
  return designDate(value);
}

function designUpdatedFullTitle(value?: string, extraDetail?: string): string | undefined {
  const ms = parseTimestampMs(value);
  if (!ms) return extraDetail;
  const base = `最近更新：${shanghaiFullFmt.format(new Date(ms))}`;
  return extraDetail ? `${base} · ${extraDetail}` : base;
}

const shanghaiIsoDateFmt = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

function shanghaiCalendarDayMs(ms: number): number {
  const parts = shanghaiIsoDateFmt.format(new Date(ms)).split('-');
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = Number(parts[2]);
  return Date.UTC(y, (m || 1) - 1, d || 1);
}

export function isTimestampTodayInShanghai(value?: string, nowMs = Date.now()): boolean {
  const ms = parseTimestampMs(value);
  if (!ms) return false;
  return shanghaiDayFmt.format(new Date(ms)) === shanghaiDayFmt.format(new Date(nowMs));
}

export function toChronologicalTimeBucket(
  value?: string,
  nowMs = Date.now(),
): { key: string; label: string; isToday: boolean } {
  const ms = parseTimestampMs(value);
  if (!ms) return { key: 'unknown', label: '时间未记录', isToday: false };
  const todayDayMs = shanghaiCalendarDayMs(nowMs);
  const itemDayMs = shanghaiCalendarDayMs(ms);
  const dayDiff = Math.round((todayDayMs - itemDayMs) / 86_400_000);
  if (dayDiff <= 0) return { key: 'today', label: '今天', isToday: true };
  if (dayDiff < 7) return { key: '7d', label: '近 7 天', isToday: false };
  if (dayDiff < 30) return { key: '30d', label: '近 30 天', isToday: false };
  const [itemY, itemM] = shanghaiIsoDateFmt.format(new Date(ms)).split('-');
  const [nowY] = shanghaiIsoDateFmt.format(new Date(nowMs)).split('-');
  if (itemY === nowY) {
    return { key: `m-${itemY}-${itemM}`, label: `${Number(itemM)} 月`, isToday: false };
  }
  return { key: `m-${itemY}-${itemM}`, label: `${itemY} 年 ${Number(itemM)} 月`, isToday: false };
}

type WhoNeedsMeCue = {
  short: string;
  detail: string;
};

type StatusChangeSummary = {
  /** 仅在补充静态状态之外的关键变更时展示（例如 升至 V5 / 新增讨论 / 定稿 V3 / 定版 V2 / 已转需求） */
  badge?: string;
  detail: string;
  hasTransition: boolean;
  isUnread: boolean;
};

function summarizeDesignStatusChange(entry: DesignEntry, viewer: DesignViewerState): StatusChangeSummary {
  const version = latestDesign(entry);
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const latestRec = latestDesignRecordAt(entry);
  const publisher = designPublisherLabel(version.publisher.label);

  if (held?.state === 'stalled') {
    return { detail: `${held.text} · ${held.title}`, hasTransition: true, isUnread: Boolean(unread) };
  }
  if (held?.state === 'waiting') {
    return { detail: `${held.text} · ${held.title}`, hasTransition: true, isUnread: Boolean(unread) };
  }
  if (held?.state === 'working') {
    return { badge: '实施中', detail: `${held.text} · ${held.title}`, hasTransition: true, isUnread: Boolean(unread) };
  }
  if (status === 'review') {
    return {
      badge: unread ? `新 V${version.version}` : undefined,
      detail: `${publisher}提请评审 V${version.version}`,
      hasTransition: true,
      isUnread: Boolean(unread),
    };
  }
  if (status === 'failed' && failed !== undefined) {
    return { detail: `实施基线 V${failed} 验收未通过`, hasTransition: true, isUnread: Boolean(unread) };
  }
  if (unread) {
    return {
      badge: version.version > 1 ? `升至 V${version.version}` : '新发初稿',
      detail: `${publisher}发布了 V${version.version}`,
      hasTransition: true,
      isUnread: true,
    };
  }
  if (parseTimestampMs(latestRec) > parseTimestampMs(version.createdAt)) {
    return {
      badge: '新讨论',
      detail: '发布后新增了评审或反馈跟进记录',
      hasTransition: true,
      isUnread: false,
    };
  }
  if (status === 'passed') {
    return { detail: `V${version.version} 已签收通过`, hasTransition: true, isUnread: false };
  }
  if (entry.frozen !== undefined) {
    return {
      badge: `基线 V${entry.frozen}`,
      detail: `已锁定实施基线 V${entry.frozen}`,
      hasTransition: true,
      isUnread: false,
    };
  }
  return { detail: `当前状态：${statusNames[status]}`, hasTransition: false, isUnread: false };
}

function summarizeBoardStatusChange(board: DesignBoardEntry, nowMs = Date.now()): StatusChangeSummary {
  const latestVer = board.versions?.at(-1);
  if (board.promotedDesignKey) {
    return {
      badge: '已转需求',
      detail: `已从画板升级为正式需求 ${board.promotedDesignKey}`,
      hasTransition: true,
      isUnread: false,
    };
  }
  if (board.referencedByDesignId) {
    return {
      detail: `已被正式设计稿 ${board.referencedByDesignId} 引用`,
      hasTransition: true,
      isUnread: false,
    };
  }
  if (latestVer) {
    return {
      badge: `定版 V${latestVer.version}`,
      detail: `已标记画板版本 V${latestVer.version}（${latestVer.label}）`,
      hasTransition: true,
      isUnread: isTimestampTodayInShanghai(latestVer.createdAt, nowMs),
    };
  }
  const updatedToday = isTimestampTodayInShanghai(board.updatedAt, nowMs);
  return {
    detail: updatedToday ? `${board.ownerLabel ?? board.author.label}今天更新了画板` : `自由画板 · ${board.frames.length} 屏`,
    hasTransition: updatedToday,
    isUnread: updatedToday,
  };
}

const pageTheme = (): DesignTheme =>
  typeof document !== 'undefined' && document.documentElement?.dataset?.theme === 'dark' ? 'dark' : 'light';
function usePageTheme(): DesignTheme {
  const [theme, setTheme] = useState(pageTheme);
  useEffect(() => {
    const follow = () => setTheme(pageTheme());
    follow();
    const observer = new MutationObserver(follow);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

function DesignMicroCoverSvg({ entry, version, theme }: { entry?: DesignEntry; version: DesignVersion; theme: DesignTheme }) {
  const key = `${entry?.designKey ?? ''} ${version.framework ?? ''} ${entry?.scope?.moduleId ?? ''}`.toLowerCase();
  const isSplit = key.includes('record') || key.includes('visual');
  const isMobile = key.includes('mobile') || key.includes('field');
  const dark = theme === 'dark';

  const pageBg = dark ? '#191b20' : '#ffffff';
  const pageHead = dark ? '#21242c' : '#f8f6f2';
  const pageBorder = dark ? '#2f333d' : '#e4e0d8';
  const inkStrong = dark ? '#d4d4d8' : '#44403c';
  const inkMuted = dark ? '#52525b' : '#d6d3cd';
  const inkSoft = dark ? '#2c303a' : '#ece9e2';
  const statusBar = dark ? '#4ade80' : '#5b9a6f';
  const cta = '#e05d26';

  return (
    <svg className="db-doc-svg-thumb" viewBox="0 0 240 142" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
      <rect x="0.5" y="0.5" width="239" height="141" rx="4.5" fill={pageBg} stroke={pageBorder} strokeWidth="1" />
      <rect x="1" y="1" width="238" height="22" rx="4" fill={pageHead} />
      <line x1="1" y1="23" x2="239" y2="23" stroke={pageBorder} strokeWidth="1" />
      <rect x="12" y="9" width="34" height="5" rx="2" fill={inkStrong} opacity="0.72" />
      <rect x="52" y="10" width="24" height="3.5" rx="1.5" fill={inkMuted} />
      <rect x="182" y="8" width="18" height="7" rx="2" fill={inkSoft} />
      <rect x="204" y="8" width="24" height="7" rx="2" fill={cta} opacity="0.9" />

      {isMobile ? (
        <>
          <rect x="76" y="30" width="88" height="102" rx="7" fill={pageHead} stroke={pageBorder} strokeWidth="1" />
          <rect x="85" y="39" width="42" height="5" rx="2" fill={inkStrong} opacity="0.72" />
          <rect x="85" y="50" width="70" height="24" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="85" y="80" width="70" height="20" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="85" y="108" width="70" height="14" rx="3.5" fill={inkStrong} opacity="0.82" />
        </>
      ) : isSplit ? (
        <>
          <rect x="12" y="32" width="144" height="98" rx="4" fill={pageBg} stroke={pageBorder} strokeWidth="0.9" />
          <rect x="20" y="42" width="54" height="5" rx="2" fill={inkStrong} opacity="0.7" />
          <rect x="20" y="55" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="72" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="89" width="126" height="12" rx="2.5" fill={inkSoft} />
          <rect x="20" y="108" width="78" height="10" rx="2.5" fill={inkMuted} opacity="0.55" />

          <rect x="164" y="32" width="64" height="98" rx="4" fill={pageHead} stroke={pageBorder} strokeWidth="0.9" />
          <rect x="172" y="42" width="34" height="4.5" rx="2" fill={inkStrong} opacity="0.65" />
          <rect x="172" y="54" width="48" height="18" rx="3" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
          <rect x="172" y="78" width="48" height="18" rx="3" fill={pageBg} stroke={pageBorder} strokeWidth="0.8" />
        </>
      ) : (
        <>
          <rect x="14" y="33" width="48" height="5.5" rx="2" fill={inkStrong} opacity="0.76" />
          <line x1="14" y1="47" x2="226" y2="47" stroke={pageBorder} strokeWidth="0.9" />
          {[58, 74, 90, 106].map((y, i) => (
            <g key={y}>
              <rect x="14" y={y} width={i % 2 === 0 ? 44 : 38} height="4.5" rx="2" fill={inkStrong} opacity="0.66" />
              <rect x="86" y={y} width="26" height="4.5" rx="2" fill={inkMuted} opacity="0.7" />
              <rect x="150" y={y} width="18" height="4.5" rx="2" fill={statusBar} opacity="0.78" />
              <rect x="198" y={y} width="24" height="4.5" rx="2" fill={inkMuted} opacity="0.5" />
            </g>
          ))}
        </>
      )}
      <text x="228" y="135" textAnchor="end" fill={inkMuted} fontSize="7.5" fontFamily="var(--cds-font-mono)">
        V{version.version}
      </text>
    </svg>
  );
}

function DesignCover({ projectId, entry, version, theme, pending, richFallback, folder }: {
  projectId: string; entry?: DesignEntry; version: DesignVersion; theme: DesignTheme; pending?: boolean; richFallback?: boolean; folder?: boolean;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const screen = version.screens.find(scene => version.renders?.[scene.id]?.[theme])
    ?? version.screens.find(scene => version.renders?.[scene.id]);
  const selectedTheme = screen?.themes.includes(theme) ? theme : screen?.themes[0] ?? theme;
  const shot = screen && version.renders?.[screen.id];
  const render = [version.cover, version.coverDark].find(cover => cover?.theme === theme) ?? shot?.[theme]
    ?? version.cover ?? shot?.[selectedTheme];
  if (render) {
    const src = designArtifact(projectId, render.id);
    if (folder) return <FolderCover key={src} src={src} />;
    if (failedSrc !== src || !richFallback) {
      return <img src={src} alt="" loading="lazy" onError={richFallback ? () => setFailedSrc(src) : undefined} />;
    }
  }
  if (richFallback) return <DesignMicroCoverSvg entry={entry} version={version} theme={theme} />;
  return <span className="dw-mini-empty" aria-hidden>{pending ? '封面生成中' : <Layers size={16} />}</span>;
}

export function BoardCanvasGlyph({ size = 13 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <rect x="1.5" y="3.25" width="7.25" height="9.5" rx="1.6" />
      <rect x="10.5" y="2.25" width="4" height="6.75" rx="1.25" />
      <path d="M8.75 6.5h1.75" />
      <circle cx="12.5" cy="12" r="1.35" />
    </svg>
  );
}

function resolveBoardBrandKind(board: DesignBoardEntry): 'cds' | 'map' | 'llmgw' {
  const sys = (board.scope?.systemId ?? '').trim().toLowerCase();
  if (sys === 'llmgw' || sys === 'llm-gateway') return 'llmgw';
  if (sys === 'map' || sys === 'prd-admin' || sys === 'prd-api' || sys === 'prd-agent') return 'map';
  if (sys === 'cds') return 'cds';

  if (board.frames.some(f => f.template?.startsWith('gw-'))) return 'llmgw';
  if (board.frames.some(f => f.template?.startsWith('mob-'))) return 'map';
  if (board.frames.some(f => f.template?.startsWith('cds-'))) return 'cds';

  const hay = `${board.group ?? ''} ${board.title}`.toLowerCase();
  if (hay.includes('fw-llmgw') || /\bllmgw\b|llm\s*gateway|模型网关/.test(hay)) return 'llmgw';
  if (hay.includes('fw-map-admin') || /\bprd-admin\b|(?:^|[\s·\-_/])map(?:$|[\s·\-_/]|平台|管理台|移动端)/.test(hay)) return 'map';
  if (hay.includes('fw-cds-ui')) return 'cds';
  return 'cds';
}

function BoardMiniThumbnail({ board, theme }: { board: DesignBoardEntry; theme: DesignTheme }) {
  const frames = board.frames;
  const count = frames.length;
  const patternId = `dots-${board.id.replace(/[^a-zA-Z0-9_-]/g, '')}-${theme}`;
  const dark = theme === 'dark';
  const brandKind = resolveBoardBrandKind(board);
  const latestVer = board.versions?.at(-1);

  const cardBg = dark ? '#1f2229' : '#ffffff';
  const cardAlt = dark ? '#262932' : '#f8f6f2';
  const border = dark ? '#383c48' : '#d8d3c9';
  const borderFocus = dark ? '#e4e4e7' : '#292524';
  const ink = dark ? '#e4e4e7' : '#292524';
  const sub = dark ? '#9ca3af' : '#78716c';
  const defaultBlock = dark ? '#2c303b' : '#ece8e1';
  const brandAccent =
    brandKind === 'cds' ? '#e05d26' : brandKind === 'llmgw' ? '#7c3aed' : '#d97757';

  const useTwoRowMatrix =
    count >= 3 && (board.defaultLayout === 'grid' || frames.some(f => f.y > (frames[0]?.y ?? 0) + 180));
  const previewFrames = frames.slice(0, useTwoRowMatrix ? 4 : frames.some(f => f.width >= 720) ? 3 : 4);
  const extraCount = Math.max(0, count - previewFrames.length);
  const boardHeadline = board.title.replace(/^[^·]+·\s*/, '').slice(0, 18);

  const renderArchetypeBody = (
    meta: ReturnType<typeof extractBoardFramePreviewMeta>,
    w: number,
    h: number,
    accent: string,
    labelFill: string,
    innerBlock: string,
    compactRow: boolean,
  ) => {
    const pad = w <= 56 ? 4.5 : 6.5;
    const topY = compactRow ? 13 : 15;
    const availW = Math.max(14, w - pad * 2);
    const availH = Math.max(12, h - topY - 4);
    const heading = meta.headings?.[0]?.slice(0, Math.max(4, Math.floor(availW / 6.2))) ?? '';

    if (meta.archetype === 'mobile-cards') {
      return (
        <g transform={`translate(${pad}, ${topY})`}>
          {heading && availH >= 34 && (
            <text x="0" y="6.2" fill={labelFill} fillOpacity="0.78" fontSize="5.8" fontWeight="600" fontFamily="Inter, system-ui, sans-serif">
              {heading}
            </text>
          )}
          <rect x="0" y={heading ? 9 : 2} width={availW} height={Math.min(18, availH * 0.34)} rx="3" fill={accent} fillOpacity="0.18" />
          <rect x="0" y={(heading ? 12 : 5) + Math.min(18, availH * 0.34)} width={availW} height={Math.min(14, availH * 0.25)} rx="2.5" fill={innerBlock} />
          {availH >= 48 && (
            <rect x="0" y={availH - 9} width={availW} height="6.5" rx="3" fill={accent} fillOpacity="0.78" />
          )}
        </g>
      );
    }

    if (meta.archetype === 'kpi-dashboard') {
      const kpiW = Math.max(8, (availW - 6) / 3);
      return (
        <g transform={`translate(${pad}, ${topY})`}>
          {[0, 1, 2].map(k => (
            <rect
              key={k}
              x={k * (kpiW + 3)}
              y="0"
              width={kpiW}
              height={Math.min(14, availH * 0.32)}
              rx="2.4"
              fill={k === 0 ? accent : innerBlock}
              fillOpacity={k === 0 ? 0.24 : 0.92}
            />
          ))}
          <rect x="0" y={Math.min(17, availH * 0.38)} width={availW} height={Math.max(10, availH - Math.min(19, availH * 0.4))} rx="3" fill={innerBlock} fillOpacity="0.72" />
          <polyline
            points={`3,${availH - 6} ${availW * 0.3},${availH - 12} ${availW * 0.58},${availH - 9} ${availW - 3},${availH - 16}`}
            fill="none"
            stroke={accent}
            strokeWidth="1.35"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </g>
      );
    }

    if (meta.archetype === 'split-drawer') {
      const mainW = Math.max(10, availW * 0.62);
      const sideW = Math.max(8, availW - mainW - 3);
      return (
        <g transform={`translate(${pad}, ${topY})`}>
          <rect x="0" y="0" width={mainW} height={availH} rx="2.5" fill={innerBlock} fillOpacity="0.65" />
          <rect x="3" y="4" width={Math.max(6, mainW * 0.6)} height="3.2" rx="1.4" fill={labelFill} fillOpacity="0.55" />
          <rect x="3" y="10" width={Math.max(6, mainW - 6)} height={Math.max(6, availH * 0.34)} rx="2" fill={accent} fillOpacity="0.16" />
          <rect x={mainW + 3} y="0" width={sideW} height={availH} rx="2.5" fill={accent} fillOpacity="0.14" stroke={accent} strokeOpacity="0.32" strokeWidth="0.6" />
        </g>
      );
    }

    // sidebar-table / form-flow / editorial
    const railW = availW >= 54 ? 7 : 0;
    const bodyX = railW ? railW + 3.5 : 0;
    const bodyW = Math.max(10, availW - bodyX);
    const rowCount = compactRow ? 2 : 3;
    return (
      <g transform={`translate(${pad}, ${topY})`}>
        {railW > 0 && <rect x="0" y="0" width={railW} height={availH} rx="2" fill={innerBlock} fillOpacity="0.82" />}
        {heading ? (
          <text x={bodyX} y="5.8" fill={labelFill} fillOpacity="0.78" fontSize="5.6" fontWeight="600" fontFamily="Inter, system-ui, sans-serif">
            {heading}
          </text>
        ) : (
          <rect x={bodyX} y="1" width={bodyW * 0.54} height="3.6" rx="1.5" fill={labelFill} fillOpacity="0.58" />
        )}
        {Array.from({ length: rowCount }).map((_, rIdx) => {
          const ry = 9 + rIdx * (compactRow ? 8.5 : 11);
          if (ry + 6 > availH) return null;
          return (
            <g key={rIdx}>
              <rect x={bodyX} y={ry} width={bodyW} height={compactRow ? 6.2 : 8} rx="2" fill={rIdx === 0 ? accent : innerBlock} fillOpacity={rIdx === 0 ? 0.16 : 0.8} />
              <rect x={bodyX + 3} y={ry + 2} width={bodyW * (rIdx % 2 === 0 ? 0.46 : 0.36)} height="2.4" rx="1" fill={labelFill} fillOpacity="0.5" />
            </g>
          );
        })}
      </g>
    );
  };

  return (
    <svg
      className="db-board-svg-thumb"
      viewBox="0 0 260 150"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <pattern id={patternId} width="14" height="14" patternUnits="userSpaceOnUse">
          <circle cx="3" cy="3" r="0.95" fill="var(--db-canvas-dot)" />
        </pattern>
      </defs>
      <rect width="260" height="150" fill="var(--db-canvas-bg)" />
      <rect width="260" height="150" fill={`url(#${patternId})`} />

      {/* 左上角真实企业品牌标识、画板简题与版本徽章 */}
      <g transform="translate(11, 9)">
        {brandKind === 'cds' ? (
          <image x="0" y="1" width="13" height="13" href={cdsHoleImage} />
        ) : brandKind === 'map' ? (
          <g transform="translate(0,1) scale(0.42)" fill="#d97757">
            <path d="m10 12.6 6 6.2v6.6l-6-6.2ZM22 12.6l-6 6.2v6.6l6-6.2Z" opacity="0.5" />
            <path d="M5 7.4 10 12.8v12.8H5ZM27 7.4 22 12.8v12.8h5Z" stroke="#d97757" strokeWidth="1.8" strokeLinejoin="round" />
          </g>
        ) : (
          <g transform="translate(0,1)">
            <rect x="0" y="0" width="13" height="13" rx="3.2" fill="#7c3aed" />
            <path d="M2.2 6.5h1.5l1.2 3.3 2.1-6.6 1.4 3.3h2.1" fill="none" stroke="#ffffff" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        )}
        <text x="18" y="10.5" fill={ink} fillOpacity="0.82" fontSize="7.4" fontWeight="600" fontFamily="Inter, system-ui, sans-serif">
          {boardHeadline}
        </text>
        {(latestVer || extraCount > 0) && (
          <g transform="translate(184, 0)">
            {latestVer && (
              <g transform={`translate(${extraCount > 0 ? 0 : 28}, 0)`}>
                <rect width="26" height="14" rx="7" fill={cardBg} stroke={border} strokeWidth="0.9" />
                <text x="13" y="9.8" textAnchor="middle" fill={ink} fontSize="7.2" fontWeight="700" fontFamily="var(--cds-font-mono)">
                  V{latestVer.version}
                </text>
              </g>
            )}
            {extraCount > 0 && (
              <g transform="translate(30, 0)">
                <rect width="26" height="14" rx="7" fill={cardBg} stroke={border} strokeWidth="0.9" />
                <text x="13" y="9.8" textAnchor="middle" fill={sub} fontSize="7.2" fontWeight="600" fontFamily="var(--cds-font-mono)">
                  +{extraCount}
                </text>
              </g>
            )}
          </g>
        )}
      </g>

      {previewFrames.length === 0 ? (
        <g transform="translate(74, 48)">
          <rect width="112" height="68" rx="8" fill={cardAlt} stroke={border} strokeWidth="1" strokeDasharray="3 2" />
          <text x="56" y="38" textAnchor="middle" fill={sub} fontSize="8.5" fontFamily="Inter, system-ui, sans-serif">空白自由画板</text>
        </g>
      ) : useTwoRowMatrix ? (
        (() => {
          const cols = 2;
          const gapX = 8;
          const gapY = 7;
          const cardW = Math.floor((260 - 22 - gapX) / cols);
          const cardH = 51;
          return previewFrames.map((f, idx) => {
            const col = idx % cols;
            const row = Math.floor(idx / cols);
            const x = 11 + col * (cardW + gapX);
            const y = 29 + row * (cardH + gapY);
            const meta = extractBoardFramePreviewMeta(f);
            const fDark = Boolean(meta.dark);
            const surface = meta.bg ?? (fDark ? '#14161c' : cardBg);
            const topStrip = meta.surface ?? (fDark ? '#1e212b' : cardAlt);
            const innerBlock = fDark ? '#262a36' : defaultBlock;
            const labelFill = meta.ink ?? (fDark ? '#f4f4f5' : ink);
            const accent = meta.accent ?? brandAccent;
            const isSelected = board.winnerFrameId ? board.winnerFrameId === f.id : idx === 0;
            return (
              <g key={f.id} transform={`translate(${x}, ${y})`}>
                <rect width={cardW} height={cardH} rx="5.5" fill={surface} stroke={isSelected ? borderFocus : border} strokeWidth={isSelected ? '1.25' : '0.9'} />
                <rect x="0.8" y="0.8" width={cardW - 1.6} height="10.5" rx="4.5" fill={topStrip} />
                <circle cx="6.5" cy="6" r="2.1" fill={accent} />
                <text x="11.5" y="8.4" fill={labelFill} fontSize="6.5" fontWeight="650" fontFamily="var(--cds-font-mono)">
                  {f.code.slice(0, 5)}
                </text>
                <text x={cardW - 5} y="8.2" textAnchor="end" fill={labelFill} fillOpacity="0.58" fontSize="5.6" fontFamily="Inter, system-ui, sans-serif">
                  {f.title.slice(0, 9)}
                </text>
                {renderArchetypeBody(meta, cardW, cardH, accent, labelFill, innerBlock, true)}
              </g>
            );
          });
        })()
      ) : (
        (() => {
          const cols = previewFrames.length;
          const gap = cols === 1 ? 0 : 8;
          const hasWide = previewFrames.some(f => f.width >= 720);
          const cardW = hasWide
            ? Math.floor((260 - 22 - gap * (cols - 1)) / cols)
            : Math.min(56, Math.floor((236 - gap * (cols - 1)) / cols));
          const startX = hasWide ? 11 : Math.round((260 - (cardW * cols + gap * (cols - 1))) / 2);
          const frameH = 104;
          return previewFrames.map((f, idx) => {
            const x = startX + idx * (cardW + gap);
            const meta = extractBoardFramePreviewMeta(f);
            const fDark = Boolean(meta.dark);
            const surface = meta.bg ?? (fDark ? '#14161c' : cardBg);
            const topStrip = meta.surface ?? (fDark ? '#1e212b' : cardAlt);
            const innerBlock = fDark ? '#262a36' : defaultBlock;
            const labelFill = meta.ink ?? (fDark ? '#f4f4f5' : ink);
            const accent = meta.accent ?? brandAccent;
            const isSelected = board.winnerFrameId ? board.winnerFrameId === f.id : idx === 0;
            return (
              <g key={f.id} transform={`translate(${x}, 31)`}>
                <rect width={cardW} height={frameH} rx="6" fill={surface} stroke={isSelected ? borderFocus : border} strokeWidth={isSelected ? '1.3' : '0.95'} />
                <rect x="0.8" y="0.8" width={cardW - 1.6} height="11.5" rx="5" fill={topStrip} />
                <circle cx="6.8" cy="6.5" r="2.2" fill={accent} />
                <text x="12" y="9" fill={labelFill} fontSize="6.8" fontWeight="650" fontFamily="var(--cds-font-mono)">
                  {f.code.slice(0, 5)}
                </text>
                {cardW >= 82 && (
                  <text x={cardW - 5} y="8.8" textAnchor="end" fill={labelFill} fillOpacity="0.6" fontSize="5.8" fontFamily="Inter, system-ui, sans-serif">
                    {f.title.slice(0, 10)}
                  </text>
                )}
                {renderArchetypeBody(meta, cardW, frameH, accent, labelFill, innerBlock, false)}
              </g>
            );
          });
        })()
      )}
    </svg>
  );
}

type CardProps = {
  entry: DesignEntry; workspace: DesignWorkspace; viewer: DesignViewerState; theme: DesignTheme; href: string;
  onLarge: (entry: DesignEntry, version: DesignVersion) => void;
  task?: CardTask;
  whoNeedsMe?: WhoNeedsMeCue;
  showKindBadge?: boolean;
  folderName?: string;
  onOpenFolder?: () => void;
  activeTag?: string;
  onSelectTag?: (tag: string) => void;
  canOrganize?: boolean;
  folderOptions?: Array<{ key: string; name: string; scope?: DesignModuleRef }>;
  onMoveDesignFolder?: (designId: string, group: string | null, scope?: DesignModuleRef | null) => void;
  onDragStartItem?: (item: DraggedDesignItem, event: ReactDragEvent<HTMLElement>) => void;
  onDragEndItem?: () => void;
};
type CardTask = { label: string; href: string } | { label: string; open: () => void };

function DesignCard({
  entry,
  workspace,
  viewer,
  theme,
  href,
  onLarge,
  task,
  whoNeedsMe,
  showKindBadge,
  folderName,
  onOpenFolder,
  activeTag,
  onSelectTag,
  canOrganize,
  folderOptions = [],
  onMoveDesignFolder,
  onDragStartItem,
  onDragEndItem,
}: CardProps) {
  const version = latestDesign(entry);
  const updatedAt = designEntryUpdatedAt(entry);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const action = task ?? (failed === undefined ? undefined : { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  const target = action && 'href' in action ? action.href : href;
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const changeSummary = summarizeDesignStatusChange(entry, viewer);
  const framework = workspace.frameworks.find(row => row.id === version.framework);
  const refBoardId = sourceBoardIdOfVersion(version.note, version.tags);
  const visibleTags = (() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of version.tags) {
      const cleaned = normalizeBoardTagToken(raw);
      if (!cleaned || /^board:/i.test(cleaned)) continue;
      const lower = cleaned.toLowerCase();
      if (seen.has(lower)) continue;
      seen.add(lower);
      out.push(cleaned);
    }
    return out;
  })();
  const normalizedActiveTag = activeTag ? normalizeBoardTagToken(activeTag).toLowerCase() : '';
  const allowDrag = Boolean(canOrganize && !entry.readOnlyDemo && onMoveDesignFolder);
  return <SurfaceCard
    surfaceId={`design:${entry.id}`}
    className="dw-design-card"
    data-state={status}
    data-testid={`design-card-${entry.id}`}
    draggable={allowDrag || undefined}
    onDragStart={allowDrag ? event => onDragStartItem?.({ kind: 'design', id: entry.id, title: version.title, currentFolder: folderName }, event) : undefined}
    onDragEnd={allowDrag ? onDragEndItem : undefined}
  >
    <div className="dw-thumb">
      <DesignCover projectId={workspace.projectId} entry={entry} version={version} theme={theme} pending={workspace.coverPending} richFallback={showKindBadge || isPrototypeBuild()} />
      {action && 'open' in action
        ? <button className="dw-card-cover" type="button" aria-label={'打开稿件 ' + version.title} aria-description={action.label} onClick={action.open} />
        : <Link className="dw-card-cover" to={target}
          aria-label={'打开稿件 ' + version.title} aria-description={action?.label} />}
      {unread && <span className="dw-card-new">{unread}</span>}
      {whoNeedsMe && whoNeedsMe.short !== '待你处理' && (
        <span className="db-thumb-mention-pill" data-testid={`mention-pill-${entry.id}`} title={whoNeedsMe.detail}>
          <Bell size={10} />
          {whoNeedsMe.short}
        </span>
      )}
      {!entry.readOnlyDemo && <button className="ep-button dw-card-screen" type="button" aria-label={'大屏查看 ' + version.title}
        onClick={() => onLarge(entry, version)}><Maximize />大屏</button>}
    </div>
    <footer>
      <div className="dw-card-heading">
        <Link className="dw-card-title" to={target} title={version.title}>{version.title}</Link>
        {(held || allowDrag) && (
          <span className="db-card-heading-end">
            {held && (
              <span
                className="db-ctl-icon-cue dw-card-ctl"
                data-testid={`design-ctl-cue-${entry.id}`}
                data-state={held.state}
                data-mine={held.mine || undefined}
                title={`${held.text} · ${held.title}`}
                aria-label={held.text}
              >
                {held.state === 'stalled' ? (
                  <AlertCircle size={12} />
                ) : held.state === 'working' ? (
                  <Activity size={12} />
                ) : (
                  <Clock size={12} />
                )}
                <span className="db-list-only-text">{held.text}</span>
              </span>
            )}
            {allowDrag && (
              <details className="db-card-menu" data-testid={`design-organize-menu-${entry.id}`}>
                <summary className="db-card-menu-btn" aria-label={`整理稿件 ${version.title}`} title="移动到文件夹或外层目录">
                  <MoreHorizontal size={15} />
                </summary>
                <div className="db-card-menu-pop">
                  <div className="db-card-menu-group-label">移动到目录</div>
                  <button
                    type="button"
                    className="db-card-menu-item"
                    data-testid={`design-move-root-${entry.id}`}
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      onMoveDesignFolder?.(entry.id, null, null);
                    }}
                  >
                    <ArrowUpLeft size={13} />
                    外层根目录（未分组）
                  </button>
                  {folderOptions.map(opt => (
                    <button
                      type="button"
                      key={opt.key}
                      className="db-card-menu-item"
                      onClick={event => {
                        const det = event.currentTarget.closest('details');
                        if (det) det.open = false;
                        onMoveDesignFolder?.(entry.id, opt.scope ? null : opt.name, opt.scope ?? null);
                      }}
                    >
                      <Folder size={13} />
                      {opt.name}
                    </button>
                  ))}
                </div>
              </details>
            )}
          </span>
        )}
      </div>
      <div className="dw-card-meta">
        <span className="db-card-meta-lead">
          <span className="dw-status" data-state={status} title={changeSummary.detail}>{entry.readOnlyDemo ? '只读演示' : status === 'failed' && failed !== undefined ? `V${failed} 未通过` : statusNames[status]}</span>
          {changeSummary.badge && (
            <span className="db-change-chip" data-testid={`design-change-chip-${entry.id}`} title={changeSummary.detail}>
              {changeSummary.badge}
            </span>
          )}
          {folderName && folderName !== '未分组' && (
            onOpenFolder ? (
              <button
                type="button"
                className="db-folder-chip"
                data-testid={`design-folder-chip-${entry.id}`}
                title={`所属文件夹：${folderName}（点击仅看该文件夹）`}
                onClick={onOpenFolder}
              >
                <Folder size={11} />
                <span>{folderName}</span>
              </button>
            ) : (
              <span className="db-folder-chip" title={`所属文件夹：${folderName}`}>
                <Folder size={11} />
                <span>{folderName}</span>
              </span>
            )
          )}
          {refBoardId && (
            <Link
              className="db-ref-inline"
              data-testid={`ref-board-chip-${entry.id}`}
              title={`引自画板 ${refBoardId}`}
              aria-label={`引自画板 ${refBoardId}`}
              to={'/design?' + new URLSearchParams({ project: workspace.projectId, board: refBoardId })}
            >
              <Link2 size={11} />
              <span className="db-list-only-text">引自画板 {refBoardId}</span>
            </Link>
          )}
          {visibleTags.length > 0 && onSelectTag && (() => {
            const matchedTag = normalizedActiveTag
              ? visibleTags.find(t => t.toLowerCase() === normalizedActiveTag)
              : undefined;
            const filterTarget = matchedTag ?? visibleTags[0]!;
            return (
              <button
                type="button"
                className="db-tag-cue"
                data-testid={`design-tag-cue-${entry.id}`}
                data-active={Boolean(matchedTag) || undefined}
                title={`标签：#${visibleTags.join(' #')}（点击${matchedTag ? '取消筛选' : `按 #${filterTarget} 筛选`}）`}
                aria-label={`标签 ${visibleTags.map(t => '#' + t).join(' ')}`}
                onClick={() => onSelectTag(matchedTag ? '' : filterTarget)}
              >
                <Hash size={10} />
                <span>{visibleTags.length}</span>
              </button>
            );
          })()}
        </span>
        <time className="db-card-time" dateTime={updatedAt} title={designUpdatedFullTitle(updatedAt, whoNeedsMe?.detail ?? changeSummary.detail)}>
          {designUpdatedTimeLabel(updatedAt)}
        </time>
      </div>
      {(showKindBadge || Boolean(activeTag)) && visibleTags.length > 0 && onSelectTag && (
        <div className="db-card-tags-row">
          {visibleTags.slice(0, 3).map(t => {
            const isTagActive = Boolean(normalizedActiveTag && normalizedActiveTag === t.toLowerCase());
            return (
              <button
                type="button"
                key={t}
                className="db-tag-chip"
                data-active={isTagActive || undefined}
                onClick={() => onSelectTag(isTagActive ? '' : t)}
                title={`按标签 #${t} 筛选`}
              >
                #{t}
              </button>
            );
          })}
          {visibleTags.length > 3 && <span className="db-tag-more">+{visibleTags.length - 3}</span>}
        </div>
      )}
      <div className="dw-card-provenance">
        <span className="dw-card-person" title={designPublisherLabel(version.publisher.label)}>{designPublisherLabel(version.publisher.label).slice(0, 1)}</span>
        <code>V{version.version}</code>
        {entry.comments.length > 0 && <small className="dw-card-comments"><MessageSquare />{entry.comments.length}</small>}
        <span className="dw-card-framework">{framework
          ? <FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} />
          : <span className="dw-fw-badge" data-missing>未绑定框架</span>}</span>
      </div>
    </footer>
  </SurfaceCard>;
}

function DesignBoardCard({
  board,
  projectId,
  theme,
  folderName,
  onOpenFolder,
  activeTag,
  availableTags = [],
  onSelectTag,
  canEdit,
  canManageOwnership,
  teams = [],
  folderOptions = [],
  onPatchBoard,
  onDragStartItem,
  onDragEndItem,
}: {
  board: DesignBoardEntry;
  projectId: string;
  theme: DesignTheme;
  folderName?: string;
  onOpenFolder?: () => void;
  activeTag?: string;
  availableTags?: string[];
  onSelectTag?: (tag: string) => void;
  canEdit?: boolean;
  canManageOwnership?: boolean;
  teams?: DesignTeamGroup[];
  folderOptions?: Array<{ key: string; name: string; scope?: DesignModuleRef }>;
  onPatchBoard?: (boardId: string, patch: BoardMetaPatch) => void | boolean | Promise<void | boolean>;
  onDragStartItem?: (item: DraggedDesignItem, event: ReactDragEvent<HTMLElement>) => void;
  onDragEndItem?: () => void;
}) {
  const [tagDraft, setTagDraft] = useState('');
  const [optimisticTags, setOptimisticTags] = useState<string[] | null>(null);
  const serverTagsRef = useRef<string[]>(board.tags ?? []);
  const latestTagsRef = useRef<string[]>(board.tags ?? []);
  const inFlightTagPatchesRef = useRef(0);
  const tagPatchQueueRef = useRef<Promise<void>>(Promise.resolve());
  const serverTagsKey = (board.tags ?? []).join('\u0000');

  useEffect(() => {
    const incoming = board.tags ?? [];
    serverTagsRef.current = incoming;
    if (inFlightTagPatchesRef.current === 0) {
      latestTagsRef.current = incoming;
      setOptimisticTags(null);
    }
  }, [board.id, board.revision, serverTagsKey]);

  const boardHref = '/design?' + new URLSearchParams({ project: projectId, board: board.id });
  const isTeam = effectiveBoardVisibility(board) === 'team';
  const isAgentDraft = !isTeam && isAgentAuthoredBoard(board);
  const latestVer = board.versions?.at(-1);
  const boardChangeSummary = summarizeBoardStatusChange(board);
  const boardTags = optimisticTags ?? (board.tags ?? []);
  const normalizedActiveTag = activeTag ? normalizeBoardTagToken(activeTag).toLowerCase() : '';
  const atTagLimit = boardTags.length >= MAX_BOARD_TAGS;
  const visLabel = isTeam
    ? (board.teamLabel ? `团队 · ${board.teamLabel}` : '团队共享')
    : isAgentDraft
      ? '智能体草稿'
      : '个人画板';
  const allowDrag = Boolean(canEdit && onPatchBoard);
  const candidateTags = (() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const t of [...boardTags, ...availableTags.slice(0, 8)]) {
      const k = t.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(t);
    }
    return out;
  })();

  const enqueueTagsPatch = (next: string[]) => {
    if (!onPatchBoard) return;
    latestTagsRef.current = next;
    setOptimisticTags(next);
    inFlightTagPatchesRef.current += 1;
    tagPatchQueueRef.current = tagPatchQueueRef.current
      .then(async () => {
        const res = await onPatchBoard(board.id, { tags: next });
        if (res === false && inFlightTagPatchesRef.current === 1) {
          latestTagsRef.current = serverTagsRef.current;
          setOptimisticTags(null);
        }
      })
      .catch(() => {
        if (inFlightTagPatchesRef.current === 1) {
          latestTagsRef.current = serverTagsRef.current;
          setOptimisticTags(null);
        }
      })
      .finally(() => {
        inFlightTagPatchesRef.current = Math.max(0, inFlightTagPatchesRef.current - 1);
      });
  };

  const toggleTag = (tag: string) => {
    if (!onPatchBoard) return;
    const current = latestTagsRef.current;
    const exists = current.some(t => t.toLowerCase() === tag.toLowerCase());
    if (!exists && current.length >= MAX_BOARD_TAGS) return;
    const next = exists
      ? current.filter(t => t.toLowerCase() !== tag.toLowerCase())
      : [...current, tag];
    enqueueTagsPatch(next);
  };

  const commitNewTag = () => {
    if (!onPatchBoard) return;
    const clean = tagDraft.trim().replace(/^#+/, '').trim().slice(0, 32);
    if (!clean || /^board:/i.test(clean)) {
      setTagDraft('');
      return;
    }
    const current = latestTagsRef.current;
    if (current.length >= MAX_BOARD_TAGS) return;
    if (!current.some(t => t.toLowerCase() === clean.toLowerCase())) {
      enqueueTagsPatch([...current, clean]);
    }
    setTagDraft('');
  };

  return (
    <SurfaceCard
      surfaceId={`board:${board.id}`}
      detailHref={boardHref}
      className="dw-design-card"
      data-kind="board"
      data-vis={isTeam ? 'team' : 'personal'}
      data-testid={`board-card-${board.id}`}
      draggable={allowDrag || undefined}
      onDragStart={allowDrag ? event => onDragStartItem?.({ kind: 'board', id: board.id, title: board.title, currentFolder: folderName }, event) : undefined}
      onDragEnd={allowDrag ? onDragEndItem : undefined}
    >
      <div className="dw-thumb">
        <BoardMiniThumbnail board={board} theme={theme} />
        <Link className="dw-card-cover" to={boardHref} aria-label={'打开画板 ' + board.title} />
        <span className="dw-card-new db-board-tag">
          <BoardCanvasGlyph size={11} />
          画板 · {board.frames.length} 屏{latestVer ? ` · V${latestVer.version}` : ''}
        </span>
      </div>
      <footer>
        <div className="dw-card-heading">
          <Link className="dw-card-title" to={boardHref} title={board.title}>{board.title}</Link>
          {(canEdit || canManageOwnership) && onPatchBoard && (
            <details className="db-card-menu" data-testid={`board-organize-menu-${board.id}`}>
              <summary className="db-card-menu-btn" aria-label={`整理画板 ${board.title}`} title="管理团队空间、文件夹与 #标签">
                <MoreHorizontal size={15} />
              </summary>
              <div className="db-card-menu-pop">
                {(canManageOwnership || (isTeam && canEdit)) && !board.referencedByDesignId && !board.promotedDesignKey && (
                  <>
                    <div className="db-card-menu-group-label">可见性与团队空间</div>
                    {canManageOwnership && (
                      <button
                        type="button"
                        className="db-card-menu-item"
                        data-testid={`board-move-personal-${board.id}`}
                        data-active={!isTeam || undefined}
                        aria-current={!isTeam || undefined}
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          void onPatchBoard(board.id, { visibility: 'personal', teamId: null, teamLabel: null });
                        }}
                      >
                        <Lock size={13} />
                        我的个人空间（仅自己可见）
                      </button>
                    )}
                    <button
                      type="button"
                      className="db-card-menu-item"
                      data-testid={`board-move-public-team-${board.id}`}
                      data-active={(isTeam && !board.teamId) || undefined}
                      aria-current={(isTeam && !board.teamId) || undefined}
                      onClick={event => {
                        const det = event.currentTarget.closest('details');
                        if (det) det.open = false;
                        void onPatchBoard(board.id, { visibility: 'team', teamId: null, teamLabel: null });
                      }}
                    >
                      <Users size={13} />
                      移入项目公共团队
                    </button>
                    {teams.map(team => (
                      <button
                        type="button"
                        key={team.id}
                        className="db-card-menu-item"
                        data-testid={`board-move-team-${board.id}-${team.id}`}
                        data-active={(isTeam && board.teamId === team.id) || undefined}
                        aria-current={(isTeam && board.teamId === team.id) || undefined}
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          void onPatchBoard(board.id, { visibility: 'team', teamId: team.id, teamLabel: team.label });
                        }}
                      >
                        <Users size={13} />
                        移入团队 · {team.label}
                      </button>
                    ))}
                  </>
                )}
                {canEdit && (
                  <>
                    <div className="db-card-menu-group-label">移动到文件夹</div>
                    <button
                      type="button"
                      className="db-card-menu-item"
                      data-testid={`board-move-root-${board.id}`}
                      onClick={event => {
                        const det = event.currentTarget.closest('details');
                        if (det) det.open = false;
                        void onPatchBoard(board.id, { group: null, scope: null });
                      }}
                    >
                      <ArrowUpLeft size={13} />
                      外层根目录（移出文件夹）
                    </button>
                    {folderOptions.map(opt => (
                      <button
                        type="button"
                        key={opt.key}
                        className="db-card-menu-item"
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          void onPatchBoard(board.id, {
                            group: opt.scope ? opt.name : opt.name,
                            scope: opt.scope ?? null,
                          });
                        }}
                      >
                        <Folder size={13} />
                        {opt.name}
                      </button>
                    ))}
                    <div className="db-card-menu-group-label">
                      标签（#）{atTagLimit ? ` · 已满 ${MAX_BOARD_TAGS} 个` : ''}
                    </div>
                    {candidateTags.length > 0 && (
                      <div className="db-card-menu-tags" role="group" aria-label="快捷切换标签">
                        {candidateTags.map(t => {
                          const selected = boardTags.some(cur => cur.toLowerCase() === t.toLowerCase());
                          const blockedByCap = !selected && atTagLimit;
                          return (
                            <button
                              type="button"
                              key={t}
                              className="db-tag-chip"
                              data-active={selected || undefined}
                              disabled={blockedByCap}
                              title={blockedByCap ? `单张画板最多关联 ${MAX_BOARD_TAGS} 个标签` : undefined}
                              onClick={() => toggleTag(t)}
                            >
                              #{t}
                            </button>
                          );
                        })}
                      </div>
                    )}
                    <div className="db-card-tag-adder">
                      <input
                        type="text"
                        data-testid={`board-tag-input-${board.id}`}
                        placeholder={atTagLimit ? `已达 ${MAX_BOARD_TAGS} 个标签上限` : '添加 #标签 回车'}
                        disabled={atTagLimit}
                        value={tagDraft}
                        onChange={e => setTagDraft(e.target.value)}
                        onKeyDown={e => {
                          e.stopPropagation();
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            commitNewTag();
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="db-rail-head-action"
                        data-testid={`board-tag-add-${board.id}`}
                        aria-label="添加画板标签"
                        disabled={atTagLimit}
                        onClick={commitNewTag}
                      >
                        <Plus size={13} />
                      </button>
                    </div>
                  </>
                )}
              </div>
            </details>
          )}
        </div>
        <div className="dw-card-meta">
          <span className="db-card-meta-lead">
            <span className="db-vis-pill" data-vis={isTeam ? 'team' : 'personal'} data-testid={`board-vis-pill-${board.id}`}>
              {isTeam ? <Users size={11} /> : <Lock size={11} />}
              {visLabel}
            </span>
            {boardChangeSummary.badge && (
              <span className="db-change-chip" data-testid={`board-change-chip-${board.id}`} title={boardChangeSummary.detail}>
                {boardChangeSummary.badge}
              </span>
            )}
            {folderName && folderName !== '未分组' && (
              onOpenFolder ? (
                <button
                  type="button"
                  className="db-folder-chip"
                  data-testid={`board-folder-chip-${board.id}`}
                  title={`所属文件夹：${folderName}（点击仅看该文件夹）`}
                  onClick={onOpenFolder}
                >
                  <Folder size={11} />
                  <span>{folderName}</span>
                </button>
              ) : (
                <span className="db-folder-chip" title={`所属文件夹：${folderName}`}>
                  <Folder size={11} />
                  <span>{folderName}</span>
                </span>
              )
            )}
            {board.referencedByDesignId && (
              <Link
                className="db-ref-inline"
                data-testid={`referenced-by-chip-${board.id}`}
                title={`被 ${board.referencedByDesignId} 引用`}
                aria-label={`被 ${board.referencedByDesignId} 引用`}
                to={'/design?' + new URLSearchParams({ project: projectId, design: board.referencedByDesignId })}
              >
                <Link2 size={11} />
                <span className="db-list-only-text">被 {board.referencedByDesignId} 引用</span>
              </Link>
            )}
            {boardTags.length > 0 && onSelectTag && (() => {
              const cleanTags = boardTags.map(normalizeBoardTagToken).filter(Boolean);
              if (!cleanTags.length) return null;
              const matchedTag = normalizedActiveTag
                ? cleanTags.find(t => t.toLowerCase() === normalizedActiveTag)
                : undefined;
              const filterTarget = matchedTag ?? cleanTags[0]!;
              return (
                <button
                  type="button"
                  className="db-tag-cue"
                  data-testid={`board-tag-cue-${board.id}`}
                  data-active={Boolean(matchedTag) || undefined}
                  title={`标签：#${cleanTags.join(' #')}（点击${matchedTag ? '取消筛选' : `按 #${filterTarget} 筛选`}）`}
                  aria-label={`标签 ${cleanTags.map(t => '#' + t).join(' ')}`}
                  onClick={() => onSelectTag(matchedTag ? '' : filterTarget)}
                >
                  <Hash size={10} />
                  <span>{cleanTags.length}</span>
                </button>
              );
            })()}
          </span>
          <time className="db-board-meta-time" dateTime={board.updatedAt} title={designUpdatedFullTitle(board.updatedAt, boardChangeSummary.detail)}>
            {designUpdatedTimeLabel(board.updatedAt)}
          </time>
        </div>
        {boardTags.length > 0 && (
          <div className="db-card-tags-row" data-testid={`board-tags-${board.id}`}>
            {boardTags.slice(0, 3).map(t => {
              const cleanT = normalizeBoardTagToken(t);
              const isTagActive = Boolean(normalizedActiveTag && normalizedActiveTag === cleanT.toLowerCase());
              return (
                <button
                  type="button"
                  key={t}
                  className="db-tag-chip"
                  data-active={isTagActive || undefined}
                  onClick={() => onSelectTag?.(isTagActive ? '' : cleanT)}
                  title={`按标签 #${cleanT} 筛选`}
                >
                  #{cleanT}
                </button>
              );
            })}
            {boardTags.length > 3 && <span className="db-tag-more">+{boardTags.length - 3}</span>}
          </div>
        )}
        <div className="dw-card-provenance">
          <span className="dw-card-person" title={board.ownerLabel ?? board.author.label}>{(board.ownerLabel ?? board.author.label).slice(0, 1)}</span>
          <code>{board.id}</code>
          <small className="dw-card-framework">{board.deviceHint}</small>
          <time className="db-board-meta-time" dateTime={board.updatedAt} title={designUpdatedFullTitle(board.updatedAt, boardChangeSummary.detail)}>
            {designUpdatedTimeLabel(board.updatedAt)}
          </time>
        </div>
      </footer>
    </SurfaceCard>
  );
}

const frameworkDrawer = cardSnapshot<string>();

export function DesignLibrary({ workspace, boards = [], kindFilter = 'all', query, onChange, mode, viewer, frameworkList, onFramework, onReview, onLarge, headerActions, command, onPatchBoard, onOpenTutorial }: {
  workspace: DesignWorkspace;
  boards?: DesignBoardEntry[];
  kindFilter?: LibraryKindFilter;
  query: LibraryQuery; onChange: (fields: Record<string, string>, replace?: boolean) => void;
  mode: 'cards' | 'list'; viewer: DesignViewerState; frameworkList: boolean;
  onFramework: (id: string, tab?: (typeof frameworkTabs)[number]) => void;
  onReview: (entry: DesignEntry, comment: DesignComment, version: DesignVersion) => void; onLarge: CardProps['onLarge'];
  headerActions?: ReactNode;
  command?: DesignCommand;
  onPatchBoard?: (boardId: string, patch: BoardMetaPatch) => void | boolean | Promise<void | boolean>;
  onOpenTutorial?: () => void;
}) {
  const theme = usePageTheme();
  const { frameworks, permissions, projectId } = workspace;
  const systems = workspace.systems ?? [];
  const requirements = workspace.requirements ?? [];
  const org = workspace.libraryOrganization;
  const folderAliases = org?.folderAliases ?? {};
  const canHumanOrganize = Boolean(
    permissions.human !== false &&
      (permissions.write || permissions.steward) &&
      (command || onPatchBoard),
  );

  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [renamingFolderKey, setRenamingFolderKey] = useState<string | null>(null);
  const [renameFolderDraft, setRenameFolderDraft] = useState('');
  const [creatingTeam, setCreatingTeam] = useState(false);
  const [newTeamLabel, setNewTeamLabel] = useState('');
  const [renamingTeamId, setRenamingTeamId] = useState<string | null>(null);
  const [renameTeamDraft, setRenameTeamDraft] = useState('');
  const [showAllFolders, setShowAllFolders] = useState(false);
  const [showAllTags, setShowAllTags] = useState(false);
  const [mobileRailExpanded, setMobileRailExpanded] = useState(false);
  const [draggingItem, setDraggingItem] = useState<DraggedDesignItem | null>(null);
  const [dropTargetId, setDropTargetId] = useState<string | null>(null);

  const actorForBoard = {
    id: permissions.actorId,
    ownerUserId: permissions.ownerUserId,
    kind: permissions.human !== false ? ('human' as const) : ('agent' as const),
    steward: permissions.steward,
    permissions: ['read', ...(permissions.write ? ['write'] : [])],
  };

  // 合并已登记团队与画板上已使用的团队标签，让用户可以一键切换或拖入任一团队
  const allTeams: DesignTeamGroup[] = (() => {
    const map = new Map<string, DesignTeamGroup>();
    for (const t of org?.teams ?? []) {
      map.set(t.id, t);
    }
    for (const b of boards) {
      if (b.teamId && !map.has(b.teamId)) {
        map.set(b.teamId, { id: b.teamId, label: b.teamLabel || b.teamId });
      }
    }
    return [...map.values()];
  })();

  const resolveMappedGroupName = (rawGroup: string | undefined | null): string => {
    if (rawGroup === null || rawGroup === undefined) return '未分组';
    const trimmed = rawGroup.trim();
    if (!trimmed || trimmed === '未分组') return '未分组';
    if (Object.hasOwn(folderAliases, trimmed)) {
      const target = folderAliases[trimmed];
      return target && target !== '未分组' ? target : '未分组';
    }
    return trimmed;
  };
  const exampleVersions = new Set(frameworks.flatMap(row => row.versions.flatMap(revision => {
    const example = charterOf(revision)?.example;
    return example ? [example.designId + '/' + example.version] : [];
  })));
  const designBriefs = new Set(requirements.map(row => row.designKey));
  const drafts = workspace.designs.filter(row => !exampleVersions.has(row.id + '/' + latestDesign(row).version)
    || row.reviewRequested || row.pullRequest || row.frozen !== undefined || designBriefs.has(row.designKey ?? '')).sort((a, b) =>
    compareTimestampsDesc(designEntryUpdatedAt(a), designEntryUpdatedAt(b)) || a.id.localeCompare(b.id));
  const stripSystemPrefix = (raw: string): string =>
    raw
      .replace(/^(?:MAP|CDS|LLMGW|LLM\s*Gateway|模型网关)(?:平台|系统|管理台|控制台)?\s*(?:[·\-/|]\s*|\s+)/i, '')
      .trim();

  const { effectiveSystems, resolvedEntryScopes, resolvedBoardScopes } = (() => {
    const entryMap = new Map<string, DesignModuleRef & { related?: DesignModuleRef[] }>();
    const boardMap = new Map<string, DesignModuleRef & { related?: DesignModuleRef[] }>();
    if (systems.length === 0) {
      for (const d of drafts) {
        if (d.scope) entryMap.set(d.id, d.scope);
      }
      for (const b of boards) {
        if (b.scope) boardMap.set(b.id, b.scope);
      }
      return { effectiveSystems: systems, resolvedEntryScopes: entryMap, resolvedBoardScopes: boardMap };
    }

    const sysMap = new Map<
      string,
      {
        id: string;
        name: string;
        framework?: string;
        modules: Array<{ id: string; name: string; framework?: string; note?: string }>;
      }
    >();
    for (const sys of systems) {
      sysMap.set(sys.id, {
        id: sys.id,
        name: sys.name,
        ...(sys.framework ? { framework: sys.framework } : {}),
        modules: sys.modules.map(m => ({ ...m })),
      });
    }
    const hasLlmgwArtifacts =
      frameworks.some(f => f.id === 'FW-LLMGW') ||
      drafts.some(
        d =>
          (d.designKey ?? '').toLowerCase().startsWith('llmgw/') ||
          latestDesign(d).framework === 'FW-LLMGW',
      ) ||
      boards.some(b => resolveBoardBrandKind(b) === 'llmgw');
    if (!sysMap.has('llmgw') && (sysMap.has('cds') || sysMap.has('map')) && hasLlmgwArtifacts) {
      sysMap.set('llmgw', {
        id: 'llmgw',
        name: 'LLMGW',
        ...(frameworks.some(f => f.id === 'FW-LLMGW') ? { framework: 'FW-LLMGW' } : {}),
        modules: [],
      });
    }

    for (const entry of drafts) {
      if (entry.scope) {
        entryMap.set(entry.id, entry.scope);
        continue;
      }
      const head = latestDesign(entry);
      const [rawPrefix, rawSlug] = (entry.designKey ?? '').split('/');
      const keyPrefix = (rawPrefix ?? '').trim().toLowerCase();
      const keySlug = (rawSlug ?? '').trim().toLowerCase();
      const fwSys = head.framework
        ? [...sysMap.values()].find(
            s => s.framework === head.framework || s.modules.some(m => m.framework === head.framework),
          )
        : undefined;
      const rawGroup = (entry.groupOverride === null ? '' : (entry.groupOverride ?? head.group ?? '')).trim();

      let sysId: string | undefined;
      if (keyPrefix && sysMap.has(keyPrefix)) sysId = keyPrefix;
      else if (fwSys) sysId = fwSys.id;
      else if ((/^map(?:\b|[\s·])/i.test(rawGroup) || /^map(?:\b|[\s·])/i.test(head.title)) && sysMap.has('map')) sysId = 'map';
      else if ((/^(?:llmgw|llm\s*gateway|模型网关)/i.test(rawGroup) || /^(?:llmgw|llm\s*gateway|模型网关)/i.test(head.title)) && sysMap.has('llmgw')) sysId = 'llmgw';
      else if ((/^cds(?:\b|[\s·])/i.test(rawGroup) || /^cds(?:\b|[\s·])/i.test(head.title)) && sysMap.has('cds')) sysId = 'cds';

      if (!sysId) continue;
      const targetSys = sysMap.get(sysId)!;
      const cleanGroup = rawGroup && rawGroup !== '未分组' ? stripSystemPrefix(rawGroup) : '';
      let matchedMod = targetSys.modules.find(
        m =>
          (keySlug && (m.id === keySlug || keySlug.startsWith(m.id + '-') || m.id.startsWith(keySlug + '-'))) ||
          (cleanGroup && (m.name === cleanGroup || cleanGroup.includes(m.name) || m.name.includes(cleanGroup))),
      );
      if (!matchedMod) {
        const titleParts = head.title.split('·').map(s => s.trim()).filter(Boolean);
        const cleanTitle0 = titleParts[0] ? stripSystemPrefix(titleParts[0]) : '';
        const derivedName =
          cleanGroup ||
          cleanTitle0 ||
          (titleParts[1] ? stripSystemPrefix(titleParts[1]) || titleParts[1] : '') ||
          head.title;
        const derivedId =
          keySlug ||
          'inferred-' +
            normalize(derivedName)
              .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
              .replace(/^-+|-+$/g, '');
        matchedMod =
          targetSys.modules.find(m => m.id === derivedId) ?? {
            id: derivedId,
            name: derivedName,
            ...(head.framework ? { framework: head.framework } : {}),
          };
        if (!targetSys.modules.some(m => m.id === matchedMod!.id)) {
          targetSys.modules.push(matchedMod);
        }
      }

      const related: DesignModuleRef[] = [];
      if (fwSys && fwSys.id !== sysId) {
        related.push({ systemId: fwSys.id, moduleId: fwSys.modules[0]?.id ?? 'general' });
      }
      for (const otherSys of sysMap.values()) {
        if (otherSys.id === sysId || related.some(r => r.systemId === otherSys.id)) continue;
        const mentionRe = new RegExp(`(?:^|[\\s·/|])${otherSys.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[\\s·/|])`, 'i');
        if (mentionRe.test(head.title)) {
          related.push({ systemId: otherSys.id, moduleId: otherSys.modules[0]?.id ?? 'general' });
        }
      }

      entryMap.set(entry.id, {
        systemId: sysId,
        moduleId: matchedMod.id,
        ...(related.length > 0 ? { related } : {}),
      });
    }

    for (const board of boards) {
      if (board.scope) {
        boardMap.set(board.id, board.scope);
        continue;
      }
      const linkedDraft = board.referencedByDesignId
        ? drafts.find(d => d.id.toUpperCase() === board.referencedByDesignId!.toUpperCase())
        : undefined;
      if (linkedDraft && entryMap.has(linkedDraft.id)) {
        boardMap.set(board.id, entryMap.get(linkedDraft.id)!);
        continue;
      }
      const brand = resolveBoardBrandKind(board);
      const bSys = sysMap.get(brand);
      if (bSys) {
        const rawBGroup = (board.group ?? '').trim();
        const cleanBGroup = rawBGroup && rawBGroup !== '未分组' ? stripSystemPrefix(rawBGroup) : '';
        const bMod = cleanBGroup
          ? bSys.modules.find(
              m => m.name === cleanBGroup || cleanBGroup.includes(m.name) || m.name.includes(cleanBGroup),
            )
          : undefined;
        boardMap.set(board.id, { systemId: brand, moduleId: bMod?.id ?? '__board__' });
      }
    }

    return {
      effectiveSystems: [...sysMap.values()],
      resolvedEntryScopes: entryMap,
      resolvedBoardScopes: boardMap,
    };
  })();

  const system = effectiveSystems.find(row => row.id === query.system);
  const module = system?.modules.find(row => row.id === query.module);
  const systemModules = systems.flatMap(owner => owner.modules.map(row => ({ owner, module: row })));
  const scopeMatches = (ref?: DesignModuleRef) => (!query.system || ref?.systemId === query.system)
    && (!query.module || ref?.moduleId === query.module);
  const inScope = (entry: DesignEntry) => {
    const resolved = resolvedEntryScopes.get(entry.id);
    return scopeMatches(resolved) || Boolean(resolved?.related?.some(scopeMatches));
  };
  const boardInScope = (board: DesignBoardEntry) => {
    const resolved = resolvedBoardScopes.get(board.id);
    return scopeMatches(resolved) || Boolean(resolved?.related?.some(scopeMatches));
  };
  const scopedBoards = boards.filter(boardInScope);
  const tagFreq = new Map<string, { tag: string; count: number }>();
  const accumulateItemTags = (rawTags: readonly string[]) => {
    const seenOnItem = new Set<string>();
    for (const raw of rawTags) {
      const cleaned = raw.trim().replace(/^#+/, '').trim();
      if (!cleaned || /^board:/i.test(cleaned)) continue;
      const lower = cleaned.toLowerCase();
      if (seenOnItem.has(lower)) continue;
      seenOnItem.add(lower);
      const prev = tagFreq.get(lower);
      if (prev) prev.count += 1;
      else tagFreq.set(lower, { tag: cleaned, count: 1 });
    }
  };
  for (const row of drafts.filter(inScope)) {
    accumulateItemTags(latestDesign(row).tags);
  }
  for (const board of scopedBoards) {
    accumulateItemTags(board.tags ?? []);
  }
  const tagStats = [...tagFreq.values()].sort(
    (a, b) => b.count - a.count || a.tag.localeCompare(b.tag, 'zh-CN'),
  );
  const tags = tagStats.map(item => item.tag);
  const activeTagLower = query.tag.trim().replace(/^#+/, '').trim().toLowerCase();
  const itemMatchesActiveTag = (rawTags: readonly string[]) =>
    !activeTagLower ||
    rawTags.some(t => t.trim().replace(/^#+/, '').trim().toLowerCase() === activeTagLower);
  const tasks = new Map<string, CardTask>();
  const whoNeedsMeMap = new Map<string, WhoNeedsMeCue>();
  for (const entry of drafts) {
    const head = latestDesign(entry);
    const href = draftHref(entry);
    // 能管理整个项目不等于每份稿件的处理人。失败项仍可从状态筛选和验收页查看。
    const canManage = !permissions.human && head.publisher.id === permissions.actorId;
    const review = permissions.review ? openReviews(entry).find(row => row.comment.author.id === permissions.actorId) : undefined;
    const canReview = entry.reviewRequested && permissions.review && entry.reviewers?.some(row => row.id === permissions.actorId);
    const failed = canManage ? failedBaseline(entry) : undefined;
    const awaitingFeedback = (entry.feedback ?? []).find(fb => designFeedbackAwaitsViewer(entry, fb, permissions.actorId));
    if (entry.control?.mine && entry.control.state === 'waiting' && entry.control.control?.holder.id === permissions.actorId) {
      tasks.set(entry.id, { label: '收到，开始做', href });
      whoNeedsMeMap.set(entry.id, {
        short: '待你接手',
        detail: `${entry.control.control.from.label}已交接给你，等待确认收到开始实施`,
      });
    } else if (review) {
      tasks.set(entry.id, { label: '核对评审回复', open: () => onReview(entry, review.comment, review.version) });
      whoNeedsMeMap.set(entry.id, {
        short: '待你复核',
        detail: `作者已回复你的评审意见，请核对 V${review.version.version}`,
      });
    } else if (canReview) {
      tasks.set(entry.id, { label: '评审 V' + head.version, href });
      whoNeedsMeMap.set(entry.id, {
        short: '待你评审',
        detail: `${designPublisherLabel(head.publisher.label)}提请了 V${head.version} 评审并指定了你`,
      });
    } else if (failed !== undefined) {
      tasks.set(entry.id, { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
      whoNeedsMeMap.set(entry.id, {
        short: '待你处理',
        detail: `实施基线 V${failed} 验收未通过，请查看验收项`,
      });
    } else if (awaitingFeedback) {
      whoNeedsMeMap.set(entry.id, {
        short: '反馈待回',
        detail: `有反馈交接指向你（${awaitingFeedback.author.label}），等待跟进处理`,
      });
    }
  }
  const attention = (entry: DesignEntry) => tasks.has(entry.id);
  const groupOf = (entry: DesignEntry) =>
    entry.groupOverride === null
      ? '未分组'
      : resolveMappedGroupName(entry.groupOverride ?? latestDesign(entry).group);
  const folderOf = (entry: DesignEntry) => entry.scope ? scopeKey(entry.scope) : groupOf(entry);
  const boardGroupOf = (board: DesignBoardEntry) => resolveMappedGroupName(board.group);
  const boardFolderOf = (board: DesignBoardEntry) => board.scope ? scopeKey(board.scope) : boardGroupOf(board);
  const folders = new Map<string, { name: string; entries: DesignEntry[]; boards: DesignBoardEntry[]; scope?: DesignModuleRef; isCustom?: boolean }>();
  for (const { owner, module: child } of systemModules) {
    const ref = { systemId: owner.id, moduleId: child.id };
    if (scopeMatches(ref)) folders.set(scopeKey(ref), { name: child.name, entries: [], boards: [], scope: ref });
  }
  for (const customFolderName of org?.folders ?? []) {
    if (customFolderName && customFolderName !== '未分组' && !folders.has(customFolderName)) {
      folders.set(customFolderName, { name: customFolderName, entries: [], boards: [], isCustom: true });
    }
  }
  for (const row of drafts.filter(inScope)) {
    const key = folderOf(row);
    if (key === '未分组' && entryWasMovedToRoot(row, folderAliases)) continue;
    const folder = folders.get(key);
    if (folder) folder.entries.push(row);
    else if (!row.scope) folders.set(key, { name: key, entries: [row], boards: [] });
  }
  // 个人画板隔离：共享文件夹仅汇总已共享到团队（或已被正式设计稿引用）的画板，个人草稿画板归属个人空间与全部时间流，不污染团队公共文件夹
  for (const board of boards.filter(boardInScope)) {
    if (effectiveBoardVisibility(board) !== 'team') continue;
    const key = boardFolderOf(board);
    if (key === '未分组') continue;
    const folder = folders.get(key);
    if (folder) folder.boards.push(board);
    else folders.set(key, { name: boardGroupOf(board), entries: [], boards: [board], scope: board.scope });
  }
  const requirementFolder = (brief: typeof requirements[number]) =>
    brief.scope ? scopeKey(brief.scope) : resolveMappedGroupName(legacyRequirementGroup(brief, drafts));
  for (const brief of requirements) {
    if (brief.scope || !scopeMatches(brief.scope)) continue;
    const key = requirementFolder(brief);
    if (key !== '未分组' && !folders.has(key)) folders.set(key, { name: key, entries: [], boards: [] });
  }
  const scoped = drafts.filter(inScope);
  const activeTeamFilter = (query.team ?? '').trim();
  const activeFocusFilter: '' | 'mine' | 'changes' | 'today' =
    query.focus === 'mine' || query.focus === 'changes' || query.focus === 'today' ? query.focus : '';
  const isUnfiledRootFilter = query.group === '__root__';
  const isInsideNamedFolder = Boolean(module || (query.group && !isUnfiledRootFilter));
  const hasActiveContentFilter = Boolean(
    activeFocusFilter ||
      activeTeamFilter ||
      query.tag.trim() ||
      query.search.trim() ||
      query.framework ||
      (query.status && query.status !== 'all'),
  );
  const isFoldersWallView =
    query.view === 'folders' && !isInsideNamedFolder && !isUnfiledRootFilter && !hasActiveContentFilter;
  const isFlatChronologicalMode = !isFoldersWallView && !isInsideNamedFolder;
  const teamBoardIdSet =
    activeTeamFilter && activeTeamFilter !== 'personal' && activeTeamFilter !== 'public-team'
      ? new Set(
          scopedBoards
            .filter(b => effectiveBoardVisibility(b) === 'team' && b.teamId === activeTeamFilter)
            .map(b => b.id.toUpperCase()),
        )
      : null;

  const matchesDesignWithoutFolder = (row: DesignEntry) => {
    if (activeTeamFilter === 'personal') return false;
    const head = latestDesign(row);
    if (teamBoardIdSet) {
      const refId = sourceBoardIdOfVersion(head.note, head.tags);
      if (!refId || !teamBoardIdSet.has(refId.toUpperCase())) return false;
    }
    const state = designStatus(row);
    const matchesStatus = query.status === 'attention' ? attention(row)
      : query.status === 'active' ? Boolean(row.pullRequest && state !== 'review' && state !== 'passed')
      : query.status === 'frozen' ? row.frozen !== undefined
      : query.status === 'signed' ? state === 'passed'
      : !query.status || query.status === 'all' || state === query.status;
    return matchesStatus
      && itemMatchesActiveTag(head.tags)
      && (!query.framework || head.framework === query.framework)
      && normalize([head.title, row.id, groupOf(row), folders.get(folderOf(row))?.name, ...head.tags,
        row.pullRequest ? 'PR #' + row.pullRequest : ''].join(' ')).includes(normalize(query.search.trim()));
  };
  const matchesBoardWithoutFolder = (board: DesignBoardEntry) => {
    if (query.status && query.status !== 'all') return false;
    if (query.framework) return false;
    if (!itemMatchesActiveTag(board.tags ?? [])) return false;
    if (activeTeamFilter === 'personal') {
      if (!(effectiveBoardVisibility(board) === 'personal' && isBoardOwnedByActor(board, permissions.actorId, permissions.ownerUserId))) {
        return false;
      }
    } else if (activeTeamFilter === 'public-team') {
      if (effectiveBoardVisibility(board) !== 'team') return false;
    } else if (activeTeamFilter) {
      if (effectiveBoardVisibility(board) !== 'team' || board.teamId !== activeTeamFilter) return false;
    }
    return normalize([board.title, board.id, boardGroupOf(board), board.teamLabel, board.deviceHint, ...(board.tags ?? []), ...board.frames.map(f => f.title)].join(' '))
      .includes(normalize(query.search.trim()));
  };

  const designsWithoutFolderFilter = scoped.filter(matchesDesignWithoutFolder);
  const boardsWithoutFolderFilter = scopedBoards.filter(matchesBoardWithoutFolder);

  const designsInGroupScope = designsWithoutFolderFilter.filter(row => {
    if (!query.group) return true;
    if (isUnfiledRootFilter) return !row.scope && groupOf(row) === '未分组';
    return groupOf(row) === query.group || folderOf(row) === query.group;
  });
  const boardsInGroupScope = boardsWithoutFolderFilter.filter(board => {
    if (!query.group) return true;
    if (isUnfiledRootFilter) return !board.scope && boardGroupOf(board) === '未分组';
    return boardGroupOf(board) === query.group || boardFolderOf(board) === query.group;
  });

  const [boardScope, setBoardScope] = useState<'all' | 'mine' | 'team' | 'agent'>('all');
  const hasAnyBoards = boards.length > 0 || kindFilter !== 'all';
  const showDesigns = kindFilter !== 'board';
  const showBoards = kindFilter !== 'design';

  const awaitingDraft = (row: typeof requirements[number]) => !drafts.some(entry => entry.designKey === row.designKey);
  const openBriefs = showDesigns ? requirements.filter(row => scopeMatches(row.scope) && awaitingDraft(row)
    && (!query.group || (isUnfiledRootFilter ? requirementFolder(row) === '未分组' : requirementFolder(row) === query.group))) : [];
  const matchesBrief = (row: typeof requirements[number]) => !query.tag && !query.framework
    && normalize([row.title, row.designKey, requirementFolder(row)].join(' ')).includes(normalize(query.search.trim()));
  const myBriefs = permissions.write ? openBriefs.filter(row => row.assignee && row.assignee.id === permissions.actorId) : [];
  const pendingBriefs = myBriefs.filter(matchesBrief);
  const unassigned = openBriefs.filter(row => !row.assignee);
  const teamBriefs = unassigned.filter(matchesBrief);
  const attentionOnly = showDesigns && query.status === 'attention';
  const teamOnly = showDesigns && query.status === 'unassigned';

  const nowRenderMs = Date.now();
  const designMatchesFocus = (entry: DesignEntry, focusMode: 'mine' | 'changes' | 'today'): boolean => {
    if (focusMode === 'mine') return whoNeedsMeMap.has(entry.id);
    if (focusMode === 'changes') {
      return summarizeDesignStatusChange(entry, viewer).hasTransition || whoNeedsMeMap.has(entry.id);
    }
    return isTimestampTodayInShanghai(designEntryUpdatedAt(entry), nowRenderMs);
  };
  const boardMatchesFocus = (board: DesignBoardEntry, focusMode: 'mine' | 'changes' | 'today'): boolean => {
    if (focusMode === 'mine') return false;
    if (focusMode === 'changes') return summarizeBoardStatusChange(board, nowRenderMs).hasTransition;
    return isTimestampTodayInShanghai(board.updatedAt, nowRenderMs);
  };

  const focusBaseDesigns = showDesigns ? designsInGroupScope : [];
  const focusBaseBoards = showBoards ? boardsInGroupScope : [];
  const focusAllTotal = focusBaseDesigns.length + focusBaseBoards.length;
  const whoNeedsMeTotal =
    focusBaseDesigns.filter(d => designMatchesFocus(d, 'mine')).length +
    (showDesigns ? pendingBriefs.length : 0);
  const statusChangesTotal =
    focusBaseDesigns.filter(d => designMatchesFocus(d, 'changes')).length +
    focusBaseBoards.filter(b => boardMatchesFocus(b, 'changes')).length;
  const unreadChangesCount =
    focusBaseDesigns.filter(d => summarizeDesignStatusChange(d, viewer).isUnread || whoNeedsMeMap.has(d.id)).length +
    focusBaseBoards.filter(b => summarizeBoardStatusChange(b, nowRenderMs).isUnread).length;
  const todayTotalCount =
    focusBaseDesigns.filter(d => designMatchesFocus(d, 'today')).length +
    focusBaseBoards.filter(b => boardMatchesFocus(b, 'today')).length;

  const selectedDesigns = activeFocusFilter
    ? designsInGroupScope.filter(d => designMatchesFocus(d, activeFocusFilter))
    : designsInGroupScope;
  const selectedBoards = activeFocusFilter
    ? boardsInGroupScope.filter(b => boardMatchesFocus(b, activeFocusFilter))
    : boardsInGroupScope;

  const selected = showDesigns ? selectedDesigns : [];
  const visibleBoards = showBoards ? selectedBoards : [];

  const unfoldedAllCount =
    (showDesigns ? designsWithoutFolderFilter.length : 0) +
    (showBoards ? boardsWithoutFolderFilter.length : 0);
  const unfiledRootCount =
    (showDesigns ? designsWithoutFolderFilter.filter(row => !row.scope && groupOf(row) === '未分组').length : 0) +
    (showBoards ? boardsWithoutFolderFilter.filter(b => !b.scope && boardGroupOf(b) === '未分组').length : 0);

  const mineBoards = selectedBoards.filter(b => isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId));
  const teamBoards = selectedBoards.filter(b => effectiveBoardVisibility(b) === 'team');
  const agentDraftBoards = selectedBoards.filter(b => effectiveBoardVisibility(b) === 'personal' && isAgentAuthoredBoard(b));
  const filteredTabBoards =
    boardScope === 'mine'
      ? visibleBoards.filter(b => isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId))
      : boardScope === 'team'
        ? visibleBoards.filter(b => effectiveBoardVisibility(b) === 'team')
        : boardScope === 'agent'
          ? visibleBoards.filter(b => effectiveBoardVisibility(b) === 'personal' && isAgentAuthoredBoard(b))
          : visibleBoards;

  const pending = showDesigns ? selected.filter(attention) : [];
  const pendingTotal = pending.length + pendingBriefs.length;

  const showAttentionOnOverview =
    isFlatChronologicalMode &&
    query.view !== 'all' &&
    !activeFocusFilter &&
    !activeTeamFilter &&
    !isUnfiledRootFilter &&
    kindFilter !== 'board' &&
    !query.search.trim() &&
    (!query.status || query.status === 'all') &&
    !query.tag &&
    !query.framework &&
    pendingTotal > 0;

  // 默认「非文件夹 · 全部最新更新」统一时间流：一次性展示全部匹配的设计稿与自由画板，严格按真实最新更新时间倒序排列并按时间结构分段，无需逐个点进文件夹查找
  const flatBoardsSource = kindFilter === 'board' ? filteredTabBoards : visibleBoards;
  const shownPendingIds = showAttentionOnOverview ? new Set(pending.map(row => row.id)) : null;
  const flatStreamItems: Array<
    | { kind: 'design'; at: string; id: string; entry: DesignEntry }
    | { kind: 'board'; at: string; id: string; board: DesignBoardEntry }
    | { kind: 'brief'; at: string; id: string; brief: typeof requirements[number] }
  > = [
    ...selected
      .filter(entry => !shownPendingIds?.has(entry.id))
      .map(entry => ({ kind: 'design' as const, at: designEntryUpdatedAt(entry), id: entry.id, entry })),
    ...flatBoardsSource.map(board => ({ kind: 'board' as const, at: board.updatedAt, id: board.id, board })),
    ...(activeFocusFilter === 'mine'
      ? pendingBriefs.map(brief => ({ kind: 'brief' as const, at: brief.sharedAt, id: brief.designKey, brief }))
      : []),
  ].sort((a, b) => compareTimestampsDesc(a.at, b.at) || a.id.localeCompare(b.id));

  const timeBuckets = (() => {
    const groups: Array<{
      key: string;
      label: string;
      isToday: boolean;
      changeCount: number;
      items: typeof flatStreamItems;
    }> = [];
    const byKey = new Map<string, (typeof groups)[number]>();
    for (const item of flatStreamItems) {
      const bucketMeta = toChronologicalTimeBucket(item.at, nowRenderMs);
      let bucket = byKey.get(bucketMeta.key);
      if (!bucket) {
        bucket = { ...bucketMeta, changeCount: 0, items: [] };
        byKey.set(bucketMeta.key, bucket);
        groups.push(bucket);
      }
      bucket.items.push(item);
      const hasItemChange =
        item.kind === 'design'
          ? summarizeDesignStatusChange(item.entry, viewer).hasTransition || whoNeedsMeMap.has(item.entry.id)
          : item.kind === 'board'
            ? summarizeBoardStatusChange(item.board, nowRenderMs).hasTransition
            : true;
      if (hasItemChange) bucket.changeCount += 1;
    }
    return groups;
  })();

  const sections = new Map<string, DesignEntry[]>();
  for (const row of selected) {
    const key = isInsideNamedFolder ? designStatus(row) : folderOf(row);
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key)!.push(row);
  }
  function draftHref(entry: DesignEntry) {
    const params = new URLSearchParams({ project: projectId, design: entry.id });
    if (query.system && query.module) { params.set('system', query.system); params.set('module', query.module); }
    else if (query.group && query.group !== '__root__') params.set('group', query.group);
    return '/design?' + params;
  }
  const openFolder = (key: string, scope?: DesignModuleRef) => onChange({ group: scope ? '' : key,
    system: scope?.systemId ?? query.system, module: scope?.moduleId ?? '', view: '' });
  const folderTitle = (key: string) => folders.get(key)?.name ?? key;
  const folderRequirements = (key: string) => requirements.filter(row => requirementFolder(row) === key);
  const folderBriefs = isInsideNamedFolder && showDesigns
    ? folderRequirements(module && system ? scopeKey({ systemId: system.id, moduleId: module.id }) : query.group)
    : [];
  const folderLatestUpdatedMs = (row: { entries: DesignEntry[]; boards: DesignBoardEntry[] }): number => {
    let maxMs = 0;
    for (const d of row.entries) {
      const ms = parseTimestampMs(designEntryUpdatedAt(d));
      if (ms > maxMs) maxMs = ms;
    }
    for (const b of row.boards) {
      const ms = parseTimestampMs(b.updatedAt);
      if (ms > maxMs) maxMs = ms;
    }
    return maxMs;
  };
  const populatedFolders = [...folders]
    .filter(
      ([key, row]) =>
        row.isCustom || row.entries.length || row.boards.length || folderRequirements(key).length,
    )
    .sort((a, b) => {
      const diff = folderLatestUpdatedMs(b[1]) - folderLatestUpdatedMs(a[1]);
      return diff !== 0 ? diff : a[1].name.localeCompare(b[1].name, 'zh-CN');
    });
  const folderOptions = populatedFolders.map(([key, row]) => ({ key, name: row.name, scope: row.scope }));
  const layout = mode === 'cards' ? 'dw-card-grid' : 'dw-list';

  const handleDragStartItem = (item: DraggedDesignItem, event: ReactDragEvent<HTMLElement>) => {
    setDraggingItem(item);
    try {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-cds-design-item', JSON.stringify(item));
      event.dataTransfer.setData('text/plain', `${item.kind}:${item.id}`);
    } catch {
      /* synthetic drag events in jsdom may omit full DataTransfer */
    }
  };

  const readDroppedItem = (event: ReactDragEvent<HTMLElement>): DraggedDesignItem | null => {
    if (draggingItem) return draggingItem;
    try {
      const raw = event.dataTransfer?.getData('application/x-cds-design-item');
      if (raw) return JSON.parse(raw) as DraggedDesignItem;
    } catch {
      /* ignore malformed payload */
    }
    return null;
  };

  const handleMoveDesignFolder = (designId: string, targetGroup: string | null, targetScope?: DesignModuleRef | null) => {
    if (!command) return;
    void command('design.folder.move', {
      designId,
      ...(targetScope ? { scope: targetScope } : { group: targetGroup }),
    });
  };

  const handleDropOnFolder = (folderKey: string, folderName: string, folderScope?: DesignModuleRef) => (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropTargetId(null);
    const item = readDroppedItem(event);
    setDraggingItem(null);
    if (!item) return;
    if (item.kind === 'board' && onPatchBoard) {
      void onPatchBoard(item.id, {
        group: folderName,
        scope: folderScope ?? null,
      });
    } else if (item.kind === 'design') {
      handleMoveDesignFolder(item.id, folderScope ? null : folderName, folderScope ?? null);
    }
    void folderKey;
  };

  const handleDropOnOuterRoot = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropTargetId(null);
    const item = readDroppedItem(event);
    setDraggingItem(null);
    if (!item) return;
    if (item.kind === 'board' && onPatchBoard) {
      void onPatchBoard(item.id, { group: null, scope: null });
    } else if (item.kind === 'design') {
      handleMoveDesignFolder(item.id, null, null);
    }
  };

  const handleDropOnSpace = (targetSpace: 'personal' | 'public-team' | DesignTeamGroup) => (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault();
    setDropTargetId(null);
    const item = readDroppedItem(event);
    setDraggingItem(null);
    if (!item || item.kind !== 'board' || !onPatchBoard) return;
    if (targetSpace === 'personal') {
      void onPatchBoard(item.id, { visibility: 'personal', teamId: null, teamLabel: null });
    } else if (targetSpace === 'public-team') {
      void onPatchBoard(item.id, { visibility: 'team', teamId: null, teamLabel: null });
    } else {
      void onPatchBoard(item.id, { visibility: 'team', teamId: targetSpace.id, teamLabel: targetSpace.label });
    }
  };

  const submitCreateFolder = async () => {
    const trimmed = newFolderName.trim();
    if (!trimmed || !command) return;
    const ok = await command('folder.create', { name: trimmed });
    if (ok) {
      setNewFolderName('');
      setCreatingFolder(false);
    }
  };

  const submitRenameFolder = async (fromName: string) => {
    const trimmed = renameFolderDraft.trim();
    if (!trimmed || trimmed === fromName || !command) {
      setRenamingFolderKey(null);
      return;
    }
    const ok = await command('folder.rename', { fromGroup: fromName, toGroup: trimmed });
    if (ok) {
      setRenamingFolderKey(null);
      setRenameFolderDraft('');
      if (query.group === fromName) {
        onChange({ group: trimmed });
      }
    }
  };

  const submitDissolveFolder = async (folderName: string) => {
    if (!command) return;
    const ok = await command('folder.dissolve', { group: folderName });
    if (ok && query.group === folderName) {
      onChange({ group: '' });
    }
  };

  const submitCreateTeam = async () => {
    const trimmed = newTeamLabel.trim();
    if (!trimmed || !command) return;
    const ok = await command('team.create', { label: trimmed });
    if (ok) {
      setNewTeamLabel('');
      setCreatingTeam(false);
    }
  };

  const submitRenameTeam = async (teamId: string, currentLabel: string) => {
    const trimmed = renameTeamDraft.trim();
    if (!trimmed || trimmed === currentLabel || !command) {
      setRenamingTeamId(null);
      return;
    }
    const ok = await command('team.rename', { teamId, label: trimmed });
    if (ok) {
      setRenamingTeamId(null);
      setRenameTeamDraft('');
    }
  };

  const submitDeleteTeam = async (teamId: string) => {
    if (!command) return;
    const ok = await command('team.delete', { teamId });
    if (ok && activeTeamFilter === teamId) {
      onChange({ team: '' });
    }
  };

  const renderCard = (entry: DesignEntry) => {
    const fKey = folderOf(entry);
    const fName = folderTitle(fKey);
    const showFolderChip = !isInsideNamedFolder && fName !== '未分组';
    return (
      <DesignCard
        key={entry.id}
        entry={entry}
        workspace={workspace}
        theme={theme}
        viewer={viewer}
        href={draftHref(entry)}
        onLarge={onLarge}
        task={tasks.get(entry.id)}
        whoNeedsMe={whoNeedsMeMap.get(entry.id)}
        showKindBadge={hasAnyBoards}
        folderName={showFolderChip ? fName : undefined}
        onOpenFolder={showFolderChip ? () => openFolder(fKey, folders.get(fKey)?.scope) : undefined}
        activeTag={query.tag}
        onSelectTag={nextTag => onChange({ tag: nextTag, ...(query.view === 'folders' ? { view: '' } : {}) })}
        canOrganize={canHumanOrganize}
        folderOptions={folderOptions}
        onMoveDesignFolder={handleMoveDesignFolder}
        onDragStartItem={handleDragStartItem}
        onDragEndItem={() => {
          setDraggingItem(null);
          setDropTargetId(null);
        }}
      />
    );
  };
  const renderBoardCard = (board: DesignBoardEntry) => {
    const fKey = boardFolderOf(board);
    const fName = folderTitle(fKey);
    const showFolderChip = !isInsideNamedFolder && fName !== '未分组';
    return (
      <DesignBoardCard
        key={board.id}
        board={board}
        projectId={projectId}
        theme={theme}
        folderName={showFolderChip ? fName : undefined}
        onOpenFolder={showFolderChip ? () => openFolder(fKey, folders.get(fKey)?.scope ?? board.scope) : undefined}
        activeTag={query.tag}
        availableTags={tags}
        onSelectTag={nextTag => onChange({ tag: nextTag, ...(query.view === 'folders' ? { view: '' } : {}) })}
        canEdit={canActorMutateBoard(board, actorForBoard)}
        canManageOwnership={canActorManageBoardOwnership(board, actorForBoard)}
        teams={allTeams}
        folderOptions={folderOptions}
        onPatchBoard={onPatchBoard}
        onDragStartItem={handleDragStartItem}
        onDragEndItem={() => {
          setDraggingItem(null);
          setDropTargetId(null);
        }}
      />
    );
  };
  const renderBriefCard = (brief: typeof requirements[number]) => (
    <SurfaceCard asChild key={brief.designKey} surfaceId={`brief:${brief.designKey}`}>
      <Link
        className="dw-design-card dw-brief-card"
        to={'/design?' + new URLSearchParams({ project: projectId, brief: brief.designKey })}
      >
        <span className="dw-thumb">
          {isNewDesignRequirement(brief, viewer) && <small className="dw-card-new">新需求</small>}
          <Folder size={24} aria-hidden />
        </span>
        <footer>
          <div className="dw-card-heading"><strong className="dw-card-title">{brief.title}</strong></div>
          <div className="dw-card-meta"><span className="dw-status">待出稿</span><time dateTime={brief.sharedAt}>{designUpdatedTimeLabel(brief.sharedAt)}</time></div>
          <div className="dw-card-provenance"><small>{brief.assignee?.label ?? '等设计方认领'}</small></div>
        </footer>
      </Link>
    </SurfaceCard>
  );
  const cardGrid = (rows: DesignEntry[]) => <div className={layout}>{rows.map(renderCard)}</div>;
  const focusLabels: Record<'mine' | 'changes' | 'today', string> = {
    mine: '谁找我 · 待处理',
    changes: '状态变更 · 新动态',
    today: '今天更新',
  };
  const filters = [
    ['focus', activeFocusFilter ? focusLabels[activeFocusFilter] : ''],
    ['status', query.status && query.status !== 'all' ? libraryStatuses.find(([id]) => id === query.status)?.[1] ?? legacyStatuses[query.status] : ''],
    ['tag', query.tag && '#' + query.tag],
    ['framework', query.framework && (frameworks.find(row => row.id === query.framework)?.versions.at(-1)?.title ?? query.framework)],
    ['team', activeTeamFilter ? (activeTeamFilter === 'personal' ? '我的个人空间' : activeTeamFilter === 'public-team' ? '团队共享' : `团队 · ${allTeams.find(t => t.id === activeTeamFilter)?.label ?? activeTeamFilter}`) : ''],
    ['group', isUnfiledRootFilter ? '未归档（外层根）' : ''],
  ].filter(([, label]) => label);
  const visibleFrameworkIds = new Set(system ? [system.framework, ...system.modules.filter(row => !module || row.id === module.id).map(row => row.framework),
    ...scoped.map(row => latestDesign(row).framework)] : frameworks.map(row => row.id));
  const visibleFrameworks = frameworks.filter(row => visibleFrameworkIds.has(row.id));
  const previousDrawer = frameworkDrawer.usePrevious();
  const [frameworksOpen, setFrameworksOpen] = useState(previousDrawer === workspace.projectId);
  frameworkDrawer.useRemember(frameworksOpen ? workspace.projectId : undefined);
  const frameworkTiles = (surface: 'drawer' | 'page' | 'tile') => visibleFrameworks.map(row => {
    const latest = row.versions.at(-1)!;
    const charter = charterOf(latest);
    const used = frameworkUses(row.id, drafts);
    const adopted = adoptedFrameworkVersion(row);
    const outdated = adopted === undefined ? 0 : used.filter(({ binding }) => binding.frameworkVersion !== undefined && binding.frameworkVersion < adopted).length;
    if (surface !== 'tile') return <SurfaceCard asChild key={row.id} surfaceId={`framework:${row.id}:${surface}`}><button type="button" className="dw-surface dw-framework-card dw-fwc" data-framework={row.id}
      title={charter?.intent} onClick={() => onFramework(row.id)}>
      <span className="dw-fwc-preview"><FrameworkPreview material={latest.material} ruleCount={latest.libraryRuleCount} /></span>
      <span className="dw-fwc-info">
        <strong>{latest.title}</strong>
        <span className="dw-fwc-meta"><FrameworkStatus revision={latest} /><code>{row.id} v{latest.version}</code>
          <em>{used.length} 份稿件{outdated ? ` · ${outdated} 份可升级` : ''}</em></span>
      </span>
    </button></SurfaceCard>;
    return <SurfaceCard asChild key={row.id} surfaceId={`framework:${row.id}:${surface}`}><button type="button" className="dw-surface dw-fw-tile" onClick={() => onFramework(row.id)}>
      <span className="dw-row"><FrameworkBadge id={row.id} version={latest.version} compact /><FrameworkStatus revision={latest} /></span>
      <strong>{latest.title}</strong>
      <small>{charter?.intent ?? '还没有写设计初衷'}</small><small>{used.length} 份稿件在用</small>
    </button></SurfaceCard>;
  });

  const totalDesignCount = selectedDesigns.length;
  const totalBoardCount = selectedBoards.length;
  const allSpaceCount = scoped.length + scopedBoards.length;
  const personalSpaceCount = scopedBoards.filter(
    b => effectiveBoardVisibility(b) === 'personal' && isBoardOwnedByActor(b, permissions.actorId, permissions.ownerUserId),
  ).length;
  const publicTeamSpaceCount = scoped.length + scopedBoards.filter(b => effectiveBoardVisibility(b) === 'team').length;
  const countForTeam = (teamId: string) => {
    const tBoards = scopedBoards.filter(b => effectiveBoardVisibility(b) === 'team' && b.teamId === teamId);
    const tIds = new Set(tBoards.map(b => b.id.toUpperCase()));
    const linkedDesigns = scoped.filter(row => {
      const refId = sourceBoardIdOfVersion(latestDesign(row).note, latestDesign(row).tags);
      return Boolean(refId && tIds.has(refId.toUpperCase()));
    });
    return tBoards.length + linkedDesigns.length;
  };
  const countForSystem = (sysId: string, modId?: string) => {
    const matchRef = (ref?: DesignModuleRef) =>
      ref?.systemId === sysId && (!modId || ref?.moduleId === modId);
    const dCount = showDesigns
      ? drafts.filter(d => {
          const s = resolvedEntryScopes.get(d.id);
          return matchRef(s) || Boolean(s?.related?.some(matchRef));
        }).length
      : 0;
    const bCount = showBoards
      ? boards.filter(b => {
          const s = resolvedBoardScopes.get(b.id);
          return matchRef(s) || Boolean(s?.related?.some(matchRef));
        }).length
      : 0;
    return dCount + bCount;
  };
  const namedRailFolders = populatedFolders.filter(([key]) => key !== '未分组');
  const VISIBLE_RAIL_FOLDERS = 10;
  const visibleRailFolders = (() => {
    if (showAllFolders || Boolean(draggingItem) || namedRailFolders.length <= VISIBLE_RAIL_FOLDERS) {
      return namedRailFolders;
    }
    const head = namedRailFolders.slice(0, VISIBLE_RAIL_FOLDERS);
    const activeHit = namedRailFolders.find(([key, folder]) =>
      folder.scope
        ? query.system === folder.scope.systemId && query.module === folder.scope.moduleId
        : query.group === key,
    );
    if (activeHit && !head.some(([k]) => k === activeHit[0])) {
      return [...head.slice(0, VISIBLE_RAIL_FOLDERS - 1), activeHit];
    }
    return head;
  })();
  const VISIBLE_RAIL_TAGS = 8;
  const visibleTagStats = (() => {
    if (showAllTags || tagStats.length <= VISIBLE_RAIL_TAGS) return tagStats;
    const head = tagStats.slice(0, VISIBLE_RAIL_TAGS);
    if (activeTagLower && !head.some(t => t.tag.toLowerCase() === activeTagLower)) {
      const activeItem =
        tagStats.find(t => t.tag.toLowerCase() === activeTagLower) ?? { tag: query.tag, count: 0 };
      return [...head.slice(0, VISIBLE_RAIL_TAGS - 1), activeItem];
    }
    return head;
  })();
  const hasActiveRailFilter = Boolean(
    activeFocusFilter ||
      activeTeamFilter ||
      query.system ||
      query.group ||
      query.module ||
      query.tag ||
      query.search.trim() ||
      (query.status && query.status !== 'all'),
  );
  const showLibraryRail = Boolean(
    !frameworkList &&
      !attentionOnly &&
      !teamOnly &&
      (selected.length + visibleBoards.length > 0 ||
        populatedFolders.length > 0 ||
        hasAnyBoards ||
        allTeams.length > 0 ||
        isFoldersWallView ||
        hasActiveRailFilter),
  );
  const activeCustomTeam =
    activeTeamFilter && activeTeamFilter !== 'personal' && activeTeamFilter !== 'public-team'
      ? allTeams.find(t => t.id === activeTeamFilter) ?? { id: activeTeamFilter, label: activeTeamFilter }
      : undefined;
  const sevenDaysAgoMs = Date.now() - 7 * 24 * 3600 * 1000;
  const recent7dCount =
    selectedDesigns.filter(d => parseTimestampMs(designEntryUpdatedAt(d)) >= sevenDaysAgoMs).length +
    selectedBoards.filter(b => parseTimestampMs(b.updatedAt) >= sevenDaysAgoMs).length;
  const spaceContributors = [
    ...new Set([
      ...selectedBoards.map(b => (b.ownerLabel ?? b.author.label).trim()).filter(Boolean),
      ...selectedDesigns.map(d => designPublisherLabel(latestDesign(d).publisher.label).trim()).filter(Boolean),
    ]),
  ];
  const outerRootItems: Array<
    | { kind: 'design'; at: string; id: string; entry: DesignEntry }
    | { kind: 'board'; at: string; id: string; board: DesignBoardEntry }
  > = [
    ...selected
      .filter(row => !row.scope && entryWasMovedToRoot(row, folderAliases))
      .map(entry => ({ kind: 'design' as const, at: designEntryUpdatedAt(entry), id: entry.id, entry })),
    ...visibleBoards
      .filter(b => effectiveBoardVisibility(b) === 'team' && !b.scope && boardGroupOf(b) === '未分组')
      .map(board => ({ kind: 'board' as const, at: board.updatedAt, id: board.id, board })),
  ].sort((a, b) => compareTimestampsDesc(a.at, b.at) || a.id.localeCompare(b.id));

  const renderBoardScopeToolbar = () =>
    kindFilter === 'board' && visibleBoards.length > 0 ? (
      <div className="db-board-scope-bar" role="toolbar" aria-label="画板归属筛选" data-testid="board-scope-toolbar">
        <div className="dw-segments">
          <button
            type="button"
            data-testid="board-scope-all"
            aria-pressed={boardScope === 'all'}
            onClick={() => setBoardScope('all')}
          >
            全部可见 {selectedBoards.length}
          </button>
          <button
            type="button"
            data-testid="board-scope-mine"
            aria-pressed={boardScope === 'mine'}
            onClick={() => setBoardScope('mine')}
          >
            我的画板 {mineBoards.length}
          </button>
          <button
            type="button"
            data-testid="board-scope-team"
            aria-pressed={boardScope === 'team'}
            onClick={() => setBoardScope('team')}
          >
            团队共享 {teamBoards.length}
          </button>
          {agentDraftBoards.length > 0 && (
            <button
              type="button"
              data-testid="board-scope-agent"
              aria-pressed={boardScope === 'agent'}
              onClick={() => setBoardScope('agent')}
            >
              智能体草稿 {agentDraftBoards.length}
            </button>
          )}
        </div>
        <span className="db-personal-sec-hint">新建画板免申请权限，默认归属个人不干扰他人；可随时拖拽或一键移入任一团队</span>
      </div>
    ) : null;

  return <>
    <div className="dw-library-bar dw-row">
      <div className="dw-row dw-library-scope">
        <h1>{frameworkList ? '框架' : isInsideNamedFolder ? (module?.name ?? folderTitle(query.group)) : isUnfiledRootFilter ? '未归档（外层根）' : '设计'}</h1>
        {effectiveSystems.length > 0 && <select value={query.system} aria-label="所属系统" onChange={event => onChange({ system: event.target.value, module: '', group: '' })}>
          <option value="">全部系统</option>{effectiveSystems.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {system && <select value={query.module} aria-label="所属模块" onChange={event => onChange({ module: event.target.value, group: '', ...(event.target.value && query.view === 'folders' ? { view: '' } : {}) })}>
          <option value="">全部模块</option>{system.modules.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {!frameworkList && hasAnyBoards && (
          <div className="dw-segments" aria-label="内容类型">
            <button
              type="button"
              data-testid="filter-kind-all"
              aria-pressed={kindFilter === 'all'}
              onClick={() => onChange({ kind: '', ...(isFoldersWallView ? { view: '' } : {}) })}
            >
              全部 {totalDesignCount + totalBoardCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-design"
              aria-pressed={kindFilter === 'design'}
              onClick={() => onChange({ kind: 'design', ...(isFoldersWallView ? { view: '' } : {}) })}
            >
              稿件 {totalDesignCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-board"
              aria-pressed={kindFilter === 'board'}
              onClick={() => onChange({ kind: 'board', ...(isFoldersWallView ? { view: '' } : {}) })}
            >
              <BoardCanvasGlyph size={12} />
              画板 {totalBoardCount}
            </button>
          </div>
        )}
        {!frameworkList && filters.length > 0 && <div className="dw-filter-chips" aria-label="已选筛选">
          {filters.map(([field, label]) => <button type="button" key={field} onClick={() => onChange(field === 'framework'
            ? { framework: '', frameworkFilter: '' } : field === 'status' ? { status: '', filter: '' } : { [field!]: '' })} aria-label={'清除 ' + label}>
            {label}<X size={12} /></button>)}
        </div>}
      </div>
      {!frameworkList && <div className="dw-tools dw-right">
        <CompositionSearchInput
          ariaLabel={hasAnyBoards ? '搜索稿件与画板' : '搜索稿件'}
          placeholder={hasAnyBoards ? '搜稿件、画板或 PR' : '搜名称、文件夹、编号或 PR'}
          value={query.search}
          onCommit={next => onChange({ q: next, ...(next.trim() && query.view === 'folders' ? { view: '' } : {}) }, true)}
        />
        <select value={query.status || 'all'} aria-label="状态" onChange={event => onChange({ status: event.target.value === 'all' ? '' : event.target.value, filter: '', ...(event.target.value !== 'all' && query.view === 'folders' ? { view: '' } : {}) })}>
          {libraryStatuses.map(([value, label]) => {
            if (value === 'unassigned' && !unassigned.length && !teamOnly) return null;
            const count = value === 'attention' ? scoped.filter(attention).length + myBriefs.length
              : value === 'unassigned' ? unassigned.length : 0;
            return <option key={value} value={value}>{label}{count > 0 ? ' ' + count : ''}</option>;
          })}
          {Object.hasOwn(legacyStatuses, query.status) && <option value={query.status}>{legacyStatuses[query.status]}</option>}
        </select>
        {!showLibraryRail && tags.length > 0 && <select value={query.tag} aria-label="标签" onChange={event => onChange({ tag: event.target.value, ...(event.target.value && query.view === 'folders' ? { view: '' } : {}) })}>
          <option value="">标签</option>{tags.map(value => <option key={value}>{value}</option>)}</select>}
        <div className="dw-segments" aria-label="稿件布局">
          <button aria-pressed={mode === 'cards'} type="button" onClick={() => onChange({ mode: '' })} aria-label="卡片墙"><Grid2X2 /></button>
          <button aria-pressed={mode === 'list'} type="button" onClick={() => onChange({ mode: 'list' })} aria-label="列表"><List /></button>
        </div>
        {<button type="button" className="ep-button dw-fw-open" data-action="frameworks" aria-expanded={frameworksOpen}
          aria-label={`框架 ${visibleFrameworks.length}`}
          onClick={() => setFrameworksOpen(true)}><Layers />框架<small>{visibleFrameworks.length}</small></button>}
        {headerActions}
      </div>}
    </div>
    {frameworksOpen && !frameworkList && <>
      <div className="dw-fw-scrim" aria-hidden="true" onClick={() => setFrameworksOpen(false)} />
      <aside className="dw-fw-drawer" role="dialog" aria-modal="true" aria-label="框架">
        <header><h2>框架<small>{visibleFrameworks.length}</small></h2>
          <button type="button" className="ep-button ep-icon-button" aria-label="关闭" onClick={() => setFrameworksOpen(false)}><X /></button></header>
        <p className="dw-muted">稿件按框架出稿：框架定公共壳、令牌和规则，门禁按它检查。</p>
        <div className="dw-fw-drawer-list">{frameworkTiles('drawer')}</div>
        <button type="button" className="ep-link" onClick={() => { setFrameworksOpen(false); onChange({ view: 'frameworks', framework: '', frameworkFilter: '' }); }}>打开框架页</button>
        <div className="dw-fw-ways"><Link className="ep-link" to={designWayLibraryPath(workspace.projectId)} onClick={() => setFrameworksOpen(false)}>验收方式</Link></div>
      </aside>
    </>}
    <div className="db-library-shell" data-has-rail={showLibraryRail || undefined}>
      {showLibraryRail && (
        <aside
          className="db-library-rail"
          aria-label="空间、目录与标签导航"
          data-testid="design-library-rail"
          data-mobile-open={mobileRailExpanded || undefined}
        >
          {/* 顶部浏览维度切换：默认「全部 · 按更新」一次性平铺全部最新更新（无文件夹遮挡），需要看文件夹卡片墙时再切「文件夹视图」 */}
          <div className="db-rail-top-row">
            <div className="dw-segments db-rail-mode-segments" aria-label="浏览维度" data-testid="view-mode-segments">
              <button
                type="button"
                data-testid="view-mode-all"
                aria-pressed={!isFoldersWallView && !isInsideNamedFolder && !isUnfiledRootFilter}
                onClick={() => onChange({ view: '', group: '', module: '', focus: '' })}
                title="一次性看全部稿件与画板，不按文件夹折叠，严格按最新更新时间倒序排列"
              >
                全部 · 按更新 {unfoldedAllCount}
              </button>
              <button
                type="button"
                data-testid="view-mode-folders"
                aria-pressed={isFoldersWallView}
                onClick={() => onChange({ view: 'folders', group: '', module: '', focus: '', q: '', tag: '', status: '', filter: '', team: '', framework: '', frameworkFilter: '' })}
                title="切换到文件夹卡片墙视图管理目录"
              >
                文件夹视图 {populatedFolders.length}
              </button>
            </div>
            <button
              type="button"
              className="db-rail-mobile-toggle"
              aria-expanded={mobileRailExpanded}
              onClick={() => setMobileRailExpanded(v => !v)}
            >
              目录与标签{tags.length > 0 ? ` · ${tags.length}` : ''}
            </button>
          </div>

          {/* 关注与提醒（置顶注意力中心：谁找我、状态变更了什么、今天更新、全部时间流） */}
          <div className="db-rail-section" data-testid="rail-attention-section">
            <div className="db-rail-heading">
              <span>关注与提醒</span>
              {activeFocusFilter && (
                <button
                  type="button"
                  className="db-rail-clear-link"
                  data-testid="rail-clear-focus-btn"
                  onClick={() => onChange({ focus: '' })}
                  title="返回全部时间流"
                >
                  <X size={11} /> 全部
                </button>
              )}
            </div>
            <div className="db-rail-list">
              <button
                type="button"
                className="db-rail-item"
                data-testid="rail-focus-all"
                aria-pressed={!isFoldersWallView && !isInsideNamedFolder && !isUnfiledRootFilter && !activeFocusFilter}
                onClick={() => onChange({ focus: '', view: '', group: '', module: '' })}
                title="按时间结构（今天 / 近 7 天 / 近 30 天 / 月份）一次性看全部稿件与画板"
              >
                <Clock size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">全部时间流</span>
                <span className="db-rail-count">{focusAllTotal}</span>
              </button>
              <button
                type="button"
                className="db-rail-item"
                data-testid="rail-focus-mine"
                aria-pressed={activeFocusFilter === 'mine'}
                onClick={() => onChange({ focus: activeFocusFilter === 'mine' ? '' : 'mine', ...(query.view === 'folders' ? { view: '' } : {}) })}
                title="查看指派给我评审、待我接手实施、反馈待我回复或分配给我的需求"
              >
                <Bell size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">谁找我 · 待处理</span>
                <span className={`db-rail-count${whoNeedsMeTotal > 0 ? ' db-rail-count--alert' : ''}`}>{whoNeedsMeTotal}</span>
              </button>
              <button
                type="button"
                className="db-rail-item"
                data-testid="rail-focus-changes"
                aria-pressed={activeFocusFilter === 'changes'}
                onClick={() => onChange({ focus: activeFocusFilter === 'changes' ? '' : 'changes', ...(query.view === 'folders' ? { view: '' } : {}) })}
                title="查看版本升级、提请评审、验收结论、交接状态变更、新讨论及定版画板"
              >
                <Sparkles size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">状态变更 · 新动态</span>
                <span className={`db-rail-count${unreadChangesCount > 0 ? ' db-rail-count--change' : ''}`}>{statusChangesTotal}</span>
              </button>
              <button
                type="button"
                className="db-rail-item"
                data-testid="rail-focus-today"
                aria-pressed={activeFocusFilter === 'today'}
                onClick={() => onChange({ focus: activeFocusFilter === 'today' ? '' : 'today', ...(query.view === 'folders' ? { view: '' } : {}) })}
                title="仅看今天（北京时间）有新推进或新发布的稿件与画板"
              >
                <Activity size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">今天更新</span>
                <span className={`db-rail-count${todayTotalCount > 0 ? ' db-rail-count--today' : ''}`}>{todayTotalCount}</span>
              </button>
            </div>
          </div>

          {/* 系统归类（自动识别显式归属与框架 / designKey / 分组前缀，完整呈现 MAP / CDS / LLMGW 及其子模块类型） */}
          {effectiveSystems.length >= 2 && (
            <div className="db-rail-section" data-testid="rail-systems-section">
              <div className="db-rail-heading">
                <span>系统归类</span>
                {query.system && (
                  <button
                    type="button"
                    className="db-rail-clear-link"
                    data-testid="rail-clear-system-btn"
                    onClick={() => onChange({ system: '', module: '' })}
                    title="返回全部系统"
                  >
                    <X size={11} /> 全部
                  </button>
                )}
              </div>
              <div className="db-rail-list">
                <button
                  type="button"
                  className="db-rail-item"
                  data-testid="rail-system-all"
                  aria-pressed={!query.system}
                  onClick={() => onChange({ system: '', module: '', group: '' })}
                  title="查看全部系统的设计稿与自由画板"
                >
                  <Layers size={13} className="db-rail-icon" />
                  <span className="db-rail-item-name">全部系统</span>
                  <span className="db-rail-count">{(showDesigns ? drafts.length : 0) + (showBoards ? boards.length : 0)}</span>
                </button>
                {effectiveSystems.map(sysRow => {
                  const sysTotal = countForSystem(sysRow.id);
                  const isSysActive = query.system === sysRow.id;
                  return (
                    <div key={sysRow.id} className="db-rail-sys-group">
                      <button
                        type="button"
                        className="db-rail-item"
                        data-testid={`rail-system-${sysRow.id}`}
                        aria-pressed={isSysActive && !query.module}
                        onClick={() =>
                          onChange({
                            system: isSysActive && !query.module ? '' : sysRow.id,
                            module: '',
                            group: '',
                            ...(query.view === 'folders' ? { view: '' } : {}),
                          })
                        }
                        title={`查看 ${sysRow.name} 系统下的全部类型与稿件（${sysTotal} 项）`}
                      >
                        <Layers size={13} className="db-rail-icon" />
                        <span className="db-rail-item-name">{sysRow.name}</span>
                        <span className="db-rail-count">{sysTotal}</span>
                      </button>
                      {isSysActive && sysRow.modules.length > 0 && (
                        <div className="db-rail-submodules" data-testid={`rail-submodules-${sysRow.id}`}>
                          {sysRow.modules.map(modRow => {
                            const modCount = countForSystem(sysRow.id, modRow.id);
                            if (modCount === 0 && query.module !== modRow.id) return null;
                            const isModActive = query.module === modRow.id;
                            return (
                              <button
                                type="button"
                                key={modRow.id}
                                className="db-rail-subitem"
                                data-testid={`rail-module-${sysRow.id}-${modRow.id}`}
                                aria-pressed={isModActive}
                                onClick={() =>
                                  onChange({
                                    system: sysRow.id,
                                    module: isModActive ? '' : modRow.id,
                                    group: '',
                                    ...(query.view === 'folders' ? { view: '' } : {}),
                                  })
                                }
                                title={`${sysRow.name} · ${modRow.name}（${modCount} 项）`}
                              >
                                <span className="db-rail-item-name">{modRow.name}</span>
                                <span className="db-rail-count">{modCount}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {/* 空间与团队（借鉴 MAP 网页托管 SpaceBar / TeamSwitcher：行内即建、双击重命名、拖拽即移入） */}
          <div className="db-rail-section" data-testid="section-teams-bar">
            <div className="db-rail-heading">
              <span>空间与团队</span>
              {canHumanOrganize && command && (
                <button
                  type="button"
                  className="db-rail-head-action"
                  data-testid="create-team-btn"
                  aria-label="新建团队空间"
                  title="新建团队空间"
                  onClick={() => setCreatingTeam(v => !v)}
                >
                  <Plus size={13} />
                </button>
              )}
            </div>
            {creatingTeam && (
              <div className="db-rail-inline-form" data-testid="create-team-form">
                <input
                  type="text"
                  data-testid="create-team-input"
                  placeholder="团队名称（回车创建）"
                  value={newTeamLabel}
                  onChange={e => setNewTeamLabel(e.target.value)}
                  onKeyDown={e => {
                    e.stopPropagation();
                    if (e.key === 'Enter') void submitCreateTeam();
                    if (e.key === 'Escape') {
                      setCreatingTeam(false);
                      setNewTeamLabel('');
                    }
                  }}
                />
                <button
                  type="button"
                  className="db-rail-form-btn db-rail-form-btn--primary"
                  data-testid="confirm-create-team-btn"
                  aria-label="保存新团队"
                  onClick={() => void submitCreateTeam()}
                >
                  <Check size={13} />
                </button>
                <button
                  type="button"
                  className="db-rail-form-btn"
                  aria-label="取消新建团队"
                  onClick={() => {
                    setCreatingTeam(false);
                    setNewTeamLabel('');
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            )}
            <div className="db-rail-list">
              <button
                type="button"
                className="db-rail-item"
                data-testid="space-pill-all"
                aria-pressed={!activeTeamFilter}
                onClick={() => onChange({ team: '', ...(isFoldersWallView ? { view: '' } : {}) })}
              >
                <Layers size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">全部空间</span>
                <span className="db-rail-count">{allSpaceCount}</span>
              </button>
              <button
                type="button"
                className="db-rail-item"
                data-testid="space-pill-personal"
                data-drop-active={dropTargetId === 'space:personal' || undefined}
                aria-pressed={activeTeamFilter === 'personal'}
                onClick={() => onChange({ team: activeTeamFilter === 'personal' ? '' : 'personal', ...(isFoldersWallView ? { view: '' } : {}) })}
                onDragOver={event => {
                  if (draggingItem?.kind === 'board' || event.dataTransfer?.types?.includes('application/x-cds-design-item')) {
                    event.preventDefault();
                    setDropTargetId('space:personal');
                  }
                }}
                onDragLeave={() => {
                  if (dropTargetId === 'space:personal') setDropTargetId(null);
                }}
                onDrop={handleDropOnSpace('personal')}
                title="点击筛选仅本人可见的个人画板（各账号严格隔离）；将画板拖到此处可收回个人空间"
              >
                <Lock size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">我的个人空间</span>
                {dropTargetId === 'space:personal' ? (
                  <span className="db-rail-drop-hint">松开收回</span>
                ) : (
                  <span className="db-rail-count">{personalSpaceCount}</span>
                )}
              </button>
              <button
                type="button"
                className="db-rail-item"
                data-testid="space-pill-public-team"
                data-drop-active={dropTargetId === 'space:public-team' || undefined}
                aria-pressed={activeTeamFilter === 'public-team'}
                onClick={() => onChange({ team: activeTeamFilter === 'public-team' ? '' : 'public-team', ...(isFoldersWallView ? { view: '' } : {}) })}
                onDragOver={event => {
                  if (draggingItem?.kind === 'board' || event.dataTransfer?.types?.includes('application/x-cds-design-item')) {
                    event.preventDefault();
                    setDropTargetId('space:public-team');
                  }
                }}
                onDragLeave={() => {
                  if (dropTargetId === 'space:public-team') setDropTargetId(null);
                }}
                onDrop={handleDropOnSpace('public-team')}
                title="点击查看项目公共共享资产；将个人画板拖到此处即可共享到团队"
              >
                <Users size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">项目公共团队</span>
                {dropTargetId === 'space:public-team' ? (
                  <span className="db-rail-drop-hint">松开共享</span>
                ) : (
                  <span className="db-rail-count">{publicTeamSpaceCount}</span>
                )}
              </button>
              {allTeams.map(team => {
                const isRenamingThisTeam = renamingTeamId === team.id;
                const teamCount = countForTeam(team.id);
                if (isRenamingThisTeam) {
                  return (
                    <div key={team.id} className="db-rail-inline-form" data-testid={`rename-team-form-${team.id}`}>
                      <input
                        type="text"
                        data-testid={`rename-team-input-${team.id}`}
                        value={renameTeamDraft}
                        onChange={e => setRenameTeamDraft(e.target.value)}
                        onKeyDown={e => {
                          e.stopPropagation();
                          if (e.key === 'Enter') void submitRenameTeam(team.id, team.label);
                          if (e.key === 'Escape') setRenamingTeamId(null);
                        }}
                      />
                      <button
                        type="button"
                        className="db-rail-form-btn db-rail-form-btn--primary"
                        aria-label="确认重命名团队"
                        onClick={() => void submitRenameTeam(team.id, team.label)}
                      >
                        <Check size={13} />
                      </button>
                      <button
                        type="button"
                        className="db-rail-form-btn"
                        aria-label="取消重命名团队"
                        onClick={() => setRenamingTeamId(null)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  );
                }
                return (
                  <div key={team.id} className="db-rail-row">
                    <button
                      type="button"
                      className="db-rail-item"
                      data-testid={`space-pill-team-${team.id}`}
                      data-drop-active={dropTargetId === `space:${team.id}` || undefined}
                      aria-pressed={activeTeamFilter === team.id}
                      onClick={() => onChange({ team: activeTeamFilter === team.id ? '' : team.id, ...(isFoldersWallView ? { view: '' } : {}) })}
                      onDragOver={event => {
                        if (draggingItem?.kind === 'board' || event.dataTransfer?.types?.includes('application/x-cds-design-item')) {
                          event.preventDefault();
                          setDropTargetId(`space:${team.id}`);
                        }
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === `space:${team.id}`) setDropTargetId(null);
                      }}
                      onDrop={handleDropOnSpace(team)}
                      title={`点击查看「${team.label}」团队空间，或直接将画板拖入该团队`}
                    >
                      <Users size={13} className="db-rail-icon" />
                      <span className="db-rail-item-name">{team.label}</span>
                      {dropTargetId === `space:${team.id}` ? (
                        <span className="db-rail-drop-hint">松开移入</span>
                      ) : (
                        <span className="db-rail-count">{teamCount}</span>
                      )}
                    </button>
                    {canHumanOrganize && command && (
                      <span className="db-rail-row-actions">
                        <button
                          type="button"
                          className="db-rail-micro-btn"
                          data-testid={`rename-team-btn-${team.id}`}
                          aria-label={`重命名团队 ${team.label}`}
                          title="重命名团队"
                          onClick={() => {
                            setRenamingTeamId(team.id);
                            setRenameTeamDraft(team.label);
                          }}
                        >
                          <Edit3 size={12} />
                        </button>
                        <button
                          type="button"
                          className="db-rail-micro-btn"
                          data-testid={`delete-team-btn-${team.id}`}
                          aria-label={`移出并删除团队 ${team.label}`}
                          title="解散团队（内部画板自动保留在项目公共团队）"
                          onClick={() => void submitDeleteTeam(team.id)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* 文件夹目录树（常驻左轨，无需滚到底部即可随时将卡片拖入任意文件夹或外层根目录） */}
          <div className="db-rail-section db-rail-collapsible" data-testid="rail-folders-section">
            <div className="db-rail-heading">
              <span>文件夹</span>
              <span className="db-rail-heading-tools">
                {hasActiveRailFilter && (
                  <button
                    type="button"
                    className="db-rail-clear-link"
                    data-testid="rail-clear-filters-btn"
                    onClick={() => onChange({ focus: '', system: '', group: '', module: '', tag: '', team: '', status: '', filter: '', q: '' })}
                    title="清空当前关注、系统、空间、目录、标签与搜索筛选"
                  >
                    清空筛选
                  </button>
                )}
                {canHumanOrganize && command && (
                  <button
                    type="button"
                    className="db-rail-head-action"
                    data-testid="create-folder-btn"
                    aria-label="新建文件夹"
                    title="新建文件夹（仅人工可建，智能体不可擅自新增文件夹）"
                    onClick={() => setCreatingFolder(v => !v)}
                  >
                    <FolderPlus size={13} />
                  </button>
                )}
              </span>
            </div>
            {creatingFolder && (
              <div className="db-rail-inline-form" data-testid="create-folder-form">
                <input
                  type="text"
                  data-testid="create-folder-input"
                  placeholder="新文件夹名称（回车创建）"
                  value={newFolderName}
                  onChange={e => setNewFolderName(e.target.value)}
                  onKeyDown={e => {
                    e.stopPropagation();
                    if (e.key === 'Enter') void submitCreateFolder();
                    if (e.key === 'Escape') {
                      setCreatingFolder(false);
                      setNewFolderName('');
                    }
                  }}
                />
                <button
                  type="button"
                  className="db-rail-form-btn db-rail-form-btn--primary"
                  data-testid="confirm-create-folder-btn"
                  aria-label="创建文件夹"
                  onClick={() => void submitCreateFolder()}
                >
                  <Check size={13} />
                </button>
                <button
                  type="button"
                  className="db-rail-form-btn"
                  aria-label="取消创建文件夹"
                  onClick={() => {
                    setCreatingFolder(false);
                    setNewFolderName('');
                  }}
                >
                  <X size={13} />
                </button>
              </div>
            )}
            <div className="db-rail-list">
              <button
                type="button"
                className="db-rail-item"
                data-testid="rail-folder-all"
                aria-pressed={!isInsideNamedFolder && !isUnfiledRootFilter && !isFoldersWallView}
                onClick={() => onChange({ group: '', module: '', view: '' })}
                title="不按文件夹拆分，一次性平铺查看全部最新更新内容"
              >
                <LayoutGrid size={13} className="db-rail-icon" />
                <span className="db-rail-item-name">全部（不按文件夹）</span>
                <span className="db-rail-count">{unfoldedAllCount}</span>
              </button>
              {(unfiledRootCount > 0 || isUnfiledRootFilter || canHumanOrganize) && (
                <button
                  type="button"
                  className="db-rail-item"
                  data-testid="drop-outer-root"
                  data-drop-active={dropTargetId === 'drop:outer-root' || undefined}
                  aria-pressed={isUnfiledRootFilter}
                  onClick={() => onChange({ group: isUnfiledRootFilter ? '' : '__root__', module: '', view: '' })}
                  onDragOver={event => {
                    if (!canHumanOrganize) return;
                    event.preventDefault();
                    setDropTargetId('drop:outer-root');
                  }}
                  onDragLeave={() => {
                    if (dropTargetId === 'drop:outer-root') setDropTargetId(null);
                  }}
                  onDrop={canHumanOrganize ? handleDropOnOuterRoot : undefined}
                  title="点击筛选未归入任何文件夹的外层内容；将卡片拖到此处即可移出文件夹"
                >
                  <ArrowUpLeft size={13} className="db-rail-icon" />
                  <span className="db-rail-item-name">未归档（外层根）</span>
                  {dropTargetId === 'drop:outer-root' ? (
                    <span className="db-rail-drop-hint">松开移出</span>
                  ) : (
                    <span className="db-rail-count">{unfiledRootCount}</span>
                  )}
                </button>
              )}
              {visibleRailFolders.map(([key, folder]) => {
                const totalCount = folder.entries.length + folder.boards.length;
                const isFolderActive = folder.scope
                  ? query.system === folder.scope.systemId && query.module === folder.scope.moduleId
                  : query.group === key;
                const dropKey = `rail-folder:${key}`;
                const canRenameOrDissolveRail = canHumanOrganize && Boolean(command) && !folder.scope;
                const isRenamingRail = renamingFolderKey === key && !isFoldersWallView;
                if (isRenamingRail) {
                  return (
                    <div key={key} className="db-rail-inline-form" data-testid={`rail-rename-folder-form-${folder.name}`}>
                      <input
                        type="text"
                        data-testid={`rail-rename-folder-input-${folder.name}`}
                        value={renameFolderDraft}
                        onChange={e => setRenameFolderDraft(e.target.value)}
                        onKeyDown={e => {
                          e.stopPropagation();
                          if (e.key === 'Enter') void submitRenameFolder(folder.name);
                          if (e.key === 'Escape') setRenamingFolderKey(null);
                        }}
                      />
                      <button
                        type="button"
                        className="db-rail-form-btn db-rail-form-btn--primary"
                        aria-label="确认重命名文件夹"
                        onClick={() => void submitRenameFolder(folder.name)}
                      >
                        <Check size={13} />
                      </button>
                      <button
                        type="button"
                        className="db-rail-form-btn"
                        aria-label="取消重命名文件夹"
                        onClick={() => setRenamingFolderKey(null)}
                      >
                        <X size={13} />
                      </button>
                    </div>
                  );
                }
                return (
                  <div key={key} className="db-rail-row">
                    <button
                      type="button"
                      className="db-rail-item"
                      data-testid={`rail-folder-${folder.name}`}
                      data-drop-active={dropTargetId === dropKey || undefined}
                      aria-pressed={isFolderActive}
                      onClick={() =>
                        isFolderActive
                          ? onChange({ group: '', module: '', view: '' })
                          : openFolder(key, folder.scope)
                      }
                      onDragOver={event => {
                        if (!canHumanOrganize) return;
                        event.preventDefault();
                        setDropTargetId(dropKey);
                      }}
                      onDragLeave={() => {
                        if (dropTargetId === dropKey) setDropTargetId(null);
                      }}
                      onDrop={canHumanOrganize ? handleDropOnFolder(key, folder.name, folder.scope) : undefined}
                      title={`点击仅看「${folder.name}」（再次点击返回全部平铺）；将卡片拖到此处即可归入该文件夹`}
                    >
                      <Folder size={13} className="db-rail-icon" />
                      <span className="db-rail-item-name">{folder.name}</span>
                      {dropTargetId === dropKey ? (
                        <span className="db-rail-drop-hint">松开移入</span>
                      ) : (
                        <span className="db-rail-count">{totalCount}</span>
                      )}
                    </button>
                    {canRenameOrDissolveRail && (
                      <span className="db-rail-row-actions">
                        <button
                          type="button"
                          className="db-rail-micro-btn"
                          data-testid={`rail-rename-folder-btn-${folder.name}`}
                          aria-label={`重命名文件夹 ${folder.name}`}
                          title="重命名文件夹"
                          onClick={() => {
                            setRenamingFolderKey(key);
                            setRenameFolderDraft(folder.name);
                          }}
                        >
                          <Edit3 size={12} />
                        </button>
                        <button
                          type="button"
                          className="db-rail-micro-btn"
                          data-testid={`rail-dissolve-folder-btn-${folder.name}`}
                          aria-label={`解散文件夹 ${folder.name}`}
                          title="解散文件夹（内部稿件与画板自动保留在外层根目录）"
                          onClick={() => void submitDissolveFolder(folder.name)}
                        >
                          <Trash2 size={12} />
                        </button>
                      </span>
                    )}
                  </div>
                );
              })}
              {namedRailFolders.length > VISIBLE_RAIL_FOLDERS && !draggingItem && (
                <button
                  type="button"
                  className="db-rail-more"
                  data-testid="rail-folders-more-btn"
                  onClick={() => setShowAllFolders(v => !v)}
                >
                  {showAllFolders ? '收起目录' : `更多目录 · ${namedRailFolders.length - VISIBLE_RAIL_FOLDERS}`}
                </button>
              )}
            </div>
          </div>

          {/* #标签索引（借鉴 MAP 网页托管 LibraryRail：频次排序、跨设计稿与画板统一过滤、渐进展开） */}
          {(tagStats.length > 0 || Boolean(query.tag)) && (
            <div className="db-rail-section db-rail-collapsible" data-testid="rail-tags-section">
              <div className="db-rail-heading">
                <span>标签</span>
                {query.tag && (
                  <button
                    type="button"
                    className="db-rail-clear-link"
                    data-testid="rail-clear-tag-btn"
                    onClick={() => onChange({ tag: '' })}
                    title="清除标签筛选"
                  >
                    <X size={11} /> 清除
                  </button>
                )}
              </div>
              <div className="db-rail-list">
                {visibleTagStats.map(item => {
                  const isActiveRailTag = Boolean(activeTagLower && item.tag.toLowerCase() === activeTagLower);
                  return (
                    <button
                      type="button"
                      key={item.tag}
                      className="db-rail-item"
                      data-testid={`rail-tag-${item.tag}`}
                      aria-pressed={isActiveRailTag}
                      onClick={() => onChange({ tag: isActiveRailTag ? '' : item.tag, ...(query.view === 'folders' ? { view: '' } : {}) })}
                      title={`#${item.tag}（${item.count} 项）`}
                    >
                      <Hash size={12} className="db-rail-icon" />
                      <span className="db-rail-item-name">{item.tag}</span>
                      <span className="db-rail-count">{item.count}</span>
                    </button>
                  );
                })}
                {tagStats.length > VISIBLE_RAIL_TAGS && (
                  <button
                    type="button"
                    className="db-rail-more"
                    data-testid="rail-tags-more-btn"
                    onClick={() => setShowAllTags(v => !v)}
                  >
                    {showAllTags ? '收起标签' : `更多标签 · ${tagStats.length - VISIBLE_RAIL_TAGS}`}
                  </button>
                )}
              </div>
            </div>
          )}
        </aside>
      )}
      <div className="dw-gallery dw-library" data-board-screen="library" data-mixed-library={hasAnyBoards || undefined}>
      {frameworkList ? (visibleFrameworks.length ? <DesignFrameworkHub workspace={workspace} frameworks={visibleFrameworks} designs={drafts} command={command} onSelectFramework={onFramework} />
        : <p className="dw-placeholder">此范围还没有已登记的设计框架。</p>)
        : <>
          {/* 空间结论横条（借鉴 MAP 网页托管 libraryHeadline + TeamSpaceHeader：结论先行 + 团队协作成员标识 + 目录返回） */}
          {showLibraryRail && (
            <div
              className="db-library-headline"
              data-testid="design-library-headline"
              data-filtered={(hasActiveRailFilter || isFoldersWallView || Boolean(draggingItem)) ? 'true' : undefined}
            >
              <div className="db-headline-main">
                <strong className="db-headline-lead">
                  {isFoldersWallView ? (
                    <><Folder size={13} />文件夹视图</>
                  ) : activeFocusFilter === 'mine' ? (
                    <><Bell size={13} />谁找我 · 待处理</>
                  ) : activeFocusFilter === 'changes' ? (
                    <><Sparkles size={13} />状态变更 · 新动态</>
                  ) : activeFocusFilter === 'today' ? (
                    <><Activity size={13} />今天更新</>
                  ) : activeTeamFilter === 'personal' ? (
                    <><Lock size={13} />我的个人空间</>
                  ) : activeTeamFilter === 'public-team' ? (
                    <><Users size={13} />项目公共团队</>
                  ) : activeCustomTeam ? (
                    <><Users size={13} />团队 · {activeCustomTeam.label}</>
                  ) : isInsideNamedFolder ? (
                    <><Folder size={13} />{system && module ? `${system.name} · ${module.name}` : (module?.name ?? folderTitle(query.group))}</>
                  ) : isUnfiledRootFilter ? (
                    <><ArrowUpLeft size={13} />未归档（外层根）</>
                  ) : query.tag ? (
                    <><Hash size={13} />{normalizeBoardTagToken(query.tag)}</>
                  ) : query.search.trim() ? (
                    <>搜索「{query.search.trim()}」</>
                  ) : system ? (
                    <><Layers size={13} />{system.name} · 全部最新更新</>
                  ) : (
                    <><Clock size={13} />全部最新更新</>
                  )}
                </strong>
                <span className="db-headline-stats">
                  {isFoldersWallView ? (
                    <>
                      共 {populatedFolders.length} 个文件夹
                      {outerRootItems.length > 0 ? ` · 外层未归档 ${outerRootItems.length} 项` : ''}
                    </>
                  ) : (
                    <>
                      共 {flatStreamItems.length + (showAttentionOnOverview ? pendingTotal : 0)} 项
                      {hasAnyBoards && !activeFocusFilter ? `（${totalDesignCount} 份设计稿 · ${totalBoardCount} 张画板）` : hasAnyBoards ? `（${totalDesignCount} 份设计稿 · ${totalBoardCount} 张画板${activeFocusFilter === 'mine' && pendingBriefs.length > 0 ? ` · ${pendingBriefs.length} 份需求` : ''}）` : ''}
                      {isFlatChronologicalMode ? ' · 按时间结构分段平铺' : ''}
                      {recent7dCount > 0 && !activeFocusFilter ? ` · 近 7 天活跃 ${recent7dCount} 项` : ''}
                    </>
                  )}
                </span>
                {activeTeamFilter === 'personal' && onOpenTutorial && (
                  <button
                    type="button"
                    className="db-inline-guide-link"
                    data-testid="personal-boards-guide-link"
                    onClick={onOpenTutorial}
                  >
                    新人三步指南
                  </button>
                )}
              </div>
              <div className="db-headline-actions">
                {spaceContributors.length > 0 && !isFoldersWallView && (
                  <span className="db-contributor-stack" aria-label={`参与成员 ${spaceContributors.length} 人`}>
                    {spaceContributors.slice(0, 5).map(person => (
                      <span key={person} className="db-contributor-dot" title={person}>
                        {person.slice(0, 1)}
                      </span>
                    ))}
                    {spaceContributors.length > 5 && (
                      <span className="db-contributor-more">+{spaceContributors.length - 5}</span>
                    )}
                  </span>
                )}
                {isFoldersWallView && (
                  <button
                    type="button"
                    className="ep-text-button"
                    data-testid="back-flat-all-btn"
                    onClick={() => onChange({ view: '' })}
                  >
                    <LayoutGrid size={13} />
                    切回全部最新更新
                  </button>
                )}
                {(isInsideNamedFolder || isUnfiledRootFilter) && (
                  <button
                    type="button"
                    className="ep-text-button"
                    data-testid="back-all-folders-btn"
                    onClick={() => onChange({ group: '', module: '', view: '' })}
                  >
                    <ArrowUpLeft size={13} />
                    返回全部最新更新
                  </button>
                )}
                {draggingItem && canHumanOrganize && (
                  <span className="db-headline-drag-tip">
                    正在拖拽「{draggingItem.title}」— 拖至左侧团队空间、文件夹或外层根即可归档
                  </span>
                )}
              </div>
            </div>
          )}

          {(showAttentionOnOverview || attentionOnly) && pendingTotal > 0 && <section aria-label="等你处理" data-testid="section-attention">
            <h2>等你处理 <small>{pendingTotal}</small></h2>
            <div className={layout}>
              {pending.map(renderCard)}
              {pendingBriefs.map(renderBriefCard)}
            </div>
          </section>}
          {attentionOnly && !pendingTotal && <p className="dw-placeholder">当前范围没有等你处理的事项。</p>}
          {teamOnly && (teamBriefs.length
            ? <DesignRequirementList workspace={workspace} viewer={viewer} requirements={teamBriefs} />
            : <p className="dw-placeholder">当前范围没有待认领的需求。</p>)}

          {/* 分支 A（全局默认）：非文件夹 · 全部最新更新时间结构流（一次性看全部，按真实最新更新时间倒序与时间轴分段，绝不把最近更新藏进文件夹） */}
          {isFlatChronologicalMode && !attentionOnly && !teamOnly && (
            <>
              {renderBoardScopeToolbar()}
              {!pendingTotal && !selected.length && !visibleBoards.length && !hasActiveRailFilter && !query.framework ? (
                <p className="dw-placeholder">{system ? '此系统还没有稿件。' : '此项目还没有稿件。'}可以发布第一版设计，或从需求开始。</p>
              ) : flatStreamItems.length === 0 ? (
                !pendingTotal && (
                  <p className="dw-placeholder">
                    {activeFocusFilter === 'mine'
                      ? '当前没有指派给你处理的设计稿、评审、反馈或待出稿需求。'
                      : activeFocusFilter === 'today'
                        ? '今天还没有新更新的设计稿或自由画板。'
                        : hasAnyBoards
                          ? '没有找到匹配的设计稿或自由画板。'
                          : '这个范围没有匹配的稿件。'}
                  </p>
                )
              ) : (
                <section aria-label="全部最新更新" data-testid="section-all-flat">
                  {(showAttentionOnOverview || !showLibraryRail) && (
                    <div className="db-sec-head-row">
                      <h2>全部最新更新 <small>{flatStreamItems.length}</small></h2>
                    </div>
                  )}
                  <div className="db-time-stream" data-testid="all-flat-grid">
                    {timeBuckets.map(bucket => (
                      <div
                        key={bucket.key}
                        className="db-time-bucket"
                        data-testid={`time-bucket-${bucket.key}`}
                        data-today={bucket.isToday || undefined}
                      >
                        <div className="db-time-bucket-head">
                          <span className="db-time-bucket-dot" aria-hidden="true" />
                          <h3 className="db-time-bucket-title">{bucket.label}</h3>
                          <span className="db-time-bucket-count">{bucket.items.length} 项</span>
                          {bucket.changeCount > 0 && (
                            <span className="db-time-bucket-summary">
                              含动态变更 {bucket.changeCount} 项
                            </span>
                          )}
                        </div>
                        <div className={layout}>
                          {bucket.items.map(item =>
                            item.kind === 'design'
                              ? renderCard(item.entry)
                              : item.kind === 'board'
                                ? renderBoardCard(item.board)
                                : renderBriefCard(item.brief),
                          )}
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          )}

          {/* 分支 B：点入单个具名文件夹 / 系统模块内部 */}
          {isInsideNamedFolder && !attentionOnly && !teamOnly && (
            <>
              {module?.note && <p className="dw-muted">{module.note}</p>}
              {folderBriefs.length > 0 && <DesignRequirementList workspace={workspace} viewer={viewer} requirements={folderBriefs} />}
              {renderBoardScopeToolbar()}
              {!selected.length && !filteredTabBoards.length && !folderBriefs.length && (
                <p className="dw-placeholder">{hasAnyBoards ? '这个文件夹还没有匹配的设计稿或画板。' : '这个范围没有匹配的稿件。'}</p>
              )}
              {filteredTabBoards.length > 0 && (
                <section aria-label="自由画板">
                  <h2>自由画板 <small>{filteredTabBoards.length}</small></h2>
                  <div className={layout}>
                    {filteredTabBoards.map(renderBoardCard)}
                  </div>
                </section>
              )}
              {[...sections].map(([key, rows]) => (
                <section key={key}>
                  <h2>{statusNames[key as keyof typeof statusNames] ?? folderTitle(key)} <small>{rows.length}</small></h2>
                  {cardGrid(rows)}
                </section>
              ))}
              {module && visibleFrameworks.length > 0 && (
                <section className="dw-fw-strip" aria-label="适用框架">
                  <h2>适用框架 <small>{visibleFrameworks.length}</small></h2>
                  <div>{frameworkTiles('tile')}</div>
                </section>
              )}
            </>
          )}

          {/* 分支 C：用户显式切换到「文件夹视图」（view=folders）卡片墙 */}
          {isFoldersWallView && !attentionOnly && !teamOnly && (
            <>
              {outerRootItems.length > 0 && (
                <section aria-label="外层目录文件" data-testid="section-outer-root-items">
                  <h2>未归档（外层根） <small>{outerRootItems.length}</small></h2>
                  <div className={layout}>
                    {outerRootItems.map(item =>
                      item.kind === 'design' ? renderCard(item.entry) : renderBoardCard(item.board),
                    )}
                  </div>
                </section>
              )}
              {populatedFolders.length > 0 ? (
                <section aria-label="文件夹" data-testid="section-folders">
                  <h2>文件夹 <small>{populatedFolders.length}</small></h2>
                  <div className="dw-card-grid">{populatedFolders.map(([key, folder]) => {
                    const waiting = folder.entries.filter(attention).length;
                    const waitingDraft = folderRequirements(key).filter(awaitingDraft).length;
                    const newVersions = folder.entries.filter(row => newDesignLabel(row, viewer)).length;
                    const totalCount = folder.entries.length + folder.boards.length;
                    const counts = [
                      folder.entries.length > 0 && `${folder.entries.length} 份${hasAnyBoards ? '设计稿' : '稿件'}`,
                      folder.boards.length > 0 && `${folder.boards.length} 张画板`,
                    ].filter(Boolean).join(' · ') || '空文件夹 · 可拖入文件';
                    const previews = folder.entries.slice(0, 2);
                    const folderBoards = folder.boards.slice(0, 2);
                    const tone = ['sage', 'sand', 'slate'][Math.abs([...key].reduce((n, c) => (31 * n + c.charCodeAt(0)) | 0, 0)) % 3];
                    const isRenaming = renamingFolderKey === key;
                    const canRenameOrDissolve = canHumanOrganize && Boolean(command) && !folder.scope;
                    return (
                      <div
                        key={key}
                        className="db-folder-cell"
                        data-testid={`folder-card-${folder.name}`}
                        data-drop-active={dropTargetId === `folder:${key}` || undefined}
                      >
                        <button
                          type="button"
                          className="dw-folder dw-surface"
                          data-tone={tone}
                          onClick={() => openFolder(key, folder.scope)}
                          onDragOver={event => {
                            event.preventDefault();
                            setDropTargetId(`folder:${key}`);
                          }}
                          onDragLeave={() => {
                            if (dropTargetId === `folder:${key}`) setDropTargetId(null);
                          }}
                          onDrop={handleDropOnFolder(key, folder.name, folder.scope)}
                        >
                          <span className="dw-folder-art" data-count={previews.length + folderBoards.length}>
                            {previews.map(row => <span key={row.id}><DesignCover folder projectId={projectId} entry={row} version={latestDesign(row)}
                              theme={theme} pending={workspace.coverPending} richFallback={hasAnyBoards || isPrototypeBuild()} /></span>)}
                            {folderBoards.map(board => <span key={board.id}><BoardMiniThumbnail board={board} theme={theme} /></span>)}
                            {previews.length + folderBoards.length === 0 && (
                              <span className="dw-mini-empty"><Folder size={20} /></span>
                            )}
                            {newVersions > 0 && <small className="dw-card-new">{newVersions} 份新</small>}
                          </span>
                          <span className="dw-folder-title">
                            <strong title={folder.name}>{folder.name}</strong>
                            <small>{totalCount} 项</small>
                          </span>
                          <span className="dw-folder-meta">
                            <small>{counts}</small>
                            {waiting > 0 && <small>{waiting} 件等你处理</small>}
                            {waitingDraft > 0 && <small>{waitingDraft} 份待出稿</small>}
                          </span>
                        </button>
                        {canRenameOrDissolve && !isRenaming && (
                          <details className="db-folder-menu" data-testid={`folder-menu-${folder.name}`}>
                            <summary
                              className="db-folder-menu-btn"
                              data-testid={`folder-menu-trigger-${folder.name}`}
                              aria-label={`管理文件夹 ${folder.name}`}
                              title="重命名文件夹或将内部文件移回外层目录"
                            >
                              <MoreHorizontal size={15} />
                            </summary>
                            <div className="db-folder-menu-pop">
                              <button
                                type="button"
                                className="db-card-menu-item"
                                data-testid={`rename-folder-btn-${folder.name}`}
                                onClick={event => {
                                  const det = event.currentTarget.closest('details');
                                  if (det) det.open = false;
                                  setRenamingFolderKey(key);
                                  setRenameFolderDraft(folder.name);
                                }}
                              >
                                <Edit3 size={13} />
                                重命名文件夹
                              </button>
                              <button
                                type="button"
                                className="db-card-menu-item"
                                data-testid={`dissolve-folder-btn-${folder.name}`}
                                onClick={event => {
                                  const det = event.currentTarget.closest('details');
                                  if (det) det.open = false;
                                  void submitDissolveFolder(folder.name);
                                }}
                              >
                                <Trash2 size={13} />
                                解散并移回外层根目录
                              </button>
                            </div>
                          </details>
                        )}
                        {isRenaming && (
                          <div className="db-folder-rename-inline" data-testid={`rename-folder-form-${folder.name}`}>
                            <input
                              type="text"
                              data-testid={`rename-folder-input-${folder.name}`}
                              value={renameFolderDraft}
                              onChange={e => setRenameFolderDraft(e.target.value)}
                              onKeyDown={e => {
                                e.stopPropagation();
                                if (e.key === 'Enter') void submitRenameFolder(folder.name);
                                if (e.key === 'Escape') setRenamingFolderKey(null);
                              }}
                            />
                            <button type="button" className="ep-button ep-button--primary" data-testid={`confirm-rename-folder-${folder.name}`} onClick={() => void submitRenameFolder(folder.name)}>
                              确定
                            </button>
                            <button type="button" className="ep-button" onClick={() => setRenamingFolderKey(null)}>
                              取消
                            </button>
                          </div>
                        )}
                      </div>
                    );
                  })}</div>
                </section>
              ) : !outerRootItems.length ? (
                <p className="dw-placeholder">{system ? '此系统还没有文件夹或稿件。' : '此项目还没有文件夹或稿件。'}</p>
              ) : null}
            </>
          )}
        </>}
      </div>
    </div>
  </>;
}
