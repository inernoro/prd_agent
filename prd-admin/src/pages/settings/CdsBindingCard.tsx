import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Link2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { getSsoOptions } from '@/services';
import { completeCdsBinding, getCdsBinding, isCdsHostedLoginReady, startCdsBinding } from '@/services/real/auth';

const callbackMessages = new Map([
  ['cancelled', '已取消绑定。你可以重新选择 CDS 账号。'],
  ['denied', '无法验证此 CDS 账号。请重新选择账号。'],
  ['expired', '绑定验证已失效，请重新开始。'],
  ['unavailable', '暂时无法验证 CDS 账号，请稍后重试。'],
]);

const actionMessages: Record<string, string> = {
  CDS_BINDING_PASSWORD: 'MAP 密码未通过验证，请检查后重试。',
  CDS_BINDING_LOCKED: '密码验证次数过多，请稍后重试。',
  CDS_BINDING_EXPIRED: '绑定验证已失效，请从账户管理重新开始。',
  CDS_BINDING_DENIED: '无法绑定此 CDS 账号，请选择其他账号后重试。',
  CDS_BINDING_UNAVAILABLE: '暂时无法验证 CDS 账号，请稍后重试。',
};

export function CdsBindingCard() {
  const [search, setSearch] = useSearchParams();
  const result = search.get('cdsBinding');
  const openRequested = search.get('bindCds') === '1';
  const completion = useRef<ReturnType<typeof completeCdsBinding> | null>(null);
  const [binding, setBinding] = useState<{ eligible: boolean; linked: boolean } | null>(null);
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
            setBinding({ eligible: true, linked: true });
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
        if (!await isCdsHostedLoginReady(options.success && options.data.cdsEnabled === true) || !active) return;
        const current = await getCdsBinding();
        if (!active || !current.success || !current.data.eligible) return;
        setBinding(current.data);
        if (openRequested && !current.data.linked) setEditing(true);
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
  }, [openRequested, result, setSearch]);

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
            {binding.linked ? '已绑定。你可以绑定另一个 CDS 账号。' : '绑定后，可从本预览的登录页一键登录。'}
          </p>
        </div>
      </div>
      {editing ? (
        <form className="flex flex-wrap items-end gap-2" onSubmit={start}>
          <label className="grid gap-1 text-[12px] text-token-primary">
            当前 MAP 密码
            <input
              type="password"
              autoComplete="current-password"
              autoFocus={openRequested}
              required
              maxLength={256}
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              className="surface-inset rounded-lg px-3 py-2"
            />
          </label>
          <Button type="submit" size="sm" disabled={busy || !password}>{busy ? '正在验证…' : '继续选择 CDS 账号'}</Button>
          <Button type="button" size="sm" variant="secondary" disabled={busy} onClick={() => {
            setEditing(false);
            setPassword('');
            if (openRequested) setSearch((currentSearch) => {
              const next = new URLSearchParams(currentSearch);
              next.delete('bindCds');
              return next;
            }, { replace: true });
          }}>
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
