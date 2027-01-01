import { useEntrySkinStore } from '@/stores/entrySkinStore';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Circle, Eye, EyeOff, Fingerprint, Lock } from 'lucide-react';
import { MapBrandMark } from '@/components/ui/MapBrandMark';
import { GooglePrivacyLink } from '@/components/GooglePrivacyLink';
import { takeReturnFragment } from '@/app/returnFragment';
import { useAuthStore } from '@/stores/authStore';
import { getCdsHostedLoginStatus, getHostedProjectAccounts, selectHostedProjectAccount, type HostedProjectAccount } from '@/services/real/auth';
import { toast } from '@/lib/toast';
import { beginGoogle, cancelPasskey, googleError, loginGoogle, loginPasskey, supportsPasskeys } from '@/services/real/loginMethods';
import { completeCdsLogin, getAdminAuthzMe, getSsoOptions, login, loginWithMiduoPlanetToken, resetPassword } from '@/services';
import { api } from '@/services/api';
import type { LoginMethod, LoginPageSettings, SsoLoginOption } from '@/services/contracts/auth';
import { ConsciousnessScene, markConsciousnessArrival } from '@/components/effects/ConsciousnessScene';
import { prepareEntryScene, profileEntryMotion } from '@/components/effects/entryMotion';
import { useApplyDocumentTheme } from '@/hooks/useApplyDocumentTheme';

const passwordRules: Array<{ key: string; label: string; test: (pwd: string) => boolean }> = [
  { key: 'len', label: '长度 8-128 位', test: (pwd) => pwd.length >= 8 && pwd.length <= 128 },
  { key: 'letter', label: '包含字母', test: (pwd) => /[a-zA-Z]/.test(pwd) },
  { key: 'digit', label: '包含数字', test: (pwd) => /\d/.test(pwd) },
];

const MIDUO_SSO_STATE_KEY = 'prd-miduo-sso-state';
const CDS_SSO_ERRORS = new Map([
  ['cancelled', '已取消 CDS 登录，可以重新选择账号。'],
  ['denied', '当前 CDS 账号无法登录 MAP，请选择已绑定且有权访问的账号。'],
  ['unbound', '当前 CDS 账号尚未绑定 MAP 个人账号。'],
  ['expired', 'CDS 登录链接已失效，请重新登录。'],
  ['unavailable', '暂时无法连接 CDS 登录服务，请稍后重试。'],
]);

function normalizeAbsoluteHttpUrl(value: string | null | undefined, trimTrailingSlash = false) {
  const raw = (value || '').trim();
  if (!raw || raw.startsWith('/')) return null;
  const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  try {
    const url = new URL(withScheme);
    if (!['http:', 'https:'].includes(url.protocol) || !url.hostname) return null;
    const normalized = url.toString();
    return trimTrailingSlash ? normalized.replace(/\/$/, '') : normalized;
  } catch {
    return null;
  }
}

function createSsoState() {
  const bytes = new Uint8Array(16);
  if (window.crypto?.getRandomValues) {
    window.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export default function LoginPage() {
  const navigate = useNavigate();
  const cinematic = useEntrySkinStore(s => s.skin === 'companion');
  useApplyDocumentTheme('/login');
  const setAuth = useAuthStore((s) => s.login);
  const setTokens = useAuthStore((s) => s.setTokens);
  const setPermissions = useAuthStore((s) => s.setPermissions);
  const setPermissionsLoaded = useAuthStore((s) => s.setPermissionsLoaded);
  const setCdnBaseUrl = useAuthStore((s) => s.setCdnBaseUrl);
  const logout = useAuthStore((s) => s.logout);
  const isAuthed = useAuthStore((s) => s.isAuthenticated);
  const autoLoginPaused = useAuthStore((s) => s.cdsAutoLoginPaused);
  const currentUsername = useAuthStore((s) => s.user?.username);
  const { state } = useLocation();
  const [searchParams] = useSearchParams();
  const verifyingBinding = isAuthed && (state?.cdsBindingReauth === true || searchParams.get('cdsBindingReauth') === '1');
  const cdsSsoResult = searchParams.get('cdsSso');
  const googleResult = searchParams.get('googleLogin');
  const googleRequest = useRef<ReturnType<typeof loginGoogle> | null>(null);
  const [googleEnabled, setGoogleEnabled] = useState(false);
  const [passkeyEnabled, setPasskeyEnabled] = useState(false);
  // Remember a definitive rejection even after removing the callback query.
  // Never make the same failed sign-in the primary action again.
  const [cdsRejection, setCdsRejection] = useState(cdsSsoResult === 'unbound' || cdsSsoResult === 'denied' ? cdsSsoResult : null);
  const cdsLoginRequest = useRef<ReturnType<typeof completeCdsLogin> | null>(null);
  const selectingProjectAccount = useRef(false);
  const [projectAccounts, setProjectAccounts] = useState<HostedProjectAccount[] | null>(null);
  const [cdsEnabled, setCdsEnabled] = useState(false);
  const [cdsPanelBinding, setCdsPanelBinding] = useState(false);
  const [projectLogin, setProjectLogin] = useState(false);
  const [cdsPreviewBindingCheck, setCdsPreviewBindingCheck] = useState(false);
  const hasEnterpriseCallback = ['ssoProvider', 'token', 'ssoToken', 'miduoToken'].some((key) => searchParams.has(key));
  /**
   * returnUrl 有两种形态，用错地方会把授权码泄出去：
   *
   * - **带 fragRef 的那份**（`raw`）：URL 上安全，可以到处传——包括拼进 SSO 的外部
   *   回跳地址。fragRef 只是一个不含语义的键。
   * - **还原出 fragment 的那份**：只能用在最后一步本地跳转。它里面可能是
   *   `#code=...`，一旦进了任何 query 就等于把「授权码只走 fragment」这件事作废。
   *
   * 上一版我在 render 期就把它还原成第二种，然后同一个值既喂给本地跳转、又喂给
   * `buildSsoHref` —— 于是授权码照样进了外部 SSO 的 query，我以为修好的那条路
   * 其实只堵住了入口、没堵住出口。所以现在默认形态是第一种，还原只发生在跳转那一刻。
   *
   * 还原也不能放在 render 里：`takeReturnFragment` 是「取走并删除」，而 StrictMode
   * 会故意重复执行 render 与 useMemo，第一次就把它消费掉，留下的那次拿到空值。
   */
  const requestedReturn = searchParams.get('returnUrl');
  const returnUrlWithRef = requestedReturn?.startsWith('/') && !/^\/[/\\]|[\r\n\t]/.test(requestedReturn)
    ? requestedReturn : '/';

  // 解析结果要缓存：takeReturnFragment 是「取走并删除」，而登录成功后有两条路都会
  // 走到跳转——setAuth 翻了 isAuthed 触发的那个 effect，和密码登录自己的那次
  // navigate。第一次把 fragment 消费掉，第二次拿到空的；两次跳转谁后到谁说了算，
  // 后到的那个把 code 和 state 抹掉，整条授权链要重走。
  // 一次性资源要么只有一个消费点，要么消费结果本身可复用——这里取后者。
  const resolvedReturnUrlRef = useRef<string | null>(null);

  const resolveReturnUrl = useCallback(() => {
    if (resolvedReturnUrlRef.current !== null) return resolvedReturnUrlRef.current;
    const raw = returnUrlWithRef;
    const at = raw.indexOf('?');
    const resolved = (() => {
      if (at < 0) return raw;
      const params = new URLSearchParams(raw.slice(at + 1));
      const ref = params.get('fragRef');
      if (!ref) return raw;
      params.delete('fragRef');
      const rest = params.toString();
      const fragment = takeReturnFragment(ref);
      return raw.slice(0, at) + (rest ? `?${rest}` : '') + fragment;
    })();
    resolvedReturnUrlRef.current = resolved;
    return resolved;
  }, [returnUrlWithRef]);
  const [loading, setLoading] = useState(false);
  useEffect(() => { if (cinematic) void prepareEntryScene(); }, [cinematic]);
  const completingLogin = useRef<number | null>(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const [username, setUsername] = useState(() => {
    if (verifyingBinding && currentUsername) return currentUsername;
    try {
      return sessionStorage.getItem('prd-login-remember-username') || 'admin';
    } catch {
      return 'admin';
    }
  });
  const [password, setPassword] = useState('');
  const [rememberUsername, setRememberUsername] = useState(() => {
    try {
      return sessionStorage.getItem('prd-login-remember-username') !== null;
    } catch {
      return false;
    }
  });
  const defaultUsername = useRef(!rememberUsername && !verifyingBinding);
  const [error, setError] = useState<string | null>(null);
  const [loginPage, setLoginPage] = useState<LoginPageSettings | null>(null);
  const [ssoOptions, setSsoOptions] = useState<SsoLoginOption[]>([]);
  const [ssoLoading, setSsoLoading] = useState(false);
  const [emergency, setEmergency] = useState(false);
  const [passwordLoginDisabled, setPasswordLoginDisabled] = useState(false);

  // 首次登录重置密码相关状态
  const [showResetPassword, setShowResetPassword] = useState(false);
  const [resetUserId, setResetUserId] = useState('');
  const [resetAccessToken, setResetAccessToken] = useState('');
  const [resetRefreshToken, setResetRefreshToken] = useState('');
  const [resetSessionKey, setResetSessionKey] = useState('');
  const [resetUserData, setResetUserData] = useState<Parameters<typeof setAuth>[0] | null>(null);
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [resetLoading, setResetLoading] = useState(false);
  const [resetError, setResetError] = useState<string | null>(null);

  const canSubmit = useMemo(() => Boolean(username.trim() && password.trim()), [username, password]);
  const canResetSubmit = useMemo(() => Boolean(newPassword.trim() && confirmPassword.trim()), [newPassword, confirmPassword]);

  useEffect(() => {
    if (isAuthed && !verifyingBinding && !hasEnterpriseCallback && !cdsSsoResult && !googleResult && !completingLogin.current)
      navigate(resolveReturnUrl(), { replace: true });
  }, [cdsSsoResult, googleResult, hasEnterpriseCallback, isAuthed, navigate, resolveReturnUrl, verifyingBinding]);

  useEffect(() => {
    if (searchParams.has('cdsChecked')) {
      const address = new URL(window.location.href);
      address.searchParams.delete('cdsChecked');
      window.history.replaceState(window.history.state, '', address);
    }
  }, [searchParams]);

  useEffect(() => {
    let alive = true;
    getSsoOptions()
      .then((res) => {
        if (!alive) return;
        const options = res.success ? res.data : null;
        const page = options?.loginPage ?? null;
        const allowed = (method: LoginMethod) => !page || page.methodOrder.includes(method);
        setLoginPage(page);
        setSsoOptions(options?.items.filter(option => !page || page.methodOrder.some(id => id === option.provider)) ?? []);
        setPasswordLoginDisabled(options?.passwordLoginDisabled === true);
        setGoogleEnabled(allowed('google') && options?.googleEnabled === true);
        const canAutofill = allowed('passkey') && options?.passkeyEnabled === true && supportsPasskeys();
        setPasskeyEnabled(canAutofill);
        if (canAutofill && defaultUsername.current)
          setUsername(value => value === 'admin' ? '' : value);
        return getCdsHostedLoginStatus(allowed('cds') && options?.cdsEnabled === true, options?.cdsProjectStatusUrl).then(({ enabled: ready, panelBinding }) => {
          if (!alive) return;
          setCdsPanelBinding(panelBinding);
          setProjectLogin(Boolean(options?.cdsProjectStatusUrl) && !panelBinding);
          setCdsPreviewBindingCheck(options?.cdsPreviewBindingCheck === true);
          // 仅核对站点授权。用户点击后再由 CDS 确认会话，避免打开登录页就离开 MAP。
          setCdsEnabled(ready);
        });
      })
      .catch(() => {
        if (alive) {
          setSsoOptions([]);
          setCdsEnabled(false);
          setCdsPanelBinding(false);
          setCdsPreviewBindingCheck(false);
          setPasswordLoginDisabled(false);
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!cdsSsoResult) return;
    const stripCdsResult = () => {
      const next = new URLSearchParams(searchParams);
      next.delete('cdsSso');
      navigate(`/login${next.size ? `?${next}` : ''}`, { replace: true });
    };

    if (cdsSsoResult === 'choose') {
      let alive = true;
      void getHostedProjectAccounts().then((response) => {
        if (!alive) return;
        if (response.success && response.data.accounts.length) {
          setProjectAccounts(response.data.accounts);
        } else {
          setError('账号选择已失效，请重新登录。');
          stripCdsResult();
        }
      }).catch(() => {
        if (!alive) return;
        setError('暂时无法读取已绑定账号，请重新登录。');
        stripCdsResult();
      });
      return () => { alive = false; };
    }

    if (cdsSsoResult !== 'complete') {
      if (cdsSsoResult === 'unbound' || cdsSsoResult === 'denied') setCdsRejection(cdsSsoResult);
      else setError(CDS_SSO_ERRORS.get(cdsSsoResult) || 'CDS 登录失败，请重新登录。');
      stripCdsResult();
      return;
    }

    let alive = true;
    setSsoLoading(true);
    setError(null);
    // React may restart this effect. Reuse the same request to redeem the one-time handoff.
    cdsLoginRequest.current ??= completeCdsLogin();
    cdsLoginRequest.current.then(async (res) => {
      if (!alive) return;
      if (!res.success) {
        setError(res.error?.message || 'CDS 登录失败，请重新登录。');
        stripCdsResult();
        return;
      }
      const admission = await completeLogin(res.data.user, res.data.accessToken, res.data.refreshToken, res.data.sessionKey);
      if (alive && admission === 'rejected') stripCdsResult();
    }).catch(() => {
      if (!alive) return;
      setError('暂时无法完成 CDS 登录，请稍后重试。');
      stripCdsResult();
    }).finally(() => {
      if (alive) setSsoLoading(false);
    });

    return () => { alive = false; };
    // The callback is processed once. Session and UI changes during login must not redeem it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cdsSsoResult]);

  useEffect(() => {
    const provider = searchParams.get('ssoProvider');
    const token = searchParams.get('token') || searchParams.get('ssoToken') || searchParams.get('miduoToken');
    const appCode = searchParams.get('app_code') || searchParams.get('appCode');
    const source = searchParams.get('source');
    const isMiduoCallback = provider === 'miduo-planet' || Boolean(token && (appCode || source === 'bridge'));
    if (!isMiduoCallback || !token || ssoLoading) return;

    let alive = true;
    const stripSsoCallbackParams = () => {
      const next = new URLSearchParams(searchParams);
      ['token', 'ssoToken', 'miduoToken', 'ssoProvider', 'app_code', 'appCode', 'source', 'state'].forEach((key) => {
        next.delete(key);
      });
      const query = next.toString();
      navigate(query ? `/login?${query}` : '/login', { replace: true });
    };

    setSsoLoading(true);
    setError(null);

    const state = searchParams.get('state');
    const expectedState = sessionStorage.getItem(MIDUO_SSO_STATE_KEY);
    sessionStorage.removeItem(MIDUO_SSO_STATE_KEY);
    if (!state || !expectedState || expectedState !== state) {
      setError('米多星球登录状态校验失败，请重新发起登录');
      setSsoLoading(false);
      stripSsoCallbackParams();
      return;
    }

    loginWithMiduoPlanetToken(token)
      .then(async (res) => {
        if (!alive) return;
        if (!res.success) {
          const offered = res.error?.code === 'SSO_EMERGENCY_PASSWORD_AVAILABLE';
          setEmergency(offered);
          if (offered) {
            setUsername('');
            setPassword('');
            setPasswordLoginDisabled(true);
          } else {
            setError(res.error?.message || '米多星球登录失败');
          }
          stripSsoCallbackParams();
          return;
        }
        const admission = await completeLogin(res.data.user, res.data.accessToken, res.data.refreshToken, res.data.sessionKey);
        if (alive && admission === 'rejected') stripSsoCallbackParams();
      })
      .catch((e) => {
        if (!alive) return;
        setError(e instanceof Error ? e.message : '米多星球登录失败');
        stripSsoCallbackParams();
      })
      .finally(() => {
        if (alive) setSsoLoading(false);
      });

    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  const onSubmit = async () => {
    if (!canSubmit || loading || ssoLoading) return;
    if (passwordLoginDisabled && !emergency) {
      setError('当前环境已禁用密码登录，请使用 SSO 登录');
      return;
    }
    profileEntryMotion();
    setLoading(true);
    setError(null);
    try {
      const res = emergency ? await login(username.trim(), password, true) : await login(username.trim(), password);
      if (!res.success) {
        if (emergency && ['EMERGENCY_PASSWORD_EXHAUSTED', 'EMERGENCY_PASSWORD_UNAVAILABLE', 'SSO_EMERGENCY_PASSWORD_EXPIRED'].includes(res.error?.code ?? '')) {
          setEmergency(false);
          setPassword('');
        }
        setError(res.error?.message || '登录失败');
        return;
      }

      const remaining = res.data.emergencyPasswordRemaining;
      if (emergency && remaining != null) {
        toast.success('应急密码验证成功', remaining === 0
          ? '3 次应急登录已用完。下次请使用单点登录，或联系管理员解锁。'
          : '还可使用 ' + remaining + ' 次应急密码登录。');
      }

      // 检查是否需要重置密码
      if (res.data.mustResetPassword) {
        setResetUserId(res.data.user.userId);
        setResetAccessToken(res.data.accessToken);
        setResetRefreshToken(res.data.refreshToken);
        setResetSessionKey(res.data.sessionKey);
        setResetUserData(res.data.user);
        setShowResetPassword(true);
        return;
      }

      // 不需要重置密码，正常登录流程
      await completeLogin(res.data.user, res.data.accessToken, res.data.refreshToken, res.data.sessionKey);
    } catch (e) {
      setError(e instanceof Error ? e.message : '登录失败');
    } finally {
      setLoading(false);
    }
  };

  const completeLogin = async (
    user: Parameters<typeof setAuth>[0],
    accessToken: string,
    refreshToken: string,
    sessionKey: string
  ): Promise<'admitted' | 'rejected' | 'superseded'> => {
    setAuth(user, accessToken);
    const epoch = useAuthStore.getState().authSessionEpoch;
    completingLogin.current = epoch;
    setTokens(accessToken, refreshToken, sessionKey);
    setPermissionsLoaded(false);

    // 拉取后台权限（决定菜单/路由可见性与准入）
    const authz = await getAdminAuthzMe().catch(() => null);
    if (completingLogin.current !== epoch) return 'superseded';
    const session = useAuthStore.getState();
    if (session.authSessionEpoch !== epoch) {
      completingLogin.current = null;
      if (session.isAuthenticated) return 'superseded';
      setError('登录已中断，请重新登录。');
      return 'rejected';
    }
    if (!authz?.success) {
      // 若无 admin.access 权限，后端会 403，这里直接回到登录态
      logout();
      completingLogin.current = null;
      setError(authz ? authz.error?.message || '无权限进入管理后台' : '暂时无法确认 MAP 后台访问权限，请重试。');
      return 'rejected';
    }
    setPermissions(authz.data.effectivePermissions || []);
    setCdnBaseUrl(authz.data.cdnBaseUrl || '', authz.data.legacyCdnBaseUrl);
    setPermissionsLoaded(true);
    // 保留登录完成标志，供主应用背景动效衔接使用
    try {
      sessionStorage.setItem('prd-postlogin-fx', '1');
    } catch {
      // ignore
    }
    try {
      if (rememberUsername) {
        sessionStorage.setItem('prd-login-remember-username', user.username || '');
      } else {
        sessionStorage.removeItem('prd-login-remember-username');
      }
    } catch {
      // ignore
    }
    if (!mounted.current) return 'admitted';
    const destination = resolveReturnUrl();
    if (useEntrySkinStore.getState().skin === 'companion' && ['/', '/agent-launcher'].includes(destination.split(/[?#]/)[0])) {
      markConsciousnessArrival();
    }
    navigate(destination, { replace: true });
    return 'admitted';
  };

  const canUseMethods = !verifyingBinding && !emergency && !showResetPassword
    && !hasEnterpriseCallback && !cdsSsoResult && !googleResult && !isAuthed;
  const autofillActive = canUseMethods && passkeyEnabled && !passwordLoginDisabled && !loading && !ssoLoading;
  const finishLogin = useRef(completeLogin);
  finishLogin.current = completeLogin;

  useEffect(() => {
    if (!autofillActive) return;
    const controller = new AbortController();
    void loginPasskey(controller.signal).then(async (result) => {
      if (!result || controller.signal.aborted || completingLogin.current) return;
      if (!result.success) { setError(result.error.message); return; }
      setSsoLoading(true);
      try {
        const { user, accessToken, refreshToken, sessionKey } = result.data;
        await finishLogin.current(user, accessToken, refreshToken, sessionKey);
      } catch {
        if (mounted.current) setError('暂时无法完成登录，请稍后重试。');
      } finally { if (mounted.current) setSsoLoading(false); }
    }).catch(() => {
      if (!controller.signal.aborted) setError('通行密钥验证未完成，请重试或使用其他方式登录。');
    });
    return () => { controller.abort(); cancelPasskey(); };
  }, [autofillActive]);

  useEffect(() => {
    if (!googleResult || cdsSsoResult || hasEnterpriseCallback || verifyingBinding) return;
    const removeResult = () => {
      const next = new URLSearchParams(searchParams);
      next.delete('googleLogin');
      navigate('/login' + (next.size ? '?' + next : ''), { replace: true });
    };
    if (googleResult !== 'complete') {
      setError(googleError(googleResult));
      removeResult();
      return;
    }
    let active = true;
    setSsoLoading(true);
    googleRequest.current ??= loginGoogle();
    void googleRequest.current.then(async (result) => {
      if (!active) return;
      if (!result.success) {
        setError(result.error.message);
        removeResult();
        return;
      }
      const { user, accessToken, refreshToken, sessionKey } = result.data;
      const admission = await finishLogin.current(user, accessToken, refreshToken, sessionKey);
      if (active && admission === 'rejected') removeResult();
    }).catch(() => {
      if (active) { setError(googleError('unavailable')); removeResult(); }
    }).finally(() => { if (active) setSsoLoading(false); });
    return () => { active = false; };
  }, [cdsSsoResult, googleResult, hasEnterpriseCallback, navigate, searchParams, verifyingBinding]);

  const signIn = async (method: 'passkey' | 'google') => {
    if (!canUseMethods || loading || ssoLoading) return;
    setError(null);
    setSsoLoading(true);
    try {
      if (method === 'google') {
        const result = await beginGoogle(returnUrlWithRef);
        if (!result.success) setError(result.error.message);
        return;
      }
      const result = await loginPasskey();
      if (!mounted.current || !result) return;
      if (!result.success) { setError(result.error.message); return; }
      const { user, accessToken, refreshToken, sessionKey } = result.data;
      await completeLogin(user, accessToken, refreshToken, sessionKey);
    } catch {
      setError('暂时无法完成登录，请稍后重试。');
    } finally { if (mounted.current) setSsoLoading(false); }
  };

  const onResetPassword = async () => {
    if (!canResetSubmit || resetLoading) return;
    setResetLoading(true);
    setResetError(null);

    // 前端校验密码强度
    const failedRule = passwordRules.find((r) => !r.test(newPassword));
    if (failedRule) {
      setResetError(`密码不符合要求：${failedRule.label}`);
      setResetLoading(false);
      return;
    }

    // 前端校验两次密码是否一致
    if (newPassword !== confirmPassword) {
      setResetError('两次输入的密码不一致');
      setResetLoading(false);
      return;
    }

    try {
      const res = await resetPassword(resetUserId, newPassword, confirmPassword, resetAccessToken);
      if (!res.success) {
        setResetError(res.error?.message || '重置密码失败');
        return;
      }

      // 重置密码成功，继续登录流程
      if (resetUserData) {
        const admission = await completeLogin(resetUserData, resetAccessToken, resetRefreshToken, resetSessionKey);
        if (admission === 'rejected') {
          // The password change already succeeded. Never ask the user to submit it again.
          onBackToLogin();
          setPassword('');
          setError(message => '新密码已保存。' + (message || '请使用新密码登录。'));
        }
      }
    } catch (e) {
      setResetError(e instanceof Error ? e.message : '重置密码失败');
    } finally {
      setResetLoading(false);
    }
  };

  const onBackToLogin = () => {
    setShowResetPassword(false);
    setResetUserId('');
    setResetAccessToken('');
    setResetRefreshToken('');
    setResetSessionKey('');
    setResetUserData(null);
    setNewPassword('');
    setConfirmPassword('');
    setResetError(null);
  };

  async function chooseProjectAccount(accountId: string) {
    if (selectingProjectAccount.current) return;
    selectingProjectAccount.current = true;
    setSsoLoading(true);
    try {
      const response = await selectHostedProjectAccount(accountId);
      if (response.success) {
        const next = new URLSearchParams(searchParams);
        next.set('cdsSso', 'complete');
        navigate('/login?' + next, { replace: true });
        return;
      }
      setError('账号选择已失效，请重新登录。');
    } catch {
      setError('暂时无法验证此账号，请重新登录。');
    } finally {
      selectingProjectAccount.current = false;
      setSsoLoading(false);
    }
    cancelProjectAccountChoice();
  }

  function cancelProjectAccountChoice() {
    setProjectAccounts(null);
    const next = new URLSearchParams(searchParams);
    next.delete('cdsSso');
    navigate('/login?' + next, { replace: true });
  }

  const choosingProjectAccount = cdsSsoResult === 'choose';
  const busy = loading || ssoLoading || resetLoading;
  return (
    <div className={`cinema-login ${cinematic ? 'is-companion' : 'is-standard'}`} data-busy={busy} data-phase={busy ? 'verifying' : 'idle'}>
      {cinematic && <ConsciousnessScene stillLogin />}
      <main className="cinema-login-center" aria-label={choosingProjectAccount ? '选择项目账号' : showResetPassword ? '设置新密码' : '登录 MAP'}>
        {choosingProjectAccount ? (
          <LoginForm title="选择项目账号">
            <div className="grid gap-2" aria-busy={projectAccounts === null || ssoLoading}>
              {projectAccounts === null && <p role="status">正在读取已绑定账号…</p>}
              {projectAccounts?.map((account) => (
                <button key={account.id} type="button" className="login-sso" disabled={ssoLoading}
                  onClick={() => void chooseProjectAccount(account.id)}>
                  {account.displayName && account.displayName !== account.username
                    ? account.displayName + ' · ' + account.username : account.username}
                </button>
              ))}
              <button type="button" className="login-back" disabled={ssoLoading} onClick={cancelProjectAccountChoice}>取消</button>
            </div>
          </LoginForm>
        ) : !showResetPassword ? (
          <LoginCard
            username={username}
            password={password}
            error={error}
            loading={loading}
            canSubmit={canSubmit}
            rememberUsername={rememberUsername}
            loginPage={loginPage}
            ssoOptions={ssoOptions}
            passkeyEnabled={canUseMethods && passkeyEnabled}
            googleEnabled={canUseMethods && googleEnabled}
            onSignIn={signIn}
            cdsEnabled={cdsEnabled && !verifyingBinding && !googleResult && cdsSsoResult !== 'complete'}
            cdsRejection={cdsRejection}
            cdsPanelBinding={cdsPanelBinding}
            cdsPreviewBindingCheck={cdsPreviewBindingCheck}
            allowCdsIdentity={canUseMethods && !autoLoginPaused && !error && !password
              && Array.from(searchParams.keys()).every(key => key === 'returnUrl')}
            projectLogin={projectLogin}
            ssoLoading={ssoLoading || loading}
            emergency={emergency}
            passwordLoginDisabled={passwordLoginDisabled || emergency}
            // 给 SSO 的必须是带 fragRef 的那份：它会被拼进外部地址。
            returnUrl={returnUrlWithRef}
            onError={setError}
            onUsernameChange={(value) => { defaultUsername.current = false; setUsername(value); }}
            onPasswordChange={(value) => { defaultUsername.current = false; setPassword(value); }}
            onRememberChange={setRememberUsername}
            onCancelVerification={verifyingBinding ? () => navigate(resolveReturnUrl(), { replace: true }) : undefined}
            onSubmit={onSubmit}
          />
        ) : (
          <ResetCard
            newPassword={newPassword}
            confirmPassword={confirmPassword}
            error={resetError}
            loading={resetLoading}
            canSubmit={canResetSubmit}
            onNewPasswordChange={setNewPassword}
            onConfirmPasswordChange={setConfirmPassword}
            onSubmit={onResetPassword}
            onBack={onBackToLogin}
          />
        )}
        <p className="map-login-progress" role="status">{busy ? '正在验证账号与访问权限…' : ''}</p>
      </main>
    </div>
  );
}

interface FieldProps {
  label: string;
  value: string;
  onChange: (v: string) => void;
  onEnter?: () => void;
  type?: string;
  placeholder?: string;
  autoComplete?: string;
}

function Field({ label, value, onChange, onEnter, type = 'text', placeholder, autoComplete }: FieldProps) {
  return (
    <label className="block">
      <span className="login-label">{label}</span>
      <div className="login-field">
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onEnter?.();
          }}
          type={type}
          placeholder={placeholder}
          autoComplete={autoComplete}
        />
      </div>
    </label>
  );
}

/* ──────────────────────────────────────────────────────────────────────────
 *  主按钮
 * ────────────────────────────────────────────────────────────────────────── */
function SubmitButton({
  children,
  onClick,
  disabled,
  loading,
}: {
  children: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  loading?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="login-submit"
    >
      {loading ? (
        <span
          className="login-submit-spin animate-spin"
          aria-hidden
        />
      ) : null}
      <span>{children}</span>
    </button>
  );
}

/* ──────────────────────────────────────────────────────────────────────────
 *  错误条
 * ────────────────────────────────────────────────────────────────────────── */
function ErrorBar({ children }: { children: React.ReactNode }) {
  return (
    <div
      role="alert" className="rounded-xl px-4 py-3 text-[13px]"
      style={{ background: 'rgba(244, 63, 94, 0.08)', color: 'var(--accent-fg-danger)' }}
    >
      {children}
    </div>
  );
}

function LoginForm({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="cinema-form-content">
      <div className="login-brand"><MapBrandMark /></div>
      <h1 className="cinema-form-heading">{title}</h1>
      {children}
    </div>
  );
}

interface LoginCardProps {
  username: string;
  password: string;
  error: string | null;
  loading: boolean;
  canSubmit: boolean;
  rememberUsername: boolean;
  loginPage: LoginPageSettings | null;
  ssoOptions: SsoLoginOption[];
  passkeyEnabled: boolean;
  googleEnabled: boolean;
  onSignIn: (method: 'passkey' | 'google') => void;
  cdsEnabled: boolean;
  cdsRejection: string | null;
  cdsPanelBinding: boolean;
  cdsPreviewBindingCheck: boolean;
  allowCdsIdentity: boolean;
  projectLogin: boolean;
  ssoLoading: boolean;
  emergency: boolean;
  passwordLoginDisabled: boolean;
  returnUrl: string;
  onError: (message: string) => void;
  onUsernameChange: (v: string) => void;
  onPasswordChange: (v: string) => void;
  onRememberChange: (v: boolean) => void;
  onCancelVerification?: () => void;
  onSubmit: () => void;
}

function LoginCard({
  username,
  password,
  error,
  loading,
  canSubmit,
  rememberUsername,
  loginPage,
  ssoOptions,
  passkeyEnabled,
  googleEnabled,
  onSignIn,
  cdsEnabled,
  cdsRejection,
  cdsPanelBinding,
  cdsPreviewBindingCheck,
  allowCdsIdentity,
  projectLogin,
  ssoLoading,
  emergency,
  passwordLoginDisabled,
  returnUrl,
  onError,
  onUsernameChange,
  onPasswordChange,
  onRememberChange,
  onCancelVerification,
  onSubmit,
}: LoginCardProps) {
  const [showPassword, setShowPassword] = useState(false);
  const [capsLockOn, setCapsLockOn] = useState(false);
  // 旧站点继续由浮窗提供入口。显式排序的登录页由页面自己展示已选的 CDS 按钮。
  const panelOwnsCdsLogin = cdsEnabled && !cdsRejection && cdsPanelBinding && !passwordLoginDisabled && !loginPage;
  const [panelBinding, setPanelBinding] = useState<string | null>(null);
  useEffect(() => {
    if (!cdsPanelBinding) return;
    // A display hint only. The OIDC callback always verifies the actual account.
    const update = (event: Event) => {
      const state = (event as CustomEvent<unknown>).detail;
      setPanelBinding(state === 'unbound' || state === 'denied' || state === 'linked' ? state : null);
    };
    document.addEventListener('cds:binding-status', update);
    return () => document.removeEventListener('cds:binding-status', update);
  }, [cdsPanelBinding]);
  const panelRejection = panelBinding === 'linked' ? null : panelBinding;
  // The extension can only initiate the same hosted sign-in the user can start by hand.
  const identity = allowCdsIdentity && !ssoLoading && !cdsRejection
    ? projectLogin ? 'project' : cdsPreviewBindingCheck && panelBinding === 'linked' ? 'linked' : undefined
    : undefined;
  const reason = cdsRejection || (panelOwnsCdsLogin ? panelRejection : null);
  const showCdsLogin = cdsEnabled && !cdsRejection && !panelOwnsCdsLogin;
  const canSwitchCds = cdsEnabled && (!panelOwnsCdsLogin || Boolean(reason));
  const cdsHref = `${api.auth.cdsStart()}?${new URLSearchParams({ returnUrl })}`;
  const switchCds = canSwitchCds && (
    <a href={ssoLoading ? undefined : `${cdsHref}&switchAccount=true`} aria-disabled={ssoLoading} className="login-back">
      切换 CDS 账号
    </a>
  );
  const recovery = !error && reason;
  const page = emergency || onCancelVerification ? null : loginPage;
  const labels = page?.methodLabels;
  const hasSso = googleEnabled || passkeyEnabled || showCdsLogin || (canSwitchCds && !recovery) || ssoOptions.length > 0;
  const buildSsoHref = (option: SsoLoginOption) => {
    if (!option.baseUrl || !option.appCode || !option.redirectUri) return '#';
    const baseUrl = normalizeAbsoluteHttpUrl(option.baseUrl, true);
    if (!baseUrl) return null;
    const state = createSsoState();
    sessionStorage.setItem(MIDUO_SSO_STATE_KEY, state);
    const callback = new URL(option.redirectUri, window.location.origin);
    callback.searchParams.set('returnUrl', returnUrl);
    callback.searchParams.set('ssoProvider', option.provider);
    if (onCancelVerification) callback.searchParams.set('cdsBindingReauth', '1');
    const bridge = `/sso/bridge?appCode=${encodeURIComponent(option.appCode)}&redirect_uri=${encodeURIComponent(callback.toString())}&state=${encodeURIComponent(state)}`;
    const url = new URL('/login', baseUrl);
    url.searchParams.set('redirect', bridge);
    return url.toString();
  };
  const handleSsoClick = (event: MouseEvent<HTMLAnchorElement>, option: SsoLoginOption) => {
    event.preventDefault();
    if (ssoLoading) return;
    try {
      const href = buildSsoHref(option);
      if (!href) {
        onError('米多星球登录地址无效，请联系管理员检查 SSO 配置');
        return;
      }
      window.location.assign(href);
    } catch {
      onError('米多星球登录地址无效，请联系管理员检查 SSO 配置');
    }
  };
  const renderSsoLink = (option: SsoLoginOption, className: string) => {
    const label = option.provider === 'miduo-planet' ? labels?.['miduo-planet'] || option.label : option.label;
    const disabled = !option.baseUrl || !option.appCode || !option.redirectUri || !normalizeAbsoluteHttpUrl(option.baseUrl, true) || ssoLoading;
    return (
      <a
        key={option.provider}
        href={disabled ? undefined : '#'}
        onClick={disabled ? undefined : (event) => handleSsoClick(event, option)}
        aria-disabled={disabled}
        title={disabled ? '未配置登录地址' : label}
        className={className}
      >
        <Lock className="h-4 w-4" />
        {ssoLoading ? '正在登录' : label}
      </a>
    );
  };
  // Use DOM order for both keyboard and visual navigation. Only rank entries the server and browser offer.
  const entries = new Map<string, (className: string) => React.ReactNode>();
  if (passkeyEnabled) entries.set('passkey', className => (
    <button key="passkey" type="button" className={className} disabled={ssoLoading} onClick={() => onSignIn('passkey')}>
      <Fingerprint size={17} aria-hidden />{labels?.passkey || '通行密钥'}
    </button>
  ));
  if (googleEnabled) entries.set('google', className => (
    <button key="google" type="button" className={className} disabled={ssoLoading} onClick={() => onSignIn('google')}>
      {labels?.google || 'Google 登录'}
    </button>
  ));
  for (const option of ssoOptions) entries.set(option.provider, className => renderSsoLink(option, className));
  if (showCdsLogin) entries.set('cds', className => (
    <a key="cds" href={ssoLoading ? undefined : cdsHref} data-cds-login-entry data-cds-project-account-selector data-cds-identity={identity}
      data-cds-binding-check={cdsPreviewBindingCheck ? api.auth.cdsBindingStatus() : undefined} aria-disabled={ssoLoading} className={className}>
      <Lock className="h-4 w-4" /> {labels?.cds || 'CDS 一键登录'}
    </a>
  ));
  const order = page ? page.methodOrder.filter(method => entries.has(method)) : [...entries.keys()];
  const preferSso = Boolean(page && order.length);
  const divider = !passwordLoginDisabled && <p className="text-center text-[12px] text-token-muted">或</p>;
  const methods = hasSso && (
    <div className="grid gap-2">
      {!preferSso && divider}
      <div className="login-methods grid grid-cols-2 gap-2">
        {order.map((method, position) => {
          const primary = preferSso && position === 0;
          const secondaryCount = order.length - Number(preferSso);
          const fullWidth = page
            ? position === order.length - 1 && secondaryCount % 2 === 1
            : (method !== 'passkey' && method !== 'google') || !(passkeyEnabled && googleEnabled);
          const className = primary ? 'login-sso login-sso-primary col-span-2'
            : fullWidth ? 'login-sso col-span-2' : 'login-sso';
          return entries.get(method)?.(className);
        })}
      </div>
      {googleEnabled && (
        <p className="flex flex-wrap items-center justify-center gap-x-2 text-xs text-token-secondary">
          Google 登录仅限已绑定的 MAP 账号
          <GooglePrivacyLink />
        </p>
      )}
      {!recovery && switchCds}
      {preferSso && divider}
    </div>
  );
  return (
    <LoginForm title={emergency ? '应急密码登录' : onCancelVerification ? '验证当前 MAP 账号' : page?.title || '登录 MAP'}>
      {emergency ? (
        <p className="cinema-form-description" role="status">
          米多星球未返回手机号。请在 5 分钟内使用 MAP 账号密码登录。每个账号可成功登录 3 次，用完后需管理员解锁。没有密码请联系管理员设置临时密码。
        </p>
      ) : page?.notice ? (
        <p className="cinema-form-description whitespace-pre-line">{page.notice}</p>
      ) : passwordLoginDisabled && <p className="cinema-form-description">
        {(passkeyEnabled || googleEnabled) ? '使用已绑定的登录方式' : '使用企业单点登录'}
      </p>}
      {panelOwnsCdsLogin && !ssoLoading && (
        <a hidden href={cdsHref} data-cds-login-entry data-cds-project-account-selector data-cds-identity={identity}
          data-cds-binding-check={cdsPreviewBindingCheck ? api.auth.cdsBindingStatus() : undefined} />
      )}

      {/* Form */}
      <div className="mt-7 grid gap-4">
        {preferSso && methods}
        {(!passwordLoginDisabled || emergency) && (
          <>
            <div>
              <Field
                label="用户名"
                value={username}
                onChange={onUsernameChange}
                placeholder={emergency ? 'MAP 用户名' : passkeyEnabled ? '输入用户名或选择通行密钥' : 'admin'}
                autoComplete={passkeyEnabled ? 'username webauthn' : 'username'}
              />
            </div>

            <div>
              <label className="block">
                <span className="login-label">
                  <span>密码</span>
                  {capsLockOn && (
                    <span className="text-[12px]" style={{ color: 'var(--accent-fg-amber)' }}>大写锁定已开启</span>
                  )}
                </span>
                <div className="login-field">
                  <input
                    value={password}
                    onChange={(e) => onPasswordChange(e.target.value)}
                    onKeyDown={(e) => {
                      if (typeof e.getModifierState === 'function') {
                        setCapsLockOn(e.getModifierState('CapsLock'));
                      }
                      if (e.key === 'Enter') onSubmit();
                    }}
                    onKeyUp={(e) => {
                      if (typeof e.getModifierState === 'function') {
                        setCapsLockOn(e.getModifierState('CapsLock'));
                      }
                    }}
                    onBlur={() => setCapsLockOn(false)}
                    type={showPassword ? 'text' : 'password'}
                    placeholder="••••••••"
                    autoComplete="current-password"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? '隐藏密码' : '显示密码'}
                    title={showPassword ? '隐藏密码' : '显示密码'}
                    className="login-eye"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </label>
            </div>

            <div>
              <label className="flex items-center gap-2 cursor-pointer select-none text-[12.5px] text-token-secondary hover:text-token-secondary transition-colors">
                <input
                  type="checkbox"
                  checked={rememberUsername}
                  onChange={(e) => onRememberChange(e.target.checked)}
                  className="h-4 w-4 cursor-pointer"
                />
                <span style={{ fontFamily: 'var(--font-body)' }}>记住用户名</span>
              </label>
            </div>
          </>
        )}

        {recovery && (
          <div className="text-center">
            <p role="status" className="cinema-form-description">
              {CDS_SSO_ERRORS.get(recovery)}
              {recovery === 'unbound' && (passwordLoginDisabled
                ? '请切换到已绑定的 CDS 账号，或联系项目管理员。'
                : cdsPanelBinding
                  ? '请先登录 MAP，再到左下角 CDS 浮窗的「快捷登录」选择「绑定当前账号」。'
                  : '请使用其他方式登录 MAP，或切换到已绑定的 CDS 账号。')}
            </p>
            {switchCds}
          </div>
        )}
        {error && (
          <div>
            <ErrorBar>{error}</ErrorBar>
          </div>
        )}

        {(!passwordLoginDisabled || emergency) && (
          <div>
            <div className="mt-2">
              <SubmitButton onClick={onSubmit} disabled={!canSubmit || loading || ssoLoading} loading={loading}>
                {loading ? '正在确认身份…' : emergency ? '应急密码登录' : '开始身份确认'}
              </SubmitButton>
            </div>
          </div>
        )}

        {!preferSso && methods}

        {passwordLoginDisabled && !emergency && !hasSso && !canSwitchCds && (
          <div>
            <ErrorBar>暂时没有可用的登录方式，请联系管理员恢复登录服务。</ErrorBar>
          </div>
        )}

        {onCancelVerification && (
          <button type="button" className="login-back" disabled={loading || ssoLoading} onClick={onCancelVerification}>
            返回原页面
          </button>
        )}
        {!passwordLoginDisabled && !onCancelVerification && (
          <div>
            <details className="login-help">
              <summary className="cursor-pointer">首次管理员登录帮助</summary>
              <p className="mt-2 leading-relaxed">首位管理员密码由部署环境安全注入，请向部署负责人获取；首次登录后设置自己的密码。</p>
            </details>
          </div>
        )}
      </div>
    </LoginForm>
  );
}

/* ──────────────────────────────────────────────────────────────────────────
 *  重置密码卡
 * ────────────────────────────────────────────────────────────────────────── */
interface ResetCardProps {
  newPassword: string;
  confirmPassword: string;
  error: string | null;
  loading: boolean;
  canSubmit: boolean;
  onNewPasswordChange: (v: string) => void;
  onConfirmPasswordChange: (v: string) => void;
  onSubmit: () => void;
  onBack: () => void;
}

function ResetCard({
  newPassword,
  confirmPassword,
  error,
  loading,
  canSubmit,
  onNewPasswordChange,
  onConfirmPasswordChange,
  onSubmit,
  onBack,
}: ResetCardProps) {
  return (
    <LoginForm title="设置新密码">
      <p className="cinema-form-description">首次登录，先换成你自己的密码</p>

      <div className="mt-7 grid gap-4">
        <div>
          <Field
            label="新密码"
            value={newPassword}
            onChange={onNewPasswordChange}
            type="password"
            placeholder="请输入新密码"
            autoComplete="new-password"
          />
        </div>

        <div>
          <Field
            label="再输一遍"
            value={confirmPassword}
            onChange={onConfirmPasswordChange}
            onEnter={onSubmit}
            type="password"
            placeholder="请再次输入新密码"
            autoComplete="new-password"
          />
        </div>

        {/* 密码强度 checklist */}
        <div>
          <ul className="login-rules">
            {passwordRules.map((rule) => {
              const state = !newPassword ? 'idle' : rule.test(newPassword) ? 'pass' : 'fail';
              return (
                <li key={rule.key} data-state={state}>
                  {state === 'pass' ? <Check size={14} /> : <Circle size={14} />}
                  {rule.label}
                </li>
              );
            })}
          </ul>
        </div>

        {error && (
          <div>
            <ErrorBar>{error}</ErrorBar>
          </div>
        )}

        <div>
          <div className="mt-1">
            <SubmitButton onClick={onSubmit} disabled={!canSubmit || loading} loading={loading}>
              {loading ? '设置中…' : '确认设置'}
            </SubmitButton>
          </div>
        </div>

        <div>
          <button
            type="button"
            onClick={onBack}
            className="login-back"
          >
            返回登录
          </button>
        </div>
      </div>
    </LoginForm>
  );
}
