import { useEffect, useState } from 'react';
import { ArrowUpRight, GitBranch, MessagesSquare, RefreshCw } from 'lucide-react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, SearchField } from '@/components/design/ListPage';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { listCodeProjects, type InfraConnectionPublicView } from '@/services/real/infraConnections';
import { listInfraAgentRuntimeProfiles, listInfraAgentSessions, type InfraAgentRuntimeProfileView, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { CloudProjectActions, CloudProjectLinks } from './CloudProjectActions';
import { ProjectLessonLinks } from './ProjectLessonLinks';
import { CLOUD_APP } from './cloudProject';

export function dedicated(session: InfraAgentSessionView, userId: string) {
  return session.userId === userId && session.clientApp === CLOUD_APP && session.connectionId.startsWith('project-') && !session.isArchived;
}

export function useProjectList(userId: string) {
  const [items, setItems] = useState<InfraAgentSessionView[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setLoading(true);
    setError(false);
    void listInfraAgentSessions(200).then(result => {
      if (!current) return;
      if (!result.success) throw new Error();
      setItems(result.data.items.filter(s => dedicated(s, userId)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)));
    }).catch(() => { if (current) setError(true); }).finally(() => { if (current) setLoading(false); });
    return () => { current = false; };
  }, [attempt, userId]);
  return { items, loading, error, reload: () => setAttempt(n => n + 1) };
}

type PickerProps = {
  list: ReturnType<typeof useProjectList>;
  session?: InfraAgentSessionView;
  onChoose: (s: InfraAgentSessionView) => void;
};

export function useProjectConfig() {
  const [config, setConfig] = useState<{ connections: InfraConnectionPublicView[]; profiles: InfraAgentRuntimeProfileView[] }>();
  const [error, setError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    setError(false);
    void Promise.all([listCodeProjects(), listInfraAgentRuntimeProfiles()]).then(([projects, profiles]) => {
      if (!current) return;
      if (!projects.success || !profiles.success) throw new Error();
      setConfig({ connections: projects.data.items.filter(c => c.id.startsWith('project-')), profiles: profiles.data.items });
    }).catch(() => { if (current) setError(true); });
    return () => { current = false; };
  }, [attempt]);
  return { config, error, retry: () => setAttempt(n => n + 1) };
}

export function ProjectPicker({ session, onChoose, list }: PickerProps) {
  const [query, setQuery] = useState('');
  const { config, error, retry } = useProjectConfig();
  const visible = list.items.filter(s => [s.title, s.gitRef, s.gitRepository].some(value => value?.toLowerCase().includes(query.trim().toLowerCase())));
  return <div className="flex min-h-0 flex-col gap-3">
    <ProjectLessonLinks />
    {config ? <CloudProjectActions connections={config.connections} projectProfiles={config.profiles}
      connectionError="" busy={false} ready={false} profile={null} onSelect={onChoose} />
      : error ? <Button onClick={retry}>项目授权读取失败，重新读取</Button>
        : <span className="flex items-center gap-2 text-sm"><MapSpinner size={14} />正在核对项目授权</span>}
    {list.items.length > 5 && <SearchField value={query} onChange={setQuery} placeholder="查找项目或分支" />}
    {list.loading ? <div role="status"><MapSpinner size={16} />正在读取对话</div> : list.error
      ? <Button onClick={list.reload}>对话列表读取失败，重试</Button>
      : visible.length ? <div className="max-h-[40dvh] overflow-y-auto">
        {visible.map(s => <ListRow key={s.id} selected={s.id === session?.id} title={s.title}
          meta={[new Date(s.updatedAt).toLocaleString('zh-CN'), s.activeTurnStartedAt ? '修改中' : undefined]}
          onClick={() => onChoose(s)} />)}
      </div> : <p className="text-sm text-token-secondary">{query ? '没有匹配的对话' : '还没有项目对话。接入轻应用后，就可以在对话里修改项目。'}</p>}
    {session && config && <div className="flex items-center gap-4"><CloudProjectLinks session={session} connections={config.connections} /></div>}
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-sm text-token-secondary">
      <Link className="inline-flex min-h-11 items-center gap-1" to={'/quick-creation-agent' + (session ? '?projectSession=' + session.id : '')}>新建网页或视频<ArrowUpRight size={14} /></Link>
      <Link className="inline-flex min-h-11 items-center gap-1" to={'/cds-agent?viewMode=pro' + (session ? '&sessionId=' + session.id : '')}>管理与巡检<ArrowUpRight size={14} /></Link>
    </div>
  </div>;
}

export function ProjectMenu({ session, userId, close, refresh }: {
  session: InfraAgentSessionView; userId: string; close: () => void; refresh: () => void;
}) {
  const list = useProjectList(userId);
  const [, setParams] = useSearchParams();
  return <ResponsiveDialog open onOpenChange={value => { if (!value) close(); }} title="项目对话" mobileHeight="full" maxWidth={600}
    content={<ProjectPicker list={list} session={session} onChoose={s => {
      close();
      if (session.id === s.id) refresh();
      else setParams({ sessionId: s.id });
    }} />}
    actions={<Button onClick={close}>关闭</Button>} />;
}

export function OpenProject({ userId }: { userId: string }) {
  const [params, setParams] = useSearchParams();
  const list = useProjectList(userId);
  const choose = params.has('choose');
  const first = list.items[0];
  useEffect(() => {
    if (!list.loading && !list.error && !choose && first) setParams({ sessionId: first.id }, { replace: true });
  }, [list.loading, list.error, choose, first, setParams]);
  if (list.loading || (!choose && first)) return <EmptyState title="正在打开项目" icon={<MapSpinner size={22} />} />;
  return <div className="mx-auto h-full w-full max-w-xl overflow-y-auto px-4 py-8">
    <h1 className="mb-5 flex items-center gap-2 text-xl font-semibold"><MessagesSquare size={20} />项目对话</h1>
    <ProjectPicker list={list} onChoose={s => setParams({ sessionId: s.id })} />
  </div>;
}

export function MissingProject({ archived, retry }: { archived?: boolean; retry?: () => void }) {
  return <EmptyState title={archived ? '这个对话已归档' : '无法打开指定的对话'}
    description={archived ? '打开项目对话，在「已归档」中恢复后继续。' : '请检查链接和访问权限，或选择你自己的项目。'}
    icon={<GitBranch size={24} />} action={<div className="mt-3 flex items-center gap-3">
      {retry && <Button onClick={retry}><RefreshCw size={14} />重试</Button>}
      <Link className="py-3 text-sm underline" to="/cds-agent?choose=1">选择项目对话</Link>
    </div>} />;
}
