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
/** 列表跟着 CDS 自己的深浅走，和画布里临时看的深浅无关；在列表里切换时也立刻跟上。 */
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

/** 先用和 CDS 同色的封面和截图，没有才用另一套。 */
function DesignCover({ projectId, version, theme, pending }: {
  projectId: string; version: DesignVersion; theme: DesignTheme; pending?: boolean;
}) {
  const screen = version.screens.find(scene => version.renders?.[scene.id]?.[theme])
    ?? version.screens.find(scene => version.renders?.[scene.id]);
  const selectedTheme = screen?.themes.includes(theme) ? theme : screen?.themes[0] ?? theme;
  const shot = screen && version.renders?.[screen.id];
  const render = [version.cover, version.coverDark].find(cover => cover?.theme === theme) ?? shot?.[theme]
    ?? version.cover ?? shot?.[selectedTheme];
  if (render) return <img src={designArtifact(projectId, render.id)} alt="" loading="lazy" />;
  return <span className="dw-mini-empty" aria-hidden>{pending ? '封面生成中' : <Layers size={16} />}</span>;
}

function BoardMiniThumbnail({ board }: { board: DesignBoardEntry }) {
  const wide = (board.frames[0]?.width ?? 264) >= 440;
  return (
    <svg
      className="db-board-svg-thumb"
      viewBox="0 0 240 120"
      preserveAspectRatio="xMidYMid slice"
      aria-hidden="true"
    >
      <rect width="240" height="120" fill="var(--db-canvas-bg)" />
      {wide ? (
        <>
          <rect x="18" y="34" width="96" height="68" rx="8" fill="var(--db-card-bg)" stroke="var(--db-brd-ink)" strokeWidth="1.5" />
          <rect x="26" y="43" width="44" height="7" rx="3" fill="var(--db-brd-bg)" />
          <rect x="26" y="56" width="80" height="18" rx="4" fill="var(--db-accent-warm-bg)" />
          <rect x="26" y="80" width="38" height="14" rx="3" fill="var(--db-card-alt)" />
          <rect x="68" y="80" width="38" height="14" rx="3" fill="var(--db-card-alt)" />

          <rect x="126" y="40" width="96" height="68" rx="8" fill="var(--db-card-bg)" stroke="var(--db-line-strong)" strokeWidth="1.2" />
          <rect x="134" y="49" width="40" height="7" rx="3" fill="var(--db-dsn-bg)" />
          <rect x="134" y="62" width="24" height="36" rx="4" fill="var(--db-card-alt)" />
          <rect x="162" y="62" width="24" height="36" rx="4" fill="var(--db-card-alt)" />
          <rect x="190" y="62" width="24" height="36" rx="4" fill="var(--db-card-alt)" />
        </>
      ) : (
        <>
          {[0, 1, 2, 3].map(idx => {
            const x = 14 + idx * 54;
            const y = idx % 2 === 1 ? 30 : 36;
            return (
              <g key={idx}>
                <rect
                  x={x}
                  y={y}
                  width="46"
                  height="74"
                  rx="7"
                  fill={idx === 3 ? 'var(--db-paper-warm)' : 'var(--db-card-bg)'}
                  stroke={idx === 1 ? 'var(--db-brd-ink)' : 'var(--db-line-strong)'}
                  strokeWidth={idx === 1 ? '1.6' : '1.1'}
                />
                <rect x={x + 6} y={y + 8} width="24" height="6" rx="2.5" fill="var(--db-brd-bg)" />
                <rect x={x + 6} y={y + 19} width="34" height="20" rx="4" fill="var(--db-accent-warm-bg)" />
                <rect x={x + 6} y={y + 44} width="15" height="18" rx="3" fill="var(--db-card-alt)" />
                <rect x={x + 25} y={y + 44} width="15" height="18" rx="3" fill="var(--db-card-alt)" />
              </g>
            );
          })}
        </>
      )}
    </svg>
  );
}

type CardProps = {
  entry: DesignEntry; workspace: DesignWorkspace; viewer: DesignViewerState; theme: DesignTheme; href: string;
  showKindBadge?: boolean;
  onLarge: (entry: DesignEntry, version: DesignVersion) => void;
  task?: CardTask;
};
type CardTask = { label: string; href: string } | { label: string; open: () => void };

function DesignCard({ entry, workspace, viewer, theme, href, showKindBadge, onLarge, task }: CardProps) {
  const version = latestDesign(entry);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const action = task ?? (failed === undefined ? undefined : { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  const target = action && 'href' in action ? action.href : href;
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const framework = workspace.frameworks.find(row => row.id === version.framework);
  const refBoardId = sourceBoardIdOfVersion(version.note, version.tags);
  return <article className="dw-design-card" data-state={status} data-kind="design" data-has-board-ref={refBoardId ? 'true' : undefined} data-testid={`design-card-${entry.id}`}>
    <div className="dw-thumb">
      <DesignCover projectId={workspace.projectId} version={version} theme={theme} pending={workspace.coverPending} />
      {action && 'open' in action
        ? <button className="dw-card-cover" type="button" aria-label={'打开稿件 ' + version.title} aria-description={action.label} onClick={action.open} />
        : <Link className="dw-card-cover" to={target}
          aria-label={'打开稿件 ' + version.title} aria-description={action?.label} />}
      {showKindBadge && <span className="db-card-badge-pos">
        <span className="db-kind-pill db-kind-pill--design">
          <span className="db-kind-dot db-kind-dot--design" aria-hidden="true" />
          设计稿
        </span>
      </span>}
      {/* V25（用户：「新反馈」看不出是什么意思，也没有结束它的办法，是个无头状态）：去掉「新反馈」角标，只留新稿和新版本 */}
      {unread && <span className="dw-card-new">{unread}</span>}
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
        {refBoardId && (
          <Link
            className="db-ref-link"
            data-testid={`ref-board-chip-${entry.id}`}
            to={'/design?' + new URLSearchParams({ project: workspace.projectId, board: refBoardId })}
          >
            <Link2 size={12} />引自画板 {refBoardId}
          </Link>
        )}
        {!refBoardId && (
          <span className="dw-card-framework">{framework
            ? <FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} />
            : <span className="dw-fw-badge" data-missing>未绑定框架</span>}</span>
        )}
        {refBoardId && framework && (
          <span className="sr-only"><FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} /></span>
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
          <span className="db-board-meta-text">自由面板 · {board.deviceHint}</span>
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
            <small className="dw-card-framework">零门禁多 HTML 画布</small>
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
    /* V25：反馈不再把稿件放进「等你处理」——人怎么接收和结束反馈还没定，放进去却没有结束的办法；反馈在稿件的「对话」里看和回 */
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
  const recentLimit = visibleBoards.length > 0 ? 6 : 4;
  const mixedRecent: Array<{ kind: 'design'; at: string; entry: DesignEntry } | { kind: 'board'; at: string; board: DesignBoardEntry }> = [
    ...recentDesigns.map(entry => ({ kind: 'design' as const, at: latestDesign(entry).createdAt, entry })),
    ...visibleBoards.map(board => ({ kind: 'board' as const, at: board.updatedAt, board })),
  ].sort((a, b) => b.at.localeCompare(a.at)).slice(0, recentLimit);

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
    theme={theme} viewer={viewer} href={draftHref(entry)} showKindBadge={hasAnyBoards} onLarge={onLarge} task={tasks.get(entry.id)} />;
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
    /* V25（用户：框架卡片有明显问题）：原来标题行没有内边距、贴着卡片边，上白下灰像两块拼起来。
     * 上面是预览（配色、字号），下面是名称、状态、编号版本和稿件统计。初衷放到悬停提示和框架页。 */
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
        <label className="dw-search"><Search /><input aria-label="搜索稿件" placeholder="搜设计稿、画板、文件夹或 PR" value={query.search}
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
        {/* V25（用户：「框架 2 套」直接放在标题旁不行）：框架是右上角的一个按钮，点开是右侧抽屉 */}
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
    <div className="dw-gallery dw-library" data-board-screen="library">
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
              const entryThumbCount = folder.boards.length > 0 ? Math.min(2, folder.entries.length) : 4;
              const boardThumbCount = folder.boards.length > 0 ? Math.min(4 - entryThumbCount, folder.boards.length) : 0;
              return <button className="dw-folder dw-surface" type="button" key={key} onClick={() => openFolder(key, folder.scope)}>
                <span className="dw-folder-art" data-count={Math.min(4, totalCount)}>
                  {folder.entries.slice(0, entryThumbCount).map(row => <span key={row.id}><DesignCover projectId={projectId} version={latestDesign(row)}
                    theme={theme} pending={workspace.coverPending} /></span>)}
                  {folder.boards.slice(0, boardThumbCount).map(board => <span key={board.id}><BoardMiniThumbnail board={board} /></span>)}
                  {!totalCount && <span className="dw-mini-empty"><Folder size={20} /></span>}
                  {newVersions > 0 && <small className="dw-card-new">{newVersions} 份新</small>}
                </span>
                <span className="dw-folder-title"><Folder size={15} /><strong>{folder.name}</strong>
                  <small>{hasAnyBoards ? `${totalCount} 项` : `${folder.entries.length} 份`}</small></span>
                <span className="dw-folder-meta">
                  {hasAnyBoards && <small>{folder.entries.length} 份设计稿 · {folder.boards.length} 张画板</small>}
                  {waiting > 0 && <small>{waiting} 件等你处理</small>}
                  {waitingDraft > 0 && <small>{waitingDraft} 份待出稿</small>}
                  {!hasAnyBoards && folder.entries[0] && <small>{designDate(latestDesign(folder.entries[0]).createdAt)}更新</small>}
                </span>
              </button>;
            })}</div>
          </section>}
          {!home && <>
            {module?.note && <p className="dw-muted">{module.note}</p>}
            {statusGroups && showDesigns && <DesignRequirementList workspace={workspace} viewer={viewer}
              requirements={folderRequirements(module && system ? scopeKey({ systemId: system.id, moduleId: module.id }) : query.group)} />}
            {!selected.length && !visibleBoards.length && <p className="dw-placeholder">这个范围没有匹配的稿件。</p>}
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
          {home && !populatedFolders.length && !selected.length && !visibleBoards.length && <p className="dw-placeholder">{system ? '此系统还没有稿件。' : '此项目还没有稿件。'}可以发布第一版设计或新建自由画板。</p>}
        </>}
    </div>
  </>;
}
