// The gateway declares only the primary entrypoint published by its API.
// CDS independently verifies it against the paired preview before probing.
export function gatewayLoginAction(home: string | null) {
  if (!home || window.top !== window || window.location.protocol !== 'https:'
    || !document.querySelector('script[data-cds-widget]')) return null;
  try {
    const { origin, protocol } = new URL(home);
    if (protocol !== 'https:' || origin === window.location.origin
      || (home !== origin && home !== origin + '/')) return null;
    return origin + '/api/v1/auth/cds/gateway/start';
  } catch { return null; }
}

// A retry is a fresh form submission. Never navigate to an untrusted query
// value or carry the original authorization code into the next attempt.
export function cdsRetryPath(search: string) {
  return gatewayReturnPath(new URLSearchParams(search).get('returnTo'));
}

export function gatewayReturnPath(value: unknown) {
  if (typeof value !== 'string' || value.length > 512 || !value.startsWith('/') || value.startsWith('//')
    || /[\\#\u0000-\u001f\u007f]|%5c/i.test(value)) return '/';
  const route = value.split('?', 1)[0];
  if (route.includes('%') || route.split('/').some(s => s === '.' || s === '..')
    || /^\/(auth|api|gw|login|logout|llmgw)(\/|$)/i.test(route)) return '/';
  return value;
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

const MAP_NATURAL_EXPIRY_KEY = 'llmgw.mapNaturalExpiry';
const CDS_AUTO_RENEW_AT_KEY = 'llmgw.cdsAutoRenewAt';
const CDS_AUTO_RENEW_COOLDOWN_MS = 60_000;
const STORED_SESSION_KEYS = ['llmgw.token', 'llmgw.user', 'llmgw.tenant', 'llmgw.mustChangePwd', 'llmgw.expiresAt'];

// Only naturally expired MAP/CDS sessions request one-shot renewal when CDS
// confirms the paired preview account is still live-linked. Manual logout,
// early server-side revocation, callback errors and recent attempts never auto-submit.
export function shouldAutoRenewCdsGateway(search: string, sessionExpiredReason?: string | null, now = Date.now()): boolean {
  if (cdsLoginError(search) !== null || sessionExpiredReason === 'revoked') return false;
  try {
    const lastAt = Number(window.localStorage.getItem(CDS_AUTO_RENEW_AT_KEY) || '0');
    if (Number.isFinite(lastAt) && lastAt > 0 && now - lastAt < CDS_AUTO_RENEW_COOLDOWN_MS) return false;
    if (window.localStorage.getItem(MAP_NATURAL_EXPIRY_KEY) === '1') return true;
    const token = window.localStorage.getItem('llmgw.token');
    const expiresRaw = window.localStorage.getItem('llmgw.expiresAt');
    const userRaw = window.localStorage.getItem('llmgw.user');
    if (!token || !expiresRaw || !userRaw) return false;
    const expiresTs = Date.parse(expiresRaw);
    if (!Number.isFinite(expiresTs) || now < expiresTs) return false;
    const user = JSON.parse(userRaw) as { identityProvider?: string } | null;
    return user?.identityProvider === 'map';
  } catch {
    return false;
  }
}

export function consumeCdsGatewayAutoRenew(now = Date.now()): void {
  try {
    window.localStorage.removeItem(MAP_NATURAL_EXPIRY_KEY);
    window.localStorage.setItem(CDS_AUTO_RENEW_AT_KEY, String(now));
    const expiresRaw = window.localStorage.getItem('llmgw.expiresAt');
    const expiresTs = expiresRaw ? Date.parse(expiresRaw) : NaN;
    if (Number.isFinite(expiresTs) && now >= expiresTs) {
      for (const key of STORED_SESSION_KEYS) window.localStorage.removeItem(key);
    }
  } catch {
    /* device storage unavailable */
  }
}
