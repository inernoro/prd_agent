import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { RefreshCw, X } from 'lucide-react';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { IdeasSkeleton, ideasSkeletonView } from '@/components/skeletons/IdeasSkeleton';
import { Button } from '@/components/ui/button';
import type { IdeaBoard, IdeaDetail } from '../../../src/shared/idea-flow';
import { IdeaActionDialog, type IdeaAction } from './ideas/IdeaActionDialog';
import { IdeaList } from './ideas/IdeaList';
import { IdeaWorkspace, type IdeaToast } from './ideas/IdeaWorkspace';
import { NewIdeaDialog } from './ideas/NewIdeaDialog';
import { ideaProjects, ideasPath, projectLabel, useIdeaRead, type IdeaProjectList } from './ideas/ideas-ui';

/** 想法页停留时多久同步一次：Codex 推送、别人审查后不用手动刷新。 */
const POLL_MS = 15_000;

/**
 * 从想法开始：列表只列轮到谁，单个想法页只给唯一的下一步。
 * 选方向、收口、过门、审查都在页面上直接点；需要写一段话的治理动作走表单弹窗。
 */
export function IdeasPage(): JSX.Element {
  const [params, setParams] = useSearchParams();
  const [reload, setReload] = useState(0);
  const [action, setAction] = useState<IdeaAction | null>(null);
  const [creating, setCreating] = useState(false);
  const [toast, setToast] = useState<IdeaToast | null>(null);
  const view = ideasSkeletonView(params);
  const ideaId = params.get('idea') || '';
  const projects = useIdeaRead<IdeaProjectList>('/api/projects', reload);
  const options = ideaProjects(projects.data);
  const projectId = params.get('project') || options[0]?.id || '';
  const allowed = options.some(row => row.id === projectId);
  const base = allowed ? ideasPath(projectId) : null;
  const board = useIdeaRead<IdeaBoard>(base, reload);
  const detail = useIdeaRead<IdeaDetail>(view === 'detail' && base ? `${base}/${encodeURIComponent(ideaId)}` : null, reload);
  const refresh = useCallback(() => setReload(n => n + 1), []);

  useEffect(() => {
    const timer = setInterval(() => { if (document.visibilityState === 'visible' && !action && !creating) refresh(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [action, creating, refresh]);
  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), toast.undo ? 5000 : 2600);
    return () => clearTimeout(timer);
  }, [toast]);

  const change = (next: Record<string, string>) => {
    setParams(current => {
      const updated = new URLSearchParams(current);
      updated.delete('view');
      for (const [key, value] of Object.entries(next)) { if (value) updated.set(key, value); else updated.delete(key); }
      return updated;
    });
  };
  const openList = () => change({ idea: '' });
  const crumbs = [{ label: 'CDS', href: '/project-list' }, { label: '想法', href: view === 'detail' ? `/ideas?project=${encodeURIComponent(projectId)}` : undefined },
    ...(view === 'detail' ? [{ label: detail.data?.idea.name || ideaId }] : [])];
  const loading = projects.loading || board.loading || detail.loading;
  const topbar = <TopBar left={<Crumb items={crumbs} />} right={
    <Button size="icon" variant="ghost" aria-label="刷新" title="刷新" disabled={loading} onClick={refresh}>
      <RefreshCw className={loading ? 'animate-spin' : undefined} /></Button>} />;

  const error = projects.error || board.error || detail.error;
  const picker = options.length > 1 ? <select aria-label="选择项目" className="h-9 min-w-36 rounded-md border border-input bg-background px-2 text-sm text-foreground"
    value={projectId} onChange={event => change({ project: event.target.value, idea: '' })}>
    {options.map(project => <option key={project.id} value={project.id}>{projectLabel(project)}</option>)}
  </select> : undefined;

  let body: JSX.Element;
  if (error && !board.data) {
    body = <div role="alert" className="mx-auto flex w-full max-w-5xl items-center gap-3 rounded-lg border border-bad/40 bg-bad-soft p-4 text-sm text-bad">
      {error}<Button size="sm" variant="outline" className="ml-auto" onClick={refresh}>重试</Button></div>;
  } else if (projects.data && !options.length) {
    body = <div className="mx-auto w-full max-w-5xl rounded-xl border border-dashed border-border bg-card p-8 text-center text-sm text-muted-foreground">
      当前账号还没有可访问的项目。请流程负责人在项目列表里建好项目并授权给你。</div>;
  } else if (view === 'detail' && detail.error && !detail.data) {
    body = <div role="alert" className="mx-auto flex w-full max-w-5xl items-center gap-3 rounded-lg border border-bad/40 bg-bad-soft p-4 text-sm text-bad">
      {detail.error}<Button size="sm" variant="outline" className="ml-auto" onClick={openList}>回到想法列表</Button></div>;
  } else if (!board.data || (view === 'detail' && !detail.data)) {
    body = <IdeasSkeleton view={view} />;
  } else if (view === 'detail' && detail.data) {
    body = <IdeaWorkspace detail={detail.data} viewer={board.data.viewer} onBack={openList} onAction={setAction}
      onChanged={refresh} onToast={setToast} onNew={() => setCreating(true)} />;
  } else {
    body = <IdeaList key={projectId} board={board.data} projectPicker={picker} onOpen={id => change({ project: projectId, idea: id })} onNew={() => setCreating(true)} />;
  }

  return <AppShell active="ideas" wide topbar={topbar}>
    <Workspace fluid>
      {body}
      <IdeaActionDialog projectId={projectId} action={action} onClose={() => setAction(null)}
        onDone={(_receipt, done) => { setAction(null); refresh(); setToast({ text: `${done.title.replace(/^发/, '已发')}：已记录` }); }} />
      <NewIdeaDialog open={creating} projects={options} projectId={projectId} onClose={() => setCreating(false)}
        onOpenIdea={(project, id) => { setCreating(false); refresh(); change({ project, idea: id }); }} />
      {toast ? <div role="status" className="fixed bottom-6 left-1/2 z-[400] flex -translate-x-1/2 animate-in slide-in-from-bottom-2 items-center gap-3 rounded-lg bg-foreground py-2 pl-4 pr-2 text-[0.8125rem] text-background shadow-lg fade-in">
        <span>{toast.text}</span>
        {toast.undo ? <Button size="sm" variant="outline" className="h-7 border-background/30 bg-transparent text-background hover:bg-background/10 hover:text-background"
          onClick={() => { toast.undo?.(); setToast({ text: '已撤销' }); }}>撤销</Button>
          : <button type="button" aria-label="关闭提示" className="rounded p-1 opacity-70 hover:opacity-100" onClick={() => setToast(null)}><X className="size-3.5" /></button>}
      </div> : null}
    </Workspace>
  </AppShell>;
}
