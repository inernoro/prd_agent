import type { InfraAgentSessionView } from '@/services/real/infraAgentSessions';
import type { InfraConnectionPublicView } from '@/services/real/infraConnections';

export const CLOUD_APP = 'map-cloud-app';

type Connection = Pick<InfraConnectionPublicView, 'id' | 'partner' | 'status' | 'projectId' | 'partnerBaseUrl' | 'workspaceOnly' | 'codeProjectId'>;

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
