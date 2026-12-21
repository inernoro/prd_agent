import { SettingsLoadingContext } from '@/components/skeletons/SettingsSkeleton';
import { useEffect, useState } from 'react';
import { apiRequest, type CdsPublicUser } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody, DialogFooter } from '@/components/ui/dialog';
import { LoadingBlock, ErrorBlock, EmptyBlock } from '../components';

export interface GrantProject {
  id: string;
  name: string;
  authorized?: boolean;
  previouslyAuthorized?: boolean;
  repository?: string;
}
interface UserProjects {
  userId: string;
  allProjects: boolean;
  canGrantFutureProjects?: boolean;
  includeFutureProjects?: boolean;
  projects: GrantProject[];
}

export interface GrantSelection { projectIds: string[]; includeFutureProjects: boolean }
export const emptySelection: GrantSelection = { projectIds: [], includeFutureProjects: false };

export async function saveProjectSelection(user: CdsPublicUser, selection: GrantSelection, projects: GrantProject[], owner: boolean): Promise<UserProjects> {
  const result = await apiRequest<UserProjects>(`/api/auth/users/${encodeURIComponent(user.id)}/projects`, {
    method: 'PUT', body: {
      projectIds: selection.projectIds,
      ...(owner ? { includeFutureProjects: selection.includeFutureProjects, knownProjectIds: projects.map(p => p.id) } : {}),
    },
  });
  if (owner && selection.includeFutureProjects !== Boolean(result.includeFutureProjects)) {
    throw new Error('未能确认未来项目授权，请核对服务版本后重试。');
  }
  return result;
}

export function UserProjectAccessDialog({ user, onClose, onToast }: {
  user: CdsPublicUser | null;
  onClose: () => void;
  onToast: (message: string) => void;
}): JSX.Element {
  const [data, setData] = useState<UserProjects | null>(null);
  const [selection, setSelection] = useState(emptySelection);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    setData(null);
    setSelection(emptySelection);
    setError('');
    if (!user) return;
    const ctrl = new AbortController();
    apiRequest<UserProjects>(`/api/auth/users/${encodeURIComponent(user.id)}/projects`, { signal: ctrl.signal })
      .then(result => {
        setData(result);
        setSelection({ projectIds: result.projects.filter(p => p.authorized).map(p => p.id), includeFutureProjects: Boolean(result.includeFutureProjects) });
      })
      .catch(err => { if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => ctrl.abort();
  }, [user]);

  const save = async (): Promise<void> => {
    if (!user || !data || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await saveProjectSelection(user, selection, data.projects, Boolean(data.canGrantFutureProjects));
      setData(result);
      onToast(`已更新 ${user.username || user.githubLogin} 的项目授权，后续请求立即生效`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally { setBusy(false); }
  };

  return (
    <SettingsLoadingContext.Provider value={false}>
    <Dialog open={Boolean(user)} onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <DialogContent frame className="max-w-xl" onEscapeKeyDown={event => { if (busy) event.preventDefault(); }} onPointerDownOutside={event => { if (busy) event.preventDefault(); }}>
        <DialogHeader className="shrink-0 border-b border-border px-5 py-4 pr-12">
          <DialogTitle>项目授权 · {user?.username || user?.githubLogin}</DialogTitle>
          <DialogDescription>保存后立即生效。取消勾选可撤销对应项目的访问权限。</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ErrorBlock message={error} /> : null}
          {!data && !error ? <LoadingBlock label="加载项目授权" /> : null}
          {data?.allProjects ? <p className="text-sm text-muted-foreground">系统所有者始终可访问全部项目，无需逐项授权。</p> : null}
          {data && !data.allProjects ? (
            <ProjectGrantPicker key={data.userId} projects={data.projects} selection={selection} onChange={setSelection}
              busy={busy} owner={Boolean(data.canGrantFutureProjects)} history />

          ) : null}
        </DialogBody>
        <DialogFooter className="shrink-0 border-t border-border px-5 py-4">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={!data || data.allProjects || busy} onClick={() => void save()}>{busy ? '保存中' : '保存授权'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </SettingsLoadingContext.Provider>
  );
}

export function ProjectGrantPicker({ projects, selection, onChange, busy, owner, history }: {
  projects: GrantProject[]; selection: GrantSelection; onChange: (value: GrantSelection) => void;
  busy: boolean; owner: boolean; history?: boolean;
}): JSX.Element {
  const { projectIds: selected, includeFutureProjects } = selection;
  const [search, setSearch] = useState('');
  const [originalOnly, setOriginalOnly] = useState(false);
  const query = search.trim().toLocaleLowerCase();
  const originalProjects = projects.filter(project => project.authorized || project.previouslyAuthorized);
  const visibleProjects = (originalOnly ? originalProjects : projects).filter(project =>
    !query || [project.name, project.repository ?? '', project.id].some(value => value.toLocaleLowerCase().includes(query)));
  const hiddenSelectedCount = selected.filter(id => !visibleProjects.some(project => project.id === id)).length;

  const all = projects.length > 0 && selected.length === projects.length;
  const checkClass = 'size-4 shrink-0 accent-primary';
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-2.5">
      <legend className="w-full text-sm font-semibold">项目授权
        <span className="ml-2 text-xs font-normal text-muted-foreground">已选择 {selected.length} / {projects.length} 个项目</span>
      </legend>
      <div className="flex flex-wrap gap-x-5 gap-y-2 rounded-lg bg-muted/60 px-3 py-2.5 text-sm">
        <label className="flex cursor-pointer items-center gap-2">
          <input className={checkClass} type="checkbox" checked={all} disabled={!projects.length}
            ref={el => { if (el) el.indeterminate = selected.length > 0 && !all; }}
            onChange={e => onChange({ ...selection, projectIds: e.target.checked ? projects.map(p => p.id) : [] })} />
          全选当前项目
        </label>
        {owner ? <label className="flex cursor-pointer items-center gap-2">
          <input className={checkClass} type="checkbox" checked={includeFutureProjects}
            onChange={e => onChange({ ...selection, includeFutureProjects: e.target.checked })} />
          自动授权未来所有项目
        </label> : null}
      </div>
      {owner ? <p className="text-xs text-muted-foreground">未来项目从保存后开始自动加入，关闭后保留已授权的项目。</p> : null}
      {projects.length ? <>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="项目范围">
          <input type="search" aria-label="搜索项目" value={search} onChange={e => setSearch(e.target.value)}
            placeholder="项目名、仓库或项目 ID"
            className="h-9 min-w-32 flex-1 rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          {history ? <>
            <Button type="button" variant={originalOnly ? 'outline' : 'secondary'} size="sm"
              aria-pressed={!originalOnly} onClick={() => setOriginalOnly(false)}>全部项目（{projects.length}）</Button>
            <Button type="button" variant={originalOnly ? 'secondary' : 'outline'} size="sm"
              aria-pressed={originalOnly} onClick={() => setOriginalOnly(true)}>定位原项目（{originalProjects.length}）</Button>
          </> : null}
        </div>
        {query || originalOnly ? <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground" role="status">
          <span>显示 {visibleProjects.length} 个项目{hiddenSelectedCount > 0 ? `，另有 ${hiddenSelectedCount} 个已选项目在当前范围外` : ''}。筛选不会改变勾选。</span>
          {visibleProjects.length ? <Button type="button" size="sm" variant="outline" onClick={() => onChange({
            ...selection, projectIds: [...new Set([...selected, ...visibleProjects.map(p => p.id)])],
          })}>选中筛选结果</Button> : null}
        </div> : null}
        {visibleProjects.length === 0 ? <EmptyBlock title="没有匹配的项目" description="试试清空搜索或切回全部项目，已有选择仍然保留。" /> : null}
        <div className="max-h-[28dvh] divide-y divide-border overflow-y-auto rounded-md border border-border">
          {visibleProjects.map(project => (
            <label key={project.id} className="flex cursor-pointer items-center gap-3 px-3 py-2 hover:bg-muted/50">
              <input type="checkbox" name="project" value={project.id} className={checkClass} checked={selected.includes(project.id)}
                onChange={e => onChange({ ...selection, projectIds: e.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id) })} />
              <span className="min-w-0 flex-1 text-sm">
                <span className="block break-words">{project.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{project.repository ? `${project.repository} · ` : ''}{project.id}</span>
              </span>
              {project.authorized || project.previouslyAuthorized ? <span className="text-xs text-muted-foreground">{project.authorized ? '当前已授权' : '曾授权，当前已撤回'}</span> : null}
            </label>
          ))}
        </div>
      </> : <p className="text-sm text-muted-foreground">当前没有可授权的项目。</p>}
      <p className="text-xs leading-5 text-muted-foreground">可操作所选项目的分支并访问项目功能。系统管理、项目配置、Agent 凭证及正式发布仍需单独权限。</p>
    </fieldset>
  );
}
