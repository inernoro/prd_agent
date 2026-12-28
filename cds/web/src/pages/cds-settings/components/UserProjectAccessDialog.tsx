import { SettingsLoadingContext } from '@/components/skeletons/SettingsSkeleton';
import { useEffect, useState } from 'react';
import { Search } from 'lucide-react';
import { apiRequest, type CdsPublicUser } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogBody, DialogFooter } from '@/components/ui/dialog';
import { LoadingBlock, ErrorBlock, EmptyBlock } from '../components';

export interface GrantProject {
  id: string;
  name: string;
  authorized?: boolean;
  assigned?: boolean;
  previouslyAuthorized?: boolean;
  repository?: string;
}
interface UserProjects {
  userId: string;
  allProjects: boolean;
  canEditProjectGrants?: boolean;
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
        setSelection({ projectIds: result.projects.filter(p => p.assigned ?? p.authorized).map(p => p.id), includeFutureProjects: Boolean(result.includeFutureProjects) });
      })
      .catch(err => { if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : String(err)); });
    return () => ctrl.abort();
  }, [user]);

  const canEdit = data && (data.canEditProjectGrants ?? !data.allProjects);
  const save = async (): Promise<void> => {
    if (!user || !data || !canEdit || busy) return;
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
          <DialogDescription>{data?.allProjects
            ? '管理员登录后可访问全部项目。单独授权用于限制设备范围，并在撤销管理员后决定成员可访问的项目。'
            : '保存后立即生效。取消勾选可撤销对应项目的访问权限。'}</DialogDescription>
        </DialogHeader>
        <DialogBody className="space-y-3">
          {error ? <ErrorBlock message={error} /> : null}
          {!data && !error ? <LoadingBlock label="加载项目授权" /> : null}
          {data && canEdit ? (
            <ProjectGrantPicker key={data.userId} projects={data.projects} selection={selection} onChange={setSelection}
              busy={busy} owner={Boolean(data.canGrantFutureProjects)} history />

          ) : null}
        </DialogBody>
        <DialogFooter className="shrink-0 border-t border-border px-5 py-4">
          <Button variant="outline" disabled={busy} onClick={onClose}>取消</Button>
          <Button disabled={!canEdit || busy} onClick={() => void save()}>{busy ? '保存中' : '保存授权'}</Button>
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
  const originalProjects = projects.filter(project => (project.assigned ?? project.authorized) || project.previouslyAuthorized);
  const visibleProjects = (originalOnly ? originalProjects : projects).filter(project =>
    !query || [project.name, project.repository ?? '', project.id].some(value => value.toLocaleLowerCase().includes(query)));
  const visibleIds = new Set(visibleProjects.map(project => project.id));
  const selectedIds = new Set(selected);
  const hiddenSelectedCount = selected.filter(id => !visibleIds.has(id)).length;
  const allVisible = visibleProjects.length > 0 && visibleProjects.every(project => selectedIds.has(project.id));

  const all = projects.length > 0 && selected.length === projects.length;
  const checkClass = 'size-[1.125rem] shrink-0 cursor-pointer accent-primary';
  return (
    <fieldset disabled={busy} className="min-w-0 space-y-2.5">
      <legend className="w-full text-base font-semibold">项目授权
        <span className="ml-2 text-sm font-normal tabular-nums text-muted-foreground">已选 {selected.length} / {projects.length}</span>
      </legend>
      <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
        <label className="flex min-h-9 cursor-pointer items-center gap-2">
          <input className={checkClass} type="checkbox" checked={all} disabled={!projects.length}
            ref={el => { if (el) el.indeterminate = selected.length > 0 && !all; }}
            onChange={e => onChange({ ...selection, projectIds: e.target.checked ? projects.map(p => p.id) : [] })} />
          全选当前项目
        </label>
        {owner ? <label className="flex min-h-9 cursor-pointer items-center gap-2">
          <input className={checkClass} type="checkbox" checked={includeFutureProjects}
            onChange={e => onChange({ ...selection, includeFutureProjects: e.target.checked })} />
          自动授权未来所有项目
        </label> : null}
      </div>
      {owner && <p className="text-xs text-muted-foreground">开启后，新建项目会自动加入。关闭后保留已有授权。</p>}
      {projects.length ? <>
        <div className="flex flex-wrap items-center gap-2" role="group" aria-label="项目范围">
          <label className="relative min-w-36 flex-1">
            <Search aria-hidden className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
            <input type="search" aria-label="搜索项目" value={search} onChange={e => setSearch(e.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') event.preventDefault(); }}
              placeholder="搜索项目名、仓库或项目 ID"
              className="h-10 w-full rounded-lg border border-input bg-background pl-9 pr-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring" />
          </label>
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
            ...selection, projectIds: allVisible ? selected.filter(id => !visibleIds.has(id)) : [...new Set([...selected, ...visibleIds])],
          })}>{allVisible ? '取消选中筛选结果' : '选中筛选结果'}</Button> : null}
        </div> : null}
        {visibleProjects.length === 0 ? <EmptyBlock title="没有匹配的项目" description="试试清空搜索或切回全部项目，已有选择仍然保留。" /> : null}
        <div className={history ? 'max-h-[28dvh] space-y-2 overflow-y-auto' : 'cds-invite-columns grid max-h-[28dvh] gap-2 overflow-y-auto'}>
          {visibleProjects.map(project => (
            <label key={project.id} className={`flex min-w-0 cursor-pointer items-center gap-3 rounded-lg border px-3 py-2 transition-colors ${selectedIds.has(project.id)
              ? 'border-primary/60 bg-primary/5' : 'border-border hover:bg-muted/60'}`}>
              <input type="checkbox" name="project" value={project.id} className={checkClass} checked={selectedIds.has(project.id)}
                onChange={e => onChange({ ...selection, projectIds: e.target.checked ? [...selected, project.id] : selected.filter(id => id !== project.id) })} />
              <span className="min-w-0 flex-1 text-sm">
                <span className="block break-words font-medium">{project.name}</span>
                <span className="block truncate text-xs text-muted-foreground">{project.repository ? `${project.repository} · ` : ''}{project.id}</span>
              </span>
              {(project.assigned ?? project.authorized) || project.previouslyAuthorized ? <span className="text-xs text-muted-foreground">{(project.assigned ?? project.authorized) ? '当前已授权' : '曾授权，当前已撤回'}</span> : null}
            </label>
          ))}
        </div>
      </> : <p className="text-sm text-muted-foreground">当前没有可授权的项目。</p>}
      <p className="text-xs leading-5 text-muted-foreground">项目授权包含分支操作。系统管理、项目配置、Agent 凭证和正式发布需另行授权。</p>
    </fieldset>
  );
}
