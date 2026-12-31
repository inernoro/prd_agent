import { useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { useAuthStore } from '@/stores/authStore';
import { endView } from '@/services/real/accountSafety';
import { toast } from '@/lib/toast';

export function closeViewingSession() {
  if (!useAuthStore.getState().user?.viewing) return;
  const warn = () => toast.error('本机已退出，未收到服务端确认。查看权限最迟在 15 分钟后失效。');
  void endView().then(r => { if (!r.success) warn(); }).catch(warn);
}

export function ViewingNotice() {
  const user = useAuthStore(s => s.user);
  const viewing = user?.viewing;
  const navigate = useNavigate();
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
  return <aside className="fixed inset-x-0 top-0 z-[1100] flex flex-wrap items-center justify-center gap-2 bg-token-card px-3 py-2 text-[13px] text-token-primary shadow-md" role="status">
    <span className="break-all">只读查看 · 发起人 {viewing.actorId} · 当前身份 {user?.displayName} · {new Date(viewing.expiresAt).toLocaleTimeString()} 到期</span>
    <Button size="sm" variant="secondary" onClick={() => {
      closeViewingSession();
      useAuthStore.getState().logout('manual');
      navigate('/login', { replace: true });
    }}>退出查看并重新登录</Button>
  </aside>;
}
