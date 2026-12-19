import { useEffect, useState } from 'react';
import { apiRequest, ApiError } from '@/lib/api';
import type { IdeaCommand, IdeaReceipt, IdeaStatus } from '../../../../src/shared/idea-flow';

type WithoutRequest<C> = C extends IdeaCommand ? Omit<C, 'requestId'> : never;
export type IdeaInput = WithoutRequest<IdeaCommand>;
export type IdeaProject = { id: string; name: string; aliasName?: string; mirror?: unknown };
export type IdeaProjectList = { projects: IdeaProject[]; workspaceDemoProjectId?: string | null };

export const ideasPath = (projectId: string) => `/api/projects/${encodeURIComponent(projectId)}/ideas`;
export const projectLabel = (project: IdeaProject) => project.aliasName || project.name || project.id;
export const ideaProjects = (data?: IdeaProjectList) => (data?.projects ?? []).filter(project => !project.mirror);

export const dateLabel = (at?: string) => at ? new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
}).format(new Date(at)) : '';

/** 状态色只用主题 token：停滞和等纠偏是要人管的，等审查是轮到流程负责人。 */
export const statusTone: Record<IdeaStatus, string> = {
  normal: 'border-border text-muted-foreground',
  stalled: 'border-bad/40 bg-bad-soft text-bad',
  closing: 'border-warn/40 bg-warn-soft text-warn',
  reviewing: 'border-info/40 bg-info-soft text-info',
  directive: 'border-warn/40 bg-warn-soft text-warn',
  paused: 'border-border bg-muted text-muted-foreground',
  live: 'border-ok/40 bg-ok-soft text-ok',
};

export function ideaError(error: unknown): string {
  if (error instanceof ApiError && error.status === 404) return '无法读取这个项目或想法，请确认已获授权。';
  if (error instanceof ApiError) return error.message || `请求失败（HTTP ${error.status}）`;
  return '暂时无法连接 CDS，请检查连接后重试';
}

export function newRequestId(): string {
  const random = typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `web-${random}`;
}

export async function sendIdeaCommand(projectId: string, input: IdeaInput, requestId: string): Promise<IdeaReceipt> {
  return apiRequest<IdeaReceipt>(`${ideasPath(projectId)}/commands`, {
    method: 'POST', body: { ...input, requestId }, retryTransient: false,
  });
}

type Read<T> = { key: string; data?: T; error?: string };
export function useIdeaRead<T>(path: string | null, reload: number): { data?: T; error?: string; loading: boolean } {
  const [state, setState] = useState<Read<T>>({ key: '' });
  const key = `${path ?? ''}\n${reload}`;
  useEffect(() => {
    if (path === null) return;
    const controller = new AbortController();
    void apiRequest<T>(path, { signal: controller.signal, headers: { 'X-CDS-Poll': 'true' } })
      .then(data => { if (!controller.signal.aborted) setState({ key, data }); })
      .catch(error => { if (!controller.signal.aborted) setState({ key, error: ideaError(error) }); });
    return () => controller.abort();
  }, [path, key]);
  if (path === null) return { loading: false };
  if (state.key === key) return { data: state.data, error: state.error, loading: false };
  return { data: state.key.startsWith(`${path}\n`) ? state.data : undefined, loading: true };
}
