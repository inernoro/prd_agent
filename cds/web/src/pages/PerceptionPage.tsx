import { lazy, Suspense } from 'react';
import { useSearchParams } from 'react-router-dom';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { resolveScopedProjectId, useAccessibleProjects, useGlobalProjectScope } from '@/lib/globalProjectScope';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';

import './perception/live.css';

const LivePerception = lazy(() => import('./perception/LivePerception'));

// 回放记录随播放器按需加载。取记录时保留路由初次加载的轮廓和工作区。
const PerceptionHistory = lazy(() => import('./perception/PerceptionHistory'));

export function PerceptionPage() {
  const [params, setParams] = useSearchParams();
  const globalProjectScope = useGlobalProjectScope();
  const activeProjectId = resolveScopedProjectId(params.get('project'), globalProjectScope);
  const { projects, loading } = useAccessibleProjects();
  const history = params.get('view') === 'history';
  const tabHref = (isHistory: boolean): string => {
    const next = new URLSearchParams();
    if (isHistory) next.set('view', 'history');
    if (activeProjectId) next.set('project', activeProjectId);
    const query = next.toString();
    return query ? `/perception?${query}` : '/perception';
  };
  return (
    <AppShell
      active="perception"
      topbar={
        <TopBar
          left={
            <Crumb
              items={[
                { label: 'CDS', href: '/project-list' },
                { label: '感知' },
                {
                  label: '',
                  dropdown: (
                    <TopBarProjectSwitcher
                      ariaLabel="感知项目"
                      value={activeProjectId}
                      projects={projects}
                      loading={loading}
                      onChange={(next) => {
                        const q = new URLSearchParams(params);
                        if (next) q.set('project', next);
                        else q.delete('project');
                        setParams(q, { replace: true });
                      }}
                    />
                  ),
                },
              ]}
            />
          }
          center={
            <nav className="monitor-view-nav ps-tabs" aria-label="感知数据来源">
              <Link aria-current={!history ? 'page' : undefined} to={tabHref(false)}>
                实时感知
              </Link>
              <Link aria-current={history ? 'page' : undefined} to={tabHref(true)}>
                部署回放
              </Link>
            </nav>
          }
          right={<PaletteHint />}
        />
      }
    >
      <Workspace fluid className="cds-workspace--fill cds-workspace--bleed">
        <Suspense fallback={pageSkeletonForPath('/perception')}>
          {history ? <PerceptionHistory /> : <LivePerception />}
        </Suspense>
      </Workspace>
    </AppShell>
  );
}
