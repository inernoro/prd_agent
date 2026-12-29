import { lazy, Suspense } from 'react';
import { useSearchParams } from 'react-router-dom';
import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace } from '@/components/layout/AppShell';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';

import './perception/live.css';

const LivePerception = lazy(() => import('./perception/LivePerception'));

// 回放记录随播放器按需加载。取记录时保留路由初次加载的轮廓和工作区。
const PerceptionHistory = lazy(() => import('./perception/PerceptionHistory'));

export function PerceptionPage() {
  const [params] = useSearchParams();
  const history = params.get('view') === 'history';
  return (
    <AppShell
      active="perception"
      topbar={
        <TopBar
          left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '感知' }]} />}
          center={
            <nav className="monitor-view-nav ps-tabs" aria-label="感知数据来源">
              <Link aria-current={!history ? 'page' : undefined} to="/perception">
                实时感知
              </Link>
              <Link aria-current={history ? 'page' : undefined} to="/perception?view=history">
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
