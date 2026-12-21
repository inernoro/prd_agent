import { useEffect, useState } from 'react';
import { ArrowRight, CircleCheck, Eye, EyeOff, Github, KeyRound, Loader2 } from 'lucide-react';
import { useLocation } from 'react-router-dom';
import { CdsGem } from '@/components/brand/CdsGem';
import { MotionLink } from '@/components/layout/RouteMotion';
import { Button } from '@/components/ui/button';
import { ApiError, apiRequest, type CdsPublicUser } from '@/lib/api';

interface Invitation {
  username: string;
  recovery: boolean;
  providers: { github: boolean; google: boolean };
}

function invalidLink(error: unknown): boolean {
  return error instanceof ApiError && (error.body as { code?: string } | null)?.code === 'invalid_invitation';
}

export function AccountActivationPage(): JSX.Element {
  const { hash } = useLocation();
  const invitation = new URLSearchParams(hash.slice(1)).get('invite') ?? '';
  return <Activation key={invitation} invitation={invitation} />;
}

function Activation({ invitation }: { invitation: string }): JSX.Element {
  const [account, setAccount] = useState<Invitation | null>(null);
  const [unavailable, setUnavailable] = useState<'invalid' | 'retry' | null>(invitation ? null : 'invalid');
  const [attempt, setAttempt] = useState(0);
  const [password, setPassword] = useState('');
  const [visible, setVisible] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; suggestLogin?: boolean } | null>(null);
  const [activated, setActivated] = useState('');

  useEffect(() => {
    if (!invitation) return;
    const ctrl = new AbortController();
    setUnavailable(null);
    void apiRequest<Invitation>('/api/auth/invitations/preview', {
      method: 'POST', body: { invitation }, signal: ctrl.signal,
    }).then(result => {
      if (!ctrl.signal.aborted) setAccount(result);
    }).catch(reason => {
      if (!ctrl.signal.aborted) setUnavailable(invalidLink(reason) ? 'invalid' : 'retry');
    });
    return () => ctrl.abort();
  }, [invitation, attempt]);

  async function activate(provider?: 'github' | 'google'): Promise<void> {
    if (!account || busy) return;
    setError(null);
    setBusy(true);
    try {
      if (provider) {
        const result = await apiRequest<{ authorizationUrl: string }>(`/api/auth/external/${provider}/start`, {
          method: 'POST', body: { purpose: 'activate', invitation },
        });
        const url = new URL(result.authorizationUrl);
        if (url.origin !== (provider === 'github' ? 'https://github.com' : 'https://accounts.google.com')) throw new Error();
        window.location.assign(url.toString());
        return;
      }
      const { user } = await apiRequest<{ user: CdsPublicUser }>('/api/auth/invitations/activate', {
        method: 'POST', body: { invitation, password },
      });
      setPassword('');
      setActivated(user.username || user.githubLogin || account.username);
      window.history.replaceState(window.history.state, '', window.location.pathname);
    } catch (reason) {
      if (invalidLink(reason)) setUnavailable('invalid');
      else if (provider) setError({ message: '无法打开第三方登录，请稍后重试或使用新密码。' });
      else if (reason instanceof ApiError && reason.status === 400 && !reason.transient) {
        // The server rejected the new password before consuming the invitation.
        const message = (reason.body as { error?: unknown } | null)?.error;
        setError({ message: typeof message === 'string' && message.trim() ? message : '请检查新密码后重试。' });
      } else {
        setError({ message: '无法确认是否已激活，请用新密码尝试登录。如仍无法登录，请重新打开邀请链接。', suggestLogin: true });
      }
      setBusy(false);
    }
  }

  const recovery = account?.recovery;
  return (
    <main className="flex h-dvh flex-col overflow-y-auto bg-background px-4 py-8 text-foreground">
      <section className="m-auto w-full max-w-md space-y-6 rounded-2xl border border-border bg-card p-6 shadow-sm sm:p-9">
        <div className="flex items-center gap-2 font-semibold"><CdsGem className="size-7" />Cloud Dev Suite</div>
        {unavailable ? <>
          <h1 className="text-2xl font-semibold">{unavailable === 'invalid' ? '此链接已失效' : '暂时无法核对邀请'}</h1>
          {unavailable === 'invalid' ? <p className="text-base leading-relaxed text-muted-foreground" role="alert">
            链接无效、已使用或已过期。如果还没有激活账号，请联系管理员获取新链接。
          </p> : <Button onClick={() => setAttempt(n => n + 1)}>重新加载</Button>}
          <a href="/login" className="block text-sm underline underline-offset-4">前往登录</a>
        </> : !account ? (
          <p className="flex items-center gap-2 text-muted-foreground" role="status"><Loader2 className="size-5 animate-spin" />正在核对邀请…</p>
        ) : <>
          <h1 className="flex items-center gap-2 text-2xl font-semibold tracking-tight" aria-live="polite">
            {activated ? <><CircleCheck className="size-7 text-ok-ink" />{recovery ? '账号已恢复' : '账号已激活'}</> : recovery ? '恢复 CDS 账号' : '激活 CDS 账号'}
          </h1>
          <div className="space-y-1.5">
            <p className="text-sm text-muted-foreground">你的登录用户名</p>
            <strong className="block select-all break-all font-mono text-2xl font-semibold">{activated || account.username}</strong>
          </div>
          {activated ? <>
            <p className="text-base leading-relaxed">新密码已生效。下次登录 CDS 时，请使用上面的用户名和刚设置的密码。</p>
            <Button asChild className="h-11 w-full text-base"><MotionLink to="/project-list" replace>进入项目列表<ArrowRight /></MotionLink></Button>
          </> : <>
            <form className="space-y-5" onSubmit={event => { event.preventDefault(); void activate(); }}>
              <input type="hidden" name="username" autoComplete="username" value={account.username} />
              <div className="space-y-2">
                <label htmlFor="activation-password" className="text-base font-medium">设置新密码</label>
                <div className="relative">
                  <input id="activation-password" name="password" type={visible ? 'text' : 'password'} required minLength={8}
                    maxLength={512} autoComplete="new-password" placeholder="输入新密码，至少 8 位" aria-describedby="activation-help"
                    className="h-12 w-full rounded-lg border border-input bg-background pl-3 pr-12 text-base focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    value={password} disabled={busy} onChange={event => setPassword(event.target.value)} />
                  <button type="button" className="absolute right-1 top-1 grid size-10 place-items-center rounded-md text-muted-foreground hover:bg-muted"
                    aria-label={visible ? '隐藏新密码' : '显示新密码'} onClick={() => setVisible(value => !value)}>
                    {visible ? <EyeOff /> : <Eye />}
                  </button>
                </div>
                <p id="activation-help" className="text-sm leading-6 text-muted-foreground">
                  这里输入的就是你的新密码。{recovery ? '恢复' : '激活'}后，用上面的用户名和这个密码登录 CDS。
                </p>
              </div>
              {error && <p role="alert" className="text-sm text-destructive">
                {error.message}{error.suggestLogin && <> <a className="underline" href="/login">前往登录</a></>}
              </p>}
              <Button type="submit" className="h-11 w-full text-base" disabled={busy}>
                {busy && <Loader2 className="animate-spin" />}{recovery ? '保存新密码并恢复账号' : '设置密码并激活账号'}
              </Button>
            </form>
            {account.providers.github || account.providers.google ? (
              <details className="border-t border-border pt-4 text-sm">
                <summary className="cursor-pointer text-muted-foreground">{recovery ? '其他恢复方式' : '其他激活方式'}</summary>
                <div className="mt-3 grid gap-2">
                  {account.providers.github && <Button variant="outline" disabled={busy} onClick={() => void activate('github')}><Github />使用 GitHub</Button>}
                  {account.providers.google && <Button variant="outline" disabled={busy} onClick={() => void activate('google')}><KeyRound />使用 Google</Button>}
                </div>
              </details>
            ) : null}
          </>}
        </>}
      </section>
    </main>
  );
}
