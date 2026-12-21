import { useEffect, useRef, useState } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { ArrowLeft, ArrowRight, Volume2, VolumeX } from 'lucide-react';
import { getHealth } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { resolveMapHomeHref, usePlatformMapHome } from '@/lib/mapNavigation';
import { cdsLoginError, cdsRetryPath, gatewayAuthPath, useGatewayCds } from '@/lib/gatewayCds';
import { ConsciousnessScene } from '@/components/entry/ConsciousnessScene';
import { EntryAudio } from '@/components/entry/entryAudio';
import { gatewayLoginDestination, markQuickstartArrival } from '@/components/entry/quickstartArrival';
import './GatewayEntry.css';

export { resolveMapHomeHref } from '@/lib/mapNavigation';
export function LoginPage() {
  const { login, sessionExpiredReason } = useAuth();
  const { status: cds, recheck } = useGatewayCds(usePlatformMapHome());
  const navigate = useNavigate();
  const location = useLocation();
  const candidate = (location.state as { from?: string } | null)?.from;
  const cdsDestination = candidate || (cdsLoginError(location.search) ? cdsRetryPath(location.search) : '/');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [cdsBusy, setCdsBusy] = useState(false);
  const [slow, setSlow] = useState(false);
  const locked = busy || cdsBusy;
  const audioTransferred = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [callbackError, setCallbackError] = useState(() => cdsLoginError(location.search));
  // Only a concrete next step for the current account supersedes a callback
  // error. A pending or unavailable probe cannot explain the failed attempt.
  const needsAccountAction = cds?.hint === 'unbound' || cds?.hint === 'switch-account' || cds?.hint === 'signed-out';
  const alert = error ?? (needsAccountAction ? null : callbackError);
  const [sound, setSound] = useState(() => { try { return localStorage.getItem('llmgw-entry-sound') !== 'off'; } catch { return true; } });
  const audio = useRef<EntryAudio | null>(null);
  const mounted = useRef(true);
  const pending = useRef(false);
  useEffect(() => { void getHealth().catch(() => {}); }, []);
  useEffect(() => {
    if (!cdsBusy) return;
    const release = () => { pending.current = false; setCdsBusy(false); setSlow(false); };
    const delay = window.setTimeout(() => setSlow(true), 1800);
    const timeout = window.setTimeout(() => {
      release();
      setError('连接 CDS 超时，请重试或使用租户账号登录。');
    }, 15000);
    window.addEventListener('pageshow', release);
    return () => {
      window.clearTimeout(delay);
      window.clearTimeout(timeout);
      window.removeEventListener('pageshow', release);
    };
  }, [cdsBusy]);
  const submitCds = (event: React.FormEvent) => {
    if (pending.current || cds?.hint !== 'linked') { event.preventDefault(); return; }
    pending.current = true;
    setCallbackError(null);
    setError(null);
    setCdsBusy(true);
  };
  useEffect(() => {
    mounted.current = true;
    audio.current = new EntryAudio();
    audio.current.setEnabled(sound);
    const silence = () => { if (document.visibilityState !== 'visible') audio.current?.stop(); };
    document.addEventListener('visibilitychange', silence);
    return () => { mounted.current = false; if (!audioTransferred.current) audio.current?.dispose(); document.removeEventListener('visibilitychange', silence); };
  }, []);
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending.current || !username.trim() || !password) return;
    pending.current = true; setBusy(true); setError(null); setCallbackError(null);
    if (sound) audio.current?.unlock();
    try {
      const res = await login(username.trim(), password);
      if (!mounted.current) return;
      if (!res.success) { setError(res.error?.message || '登录失败，请检查账号密码'); return; }
      const from = gatewayLoginDestination(candidate, res.data?.tenant);
      if (!res.data?.mustChangePassword && from.split(/[?#]/)[0] === '/quickstart') {
        audioTransferred.current = markQuickstartArrival(sound ? audio.current : null);
      }
      navigate(res.data?.mustChangePassword ? '/change-password' : from, { replace: true });
    } catch {
      if (mounted.current) setError('暂时无法连接，请稍后重试');
    } finally {
      pending.current = false;
      if (mounted.current) setBusy(false);
    }
  };
  const toggleSound = () => {
    const enabled = !sound; setSound(enabled); audio.current?.setEnabled(enabled);
    try { localStorage.setItem('llmgw-entry-sound', enabled ? 'on' : 'off'); } catch { /* device preference only */ }
    if (enabled) { audio.current?.unlock(); audio.current?.play('verified'); } else audio.current?.stop();
  };
  return <div className="gateway-entry cinema-login gateway-login" data-phase={locked ? 'verifying' : 'idle'} data-sound={sound ? 'on' : 'off'}>
    <ConsciousnessScene stillLogin />
    <main className="cinema-login-center" aria-labelledby="llmgw-login-title">
      <div className="gateway-login-form">
        <h1 className="cinema-form-heading" id="llmgw-login-title">登录模型网关</h1>
        <p className="cinema-form-description">{cds?.hint === 'linked' ? '使用已绑定的 CDS 账号或租户账号' : '使用你的独立租户账号'}</p>
        {cds?.hint === 'linked' && <form className="gateway-cds-login" action={cds.origin + gatewayAuthPath + '/start'} method="post" onSubmit={submitCds} aria-busy={cdsBusy}>
          <input type="hidden" name="returnTo" value={cdsDestination} />
          <button type="submit" className="gateway-login-submit" disabled={locked} aria-live="polite">
            {cdsBusy ? (slow ? '仍在等待 CDS 响应…' : '正在连接 CDS…') : 'CDS 一键登录'}<ArrowRight size={15} />
          </button>
        </form>}
        {cds && cds.hint !== 'linked' && <div className="gateway-cds-hint" role="status">
          {cds.hint === 'unbound' ? '首次使用，请在 MAP 预览的 CDS 浮窗中绑定账号。'
            : cds.hint === 'switch-account' ? '请在 CDS 切换到有此项目权限的个人账号，再重新检查。'
            : cds.hint === 'signed-out' ? '登录个人 CDS 账号后可使用一键登录。' : '暂时无法确认 CDS 登录状态。'}
          <button type="button" onClick={() => { setCallbackError(null); recheck(); }} disabled={locked}>重新检查</button>
        </div>}
        <form onSubmit={submit} aria-busy={busy}>
          <label htmlFor="llmgw-username">用户名</label><input id="llmgw-username" autoComplete="username" placeholder="输入用户名" value={username} onChange={e => setUsername(e.target.value)} readOnly={locked} required />
          <label htmlFor="llmgw-password">密码</label><input id="llmgw-password" type="password" autoComplete="current-password" placeholder="输入密码" value={password} onChange={e => setPassword(e.target.value)} readOnly={locked} required />
          {alert && <div className="gateway-login-message" role="alert">{alert}</div>}
          {!alert && sessionExpiredReason && <div className="gateway-login-message" role="status">{sessionExpiredReason === 'revoked' ? '账号权限已变更，请重新登录。' : '登录状态已过期，请重新登录。'}</div>}
          <button className="gateway-login-submit" type="submit" disabled={locked || !username.trim() || !password}>{busy ? '正在验证账号…' : '开始身份确认'}<ArrowRight size={15} /></button>
        </form>
        <details className="gateway-account-help"><summary>账号与登录帮助</summary><p>{cds && '一键登录沿用本项目已绑定的 MAP 账号和网关权限。'}密码登录使用网关独立租户账号。没有账号请联系租户管理员。应用密钥不能登录控制台。</p></details>
        <div className="gateway-login-actions">
          <a className="gateway-back" href={resolveMapHomeHref()}><ArrowLeft size={14} />返回 MAP</a>
          <button className="gateway-sound" type="button" aria-pressed={sound} onClick={toggleSound} aria-label={sound ? '关闭进入音效' : '开启进入音效'}>
            {sound ? <Volume2 size={16} /> : <VolumeX size={16} />}
          </button>
        </div>
      </div>
      <p className="gateway-login-service" role="status">{busy ? '正在验证账号…' : ''}</p>
    </main>
  </div>;
}
