import { Folder, Grid2X2, Layers, Link2, List, Maximize, MessageSquare, Search, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useEffect, useState, type ReactNode } from 'react';
import type { DesignComment, DesignEntry, DesignModuleRef, DesignTheme, DesignVersion, DesignViewerState, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { charterOf, DesignFrameworkHub, FrameworkBadge, FrameworkPreview, FrameworkStatus, frameworkTabs, frameworkUses } from './DesignFramework';
import { DesignRequirementList } from './DesignRequirements';
import { designWayLibraryPath } from './DesignQuestionView';
import { controlShort } from './DesignControl';
import { adoptedFrameworkVersion } from '../../../../src/shared/design-workspace';
import { designArtifact, designDate, designPublisherLabel, designStatus, failedBaseline, isNewDesignRequirement, latestDesign, legacyRequirementGroup, newDesignLabel, openReviews, scopeKey, statusNames, type DesignCommand } from './design-ui';
import { sourceBoardIdOfVersion, type DesignBoardEntry } from '../../../../src/shared/design-board';

export const libraryStatuses = [
  ['all', '全部状态'], ['attention', '等你处理'], ['review', statusNames.review], ['failed', statusNames.failed],
  ['draft', statusNames.draft], ['passed', statusNames.passed],
] as const;
const legacyStatuses: Record<string, string> = { active: '原筛选 · 实现中', signed: '原筛选 · 已验收', frozen: '原筛选 · 已定稿' };
export const libraryStatus = (value: string | null) =>
  value && (libraryStatuses.some(([id]) => id === value) || Object.hasOwn(legacyStatuses, value)) ? value : '';

export type LibraryKindFilter = 'all' | 'design' | 'board';

type LibraryQuery = {
  search: string; group: string; status: string; tag: string; framework: string; system: string; module: string;
};
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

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

function DesignMicroCoverSvg({ entry, version }: { entry?: DesignEntry; version: DesignVersion }) {
  const key = `${entry?.designKey ?? ''} ${version.framework ?? ''} ${entry?.scope?.moduleId ?? ''}`.toLowerCase();
  const isFieldMobile = key.includes('mobile') || key.includes('field');
  const isDefect = key.includes('defect');
  const isVisual = key.includes('visual');
  const isRecord = key.includes('record');

  const palette = isFieldMobile
    ? { bg: '#f3f5fa', card: '#ffffff', line: '#cbd5e1', c1: '#d97706', c2: '#1e3a8a', text: '#1e3a8a', sub: '#475569', badge: '工作台 -> 待验收 -> 提交', cap: '包材验收 · 单手提交主流程' }
    : isRecord
    ? { bg: '#101521', card: '#182032', line: '#29354d', c1: '#ef4444', c2: '#3b82f6', text: '#93c5fd', sub: '#64748b', badge: '交付 8 · 验收 1 · 记录 48', cap: '过程记录 · 复验对比台账' }
    : isDefect
    ? { bg: '#111725', card: '#192236', line: '#2b3954', c1: '#f59e0b', c2: '#60a5fa', text: '#93c5fd', sub: '#64748b', badge: '缺陷解析 · 修复确认单', cap: 'AI 辅助修复 · 门禁走查' }
    : isVisual
    ? { bg: '#151223', card: '#201b34', line: '#352d54', c1: '#ec4899', c2: '#8b5cf6', text: '#c4b5fd', sub: '#64748b', badge: '蒙版重绘 · 版本时间轴', cap: '多图对比 · 生成回执记录' }
    : { bg: '#0e1726', card: '#162338', line: '#253958', c1: '#10b981', c2: '#38bdf8', text: '#7dd3fc', sub: '#64748b', badge: 'main -> preview 拓扑树', cap: '容器健康 · 实时部署诊断' };

  return (
    <svg className="db-board-svg-thumb" viewBox="0 0 260 150" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
      <rect width="260" height="150" fill={palette.bg} />
      <rect x="12" y="44" width="154" height="74" rx="8" fill={palette.card} stroke={palette.line} strokeWidth="1" />
      <rect x="20" y="54" width="54" height="7" rx="3.5" fill={palette.c2} opacity="0.88" />
      <text x="158" y="60" textAnchor="end" fill={palette.text} fontSize="8.5" fontFamily="JetBrains Mono, monospace">{palette.badge}</text>
      <rect x="20" y="69" width="138" height="6" rx="3" fill={palette.sub} opacity="0.28" />
      <rect x="20" y="82" width="138" height="26" rx="5" fill={palette.c1} opacity="0.22" />
      <rect x="26" y="91" width="64" height="8" rx="3" fill={palette.c1} opacity="0.72" />

      <rect x="174" y="44" width="74" height="74" rx="8" fill={palette.card} stroke={palette.line} strokeWidth="1" />
      <rect x="182" y="54" width="38" height="7" rx="3.5" fill={palette.c1} opacity="0.8" />
      <rect x="182" y="69" width="58" height="39" rx="5" fill={palette.c2} opacity="0.14" />
      <circle cx="195" cy="88" r="6" fill={palette.c2} opacity="0.55" />
      <rect x="206" y="83" width="26" height="4" rx="2" fill={palette.text} opacity="0.6" />
      <rect x="206" y="91" width="18" height="4" rx="2" fill={palette.sub} opacity="0.45" />

      <text x="14" y="136" fill={palette.sub} fontSize="9.5" fontFamily="JetBrains Mono, monospace">{palette.cap}</text>
      <text x="246" y="136" textAnchor="end" fill={palette.sub} fontSize="9.5" fontFamily="JetBrains Mono, monospace">{entry?.id ?? `V${version.version}`}</text>
    </svg>
  );
}

function DesignCover({ projectId, entry, version, theme, pending, richFallback }: {
  projectId: string; entry?: DesignEntry; version: DesignVersion; theme: DesignTheme; pending?: boolean; richFallback?: boolean;
}) {
  const screen = version.screens.find(scene => version.renders?.[scene.id]?.[theme])
    ?? version.screens.find(scene => version.renders?.[scene.id]);
  const selectedTheme = screen?.themes.includes(theme) ? theme : screen?.themes[0] ?? theme;
  const shot = screen && version.renders?.[screen.id];
  const render = [version.cover, version.coverDark].find(cover => cover?.theme === theme) ?? shot?.[theme]
    ?? version.cover ?? shot?.[selectedTheme];
  if (render) return <img src={designArtifact(projectId, render.id)} alt="" loading="lazy" />;
  if (richFallback) return <DesignMicroCoverSvg entry={entry} version={version} />;
  return <span className="dw-mini-empty" aria-hidden>{pending ? '封面生成中' : <Layers size={16} />}</span>;
}

function BoardMiniThumbnail({ board }: { board: DesignBoardEntry }) {
  const count = board.frames.length;
  const firstW = board.frames[0]?.width ?? 375;
  const isTwoWide = count <= 2 && firstW >= 460;
  const isThreeDesktop = count === 3 && firstW >= 460;
  const patternId = `dots-${board.id.replace(/[^a-zA-Z0-9_-]/g, '')}`;

  return (
    <svg
      className="db-board-svg-thumb"
      viewBox="0 0 260 150"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <defs>
        <pattern id={patternId} width="14" height="14" patternUnits="userSpaceOnUse">
          <circle cx="3" cy="3" r="1.05" fill="var(--db-canvas-dot)" />
        </pattern>
      </defs>
      <rect width="260" height="150" fill="var(--db-canvas-bg)" />
      <rect width="260" height="150" fill={`url(#${patternId})`} />

      {isTwoWide ? (
        <>
          <g transform="translate(16, 44)">
            <rect width="108" height="82" rx="8" fill="#121722" stroke="#a78bfa" strokeWidth="1.6" />
            <text x="8" y="14" fill="#c4b5fd" fontSize="8.5" fontFamily="JetBrains Mono, monospace">A 分栏追踪</text>
            <circle cx="96" cy="11" r="3" fill="#34d399" />
            <rect x="8" y="22" width="48" height="50" rx="5" fill="#0ea5e9" fillOpacity="0.16" stroke="#38bdf8" strokeOpacity="0.35" />
            <rect x="13" y="29" width="34" height="5" rx="2" fill="#38bdf8" fillOpacity="0.7" />
            <rect x="13" y="39" width="26" height="5" rx="2" fill="#34d399" fillOpacity="0.6" />
            <rect x="61" y="22" width="39" height="50" rx="5" fill="#1e293b" />
            <rect x="66" y="29" width="28" height="5" rx="2" fill="#a78bfa" fillOpacity="0.7" />
            <rect x="66" y="39" width="28" height="24" rx="3" fill="#ffffff" fillOpacity="0.07" />
          </g>
          <g transform="translate(136, 50)">
            <rect width="108" height="82" rx="8" fill="#141824" stroke="#475569" strokeWidth="1.1" />
            <text x="8" y="14" fill="#94a3b8" fontSize="8.5" fontFamily="JetBrains Mono, monospace">B 路由热力</text>
            <rect x="8" y="23" width="28" height="49" rx="5" fill="#10b981" fillOpacity="0.22" stroke="#34d399" strokeOpacity="0.35" />
            <rect x="40" y="23" width="28" height="49" rx="5" fill="#38bdf8" fillOpacity="0.22" stroke="#38bdf8" strokeOpacity="0.35" />
            <rect x="72" y="23" width="28" height="49" rx="5" fill="#f59e0b" fillOpacity="0.22" stroke="#fbbf24" strokeOpacity="0.35" />
          </g>
        </>
      ) : isThreeDesktop ? (
        <>
          <g transform="translate(12, 44)">
            <rect width="74" height="76" rx="7" fill="#131926" stroke="#a78bfa" strokeWidth="1.5" />
            <text x="7" y="14" fill="#c4b5fd" fontSize="8" fontFamily="JetBrains Mono, monospace">树状拓扑</text>
            <rect x="7" y="22" width="44" height="10" rx="3" fill="#34d399" fillOpacity="0.38" />
            <rect x="15" y="37" width="48" height="10" rx="3" fill="#38bdf8" fillOpacity="0.34" />
            <rect x="15" y="52" width="46" height="10" rx="3" fill="#ffffff" fillOpacity="0.12" />
          </g>
          <g transform="translate(93, 52)">
            <rect width="74" height="76" rx="7" fill="#131926" stroke="#475569" strokeWidth="1.1" />
            <text x="7" y="14" fill="#94a3b8" fontSize="8" fontFamily="JetBrains Mono, monospace">紧凑表格</text>
            <rect x="7" y="24" width="60" height="7" rx="2.5" fill="#ffffff" fillOpacity="0.18" />
            <rect x="7" y="36" width="60" height="7" rx="2.5" fill="#ffffff" fillOpacity="0.12" />
            <rect x="7" y="48" width="60" height="7" rx="2.5" fill="#ffffff" fillOpacity="0.1" />
          </g>
          <g transform="translate(174, 46)">
            <rect width="74" height="76" rx="7" fill="#131926" stroke="#475569" strokeWidth="1.1" />
            <text x="7" y="14" fill="#94a3b8" fontSize="8" fontFamily="JetBrains Mono, monospace">环境泳道</text>
            <rect x="7" y="23" width="18" height="43" rx="3" fill="#fbbf24" fillOpacity="0.25" />
            <rect x="28" y="23" width="18" height="43" rx="3" fill="#38bdf8" fillOpacity="0.25" />
            <rect x="49" y="23" width="18" height="43" rx="3" fill="#34d399" fillOpacity="0.25" />
          </g>
        </>
      ) : (
        <>
          <g transform="translate(14, 44)">
            <rect width="53" height="92" rx="8" fill="#141720" stroke="#475569" strokeWidth="1.1" />
            <text x="6" y="13" fill="#94a3b8" fontSize="8" fontFamily="JetBrains Mono, monospace">1a</text>
            <rect x="6" y="19" width="41" height="17" rx="4" fill="#f97316" fillOpacity="0.25" stroke="#fb923c" strokeOpacity="0.35" />
            <rect x="6" y="41" width="19" height="19" rx="3.5" fill="#facc15" fillOpacity="0.24" />
            <rect x="28" y="41" width="19" height="19" rx="3.5" fill="#38bdf8" fillOpacity="0.24" />
            <rect x="6" y="64" width="19" height="19" rx="3.5" fill="#a855f7" fillOpacity="0.24" />
            <rect x="28" y="64" width="19" height="19" rx="3.5" fill="#fb7185" fillOpacity="0.24" />
          </g>
          <g transform="translate(74, 38)">
            <rect width="53" height="92" rx="8" fill="#161316" stroke="#a78bfa" strokeWidth="1.7" />
            <text x="6" y="13" fill="#ddd6fe" fontSize="8" fontFamily="JetBrains Mono, monospace">1b</text>
            <rect x="6" y="19" width="41" height="34" rx="5" fill="#ea580c" fillOpacity="0.32" stroke="#fb923c" strokeOpacity="0.45" />
            <rect x="10" y="43" width="33" height="5" rx="2.5" fill="#fb923c" />
            <rect x="6" y="58" width="41" height="11" rx="3" fill="#ffffff" fillOpacity="0.12" />
            <rect x="6" y="73" width="41" height="11" rx="3" fill="#ffffff" fillOpacity="0.1" />
          </g>
          <g transform="translate(134, 44)">
            <rect width="53" height="92" rx="8" fill="#131823" stroke="#475569" strokeWidth="1.1" />
            <text x="6" y="13" fill="#94a3b8" fontSize="8" fontFamily="JetBrains Mono, monospace">1c</text>
            <rect x="6" y="19" width="41" height="22" rx="4.5" fill="#8b5cf6" fillOpacity="0.28" stroke="#a78bfa" strokeOpacity="0.38" />
            <rect x="6" y="46" width="19" height="18" rx="3.5" fill="#34d399" fillOpacity="0.24" />
            <rect x="28" y="46" width="19" height="18" rx="3.5" fill="#22d3ee" fillOpacity="0.24" />
            <rect x="6" y="68" width="19" height="18" rx="3.5" fill="#fbbf24" fillOpacity="0.24" />
            <rect x="28" y="68" width="19" height="18" rx="3.5" fill="#818cf8" fillOpacity="0.24" />
          </g>
          <g transform="translate(194, 39)">
            <rect width="53" height="92" rx="8" fill="#f6f3ec" stroke="#94a3b8" strokeWidth="1.1" />
            <text x="6" y="13" fill="#57534e" fontSize="8" fontFamily="JetBrains Mono, monospace">1d</text>
            <rect x="6" y="19" width="32" height="6" rx="2.5" fill="#292524" />
            <rect x="6" y="30" width="41" height="34" rx="5" fill="#ffffff" stroke="#d6d3d1" strokeWidth="1" />
            <rect x="6" y="69" width="19" height="8" rx="2.5" fill="#d6d3d1" />
            <rect x="28" y="69" width="19" height="8" rx="2.5" fill="#fdba74" />
          </g>
        </>
      )}
    </svg>
  );
}

type CardProps = {
  entry: DesignEntry; workspace: DesignWorkspace; viewer: DesignViewerState; theme: DesignTheme; href: string;
  onLarge: (entry: DesignEntry, version: DesignVersion) => void;
  task?: CardTask;
  showKindBadge?: boolean;
};
type CardTask = { label: string; href: string } | { label: string; open: () => void };

function DesignCard({ entry, workspace, viewer, theme, href, onLarge, task, showKindBadge }: CardProps) {
  const version = latestDesign(entry);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const action = task ?? (failed === undefined ? undefined : { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  const target = action && 'href' in action ? action.href : href;
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const framework = workspace.frameworks.find(row => row.id === version.framework);
  const refBoardId = sourceBoardIdOfVersion(version.note, version.tags);
  return <article className="dw-design-card" data-state={status} data-kind={showKindBadge ? 'design' : undefined} data-testid={`design-card-${entry.id}`}>
    <div className="dw-thumb">
      <DesignCover projectId={workspace.projectId} entry={entry} version={version} theme={theme} pending={workspace.coverPending} richFallback={showKindBadge} />
      {action && 'open' in action
        ? <button className="dw-card-cover" type="button" aria-label={'打开稿件 ' + version.title} aria-description={action.label} onClick={action.open} />
        : <Link className="dw-card-cover" to={target}
          aria-label={'打开稿件 ' + version.title} aria-description={action?.label} />}
      {showKindBadge && (
        <span className="db-card-badge-pos">
          <span className="db-kind-pill db-kind-pill--design">
            <span className="db-kind-dot db-kind-dot--design" aria-hidden="true" />
            设计稿
          </span>
        </span>
      )}
      {showKindBadge && action && (
        <span className="db-card-task-pos">{action.label}</span>
      )}
      {unread && !showKindBadge && <span className="dw-card-new">{unread}</span>}
      <button className="ep-button dw-card-screen" type="button" aria-label={'大屏查看 ' + version.title}
        onClick={() => onLarge(entry, version)}><Maximize />大屏</button>
    </div>
    <footer>
      <div className="dw-card-heading">
        <Link className="dw-card-title" to={target} title={version.title}>{version.title}</Link>
      </div>
      <div className="dw-card-meta">
        <span className="dw-status" data-state={status}>{status === 'failed' && failed !== undefined ? `V${failed} 未通过` : statusNames[status]}</span>
        {held ? <span className="dw-card-ctl" data-state={held.state} data-mine={held.mine || undefined} title={held.title}>{held.text}</span>
          : <time dateTime={version.createdAt}>{designDate(version.createdAt)}</time>}
      </div>
      <div className="dw-card-provenance">
        <span className="dw-card-person" title={designPublisherLabel(version.publisher.label)}>{designPublisherLabel(version.publisher.label).slice(0, 1)}</span>
        <code>V{version.version}</code>
        {entry.comments.length > 0 && <small className="dw-card-comments"><MessageSquare />{entry.comments.length}</small>}
        {refBoardId ? (
          <Link
            className="db-ref-link dw-card-framework"
            data-testid={`ref-board-chip-${entry.id}`}
            to={'/design?' + new URLSearchParams({ project: workspace.projectId, board: refBoardId })}
          >
            <Link2 size={12} />引自画板 {refBoardId}
          </Link>
        ) : (
          <span className="dw-card-framework">{framework
            ? <FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} />
            : <span className="dw-fw-badge" data-missing>未绑定框架</span>}</span>
        )}
      </div>
    </footer>
  </article>;
}

function DesignBoardCard({ board, projectId }: { board: DesignBoardEntry; projectId: string }) {
  const boardHref = '/design?' + new URLSearchParams({ project: projectId, board: board.id });
  return (
    <article className="dw-design-card" data-kind="board" data-testid={`board-card-${board.id}`}>
      <div className="dw-thumb">
        <BoardMiniThumbnail board={board} />
        <Link className="dw-card-cover" to={boardHref} aria-label={'打开画板 ' + board.title} />
        <span className="db-card-badge-pos">
          <span className="db-kind-pill db-kind-pill--board">
            <span className="db-kind-dot db-kind-dot--board" aria-hidden="true" />
            画板 · {board.frames.length} 张画面
          </span>
        </span>
      </div>
      <footer>
        <div className="dw-card-heading">
          <Link className="dw-card-title" to={boardHref} title={board.title}>{board.title}</Link>
        </div>
        <div className="dw-card-meta">
          <span className="db-board-meta-text">{board.deviceHint}</span>
          <time className="db-board-meta-time" dateTime={board.updatedAt}>{designDate(board.updatedAt)}</time>
        </div>
        <div className="dw-card-provenance">
          <span className="dw-card-person" title={board.author.label}>{board.author.label.slice(0, 1)}</span>
          <code>{board.id}</code>
          {board.referencedByDesignId ? (
            <Link
              className="db-ref-link dw-card-framework"
              data-testid={`referenced-by-chip-${board.id}`}
              to={'/design?' + new URLSearchParams({ project: projectId, design: board.referencedByDesignId })}
            >
              <Link2 size={12} />被 {board.referencedByDesignId} 引用
            </Link>
          ) : (
            <small className="dw-card-framework">进入 2D 画板 -&gt;</small>
          )}
        </div>
      </footer>
    </article>
  );
}

export function DesignLibrary({ workspace, boards = [], kindFilter = 'all', query, onChange, mode, viewer, frameworkList, onFramework, onReview, onLarge, headerActions, command }: {
  workspace: DesignWorkspace;
  boards?: DesignBoardEntry[];
  kindFilter?: LibraryKindFilter;
  query: LibraryQuery; onChange: (fields: Record<string, string>) => void;
  mode: 'cards' | 'list'; viewer: DesignViewerState; frameworkList: boolean;
  onFramework: (id: string, tab?: (typeof frameworkTabs)[number]) => void;
  onReview: (entry: DesignEntry, comment: DesignComment, version: DesignVersion) => void; onLarge: CardProps['onLarge'];
  headerActions?: ReactNode;
  command?: DesignCommand;
}) {
  const theme = usePageTheme();
  const { frameworks, permissions, projectId } = workspace;
  const systems = workspace.systems ?? [];
  const requirements = workspace.requirements ?? [];
  const exampleVersions = new Set(frameworks.flatMap(row => row.versions.flatMap(revision => {
    const example = charterOf(revision)?.example;
    return example ? [example.designId + '/' + example.version] : [];
  })));
  const designBriefs = new Set(requirements.map(row => row.designKey));
  const drafts = workspace.designs.filter(row => !exampleVersions.has(row.id + '/' + latestDesign(row).version)
    || row.reviewRequested || row.pullRequest || row.frozen !== undefined || designBriefs.has(row.designKey ?? '')).sort((a, b) =>
    latestDesign(b).createdAt.localeCompare(latestDesign(a).createdAt) || a.id.localeCompare(b.id));
  const system = systems.find(row => row.id === query.system);
  const module = system?.modules.find(row => row.id === query.module);
  const systemModules = systems.flatMap(owner => owner.modules.map(row => ({ owner, module: row })));
  const tags = [...new Set(drafts.flatMap(row => latestDesign(row).tags))].sort();
  const scopeMatches = (ref?: DesignModuleRef) => (!query.system || ref?.systemId === query.system)
    && (!query.module || ref?.moduleId === query.module);
  const inScope = (entry: DesignEntry) => scopeMatches(entry.scope) || entry.scope?.related?.some(scopeMatches);
  const boardInScope = (board: DesignBoardEntry) => scopeMatches(board.scope) || board.scope?.related?.some(scopeMatches);
  const tasks = new Map<string, CardTask>();
  for (const entry of drafts) {
    const head = latestDesign(entry);
    const href = draftHref(entry);
    const canManage = permissions.steward || head.publisher.id === permissions.actorId;
    const review = permissions.review ? openReviews(entry).find(row => permissions.steward || row.comment.author.id === permissions.actorId) : undefined;
    const canReview = entry.reviewRequested && permissions.review && (!entry.reviewers?.length || entry.reviewers.some(row => row.id === permissions.actorId));
    const failed = canManage ? failedBaseline(entry) : undefined;
    if (entry.control?.mine && entry.control.state === 'waiting') tasks.set(entry.id, { label: '收到，开始做', href });
    else if (review) tasks.set(entry.id, { label: '核对评审回复', open: () => onReview(entry, review.comment, review.version) });
    else if (canReview) tasks.set(entry.id, { label: '评审 V' + head.version, href });
    else if (failed !== undefined) tasks.set(entry.id, { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  }
  const attention = (entry: DesignEntry) => tasks.has(entry.id);
  const groupOf = (entry: DesignEntry) => latestDesign(entry).group ?? '未分组';
  const folderOf = (entry: DesignEntry) => entry.scope ? scopeKey(entry.scope) : groupOf(entry);
  const boardFolderOf = (board: DesignBoardEntry) => board.scope ? scopeKey(board.scope) : (board.group ?? '未分组');
  const folders = new Map<string, { name: string; entries: DesignEntry[]; boards: DesignBoardEntry[]; scope?: DesignModuleRef }>();
  for (const { owner, module: child } of systemModules) {
    const ref = { systemId: owner.id, moduleId: child.id };
    if (scopeMatches(ref)) folders.set(scopeKey(ref), { name: child.name, entries: [], boards: [], scope: ref });
  }
  for (const row of drafts.filter(inScope)) {
    const key = folderOf(row);
    const folder = folders.get(key);
    if (folder) folder.entries.push(row);
    else if (!row.scope) folders.set(key, { name: key, entries: [row], boards: [] });
  }
  for (const board of boards.filter(boardInScope)) {
    const key = boardFolderOf(board);
    const folder = folders.get(key);
    if (folder) folder.boards.push(board);
    else folders.set(key, { name: board.group ?? key, entries: [], boards: [board], scope: board.scope });
  }
  const requirementFolder = (brief: typeof requirements[number]) => brief.scope ? scopeKey(brief.scope) : legacyRequirementGroup(brief, drafts);
  for (const brief of requirements) {
    if (brief.scope || !scopeMatches(brief.scope)) continue;
    const key = requirementFolder(brief);
    if (!folders.has(key)) folders.set(key, { name: key, entries: [], boards: [] });
  }
  const scoped = drafts.filter(inScope);
  const selectedDesigns = scoped.filter(row => {
    const head = latestDesign(row);
    const state = designStatus(row);
    const matchesStatus = query.status === 'attention' ? attention(row)
      : query.status === 'active' ? Boolean(row.pullRequest && state !== 'review' && state !== 'passed')
      : query.status === 'frozen' ? row.frozen !== undefined
      : query.status === 'signed' ? state === 'passed'
      : !query.status || query.status === 'all' || state === query.status;
    return matchesStatus && (!query.group || groupOf(row) === query.group || folderOf(row) === query.group)
      && (!query.tag || head.tags.includes(query.tag)) && (!query.framework || head.framework === query.framework)
      && normalize([head.title, row.id, groupOf(row), folders.get(folderOf(row))?.name, ...head.tags,
        row.pullRequest ? 'PR #' + row.pullRequest : ''].join(' ')).includes(normalize(query.search.trim()));
  });
  const selectedBoards = boards.filter(boardInScope).filter(board => {
    if (query.status && query.status !== 'all') return false;
    if (query.tag || query.framework) return false;
    const matchesGroup = !query.group || (board.group ?? '未分组') === query.group || boardFolderOf(board) === query.group;
    return matchesGroup && normalize([board.title, board.id, board.group, board.deviceHint, ...board.frames.map(f => f.title)].join(' '))
      .includes(normalize(query.search.trim()));
  });

  const hasAnyBoards = boards.length > 0 || kindFilter !== 'all';
  const showDesigns = kindFilter !== 'board';
  const showBoards = kindFilter !== 'design';
  const selected = showDesigns ? selectedDesigns : [];
  const visibleBoards = showBoards ? selectedBoards : [];

  const pending = showDesigns ? selected.filter(attention) : [];
  const recentDesigns = showDesigns ? selected.filter(row => !attention(row)) : [];
  const mixedRecent: Array<{ kind: 'design'; at: string; entry: DesignEntry } | { kind: 'board'; at: string; board: DesignBoardEntry }> = [
    ...recentDesigns.map(entry => ({ kind: 'design' as const, at: latestDesign(entry).createdAt, entry })),
    ...visibleBoards.map(board => ({ kind: 'board' as const, at: board.updatedAt, board })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, hasAnyBoards ? 6 : 4);

  const awaitingDraft = (row: typeof requirements[number]) => !drafts.some(entry => entry.designKey === row.designKey);
  const pendingBriefs = showDesigns && permissions.write ? requirements.filter(row => scopeMatches(row.scope) && awaitingDraft(row)
    && (!row.assignee || row.assignee.id === permissions.actorId)) : [];
  const pendingTotal = pending.length + pendingBriefs.length;
  const home = !query.search.trim() && (!query.status || query.status === 'all') && !query.group && !query.tag && !query.framework && !query.module;
  const statusGroups = query.module || query.group;
  const sections = new Map<string, DesignEntry[]>();
  for (const row of selected) {
    const key = statusGroups ? designStatus(row) : folderOf(row);
    if (!sections.has(key)) sections.set(key, []);
    sections.get(key)!.push(row);
  }
  function draftHref(entry: DesignEntry) {
    const params = new URLSearchParams({ project: projectId, design: entry.id });
    if (query.system && query.module) { params.set('system', query.system); params.set('module', query.module); }
    else if (query.group) params.set('group', query.group);
    return '/design?' + params;
  }
  const openFolder = (key: string, scope?: DesignModuleRef) => onChange({ group: scope ? '' : key,
    system: scope?.systemId ?? query.system, module: scope?.moduleId ?? '', view: '' });
  const folderTitle = (key: string) => folders.get(key)?.name ?? key;
  const folderRequirements = (key: string) => requirements.filter(row => requirementFolder(row) === key);
  const populatedFolders = [...folders].filter(([key, row]) => row.entries.length || row.boards.length || folderRequirements(key).length);
  const layout = mode === 'cards' ? 'dw-card-grid' : 'dw-list';
  const renderCard = (entry: DesignEntry) => <DesignCard key={entry.id} entry={entry} workspace={workspace}
    theme={theme} viewer={viewer} href={draftHref(entry)} onLarge={onLarge} task={tasks.get(entry.id)} showKindBadge={hasAnyBoards} />;
  const cardGrid = (rows: DesignEntry[]) => <div className={layout}>{rows.map(renderCard)}</div>;
  const filters = [
    ['status', query.status && query.status !== 'all' ? libraryStatuses.find(([id]) => id === query.status)?.[1] ?? legacyStatuses[query.status] : ''],
    ['tag', query.tag && '#' + query.tag],
    ['framework', query.framework && (frameworks.find(row => row.id === query.framework)?.versions.at(-1)?.title ?? query.framework)],
  ].filter(([, label]) => label);
  const visibleFrameworkIds = new Set(system ? [system.framework, ...system.modules.filter(row => !module || row.id === module.id).map(row => row.framework),
    ...scoped.map(row => latestDesign(row).framework)] : frameworks.map(row => row.id));
  const visibleFrameworks = frameworks.filter(row => visibleFrameworkIds.has(row.id));
  const [frameworksOpen, setFrameworksOpen] = useState(false);
  const frameworkTiles = (surface: 'drawer' | 'page' | 'tile') => visibleFrameworks.map(row => {
    const latest = row.versions.at(-1)!;
    const charter = charterOf(latest);
    const used = frameworkUses(row.id, drafts);
    const adopted = adoptedFrameworkVersion(row);
    const outdated = adopted === undefined ? 0 : used.filter(({ binding }) => binding.frameworkVersion !== undefined && binding.frameworkVersion < adopted).length;
    if (surface !== 'tile') return <button type="button" key={row.id} className="dw-surface dw-framework-card dw-fwc" data-framework={row.id}
      title={charter?.intent} onClick={() => onFramework(row.id)}>
      <span className="dw-fwc-preview"><FrameworkPreview material={latest.material} /></span>
      <span className="dw-fwc-info">
        <strong>{latest.title}</strong>
        <span className="dw-fwc-meta"><FrameworkStatus revision={latest} /><code>{row.id} v{latest.version}</code>
          <em>{used.length} 份稿件{outdated ? ` · ${outdated} 份可升级` : ''}</em></span>
      </span>
    </button>;
    return <button type="button" key={row.id} className="dw-surface dw-fw-tile" onClick={() => onFramework(row.id)}>
      <span className="dw-row"><FrameworkBadge id={row.id} version={latest.version} compact /><FrameworkStatus revision={latest} /></span>
      <strong>{latest.title}</strong>
      <small>{charter?.intent ?? '还没有写设计初衷'}</small><small>{used.length} 份稿件在用</small>
    </button>;
  });

  const totalDesignCount = selectedDesigns.length;
  const totalBoardCount = selectedBoards.length;

  return <>
    <div className="dw-library-bar dw-row">
      <div className="dw-row dw-library-scope">
        <h1>{frameworkList ? '框架' : module?.name ?? (query.group ? folderTitle(query.group) : '设计')}</h1>
        {!frameworkList && (module || query.group) && <button type="button" className="ep-text-button"
          onClick={() => onChange({ group: '', module: '', view: '' })}>全部文件夹</button>}
        {systems.length > 0 && <select value={query.system} aria-label="所属系统" onChange={event => onChange({ system: event.target.value, module: '', group: '' })}>
          <option value="">全部系统</option>{systems.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {system && <select value={query.module} aria-label="所属模块" onChange={event => onChange({ module: event.target.value, group: '' })}>
          <option value="">全部模块</option>{system.modules.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}
        </select>}
        {!frameworkList && hasAnyBoards && (
          <div className="dw-segments" aria-label="内容类型">
            <button
              type="button"
              data-testid="filter-kind-all"
              aria-pressed={kindFilter === 'all'}
              onClick={() => onChange({ kind: '' })}
            >
              全部 {totalDesignCount + totalBoardCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-design"
              aria-pressed={kindFilter === 'design'}
              onClick={() => onChange({ kind: 'design' })}
            >
              <span className="db-kind-dot db-kind-dot--design" aria-hidden="true" />
              设计稿 {totalDesignCount}
            </button>
            <button
              type="button"
              data-testid="filter-kind-board"
              aria-pressed={kindFilter === 'board'}
              onClick={() => onChange({ kind: 'board' })}
            >
              <span className="db-kind-dot db-kind-dot--board" aria-hidden="true" />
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
        <label className="dw-search"><Search /><input aria-label={hasAnyBoards ? '搜索稿件与画板' : '搜索稿件'} placeholder={hasAnyBoards ? '搜设计稿、画板、文件夹或 PR' : '搜名称、文件夹、编号或 PR'} value={query.search}
          onChange={event => onChange({ q: event.target.value })} /></label>
        <select value={query.status || 'all'} aria-label="状态" onChange={event => onChange({ status: event.target.value === 'all' ? '' : event.target.value, filter: '' })}>
          {libraryStatuses.map(([value, label]) => <option key={value} value={value}>{label}{value === 'attention' ? ' ' + (scoped.filter(attention).length + pendingBriefs.length) : ''}</option>)}
          {Object.hasOwn(legacyStatuses, query.status) && <option value={query.status}>{legacyStatuses[query.status]}</option>}
        </select>
        {tags.length > 0 && <select value={query.tag} aria-label="标签" onChange={event => onChange({ tag: event.target.value })}>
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
    <div className="dw-gallery dw-library" data-board-screen="library" data-mixed-library={hasAnyBoards || undefined}>
      {frameworkList ? (visibleFrameworks.length ? <DesignFrameworkHub workspace={workspace} frameworks={visibleFrameworks} designs={drafts} command={command} onSelectFramework={onFramework} />
        : <p className="dw-placeholder">此范围还没有已登记的设计框架。</p>)
        : <>
          {showDesigns && ((home && (scoped.length > 0 || pendingTotal > 0))
            || (query.status === 'attention' && !query.tag && !query.framework && !query.group && !query.module && pendingTotal > 0))
            && <section aria-label="等你处理" data-testid="section-attention">
            <h2>等你处理 <small>{pendingTotal}</small></h2>
            {pendingTotal ? <div className={layout}>
              {pending.map(renderCard)}
              {pendingBriefs.map(brief => <Link className="dw-design-card dw-brief-card" key={brief.designKey}
                to={'/design?' + new URLSearchParams({ project: projectId, brief: brief.designKey })}>
                <span className="dw-thumb">
                  {isNewDesignRequirement(brief, viewer) && <small className="dw-card-new">新需求</small>}
                  <Folder size={24} aria-hidden />
                </span>
                <footer>
                  <div className="dw-card-heading"><strong className="dw-card-title">{brief.title}</strong></div>
                  <div className="dw-card-meta"><span className="dw-status">待出稿</span><time dateTime={brief.sharedAt}>{designDate(brief.sharedAt)}</time></div>
                  <div className="dw-card-provenance"><small>{brief.assignee?.label ?? '等设计方认领'}</small></div>
                </footer>
              </Link>)}
            </div> : <p className="dw-muted">没有等你处理的事项。</p>}
          </section>}
          {home && mixedRecent.length > 0 && <section aria-label="最近更新" data-testid="section-recent">
            <h2>最近更新</h2>
            <div className={layout} data-testid="recent-mixed-grid">
              {mixedRecent.map(item => item.kind === 'design'
                ? renderCard(item.entry)
                : <DesignBoardCard key={item.board.id} board={item.board} projectId={projectId} />)}
            </div>
          </section>}
          {home && populatedFolders.length > 0 && <section aria-label="文件夹" data-testid="section-folders">
            <h2>文件夹 <small>{populatedFolders.length}</small></h2>
            <div className="dw-card-grid">{populatedFolders.map(([key, folder]) => {
              const waiting = folder.entries.filter(attention).length;
              const waitingDraft = folderRequirements(key).filter(awaitingDraft).length;
              const newVersions = folder.entries.filter(row => newDesignLabel(row, viewer)).length;
              const totalCount = folder.entries.length + folder.boards.length;
              return <button className="dw-folder dw-surface" type="button" key={key} onClick={() => openFolder(key, folder.scope)}>
                <span className="dw-folder-art" data-count={Math.min(4, Math.max(1, totalCount))}>
                  {folder.entries.slice(0, 2).map(row => <span key={row.id}><DesignCover projectId={projectId} entry={row} version={latestDesign(row)}
                    theme={theme} pending={workspace.coverPending} richFallback={hasAnyBoards} /></span>)}
                  {folder.boards.slice(0, 2).map(board => <span key={board.id}><BoardMiniThumbnail board={board} /></span>)}
                  {!totalCount && <span className="dw-mini-empty"><Folder size={20} /></span>}
                  {newVersions > 0 && <small className="dw-card-new">{newVersions} 份新</small>}
                </span>
                <span className="dw-folder-title"><Folder size={15} /><strong>{folder.name}</strong><small>{totalCount} 项</small></span>
                <span className="dw-folder-meta">
                  <small>{hasAnyBoards ? `${folder.entries.length} 份设计稿 · ${folder.boards.length} 张画板` : `${folder.entries.length} 份稿件`}</small>
                  {waiting > 0 && <small>{waiting} 件等你处理</small>}
                  {waitingDraft > 0 && <small>{waitingDraft} 份待出稿</small>}
                </span>
              </button>;
            })}</div>
          </section>}
          {!home && <>
            {module?.note && <p className="dw-muted">{module.note}</p>}
            {statusGroups && showDesigns && <DesignRequirementList workspace={workspace} viewer={viewer}
              requirements={folderRequirements(module && system ? scopeKey({ systemId: system.id, moduleId: module.id }) : query.group)} />}
            {!selected.length && !visibleBoards.length && <p className="dw-placeholder">{hasAnyBoards ? '这个范围没有匹配的设计稿或画板。' : '这个范围没有匹配的稿件。'}</p>}
            {visibleBoards.length > 0 && <section aria-label="自由画板">
              <h2>自由画板 <small>{visibleBoards.length}</small></h2>
              <div className={layout}>
                {visibleBoards.map(board => <DesignBoardCard key={board.id} board={board} projectId={projectId} />)}
              </div>
            </section>}
            {[...sections].map(([key, rows]) => <section key={key}>
              <h2>{statusGroups ? statusNames[key as keyof typeof statusNames] : <button type="button" className="ep-text-button"
                onClick={() => openFolder(key, folders.get(key)?.scope)}>{folderTitle(key)}</button>} <small>{rows.length}</small></h2>
              {cardGrid(rows)}
            </section>)}
          </>}
          {module && visibleFrameworks.length > 0 && <section className="dw-fw-strip" aria-label="适用框架">
            <h2>适用框架 <small>{visibleFrameworks.length}</small></h2><div>{frameworkTiles('tile')}</div>
          </section>}
          {home && !populatedFolders.length && !selected.length && !visibleBoards.length && <p className="dw-placeholder">{system ? '此系统还没有稿件。' : '此项目还没有稿件。'}可以发布第一版设计，或从需求开始。</p>}
        </>}
    </div>
  </>;
}
