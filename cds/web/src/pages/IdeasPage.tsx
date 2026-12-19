import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BookOpen, ClipboardList, RefreshCw } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { IdeasSkeleton, ideasSkeletonView } from '@/components/skeletons/IdeasSkeleton';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { ideaStatusLabels, type IdeaBoard, type IdeaDetail } from '../../../src/shared/idea-flow';
import { IdeaActionDialog, type IdeaAction } from './ideas/IdeaActionDialog';
import { IdeaBoardView } from './ideas/IdeaBoard';
import { IdeaDetailView } from './ideas/IdeaDetail';
import { IdeaGuide } from './ideas/IdeaGuide';
import { ideaProjects, ideasPath, projectLabel, useIdeaRead, type IdeaProjectList } from './ideas/ideas-ui';

/**
 * 从想法开始：引导页 + 想法看板 + 单个想法。
 * 引导页是默认入口，由 CDS 自己讲清楚三期三门；看板给发起人和流程负责人看进度、做治理动作。
 */
export function IdeasPage(): JSX.Element {
  const [params, setParams] = useSearchParams();
  const [reload, setReload] = useState(0);
  const [action, setAction] = useState<IdeaAction | null>(null);
  const [notice, setNotice] = useState('');
  const view = ideasSkeletonView(params);
  const ideaId = params.get('idea') || '';
  const projects = useIdeaRead<IdeaProjectList>(view === 'guide' ? null : '/api/projects', reload);
  const options = ideaProjects(projects.data);
  const projectId = params.get('project') || options[0]?.id || '';
  const allowed = options.some(row => row.id === projectId);
  const base = allowed ? ideasPath(projectId) : null;
  const board = useIdeaRead<IdeaBoard>(view === 'guide' ? null : base, reload);
  const detail = useIdeaRead<IdeaDetail>(view === 'detail' && base ? `${base}/${encodeURIComponent(ideaId)}` : null, reload);

  const change = (next: Record<string, string>) => {
    setNotice('');
    setParams(current => {
      const updated = new URLSearchParams(current);
      for (const [key, value] of Object.entries(next)) { if (value) updated.set(key, value); else updated.delete(key); }
      return updated;
    });
  };
  const openBoard = () => change({ view: 'board', idea: '' });
  const crumbs = [{ label: 'CDS', href: '/project-list' }, { label: '从想法开始', href: view === 'guide' ? undefined : '/ideas' },
    ...(view === 'board' ? [{ label: '想法看板' }] : view === 'detail' ? [{ label: '想法看板', href: `/ideas?view=board&project=${encodeURIComponent(projectId)}` }, { label: detail.data?.idea.name || ideaId }] : [])];
  const tabs = <div className="inline-flex rounded-md border border-border bg-card p-0.5" role="group" aria-label="切换视图">
    {([['guide', '引导', BookOpen], ['board', '想法看板', ClipboardList]] as const).map(([key, label, Icon]) => {
      const active = key === 'guide' ? view === 'guide' : view !== 'guide';
      return <button key={key} type="button" aria-pressed={active} onClick={() => key === 'guide' ? change({ view: '', idea: '' }) : openBoard()}
        className={cn('inline-flex h-8 items-center gap-1.5 rounded px-3 text-sm transition-colors [&_svg]:size-[1.125rem]',
          active ? 'bg-primary/10 text-primary' : 'text-muted-foreground hover:text-foreground')}><Icon />{label}</button>;
    })}
  </div>;
  const loading = projects.loading || board.loading || detail.loading;
  const topbar = <TopBar left={<Crumb items={crumbs} />} right={<div className="flex items-center gap-2">
    {view !== 'guide' ? <Button size="icon" variant="ghost" aria-label="刷新" title="刷新" disabled={loading} onClick={() => setReload(n => n + 1)}>
      <RefreshCw className={loading ? 'animate-spin' : undefined} /></Button> : null}
    {tabs}
  </div>} />;

  const error = projects.error || board.error || detail.error;
  let body: JSX.Element;
  if (view === 'guide') {
    body = <IdeaGuide onOpenBoard={openBoard} />;
  } else if (error && !board.data) {
    body = <div role="alert" className="mx-auto flex w-full max-w-5xl items-center gap-3 rounded-lg border border-bad/40 bg-bad-soft p-4 text-sm text-bad">
      {error}<Button size="sm" variant="outline" className="ml-auto" onClick={() => setReload(n => n + 1)}>重试</Button></div>;
  } else if (projects.data && !options.length) {
    body = <div className="mx-auto w-full max-w-5xl rounded-lg border border-dashed border-border bg-card p-8 text-center text-sm text-muted-foreground">
      当前账号还没有可访问的项目。请流程负责人在项目列表里为想法建项目并授权给你。</div>;
  } else if (!board.data || (view === 'detail' && !detail.data && !detail.error)) {
    body = <IdeasSkeleton view={view} />;
  } else if (view === 'detail' && detail.data) {
    body = <IdeaDetailView detail={detail.data} viewer={board.data.viewer} onBack={openBoard} onAction={setAction} />;
  } else {
    body = <div className="mx-auto flex w-full max-w-5xl flex-col gap-4 pb-10">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-lg font-semibold text-foreground">想法看板</h1>
          <p className="text-sm text-muted-foreground">等审查、等纠偏、待收口和停滞的想法排在最前面。</p>
        </div>
        <label className="flex items-center gap-2 text-sm text-muted-foreground">项目
          <select aria-label="选择项目" className="h-9 min-w-40 rounded-md border border-input bg-background px-2 text-sm text-foreground"
            value={projectId} onChange={event => change({ project: event.target.value, idea: '' })}>
            {options.map(project => <option key={project.id} value={project.id}>{projectLabel(project)}</option>)}
          </select>
        </label>
      </div>
      {error ? <p role="alert" className="text-sm text-bad">{error}</p> : null}
      <IdeaBoardView board={board.data} onSelect={id => change({ view: 'board', idea: id })} onGuide={() => change({ view: '', idea: '' })} />
    </div>;
  }

  return <AppShell active="ideas" wide topbar={topbar}>
    <Workspace fluid>
      {notice ? <p role="status" className="mx-auto mb-3 w-full max-w-5xl rounded-md border border-ok/40 bg-ok-soft px-3 py-2 text-sm text-ok">{notice}</p> : null}
      {body}
      <IdeaActionDialog projectId={projectId} action={action} onClose={() => setAction(null)}
        onDone={(receipt, done) => { setAction(null); setReload(n => n + 1); setNotice(`${done.title}：已记录，当前状态：${ideaStatusLabels[receipt.result.status]}`); }} />
    </Workspace>
  </AppShell>;
}
