import { lazy, Suspense, useContext } from 'react';
import { useLocation } from 'react-router-dom';
import { AppShell, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { pageSkeletonForPath } from '@/components/skeletons/PageSkeletons';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { consoleAccountIdentity } from '@/lib/consoleIdentity';
import { Button } from '@/components/ui/button';
import { MotionLink } from '@/components/layout/RouteMotion';
import { ImprovementReport } from '@/components/improvements/ImprovementReport';
import { useImprovementData } from '@/components/improvements/useImprovementData';

const PublishMeasurements = lazy(() => import('@/components/improvements/PublishMeasurements')
  .then(m => ({ default: m.PublishMeasurements })));
const CurrentExperience = lazy(() => import('@/components/improvements/CurrentExperience')
  .then(m => ({ default: m.CurrentExperience })));

function Published({ canPublish }: { canPublish: boolean }) {
  const { search } = useLocation();
  const values = new URLSearchParams(search).getAll('revision');
  const selected = values.length === 1 && /^[1-9]\d{0,15}$/.test(values[0]) && Number.isSafeInteger(+values[0])
    ? +values[0] : undefined;
  const { data, busy, issue, refresh, loadMore, denied, unavailable } = useImprovementData();
  if (denied) return <p role="alert">{issue}</p>;
  if (!data) return issue ? <div className="space-y-3">
    <p role="alert">{issue}</p><Button variant="outline" onClick={refresh} disabled={!!busy}>重新读取</Button>
  </div> : pageSkeletonForPath('/improvements');
  return <ImprovementReport key={selected ?? 'home'} latest={data.latest} records={data.records}
    initialRevision={selected} revision={data.revision} more={!!data.nextBefore} loadingMore={busy === 'more'}
    loadMore={loadMore} refreshedAt={data.at} refresh={refresh} refreshing={busy === 'first'} issue={issue}
    publish={canPublish && <Suspense fallback={null}><PublishMeasurements onSaved={refresh} onDenied={unavailable} /></Suspense>}
    live={canPublish && <Suspense fallback={null}><CurrentExperience /></Suspense>} />;
}

export function ImprovementsPage() {
  const { status, pending, retry } = useContext(ConsoleAuthContext);
  const access = status?.improvementAccess;
  const identity = consoleAccountIdentity(status);
  return <AppShell active="improvements" topbar={<TopBar left={<Crumb items={[
    { label: 'CDS', href: '/project-list' }, { label: '持续优化' },
  ]} />} right={<MotionLink className="text-sm text-primary" to="/perf">平台性能</MotionLink>} />}>
    <Workspace fluid>
      {pending ? pageSkeletonForPath('/improvements') : !status ? <div className="space-y-3">
        <p role="alert">登录状态暂时无法确认。</p><Button variant="outline" onClick={retry}>重新确认</Button>
      </div> : !identity || (access !== 'publish' && access !== 'read')
        ? <p role="alert">当前会话无法查看持续优化。请使用已获准的控制台账户登录。</p>
        : <Published key={JSON.stringify([identity, access])} canPublish={access === 'publish'} />}
    </Workspace>
  </AppShell>;
}
