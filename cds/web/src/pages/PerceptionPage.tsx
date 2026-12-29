import { lazy, Suspense } from 'react';
import { AppShell, Crumb, PaletteHint, TopBar, Workspace } from '@/components/layout/AppShell';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';

// 回放记录随播放器按需加载。取记录时保留路由初次加载的轮廓和工作区。
const PerceptionHistory = lazy(() => import('./perception/PerceptionHistory'));

export function PerceptionPage() {
  return (
    <AppShell
      active="perception"
      topbar={
        <TopBar
          left={<Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '感知' }]} />}
          right={<PaletteHint />}
        />
      }
    >
      <Workspace fluid className="cds-workspace--fill cds-workspace--bleed">
        <Suspense fallback={pageSkeletonForPath('/perception')}>
          <PerceptionHistory />
        </Suspense>
      </Workspace>
    </AppShell>
  );
}
