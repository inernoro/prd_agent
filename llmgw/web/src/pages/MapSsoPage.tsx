import { gatewayLoginDestination, markQuickstartArrival } from '@/components/entry/quickstartArrival';
import { ArrowLeft } from 'lucide-react';
import { ConsciousnessScene } from '@/components/entry/ConsciousnessScene';
import './GatewayEntry.css';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { getHealth } from '@/lib/api';
import { useAuth } from '@/lib/auth';
import { resolveMapHomeHref, usePlatformMapHome } from '@/lib/mapNavigation';
import { getRuntimeBasePath } from '@/lib/runtimeBase';
import { cdsRetryPath } from '@/lib/gatewayCds';

const MAP_SSO_CODE_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function readMapSsoCode(): string | null {
  const params = new URLSearchParams(window.location.hash.replace(/^#/, ''));
  const code = params.get('code');
  return code && MAP_SSO_CODE_PATTERN.test(code) ? code : null;
}

export function takeSafeMapReturnTo(search: string): string {
  const value = new URLSearchParams(search).get('returnTo');
  const hasControlCharacter = [...(value ?? '')].some(char => {
    const code = char.charCodeAt(0);
    return code <= 31 || code === 127;
  });
  if (!value || value.length > 512 || !value.startsWith('/') || value.startsWith('//') || value.includes('\\') || hasControlCharacter) return '/';
  return value;
}

export function MapSsoPage() {
  const { loginWithMapCode } = useAuth();
  // 同上：失败态那条「返回 MAP」链接要能等到权威地址。
  usePlatformMapHome();
  const navigate = useNavigate();
  const [code] = useState(readMapSsoCode);
  const [viaCds] = useState(() => new URLSearchParams(window.location.search).get('via') === 'cds');
  const [returnTo] = useState(() => viaCds ? cdsRetryPath(window.location.search) : takeSafeMapReturnTo(window.location.search));
  const retryPath = returnTo === '/' ? '/login' : '/login?cdsSso=retry&returnTo=' + encodeURIComponent(returnTo);
  const [error, setError] = useState<string | null>(null);
  const exchange = useRef<ReturnType<typeof loginWithMapCode> | null>(null);
  useLayoutEffect(() => { window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`); }, []);
  useEffect(() => { void getHealth().catch(() => {}); }, []);

  useEffect(() => {
    let active = true;
    if (!code) {
      setError(viaCds ? '登录链接已失效，请重新发起一键登录。' : '登录链接无效或已过期，请从 MAP 重新打开模型网关。');
      return () => { active = false; };
    }

    // Keep a one-time code exchange across effect restarts.
    exchange.current ??= loginWithMapCode(code);
    void exchange.current.then((result) => {
      if (!active) return;
      if (result.success) {
        const destination = gatewayLoginDestination(returnTo, result.data?.tenant);
        if (!result.data?.mustChangePassword && destination.split(/[?#]/)[0] === '/quickstart') markQuickstartArrival();
        navigate(destination, { replace: true });
        return;
      }
      setError(viaCds ? '网关未能确认此次登录，请检查账号权限后重试。' : '安全登录未完成。一次性链接可能已使用或已过期，请从 MAP 重新打开。');
    }).catch(() => {
      if (active) setError(viaCds ? '暂时无法连接网关，请稍后重试。' : '暂时无法完成安全登录，请返回 MAP 后重试。');
    });
    return () => { active = false; };
  }, [code, loginWithMapCode, navigate, returnTo, viaCds]);

  return (
    <main className="gateway-entry cinema-login gateway-login" data-phase={error ? 'idle' : 'verifying'}>
      <ConsciousnessScene stillLogin />
      <section className="cinema-login-center gateway-sso-copy" aria-labelledby="map-sso-title">
        <h1 id="map-sso-title">{error ? '需要重新发起安全登录' : viaCds ? '正在登录模型网关' : '正在从 MAP 安全登录'}</h1>
        <p role={error ? 'alert' : 'status'}>{error ?? '正在验证账号…'}</p>
        {error && (viaCds
          ? <a href={getRuntimeBasePath() + retryPath}><ArrowLeft size={16} />返回网关登录</a>
          : <a href={resolveMapHomeHref()}><ArrowLeft size={16} />返回 MAP 重新打开</a>)}
      </section>
    </main>
  );
}
