import { useEffect, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import { useResolvedThemeMode } from '@/stores/mobileThemeStore';
import { applyDocumentThemeMode } from '@/lib/themeTransition';
import { Button } from '@/components/design/Button';
import { EmptyState, ListRow, Pager } from '@/components/design/ListPage';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { getAdminAuthzMe, getAdminGroups } from '@/services';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { useAuthStore } from '@/stores/authStore';
import { endSession, endView } from '@/services/real/accountSafety';
import { toast } from '@/lib/toast';

export async function closeAccountSession() {
  const { user, sessionKey, authSessionEpoch } = useAuthStore.getState();
  if (!user?.viewing && !sessionKey?.startsWith('map-')) return true;
  const warn = () => toast.error(user?.viewing
    ? '本机已退出，未收到服务端确认。查看权限最迟在 15 分钟后失效。'
    : '本机已退出，未收到服务端撤销确认。如有疑虑请联系管理员。');
  const confirmed = await (user?.viewing ? endView() : endSession()).then(r => r.success).catch(() => false);
  if (useAuthStore.getState().authSessionEpoch !== authSessionEpoch) return false;
  if (!confirmed) warn();
  return true;
}

export function ViewingNotice() {
  const user = useAuthStore(s => s.user);
  const viewing = user?.viewing;
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const theme = useResolvedThemeMode();
  // The normal application shell is deliberately unmounted during a viewing grant.
  useEffect(() => {
    if (!applyDocumentThemeMode(theme, pathname)) return;
    return () => document.documentElement.removeAttribute('data-theme');
  }, [theme, pathname]);
  const [leaving, setLeaving] = useState(false);
  const [page, setPage] = useState(1);
  const [groups, setGroups] = useState<{ id: string; name: string; count: number }[]>([]);
  const [pages, setPages] = useState(0);
  const [status, setStatus] = useState('正在核对查看权限');
  const [busy, setBusy] = useState(true);
  useEffect(() => {
    if (!user || !viewing || leaving) return;
    let active = true;
    setGroups([]);
    setBusy(true);
    setStatus('正在核对查看权限');
    async function load() {
      const me = await getAdminAuthzMe();
      if (!active) return;
      if (!me.success || me.data.userId !== user?.userId) {
        setStatus('未能确认当前身份，请退出查看后重新登录。');
        return;
      }
      if (!hasEffectivePermission(me.data.effectivePermissions, 'groups.read')) {
        setStatus('当前身份没有查看群组的权限。');
        return;
      }
      setStatus('正在读取群组');
      const res = await getAdminGroups({ page, pageSize: 20 });
      if (!active) return;
      if (!res.success) {
        setStatus('未能读取群组，请退出后重新核对权限。');
        return;
      }
      setGroups(res.data.items.map(g => ({ id: g.groupId, name: g.groupName, count: g.memberCount })));
      setPages(Math.ceil(res.data.total / 20));
      setStatus(res.data.items.length ? '' : '当前身份没有可查看的群组。');
    }
    void load().catch(() => { if (active) setStatus('读取中断，请退出查看后重试。'); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [viewing, user?.userId, leaving, page]);
  useEffect(() => {
    if (!viewing) return;
    const timer = window.setTimeout(() => {
      if (useAuthStore.getState().user?.viewing?.operationId !== viewing.operationId) return;
      useAuthStore.getState().logout('manual');
      navigate('/login', { replace: true });
    }, Math.max(0, viewing.expiresAt - Date.now()));
    return () => window.clearTimeout(timer);
  }, [navigate, viewing]);
  if (!viewing) return null;
  return <main className="mx-auto flex h-dvh max-w-4xl flex-col gap-4 px-4 py-5 text-token-primary">
    {/* PageHeader always mounts the personal tutorial loader, which a viewing grant cannot access. */}
    <header className="flex shrink-0 flex-wrap items-center justify-between gap-2 md:min-h-10">
      <h1 className="text-[18px] font-semibold leading-7">只读查看</h1>
      <Button size="sm" variant="primary" className="max-md:min-h-11" disabled={leaving} onClick={async () => {
        setLeaving(true);
        if (!await closeAccountSession()) return;
        useAuthStore.getState().logout('manual');
        navigate('/login', { replace: true });
      }}>{leaving ? <><MapSpinner size={14} />正在退出</> : '退出查看并重新登录'}</Button>
    </header>
    <div className="flex flex-wrap gap-x-6 gap-y-2 break-all text-sm">
      <span>发起人 {viewing.actorId}</span>
      <span>当前身份 {user?.displayName}（{user?.userId}）</span>
      <span className="text-token-muted">{new Date(viewing.expiresAt).toLocaleTimeString()} 到期</span>
    </div>
    <h2 className="text-sm font-semibold">可查看的群组</h2>
    {busy && !leaving && <div className="flex items-center gap-2 text-sm" role="status"><MapSpinner size={14} />{status}</div>}
    {!busy && status && <EmptyState title={status} />}
    {!busy && !status && <div className="min-h-0 flex-1 overflow-auto">
      {groups.map(g => <ListRow key={g.id} title={g.name} meta={[g.id]} trailing={g.count + ' 位成员'} />)}
    </div>}
    {!busy && !status && pages > 1 && <Pager page={page} totalPages={pages} onChange={setPage} />}
  </main>;
}
