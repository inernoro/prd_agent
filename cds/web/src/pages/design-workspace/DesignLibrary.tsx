import { Folder, Grid2X2, Layers, List, Maximize, MessageSquare, Search, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { useEffect, useState, type ReactNode } from 'react';
import type { DesignComment, DesignEntry, DesignModuleRef, DesignTheme, DesignVersion, DesignViewerState, DesignWorkspace } from '../../../../src/shared/design-workspace';
import { charterOf, FrameworkBadge, FrameworkPreview, FrameworkStatus, frameworkUses } from './DesignFramework';
import { DesignRequirementList } from './DesignRequirements';
import { designWayLibraryPath } from './DesignQuestionView';
import { controlShort } from './DesignControl';
import { adoptedFrameworkVersion } from '../../../../src/shared/design-workspace';
import type { DesignScratchList } from '../../../../src/shared/design-scratch';
import { DesignScratchCard, scratchInLibrary } from './DesignScratchCard';
import { designArtifact, designDate, designPublisherLabel, designStatus, failedBaseline, isNewDesignRequirement, latestDesign, legacyRequirementGroup, newDesignLabel, openReviews, scopeKey, statusNames } from './design-ui';

export const libraryStatuses = [
  ['all', '全部状态'], ['attention', '等你处理'], ['review', statusNames.review], ['failed', statusNames.failed],
  ['draft', statusNames.draft], ['passed', statusNames.passed], ['scratch', '临时稿'],
] as const;
const legacyStatuses: Record<string, string> = { active: '原筛选 · 实现中', signed: '原筛选 · 已验收', frozen: '原筛选 · 已定稿' };
export const libraryStatus = (value: string | null) =>
  value && (libraryStatuses.some(([id]) => id === value) || Object.hasOwn(legacyStatuses, value)) ? value : '';

type LibraryQuery = {
  search: string; group: string; status: string; tag: string; framework: string; system: string; module: string;
};
const normalize = (value: string) => value.normalize('NFKC').toLowerCase();

const pageTheme = (): DesignTheme => document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light';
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

type CardProps = {
  entry: DesignEntry; workspace: DesignWorkspace; viewer: DesignViewerState; theme: DesignTheme; href: string;
  onLarge: (entry: DesignEntry, version: DesignVersion) => void;
  task?: CardTask;
};
type CardTask = { label: string; href: string } | { label: string; open: () => void };

function DesignCard({ entry, workspace, viewer, theme, href, onLarge, task }: CardProps) {
  const version = latestDesign(entry);
  const status = designStatus(entry);
  const failed = failedBaseline(entry);
  const action = task ?? (failed === undefined ? undefined : { label: `V${failed} 未通过`, href: href + '&tab=accept&version=' + failed });
  const target = action && 'href' in action ? action.href : href;
  const unread = newDesignLabel(entry, viewer);
  const held = controlShort(entry.control);
  const framework = workspace.frameworks.find(row => row.id === version.framework);
  return <article className="dw-design-card" data-state={status}>
    <div className="dw-thumb">
      <DesignCover projectId={workspace.projectId} version={version} theme={theme} pending={workspace.coverPending} />
      {action && 'open' in action
        ? <button className="dw-card-cover" type="button" aria-label={'打开稿件 ' + version.title} aria-description={action.label} onClick={action.open} />
        : <Link className="dw-card-cover" to={target}
          aria-label={'打开稿件 ' + version.title} aria-description={action?.label} />}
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
        <span className="dw-card-framework">{framework
          ? <FrameworkBadge id={framework.id} version={version.frameworkVersion} adopted={adoptedFrameworkVersion(framework)} />
          : <span className="dw-fw-badge" data-missing>未绑定框架</span>}</span>
      </div>
    </footer>
  </article>;
}

export function DesignLibrary({ workspace, query, onChange, mode, viewer, frameworkList, onFramework, onReview, onLarge, headerActions, scratch }: {
  workspace: DesignWorkspace; query: LibraryQuery; onChange: (fields: Record<string, string>) => void;
  mode: 'cards' | 'list'; viewer: DesignViewerState; frameworkList: boolean;
  onFramework: (id: string) => void;
  onReview: (entry: DesignEntry, comment: DesignComment, version: DesignVersion) => void; onLarge: CardProps['onLarge'];
  headerActions?: ReactNode;
  /** 临时稿：和正式稿件同一个稿件库，用「临时稿」状态区分；没有验收、记录和实施 */
  scratch?: DesignScratchList;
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
  const folders = new Map<string, { name: string; entries: DesignEntry[]; scope?: DesignModuleRef }>();
  for (const { owner, module: child } of systemModules) {
    const ref = { systemId: owner.id, moduleId: child.id };
    if (scopeMatches(ref)) folders.set(scopeKey(ref), { name: child.name, entries: [], scope: ref });
  }
  for (const row of drafts.filter(inScope)) {
    const key = folderOf(row);
    const folder = folders.get(key);
    if (folder) folder.entries.push(row);
    else if (!row.scope) folders.set(key, { name: key, entries: [row] });
  }
  const requirementFolder = (brief: typeof requirements[number]) => brief.scope ? scopeKey(brief.scope) : legacyRequirementGroup(brief, drafts);
  for (const brief of requirements) {
    if (brief.scope || !scopeMatches(brief.scope)) continue;
    const key = requirementFolder(brief);
    if (!folders.has(key)) folders.set(key, { name: key, entries: [] });
  }
  const scoped = drafts.filter(inScope);
  const selected = scoped.filter(row => {
    const head = latestDesign(row);
    const state = designStatus(row);
    const matchesStatus = query.status === 'scratch' ? false : query.status === 'attention' ? attention(row)
      : query.status === 'active' ? Boolean(row.pullRequest && state !== 'review' && state !== 'passed')
      : query.status === 'frozen' ? row.frozen !== undefined
      : query.status === 'signed' ? state === 'passed'
      : !query.status || query.status === 'all' || state === query.status;
    return matchesStatus && (!query.group || groupOf(row) === query.group || folderOf(row) === query.group)
      && (!query.tag || head.tags.includes(query.tag)) && (!query.framework || head.framework === query.framework)
      && normalize([head.title, row.id, groupOf(row), folders.get(folderOf(row))?.name, ...head.tags,
        row.pullRequest ? 'PR #' + row.pullRequest : ''].join(' ')).includes(normalize(query.search.trim()));
  });
  const scratchCards = frameworkList ? [] : scratchInLibrary(scratch?.items ?? [], query);
  const scratchInFolder = (key: string) => (scratch?.items ?? []).filter(item => item.status === 'open' && item.scope && scopeKey(item.scope) === key).length;
  const moduleName = (ref?: DesignModuleRef) => systems.find(row => row.id === ref?.systemId)?.modules.find(row => row.id === ref?.moduleId)?.name;
  const scratchGrid = scratchCards.length > 0 && <section aria-label="临时稿">
    <h2>临时稿 <small>{scratchCards.length}</small></h2>
    <p className="dw-muted dw-scratch-note">看方向、收反馈用，不算交付：没有验收和记录，不能定稿或交接。选定后按正式流程发布。</p>
    <div className={mode === 'cards' ? 'dw-card-grid' : 'dw-list'}>{scratchCards.map(item => <DesignScratchCard key={item.id} projectId={projectId}
      item={item} theme={theme} systemName={query.module ? undefined : moduleName(item.scope)} />)}</div>
  </section>;
  const pending = selected.filter(attention);
  const recent = selected.filter(row => !attention(row)).slice(0, 4);
  const awaitingDraft = (row: typeof requirements[number]) => !drafts.some(entry => entry.designKey === row.designKey);
  const pendingBriefs = permissions.write ? requirements.filter(row => scopeMatches(row.scope) && awaitingDraft(row)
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
  const populatedFolders = [...folders].filter(([key, row]) => row.entries.length || folderRequirements(key).length || scratchInFolder(key));
  const layout = mode === 'cards' ? 'dw-card-grid' : 'dw-list';
  const renderCard = (entry: DesignEntry) => <DesignCard key={entry.id} entry={entry} workspace={workspace}
    theme={theme} viewer={viewer} href={draftHref(entry)} onLarge={onLarge} task={tasks.get(entry.id)} />;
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
        {!frameworkList && filters.length > 0 && <div className="dw-filter-chips" aria-label="已选筛选">
          {filters.map(([field, label]) => <button type="button" key={field} onClick={() => onChange(field === 'framework'
            ? { framework: '', frameworkFilter: '' } : field === 'status' ? { status: '', filter: '' } : { [field!]: '' })} aria-label={'清除 ' + label}>
            {label}<X size={12} /></button>)}
        </div>}
      </div>
      {!frameworkList && <div className="dw-tools dw-right">
        <label className="dw-search"><Search /><input aria-label="搜索稿件" placeholder="搜稿件、文件夹或 PR" value={query.search}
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
    <div className="dw-gallery dw-library">
      {frameworkList ? (visibleFrameworks.length ? <div className="dw-card-grid">{frameworkTiles('page')}</div>
        : <p className="dw-placeholder">此范围还没有已登记的设计框架。</p>)
        : <>
          {(home && (scoped.length > 0 || pendingTotal > 0)
            || (query.status === 'attention' && !query.tag && !query.framework && !query.group && !query.module && pendingTotal > 0))
            && <section aria-label="等你处理">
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
          {home && recent.length > 0 && <section aria-label="最近更新"><h2>最近更新</h2>{cardGrid(recent)}</section>}
          {home && scratchGrid}
          {home && populatedFolders.length > 0 && <section aria-label="文件夹">
            <h2>文件夹 <small>{populatedFolders.length}</small></h2>
            <div className="dw-card-grid">{populatedFolders.map(([key, folder]) => {
              const waiting = folder.entries.filter(attention).length;
              const waitingDraft = folderRequirements(key).filter(awaitingDraft).length;
              const newVersions = folder.entries.filter(row => newDesignLabel(row, viewer)).length;
              const informal = scratchInFolder(key);
              return <button className="dw-folder dw-surface" type="button" key={key} onClick={() => openFolder(key, folder.scope)}>
                <span className="dw-folder-art" data-count={Math.min(4, folder.entries.length)}>
                  {folder.entries.slice(0, 4).map(row => <span key={row.id}><DesignCover projectId={projectId} version={latestDesign(row)}
                    theme={theme} pending={workspace.coverPending} /></span>)}
                  {!folder.entries.length && <span className="dw-mini-empty"><Folder size={20} /></span>}
                  {newVersions > 0 && <small className="dw-card-new">{newVersions} 份新</small>}
                </span>
                <span className="dw-folder-title"><Folder size={15} /><strong>{folder.name}</strong><small>{folder.entries.length} 份</small></span>
                <span className="dw-folder-meta">{waiting > 0 && <small>{waiting} 件等你处理</small>}
                  {waitingDraft > 0 && <small>{waitingDraft} 份待出稿</small>}
                  {informal > 0 && <small>{informal} 份临时稿</small>}
                  {folder.entries[0] && <small>{designDate(latestDesign(folder.entries[0]).createdAt)}更新</small>}</span>
              </button>;
            })}</div>
          </section>}
          {!home && <>
            {module?.note && <p className="dw-muted">{module.note}</p>}
            {statusGroups && <DesignRequirementList workspace={workspace} viewer={viewer}
              requirements={folderRequirements(module && system ? scopeKey({ systemId: system.id, moduleId: module.id }) : query.group)} />}
            {!selected.length && !scratchCards.length && <p className="dw-placeholder">{query.status === 'scratch'
              ? '这个范围还没有临时稿。设计智能体用 release.mjs scratch 或 cdscli design scratch 发进来后会出现在这里。' : '这个范围没有匹配的稿件。'}</p>}
            {[...sections].map(([key, rows]) => <section key={key}>
              <h2>{statusGroups ? statusNames[key as keyof typeof statusNames] : <button type="button" className="ep-text-button"
                onClick={() => openFolder(key, folders.get(key)?.scope)}>{folderTitle(key)}</button>} <small>{rows.length}</small></h2>
              {cardGrid(rows)}
            </section>)}
            {scratchGrid}
          </>}
          {module && visibleFrameworks.length > 0 && <section className="dw-fw-strip" aria-label="适用框架">
            <h2>适用框架 <small>{visibleFrameworks.length}</small></h2><div>{frameworkTiles('tile')}</div>
          </section>}
          {home && !populatedFolders.length && !selected.length && !scratchCards.length && <p className="dw-placeholder">{system ? '此系统还没有稿件。' : '此项目还没有稿件。'}可以发布第一版设计。</p>}
        </>}
    </div>
  </>;
}
