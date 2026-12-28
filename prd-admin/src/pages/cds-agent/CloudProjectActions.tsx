import { useEffect, useState } from 'react';
import { Archive, ExternalLink, FolderGit2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog as Dialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { InfraConnectionPublicView } from '@/services/real/infraConnections';
import { createInfraAgentSession, getProjectSource, listArchivedSessions, restoreAgentSession, type InfraAgentSessionView, type InfraAgentRuntimeProfileView } from '@/services/real/infraAgentSessions';
import { CLOUD_APP, projectLinks, projectOrigin, projectProfile, projectSource } from './cloudProject';

type ProjectSource = NonNullable<ReturnType<typeof projectSource>>;

export async function createCloudProject(connection: InfraConnectionPublicView, profile: InfraAgentRuntimeProfileView, source: ProjectSource) {
  const result = await createInfraAgentSession({
    connectionId: connection.id, clientApp: CLOUD_APP, runtimeProfileId: profile.id,
    runtime: profile.runtime, model: profile.model, toolPolicy: 'code-writable-confirm',
    title: source.gitRepository + ' · ' + source.gitRef, ...source,
  });
  const item = result.data?.item;
  if (!result.success || !item || item.isArchived || item.clientApp !== CLOUD_APP || item.connectionId !== connection.id
    || item.cdsProjectId !== connection.projectId || item.gitRepository !== source.gitRepository || item.gitRef !== source.gitRef)
    throw new Error('project_unconfirmed');
  return item;
}

interface Props {
  connections: InfraConnectionPublicView[];
  profile: InfraAgentRuntimeProfileView | null;
  projectProfiles: InfraAgentRuntimeProfileView[];
  connectionError: string;
  ready: boolean;
  busy: boolean;
  onSelect: (session: InfraAgentSessionView) => void;
}

export function CloudProjectActions({ connections, profile: fallback, projectProfiles, connectionError, ready, busy, onSelect }: Props) {
  const projects = connections.filter(projectOrigin);
  const [panel, setPanel] = useState<'create' | 'archive'>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [archived, setArchived] = useState<InfraAgentSessionView[]>([]);
  const [connectionId, setConnectionId] = useState('');
  const [lookup, refreshLookup] = useState(0);
  const [project, setProject] = useState<{ id: string; repo: string; available: boolean }>();
  const [branch, setBranch] = useState('');
  const selected = projects.find(item => item.id === connectionId);
  const pinned = selected?.codeRuntimeProfileId;
  const profile = pinned ? projectProfile(pinned, projectProfiles) : fallback;
  const repo = project?.id === connectionId ? project.repo : '';
  const source = projectSource(repo, branch);
  const unavailable = connectionError || (!projects.length ? '还没有已授权的 CDS 项目。请在基础设施服务中连接项目。'
    : !selected ? ''
    : selected.workspaceOnly ? '此连接仅授权了设计工作区，可以在 CDS 查看设计与预览。'
    : !repo ? ''
    : !project?.available ? '已找到仓库，项目编程环境暂未就绪。稍后可重新检查。'
    : (!pinned && !ready) || !profile ? '项目的编程模型暂不可用，请管理员检查模型授权。' : '');

  useEffect(() => {
    if (panel !== 'create' || !connectionId || !selected || selected.workspaceOnly) return;
    let cancelled = false;
    void getProjectSource(connectionId).then(result => {
      if (cancelled) return;
      if (!result.success && result.error?.code === 'cds_project_not_found') {
        setProject(undefined);
        setBranch('');
        setError('CDS 找不到这条连接绑定的项目。请管理员核对原项目和运行池绑定后重试。');
        return;
      }
      if (!result.success || !result.data) throw new Error();
      const { gitRepository, gitRef, available } = result.data;
      if (!gitRepository) {
        setError('CDS 未提供此项目的代码来源，请检查项目的 GitHub 绑定和 CDS 版本。');
        return;
      }
      setProject({ id: connectionId, repo: gitRepository, available });
      setBranch(gitRef ?? '');
    }).catch(() => {
      if (!cancelled) setError('暂时无法读取项目仓库，请重试。如果多次失败，请联系管理员检查项目连接。');
    });
    return () => { cancelled = true; };
  }, [connectionId, panel, selected, lookup]);

  function chooseProject(id: string) {
    setError('');
    setBranch('');
    setProject(undefined);
    setConnectionId(id);
    refreshLookup(attempt => attempt + 1);
  }

  async function openArchive() {
    setPanel('archive');
    setError('');
    setPending(true);
    setArchived([]);
    try {
      const result = await listArchivedSessions();
      if (!result.success || !result.data) throw new Error();
      setArchived(result.data.items.filter(item => item.isArchived));
    } catch {
      setError('归档列表暂时无法读取，请稍后重新打开。');
    } finally {
      setPending(false);
    }
  }

  async function select(id?: string) {
    if (pending || busy) return;
    if (!id && (unavailable || !selected || !source || !profile)) return;
    setPending(true);
    setError('');
    try {
      if (id) {
        const result = await restoreAgentSession(id);
        const item = result.data?.item;
        if (!result.success || !item || item.isArchived || item.id !== id) throw new Error();
        onSelect(item);
      } else if (selected && profile && source) {
        onSelect(await createCloudProject(selected, profile, source));
      }
      setPanel(undefined);
    } catch {
      setError(id ? '没有恢复这条对话，请刷新归档列表后重试。' : '未确认项目对话是否创建成功。请先刷新任务列表，避免重复创建。');
    } finally {
      setPending(false);
    }
  }

  const field = 'prd-field mt-1 block h-10 w-full rounded-xl px-3 text-sm text-token-primary';
  const canRetry = selected && !selected.workspaceOnly && !connectionError && ((!repo && error) || project?.available === false);
  return <>
    <div className="mb-2 flex flex-wrap gap-2">
      <Button size="sm" disabled={busy} onClick={() => {
        chooseProject(projects.length === 1 ? projects[0].id : '');
        setPanel('create');
      }}><FolderGit2 size={14} />接入轻应用</Button>
      <Button variant="ghost" size="sm" disabled={busy} onClick={openArchive}><Archive size={14} />已归档</Button>
    </div>
    <Dialog mobileHeight="full" open={!!panel} onOpenChange={open => { if (!open && !pending) setPanel(undefined); }}
      title={panel === 'create' ? '接入轻应用' : '已归档的对话'}
      description={panel === 'create' ? '选择已有项目。发送第一条需求时才会启动工作区。' : '恢复后沿用原对话，发送消息时再连接工作区。'}
      content={<div className="space-y-3 text-sm">
        {panel === 'create' ? <>
          <label className="block">CDS 项目<select className={field} value={connectionId} disabled={pending}
            onChange={event => chooseProject(event.target.value)}>
            <option value="">选择已授权的项目</option>
            {projects.map(item => <option key={item.id} value={item.id}>{item.partnerName} · {item.codeProjectId ?? item.projectId}</option>)}
          </select></label>
          {repo ? <p className="break-words">项目仓库 · {repo}</p> : selected && !selected.workspaceOnly && !error &&
            <div role="status" className="flex items-center gap-2"><MapSpinner size={16} />正在读取项目仓库</div>}
          {repo && <label className="block">开发分支<input className={field} placeholder="已有分支，例如 feature/signup" value={branch}
            readOnly={!!pinned} disabled={pending} onChange={event => setBranch(event.target.value)} /></label>}
          {selected && (repo || selected.workspaceOnly) && <div className="flex flex-wrap gap-4 text-token-primary">
            <CloudProjectLinks connections={connections} session={{ connectionId, cdsProjectId: selected.projectId, gitRef: source?.gitRef }} />
          </div>}
          {repo && !unavailable && !error && <p className="text-xs text-token-secondary">{
            pinned ? '修改先保存为草稿。你核对后批准，系统会用你连接的 GitHub 账号提交到这个分支并生成预览。'
              : '只读权限可分析代码。续改时会检查原工作区，找不到时暂停。分支预览只显示已部署的版本。'
          }</p>}
          {unavailable && !error && <p role="status">{unavailable}</p>}
          {repo && branch && !source && <p role="alert">请核对分支名，不要填写访问凭据。</p>}
        </> : pending ? <div role="status"><MapSpinner size={16} />正在读取对话</div> :
          archived.map(item => <div className="flex items-center gap-2" key={item.id}>
            <div className="min-w-0 flex-1"><div className="truncate">{item.title}</div>
              <span className="text-xs text-token-secondary">{item.cdsProjectId} · {new Date(item.updatedAt).toLocaleDateString()}</span></div>
            <Button size="sm" disabled={busy} onClick={() => void select(item.id)}>恢复对话</Button>
          </div>)}
        {panel === 'archive' && !pending && !archived.length && !error && <p>还没有归档对话</p>}
        {error && <p role="alert">{error}</p>}
        {panel === 'create' && canRetry &&
          <Button variant="ghost" size="sm" disabled={pending} onClick={() => chooseProject(connectionId)}>
            {repo ? '重新检查编程环境' : '重新读取仓库'}
          </Button>}
      </div>}
      actions={<>
        <Button disabled={pending} onClick={() => setPanel(undefined)}>{panel === 'create' ? '取消' : '关闭'}</Button>
        {panel === 'create' && <Button variant="primary" disabled={!!unavailable || !source || !selected || pending || busy}
          onClick={() => void select()}>{pending ? '正在连接' : '创建开发对话'}</Button>}
      </>} />
  </>;
}

export function CloudProjectLinks({ connections, session }: {
  connections: InfraConnectionPublicView[];
  session: Pick<InfraAgentSessionView, 'connectionId' | 'cdsProjectId' | 'gitRef'>;
}) {
  const links = projectLinks(connections, session);
  if (!links) return <span className="text-xs text-token-muted">原项目连接不可用，请重新授权后刷新。</span>;
  return <>
    <a className="inline-flex items-center gap-1 text-xs" target="_blank" rel="noreferrer" href={links.design}>设计出稿<ExternalLink size={12} /></a>
    <a className="inline-flex items-center gap-1 text-xs" target="_blank" rel="noreferrer" href={links.preview}
      title="打开 CDS 已部署的分支，尚未提交的修改不会显示">分支预览<ExternalLink size={12} /></a>
  </>;
}
