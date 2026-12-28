import type { InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import type { InfraConnectionPublicView } from '@/services/real/infraConnections';

export const CLOUD_APP = 'map-cloud-app';

// 失败的专用对话只读原草稿。项目、分支和工作卷的实际授权仍由服务端核验。
export function canInspectFailedDraft(session: InfraAgentSessionView) {
  return session.status === 'failed' && session.clientApp === CLOUD_APP && session.connectionId.startsWith('project-')
    && !!session.runtimeProfileId && !!session.cdsSessionId && session.toolPolicy === 'code-writable-confirm'
    && !session.activeTurnStartedAt && !session.manualTakeoverEnabled && !session.isArchived;
}

export function idleProjectLabel(session: Pick<InfraAgentSessionView, 'clientApp' | 'cdsSessionId'> | null, status: string) {
  if (session?.clientApp !== CLOUD_APP || status !== 'idle') return null;
  return session.cdsSessionId ? '可继续修改' : '等待需求';
}

type Connection = Pick<InfraConnectionPublicView, 'id' | 'partner' | 'status' | 'projectId' | 'partnerBaseUrl' | 'workspaceOnly' | 'codeProjectId'>;

type ProjectModel = { id: string; runtime: string; protocol: string; hasApiKey: boolean; baseUrl: string };

// 专用连接只接受已配对的模型，不能借用系统默认配置或只读巡检。
export function projectProfile<T extends ProjectModel>(id: string | null | undefined, profiles: T[]) {
  return profiles.find(p => p.id === id && p.runtime === 'claude-sdk'
    && p.protocol === 'anthropic' && p.hasApiKey && !!p.baseUrl) ?? null;
}

export function projectOrigin(connection: Connection) {
  if (connection.partner !== 'cds' || connection.status !== 'active' ||
    !/^[\w-][\w.-]*$/.test(connection.projectId)) return null;
  try {
    const url = new URL(connection.partnerBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function projectLinks(connections: Connection[], session: Pick<InfraAgentSessionView, 'connectionId' | 'cdsProjectId' | 'gitRef'>) {
  const match = connections.find(c => c.id === session.connectionId && c.projectId === session.cdsProjectId);
  const origin = match && projectOrigin(match);
  if (!origin || !match) return null;
  const app = match.codeProjectId ?? session.cdsProjectId;
  if (!/^[\w-][\w.-]*$/.test(app)) return null;
  const design = new URL('/design', origin);
  design.searchParams.set('project', app);
  design.searchParams.set('panel', 'skills');
  const preview = new URL('/branches/' + encodeURIComponent(app), origin);
  if (session.gitRef) preview.searchParams.set('focusRef', session.gitRef);
  return { design: design.href, preview: preview.href };
}

export function projectSource(repository: string, ref: string) {
  const slug = repository.trim().replace(/^https:\/\/github\.com\//, '').replace(/\/$/, '').replace(/\.git$/, '');
  const branch = ref.trim();
  if (!/^[\w-][\w.-]*\/[\w-][\w.-]*$/.test(slug) || slug.includes('..') ||
      !/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,199}$/.test(branch) ||
      /\.\.|\/\.|\/\/|\.lock(?:\/|$)|[/.]$/.test(branch)) return null;
  return { gitRepository: slug, gitRef: branch };
}
