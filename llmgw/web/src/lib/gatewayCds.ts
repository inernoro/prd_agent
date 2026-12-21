import { useEffect, useState } from 'react';

export const gatewayAuthPath = '/api/v1/auth/cds/gateway';
const hints = ['linked', 'unbound', 'switch-account', 'signed-out', 'unavailable'] as const;
type Hint = typeof hints[number];
type Status = { origin: string; hint: Hint };

function httpsRoot(value: unknown) {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (value === url.origin || value === url.origin + '/') ? url.origin : null;
  } catch { return null; }
}

// No hostname derivation. Both the console API and the local CDS proxy must
// identify the same primary application before loading its read-only hint.
export function gatewayPortal(home: string | null, proxy: unknown, here: string) {
  const status = proxy as { enabled?: boolean; setup?: { mode?: string; url?: string } } | null;
  const origin = httpsRoot(home);
  return origin && origin !== here && status?.enabled === false && status.setup?.mode === 'portal'
    && httpsRoot(status.setup.url) === origin ? origin : null;
}

export function gatewayHint(event: MessageEvent, frame: HTMLIFrameElement, origin: string): Hint | null {
  if (event.origin !== origin || !frame.contentWindow || event.source !== frame.contentWindow
    || event.data?.type !== 'map.gateway.cds') return null;
  const hint = event.data.status;
  return hints.includes(hint) ? hint : null;
}

// A retry is a fresh form submission. Never navigate to an untrusted query
// value or carry the original authorization code into the next attempt.
export function cdsRetryPath(search: string) {
  const params = new URLSearchParams(search);
  const value = params.get('returnTo');
  if (!value || value.length > 512 || !value.startsWith('/') || value.startsWith('//')
    || /[\\#\u0000-\u001f\u007f]|%5c/i.test(value)) return '/';
  const route = value.split('?', 1)[0];
  if (route.includes('%') || route.split('/').some(s => s === '.' || s === '..')
    || /^\/(auth|api|gw|login|logout|llmgw)(\/|$)/i.test(route)) return '/';
  return value;
}

export function useGatewayCds(home: string | null) {
  const [status, setStatus] = useState<Status | null>(null);
  const [refresh, setRefresh] = useState(0);
  useEffect(() => {
    if (!httpsRoot(home) || window.top !== window || window.location.protocol !== 'https:'
      || !document.querySelector('script[data-cds-widget]')) return;
    const controller = new AbortController();
    let frame: HTMLIFrameElement | undefined;
    let origin: string | null = null;
    const finish = (hint: Hint) => {
      if (controller.signal.aborted) return;
      if (origin) setStatus({ origin, hint });
      dispose();
    };
    const receive = (event: MessageEvent) => {
      const hint = frame && origin && gatewayHint(event, frame, origin);
      if (hint) finish(hint);
    };
    const timer = window.setTimeout(() => finish('unavailable'), 9000);
    function dispose() {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener('message', receive);
      frame?.remove();
    }
    void fetch('/_cds/api/hosted-sso/panel/status', {
      signal: controller.signal, cache: 'no-store', credentials: 'omit', redirect: 'error',
    }).then(r => r.ok ? r.json() : null).then(proxy => {
      if (controller.signal.aborted) return;
      origin = gatewayPortal(home, proxy, window.location.origin);
      if (!origin) { dispose(); return; }
      frame = document.createElement('iframe');
      frame.hidden = true;
      frame.title = '检查 CDS 登录状态';
      frame.referrerPolicy = 'no-referrer';
      frame.setAttribute('sandbox', 'allow-scripts allow-same-origin');
      frame.src = origin + gatewayAuthPath + '/status';
      window.addEventListener('message', receive);
      document.body.appendChild(frame);
    }).catch(() => finish('unavailable'));
    return dispose;
  }, [home, refresh]);

  function recheck() {
    setStatus(null);
    setRefresh(n => n + 1);
  }
  useEffect(() => {
    if (!status) return;
    const onVisible = () => { if (document.visibilityState === 'visible') recheck(); };
    const onRestore = (event: PageTransitionEvent) => { if (event.persisted) recheck(); };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('pageshow', onRestore);
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('pageshow', onRestore);
    };
  }, [status]);
  return { status: status?.origin === httpsRoot(home) ? status : null, recheck };
}

export function cdsLoginError(search: string) {
  switch (new URLSearchParams(search).get('cdsSso')) {
    case 'retry': return '上次登录未完成，请重新发起一键登录。';
    case 'cancelled': return '已取消 CDS 登录，可重新发起一键登录。';
    case 'forbidden': return '当前账号没有模型网关权限，请联系项目管理员开通。';
    case 'choose': return '已绑定多个账号，请先在 CDS 浮窗中选定常用账号。';
    case 'unbound': return '请先在 MAP 预览的 CDS 浮窗中绑定账号，再回来登录。';
    case 'expired': return '本次验证已过期，请重新发起一键登录。';
    case 'denied': return '当前账号无法登录网关，请检查账号状态和项目授权。';
    case 'unavailable': return '暂时无法验证 CDS 登录，请稍后重试。';
    default: return null;
  }
}
