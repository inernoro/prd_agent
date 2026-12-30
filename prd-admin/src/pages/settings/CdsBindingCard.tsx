import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Link2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { getSsoOptions } from '@/services';
import { useAuthStore } from '@/stores/authStore';
import { completeCdsBinding, getCdsBinding, getCdsHostedLoginStatus, startCdsBinding } from '@/services/real/auth';

const callbackMessages = new Map([
  ['cancelled', '已取消绑定。你可以重新选择 CDS 账号。'],
  ['denied', '无法验证此 CDS 账号。请重新选择账号。'],
  ['expired', '绑定验证已失效，请重新开始。'],
  ['unavailable', '暂时无法验证 CDS 账号，请稍后重试。'],
]);

const actionMessages: Record<string, string> = {
  CDS_BINDING_REAUTH: '验证已过期，请重新通过企业单点登录。',
  CDS_BINDING_PASSWORD: 'MAP 密码未通过验证，请检查后重试。',
  CDS_BINDING_LOCKED: '密码验证次数过多，请稍后重试。',
  CDS_BINDING_EXPIRED: '绑定验证已失效，请从账户管理重新开始。',
  CDS_BINDING_DENIED: '无法绑定此 CDS 账号，请选择其他账号后重试。',
  CDS_BINDING_UNAVAILABLE: '暂时无法验证 CDS 账号，请稍后重试。',
};

export function CdsBindingCard() {
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const logout = useAuthStore((state) => state.logout);
  const result = search.get('cdsBinding');
  const completion = useRef<ReturnType<typeof completeCdsBinding> | null>(null);
  const [binding, setBinding] = useState<{ eligible: boolean; linked: boolean; verification?: 'enterprise' | 'password' | 'enterprise_required' } | null>(null);
  const [editing, setEditing] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        if (result === 'complete') {
          completion.current ??= completeCdsBinding();
          const completed = await completion.current;
          if (!active) return;
          if (completed.success) {
            setBinding((current) => current ? { ...current, linked: true } : null);
            setEditing(false);
            setMessage('CDS 账号已绑定。下次可用一键登录。');
          } else {
            setMessage(actionMessages[completed.error?.code ?? ''] ?? '绑定未完成，请重新开始。');
          }
          return;
        }

        if (result) {
          const message = callbackMessages.get(result);
          if (message) setMessage(message);
          return;
        }

        const options = await getSsoOptions();
        const status = await getCdsHostedLoginStatus(options.success && options.data.cdsEnabled === true,
          options.success ? options.data.cdsProjectStatusUrl : undefined);
        if (!status.enabled || status.panelBinding || !active) return;
        const current = await getCdsBinding();
        if (!active || !current.success || !current.data.eligible) return;
        setBinding(current.data);
      } catch {
        if (active && result) setMessage('暂时无法验证 CDS 账号，请稍后重试。');
      } finally {
        if (active && result) {
          setSearch((currentSearch) => {
            const next = new URLSearchParams(currentSearch);
            next.delete('cdsBinding');
            return next;
          }, { replace: true });
        }
      }
    })();
    return () => { active = false; };
  }, [result, setSearch]);

  if (!binding?.eligible) {
    return message ? <p className="mb-5 text-[12px] text-token-primary" role="status">{message}</p> : null;
  }

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setMessage('');
    try {
      const response = await startCdsBinding(password);
      if (response.success) {
        window.location.assign(response.data.url);
        return;
      }
      if (response.error?.code === 'CDS_BINDING_REAUTH') {
        setBinding((current) => current ? { ...current, verification: 'enterprise_required' } : current);
      }
      setMessage(actionMessages[response.error?.code ?? ''] ?? '无法开始绑定，请稍后重试。');
    } catch {
      setMessage('无法开始绑定，请稍后重试。');
    } finally {
      setPassword('');
      setBusy(false);
    }
  }

  return (
    <GlassCard className="mb-5">
      <div className="mb-4 flex items-center gap-3">
        <div className="surface-action-accent flex h-8 w-8 items-center justify-center rounded-lg">
          <Link2 size={16} aria-hidden />
        </div>
        <div>
          <h2 className="text-[14px] font-bold text-token-primary">CDS 账号</h2>
          <p className="mt-0.5 text-[11px] text-token-muted">
            {binding.linked ? '已绑定。你可以绑定另一个 CDS 账号。' : '绑定后，可从 MAP 登录页一键登录。'}
          </p>
        </div>
      </div>
      {binding.verification === 'enterprise_required' ? (
        <Button type="button" size="sm" variant="secondary" onClick={() => {
          logout('manual');
          navigate('/login?' + new URLSearchParams({ returnUrl: '/settings?tab=account' }), { replace: true });
        }}>
          重新登录以验证 MAP 账号
        </Button>
      ) : editing ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={start}>
          {binding.verification !== 'enterprise' && <label className="grid gap-1 text-[12px] text-token-primary">
            当前 MAP 密码
            <input
              type="password"
              autoComplete="current-password"
              required
              maxLength={256}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="surface-inset rounded-lg px-3 py-2"
            />
          </label>}
          <Button type="submit" size="sm" disabled={busy || (binding.verification !== 'enterprise' && !password)}>{busy ? '正在验证…' : '继续选择 CDS 账号'}</Button>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => { setEditing(false); setPassword(''); }}>
            取消
          </Button>
        </form>
      ) : (
        <Button type="button" size="sm" variant="secondary" onClick={() => { setEditing(true); setMessage(''); }}>
          {binding.linked ? '绑定另一个账号' : '绑定 CDS 账号'}
        </Button>
      )}
      {message && <p className="mt-3 text-[12px] text-token-primary" role="status">{message}</p>}
    </GlassCard>
  );
}
