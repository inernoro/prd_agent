import { useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Fingerprint, Link2, Loader2 } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { GlassCard } from '@/components/design/GlassCard';
import { GooglePrivacyLink } from '@/components/GooglePrivacyLink';
import {
  beginGoogle, bindGoogle, cancelPasskey, createPasskey, getLoginMethods, googleError,
  removeLoginMethod, supportsPasskeys, type LoginMethod, type LoginMethods,
} from '@/services/real/loginMethods';

export function LoginMethodsCard() {
  const [search, setSearch] = useSearchParams();
  const navigate = useNavigate();
  const result = search.get('googleBind');
  const completion = useRef<ReturnType<typeof bindGoogle> | null>(null);
  const [methods, setMethods] = useState<LoginMethods | null>(null);
  const [pendingRemoval, setPendingRemoval] = useState<string | null>(null);
  const [progress, setProgress] = useState('');
  const changing = useRef(false);
  const [notice, setNotice] = useState('');
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    void (async () => {
      if (result) {
        if (result === 'complete') {
          setProgress('正在保存 Google 绑定…');
          completion.current ??= bindGoogle();
          const response = await completion.current;
          if (!active) return;
          setNotice(response.success ? '已绑定 Google 账号，下次可用它登录 MAP。' : response.error.message);
        } else setNotice(googleError(result));
        setSearch((current) => {
          const next = new URLSearchParams(current);
          next.delete('googleBind');
          return next;
        }, { replace: true });
        return;
      }
      const response = await getLoginMethods();
      if (!active) return;
      if (response.success) setMethods(response.data);
      else setNotice('暂时无法读取登录方式，请刷新重试。');
    })().catch(() => {
      if (active) setNotice('暂时无法确认登录方式，请刷新查看。');
    }).finally(() => { if (active) setProgress(''); });
    return () => { active = false; };
  }, [result, revision, setSearch]);

  useEffect(() => () => cancelPasskey(), []);
  if (!methods?.available) return (progress || notice)
    ? <p className="mb-5 text-[13px] text-token-secondary" role="status">{progress || notice}</p> : null;

  async function change(method: 'google' | 'passkey' | LoginMethod) {
    if (progress || changing.current) return;
    changing.current = true;
    setPendingRemoval(null);
    setNotice('');
    setProgress(method === 'passkey' ? '请在设备上确认通行密钥…' : method === 'google' ? '正在前往 Google…' : '正在移除…');
    try {
      const response = method === 'google' ? await beginGoogle()
        : method === 'passkey' ? await createPasskey() : await removeLoginMethod(method.bindingId);
      if (!response.success) {
        setNotice(response.error.message);
        if (response.error.code === 'LOGIN_REAUTH') setMethods(current => current && { ...current, verified: false });
        return;
      }
      if (method === 'google') return;
      setNotice(method === 'passkey' ? '已添加通行密钥，下次可在浏览器中选择它登录。' : '已移除，今后不能再用它登录 MAP。');
      setRevision(value => value + 1);
    } catch {
      setNotice('暂时无法确认操作结果，请刷新查看。');
    } finally { changing.current = false; setProgress(''); }
  }

  const passkeysAllowed = methods.passkeyEnabled && supportsPasskeys();
  return (
    <GlassCard className="mb-5">
      <div className="flex items-center gap-3">
        <span className="surface-action-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-lg">
          <Fingerprint size={16} aria-hidden />
        </span>
        <div>
          <h2 className="text-[14px] font-bold text-token-primary">登录方式</h2>
          <p className="mt-0.5 text-[11px] text-token-muted">绑定后可直接登录当前 MAP 账号，原有登录方式继续可用。</p>
        </div>
      </div>
      {methods.items.map((item) => {
        const google = item.provider === 'google';
        const Icon = google ? Link2 : Fingerprint;
        const label = google ? item.maskedEmail || 'Google 账号' : '通行密钥';
        const added = new Date(item.createdAt).toLocaleString();
        return (
          <div key={item.bindingId} className="mt-4 flex flex-wrap items-center gap-3">
            <Icon size={18} className="text-token-secondary" aria-hidden />
            <div className="min-w-0 flex-1 text-[13px] text-token-primary">
              <div className="break-all">{label}</div>
              <div className="mt-0.5 text-[12px] text-token-muted">
                添加于 {added}
                {item.lastUsedAt && <span className="ml-2 inline-block">上次使用 {new Date(item.lastUsedAt).toLocaleString()}</span>}
              </div>
            </div>
            {methods.verified && pendingRemoval !== item.bindingId && (
              <Button variant="ghost" size="sm" disabled={!!progress} aria-label={'移除' + label + '（' + added + '）'}
                onClick={() => setPendingRemoval(item.bindingId)}>移除</Button>
            )}
            {pendingRemoval === item.bindingId && methods.verified && (
              <div className="flex w-full flex-wrap items-center gap-2 text-[12px] text-token-secondary">
                <span>移除后将无法用它登录 MAP。</span>
                <Button variant="danger" size="sm" disabled={!!progress} onClick={() => void change(item)}>确认移除</Button>
                <Button size="sm" onClick={() => setPendingRemoval(null)}>取消</Button>
              </div>
            )}
          </div>
        );
      })}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        {!methods.verified ? (
          <Button size="sm" disabled={!!progress} onClick={() =>
            navigate('/login?' + new URLSearchParams({ returnUrl: '/settings?tab=account' }), { state: { cdsBindingReauth: true } })}>
            重新验证 MAP 账号以管理登录方式
          </Button>
        ) : (
          <>
            {passkeysAllowed && <Button size="sm" disabled={!!progress} onClick={() => void change('passkey')}>
              <Fingerprint size={15} aria-hidden />添加通行密钥
            </Button>}
            {methods.googleEnabled && <Button size="sm" disabled={!!progress} onClick={() => void change('google')}>
              <Link2 size={15} aria-hidden />绑定 Google 账号
            </Button>}
          </>
        )}
      </div>
      {(methods.googleEnabled || methods.items.some(item => item.provider === 'google')) && (
        <p className="mt-1 text-xs leading-relaxed text-token-secondary">
          绑定 Google 后，MAP 会保存绑定标识和脱敏邮箱（如有）。你可随时移除绑定。{' '}
          <GooglePrivacyLink>Google 登录隐私政策</GooglePrivacyLink>
        </p>
      )}
      {methods.passkeyEnabled && !passkeysAllowed && (
        <p className="mt-2 text-[12px] text-token-secondary">当前浏览器不支持通行密钥，请换用支持的浏览器。</p>
      )}
      {(progress || notice) && <p role="status" className="mt-3 flex items-center gap-2 text-[12px] text-token-primary">
        {progress && <Loader2 className="animate-spin" size={14} aria-hidden />}{progress || notice}
      </p>}
    </GlassCard>
  );
}
