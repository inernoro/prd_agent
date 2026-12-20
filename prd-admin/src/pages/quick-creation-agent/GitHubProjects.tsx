import { useEffect, useState } from 'react';
import { Check, GitBranch, Plus, RefreshCw } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ListRow } from '@/components/design/ListPage';
import { MapSpinner } from '@/components/ui/VideoLoader';
import type { InfraConnectionPublicView } from '@/services/real/infraConnections';
import { getProjectSource, type InfraAgentRuntimeProfileView, type InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import { projectOrigin, projectProfile, projectSource } from '../cds-agent/cloudProject';
import { useProjectConfig, useProjectList } from '../cds-agent/ProjectMenu';

export type ProjectChoice = {
  connection: InfraConnectionPublicView;
  profile: InfraAgentRuntimeProfileView;
  source: NonNullable<ReturnType<typeof projectSource>>;
  session?: InfraAgentSessionView;
  canCreate: boolean;
};

type Props = { userId: string; choice?: ProjectChoice; pick: (choice?: ProjectChoice) => void };

// 文档授权只允许读取。写代码时始终从当前用户配对的 CDS 项目出发，不接受文档选择器传入的仓库或分支。
export function GitHubProjects({ userId, choice, pick }: Props) {
  const { config, error, retry } = useProjectConfig();
  const [selected, setSelected] = useState('');
  const projects = config?.connections.filter(c => !c.workspaceOnly && projectOrigin(c)) ?? [];
  const connection = projects.find(c => c.id === selected) ?? projects[0];
  const profile = config && projectProfile(connection?.codeRuntimeProfileId, config.profiles);
  return <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-5 py-2 text-sm max-md:px-3" data-qc="github-projects">
    {error ? <Button onClick={retry}>项目授权读取失败，重新读取</Button>
      : !config ? <span role="status" className="flex items-center gap-2"><MapSpinner size={16} />正在核对项目授权</span>
        : !connection ? <p role="status">还没有授权开发的项目。请先在基础设施服务中连接 CDS 编程项目。也可以切换到「用文档创作」读取仓库文档。</p>
          : <>
            <p className="leading-6 text-token-secondary">只在已授权的开发分支上工作。发送需求后先看草稿和改动，确认后才提交。</p>
            <label className="flex min-w-0 shrink-0 items-center gap-3">项目
              <select aria-label="选择开发项目" value={connection.id}
                className="min-h-11 min-w-0 flex-1 truncate rounded-lg border border-token-subtle bg-transparent px-3"
                onChange={e => { pick(); setSelected(e.target.value); }}>
                {projects.map(c => <option key={c.id} value={c.id}>{c.codeProjectId ?? c.projectId} · {c.partnerName}</option>)}
              </select>
            </label>
            {profile ? <ProjectBranch key={connection.id} connection={connection} profile={profile}
              userId={userId} choice={choice} pick={pick} />
              : <p role="alert">这个项目的编程模型还不可用，请联系项目管理员检查授权。</p>}
          </>}
  </div>;
}

function ProjectBranch({ connection, profile, userId, choice, pick }: Props & Pick<ProjectChoice, 'connection' | 'profile'>) {
  const [target, setTarget] = useState<ProjectChoice>();
  const [failure, setFailure] = useState('');
  const [attempt, setAttempt] = useState(0);
  const list = useProjectList(userId);
  useEffect(() => {
    let current = true;
    void getProjectSource(connection.id).then(result => {
      if (!current) return;
      if (!result.success) throw new Error();
      const { gitRepository, gitRef, available } = result.data;
      const source = projectSource(gitRepository ?? '', gitRef ?? '');
      if (!source || !source.gitRef.startsWith('codex/')) {
        setFailure('请先在 CDS 为这个项目绑定 GitHub 仓库和独立的 codex/ 开发分支。');
      } else {
        // 编程池更换容器时可能暂不可用，历史对话仍是查看回收结果的入口。
        const next = { connection, profile, source, canCreate: available === true };
        setTarget(next);
        pick(next);
      }
    }).catch(() => { if (current) setFailure('没能读取仓库和分支，请检查 CDS 项目授权后重试。'); });
    return () => { current = false; };
  }, [attempt, connection, profile, pick]);
  if (failure) return <div className="flex flex-wrap items-center gap-2" role="alert">
    {failure}<Button size="sm" onClick={() => { setFailure(''); setAttempt(n => n + 1); }}><RefreshCw size={14} />重试</Button>
  </div>;
  if (!target) return <span role="status" className="flex items-center gap-2"><MapSpinner size={16} />正在读取仓库和分支</span>;
  const { gitRepository, gitRef } = target.source;
  const sessions = list.items.filter(s => s.connectionId === connection.id && s.cdsProjectId === connection.projectId
    && s.runtimeProfileId === profile.id && s.toolPolicy === 'code-writable-confirm'
    && s.gitRepository === gitRepository && s.gitRef === gitRef);
  return <>
    <div className="grid shrink-0 grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-2 border-b border-token-subtle pb-4">
      <span className="text-token-secondary">仓库</span><strong className="break-all">{gitRepository}</strong>
      <span className="text-token-secondary">分支</span>
      <span className="flex items-start gap-1.5 break-all"><GitBranch className="mt-0.5 shrink-0" size={15} />{gitRef}</span>
    </div>
    <div aria-label="项目对话">
      {target.canCreate ? <ListRow title={<span className="flex items-center gap-2"><Plus size={16} />新建开发对话</span>}
        selected={!choice?.session} trailing={!choice?.session && <Check size={16} />} onClick={() => pick(target)} />
        : <div className="flex flex-wrap items-center gap-2 py-2 text-token-secondary" role="status">
          <span>编程服务暂不可用，暂时不能新建。可打开原对话查看草稿和恢复进度。</span>
          <Button size="sm" onClick={() => { pick(); setTarget(undefined); setAttempt(n => n + 1); }}>
            <RefreshCw size={14} />重新检查
          </Button>
        </div>}
      {list.error ? <Button onClick={list.reload}>重新读取历史对话</Button> : list.loading
        ? <span className="p-2 text-token-secondary" role="status">正在读取历史对话</span>
        : sessions.map(session => <ListRow key={session.id} title={session.title}
            selected={choice?.session?.id === session.id} trailing={choice?.session?.id === session.id && <Check size={16} />}
            meta={['继续对话', new Date(session.updatedAt).toLocaleString('zh-CN'), session.activeTurnStartedAt ? '修改中' : undefined]}
            onClick={() => pick({ ...target, session })} />)}
    </div>
  </>;
}
