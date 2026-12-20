import { MotionLink as Link } from '@/components/layout/RouteMotion';
import { useContext, useEffect, useRef } from 'react';
import { ConsoleAuthContext } from '@/lib/consoleAuthContext';
import { useLocation } from 'react-router-dom';
import { readStatusLocation } from '@/lib/statusHome';

const views = [
  { value: 'home', label: '监控总览' },
  { value: 'catalog', label: '监控列表' },
  { value: 'history', label: '处理记录' },
  { value: 'owner', label: '监控管理' },
] as const;

/** Monitoring subnavigation stays inside the native CDS shell on every route phase. */
export function MonitorViewNav(): JSX.Element {
  const { status } = useContext(ConsoleAuthContext);
  const { search } = useLocation();
  const { view } = readStatusLocation(new URLSearchParams(search));
  const active = new URLSearchParams(search).get('view') === 'healing' ? 'healing'
    : view === 'all' ? 'owner' : view === 'detail' ? 'catalog' : view;
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const menu = nav.current;
    if (menu && menu.scrollWidth > menu.clientWidth) {
      menu.querySelector('[aria-current=page]')?.scrollIntoView({ inline: 'center', block: 'nearest' });
    }
  }, [active, status?.healingAccess, status?.improvementAccess]);
  return (
    <nav ref={nav} className="monitor-view-nav" aria-label="监控视图">
      {views.map(({ value, label }) => (
        <Link
          key={value}
          to={{ pathname: '/status', search: value === 'home' ? '' : `?view=${value}` }}
          aria-current={active === value ? 'page' : undefined}
        >
          {label}
        </Link>
      ))}
      {status?.healingAccess && <Link to="/status?view=healing" aria-current={active === 'healing' ? 'page' : undefined}>自愈中心</Link>}
      {status?.improvementAccess && <Link to="/improvements">持续优化</Link>}
    </nav>
  );
}
