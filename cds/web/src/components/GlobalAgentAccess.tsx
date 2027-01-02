import { lazy, Suspense, useEffect, useState } from 'react';
import { Bot } from 'lucide-react';
import { useLocation } from 'react-router-dom';

import type { AgentProjectOption } from '@/components/SkillDownloadDialog';
import {
  OPEN_AGENT_ACCESS_EVENT,
  resolveAgentPageContext,
  type AgentPageContextId,
} from '@/lib/agent-onboarding';
import { ApiError, apiRequest, isChildPreviewCdsInstance } from '@/lib/api';

const SkillDownloadDialog = lazy(() => import('@/components/SkillDownloadDialog')
  .then(({ SkillDownloadDialog }) => ({ default: SkillDownloadDialog })));

type AgentProjectsResponse = {
  canManageProjects?: boolean;
  projects?: Array<{
    id: string;
    name?: string;
    aliasName?: string | null;
    slug?: string;
    githubRepoFullName?: string;
    branchCount?: number;
    runningBranchCount?: number;
    runningServiceCount?: number;
    agentProfile?: {
      role: string;
      experience: string;
      skills?: string[];
      cardTitle?: string;
      declaredAt?: string;
    };
  }>;
};

const STANDALONE_PATHS = new Set(['/', '/login', '/auth/sso', '/preview-preparing', '/hello']);

/**
 * 全站 Agent 接入控制器。
 *
 * 控制台页面使用左侧栏入口；登录、SSO 回调和首页没有控制台壳层，因此补充固定入口。
 * 两种入口都通过同一个事件打开同一个弹窗，避免页面各自复制接入协议和安全边界。
 */
export function GlobalAgentAccess(): JSX.Element {
  const routerLocation = useLocation();
  const [canManage, setCanManage] = useState(false);
  // 首次打开才下载；关闭后保留面板内的选择和焦点恢复逻辑。
  const [dialog, setDialog] = useState<'idle' | 'open' | 'closed'>('idle');
  const open = dialog === 'open';
  const [requestedContextId, setRequestedContextId] = useState<AgentPageContextId | undefined>(undefined);
  const [projects, setProjects] = useState<AgentProjectOption[] | null>(null);
  const [projectsError, setProjectsError] = useState('');
  const [projectsRequest, setProjectsRequest] = useState(0);
  const currentLocation = typeof window === 'undefined'
    ? routerLocation
    : {
        pathname: window.location.pathname,
        search: window.location.search,
        hash: window.location.hash,
      };
  const context = resolveAgentPageContext(currentLocation, requestedContextId);
  const showFloatingEntry = STANDALONE_PATHS.has(currentLocation.pathname);

  useEffect(() => {
    const openAgentAccess = (event: Event): void => {
      const detail = (event as CustomEvent<{ contextId?: AgentPageContextId }>).detail;
      setRequestedContextId(detail?.contextId);
      setDialog('open');
    };
    window.addEventListener(OPEN_AGENT_ACCESS_EVENT, openAgentAccess);
    return () => window.removeEventListener(OPEN_AGENT_ACCESS_EVENT, openAgentAccess);
  }, []);

  useEffect(() => {
    if (!open) return undefined;
    const ctrl = new AbortController();
    setProjects(null);
    setCanManage(false);
    setProjectsError('');
    apiRequest<AgentProjectsResponse>('/api/projects', { signal: ctrl.signal })
      .then((data) => {
        if (ctrl.signal.aborted) return;
        if (!Array.isArray(data.projects)) throw new Error('Invalid projects response');
        setCanManage(data.canManageProjects === true);
        setProjects(data.projects.map((project) => ({
          id: project.id,
          name: project.aliasName || project.name || project.slug || project.id,
          slug: project.slug || project.id,
          githubRepoFullName: project.githubRepoFullName,
          branchCount: project.branchCount,
          runningBranchCount: project.runningBranchCount,
          runningServiceCount: project.runningServiceCount,
          agentProfile: project.agentProfile,
        })));
      })
      .catch((err: unknown) => {
        if (ctrl.signal.aborted || (err as DOMException)?.name === 'AbortError') return;
        setProjects([]);
        // Anonymous onboarding can request a first project without reading existing projects.
        // An explicit page project still remains unavailable in the dialog until resolved.
        setProjectsError(err instanceof ApiError && err.status === 401
          ? ''
          : '项目范围暂时无法确认，请重新读取；尚未生成接入口令。');
      });
    return () => ctrl.abort();
  }, [open, projectsRequest]);

  useEffect(() => {
    setRequestedContextId(undefined);
    setDialog(current => current === 'idle' ? current : 'closed');
  }, [routerLocation.pathname, routerLocation.search, routerLocation.hash]);

  const handleOpenChange = (nextOpen: boolean): void => {
    setDialog(nextOpen ? 'open' : 'closed');
    if (!nextOpen) setRequestedContextId(undefined);
  };

  return (
    <>
      {showFloatingEntry ? (
        <button
          type="button"
          className="cds-agent-access-floating"
          onClick={() => {
            setRequestedContextId(context.id);
            setDialog('open');
          }}
          data-agent-action="connect"
          data-agent-context={context.id}
          data-agent-page={context.pagePath}
          data-preview-instance={isChildPreviewCdsInstance() ? 'true' : 'false'}
          aria-label="接入 Agent"
        >
          <Bot />
          <span>接入 Agent</span>
        </button>
      ) : null}
      {dialog !== 'idle' && (
        <Suspense fallback={open ? <span role="status" className="sr-only">正在打开 Agent 接入</span> : null}>
          <SkillDownloadDialog
            open={open}
            onOpenChange={handleOpenChange}
            canManage={canManage}
            projects={projects || []}
            projectsLoading={projects === null}
            projectsError={projectsError}
            onReloadProjects={() => setProjectsRequest((value) => value + 1)}
            context={context}
          />
        </Suspense>
      )}
    </>
  );
}
