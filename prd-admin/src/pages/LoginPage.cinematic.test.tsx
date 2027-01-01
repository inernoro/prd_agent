import { useEntrySkinStore } from '@/stores/entrySkinStore';
// @vitest-environment jsdom
import { act, StrictMode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import LoginPage from './LoginPage';
import { useAuthStore } from '@/stores/authStore';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const navigation = vi.hoisted(() => ({ navigate: vi.fn() }));
vi.mock('react-router-dom', async (original) => ({ ...await original<typeof import('react-router-dom')>(), useNavigate: () => navigation.navigate }));
const api = vi.hoisted(() => ({ login: vi.fn(), getSsoOptions: vi.fn(), getAdminAuthzMe: vi.fn(), loginWithMiduoPlanetToken: vi.fn(), resetPassword: vi.fn() }));
vi.mock('@/services', () => api);
const methods = vi.hoisted(() => ({
  supportsPasskeys: vi.fn(() => true), loginPasskey: vi.fn(), loginGoogle: vi.fn(), cancelPasskey: vi.fn(),
}));
vi.mock('@/services/real/loginMethods', async (original) => ({
  ...await original<typeof import('@/services/real/loginMethods')>(), ...methods,
}));
vi.mock('@/components/effects/entryMotion', () => ({ prepareEntryScene: () => new Promise(() => {}), profileEntryMotion: vi.fn() }));
let host: HTMLDivElement;
let root: Root;
async function mount(entry = '/login') { await act(async () => { root.render(<MemoryRouter initialEntries={[entry]}><LoginPage /></MemoryRouter>); }); }
async function fill(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ isAuthenticated: false, cdsAutoLoginPaused: false });
  methods.loginPasskey.mockResolvedValue(null);
  sessionStorage.clear();
  useEntrySkinStore.setState({ skin: 'companion' });
  window.matchMedia = vi.fn().mockReturnValue({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() });
  api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: false } });
  host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); host.remove(); vi.unstubAllGlobals(); document.documentElement.removeAttribute('data-theme'); });

describe('登录表单与快速入场', () => {
  it('仅服务端确认应急资格后显示表单，输错可重试，耗尽后收起', async () => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: true } });
    sessionStorage.setItem('prd-miduo-sso-state', 'test-state');
    api.loginWithMiduoPlanetToken.mockResolvedValueOnce({ success: false, error: { code: 'SSO_EMERGENCY_PASSWORD_AVAILABLE' } });
    await mount('/login?ssoProvider=miduo-planet&token=test-token&state=test-state');
    expect(host.textContent).toContain('可成功登录 3 次');
    const username = host.querySelector<HTMLInputElement>('input[autocomplete="username"]')!;
    expect(username.value).toBe('');
    await fill(username, 'member');
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    api.login.mockResolvedValueOnce({ success: false, error: { code: 'INVALID_CREDENTIALS', message: '请重试' } })
      .mockResolvedValueOnce({ success: false, error: { code: 'EMERGENCY_PASSWORD_EXHAUSTED', message: '请联系管理员解锁' } });
    const submit = [...host.querySelectorAll('button')].find(b => b.textContent === '应急密码登录')!;
    await act(async () => submit.click());
    expect(api.login).toHaveBeenCalledWith('member', 'sample-secret', true);
    expect(host.textContent).toContain('请重试');
    await act(async () => submit.click());
    expect(host.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(host.textContent).toContain('请联系管理员解锁');
  });

  it('星球令牌无效时不提供应急登录', async () => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: true } });
    sessionStorage.setItem('prd-miduo-sso-state', 'test-state');
    api.loginWithMiduoPlanetToken.mockResolvedValueOnce({ success: false, error: { code: 'INVALID_TOKEN' } });
    await mount('/login?ssoProvider=miduo-planet&token=test-token&state=test-state&emergency=true');
    expect(host.querySelector('input[autocomplete="current-password"]')).toBeNull();
  });

  it('未开启皮肤时没有角色扫描，鉴权通过直接导航', async () => {
    useEntrySkinStore.setState({ skin: 'standard' });
    api.login.mockResolvedValue({ success: true, data: { user: { username: 'admin' }, accessToken: 'test-token', refreshToken: '', sessionKey: '' } });
    api.getAdminAuthzMe.mockResolvedValue({ success: true, data: { effectivePermissions: ['admin.access'] } });
    await mount();
    expect(host.querySelector('.consciousness-scene')).toBeNull();
    expect(host.querySelector('.identity-scanner')).toBeNull();
    expect(host.querySelector('details')?.textContent).toContain('部署环境安全注入');
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('/', { replace: true });
    expect(host.textContent).not.toContain('核验通过');
  });
  it('空密码不可提交，密码可通过键盘访问显隐并保留输入', async () => {
    await mount();
    expect([...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')?.disabled).toBe(true);
    const password = host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!;
    await fill(password, 'sample-secret');
    const toggle = host.querySelector<HTMLButtonElement>('[aria-label="显示密码"]')!;
    expect(toggle.tabIndex).toBe(0);
    await act(async () => toggle.click());
    expect(password.type).toBe('text'); expect(password.value).toBe('sample-secret');
    expect(host.querySelector('[aria-label="隐藏密码"]')).not.toBeNull();
  });
  it('提交期间显示真实请求状态，失败恢复按钮并播报错误', async () => {
    let rejectLogin!: (value: unknown) => void;
    api.login.mockImplementation(() => new Promise(resolve => { rejectLogin = resolve; }));
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    const submit = [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!;
    await act(async () => submit.click());
    expect(api.login).toHaveBeenCalledWith('admin', 'sample-secret');
    expect(host.querySelector('[data-busy="true"]')).not.toBeNull(); expect(submit.disabled).toBe(true);
    await act(async () => rejectLogin({ success: false, error: { message: '账号或密码不正确，请重试' } }));
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('账号或密码不正确');
    expect(host.querySelector('[data-busy="false"]')).not.toBeNull(); expect(submit.disabled).toBe(false);
  });
  it('仅 SSO 的环境不会出现密码表单，无可用入口时给出恢复指引', async () => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: true } });
    await mount();
    expect(host.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('请联系管理员恢复登录服务');
    expect(host.textContent).not.toContain('MAP_PASSWORD');
  });
  it.each([true, false])('按部署顺序显示入口，CDS 仅在项目授权就绪时显示且不自动跳转 %s', async (enabled) => {
    const statusUrl = 'https://identity.example.org/api/hosted-sso/project-ready?client_id=test';
    const items = [{ provider: 'miduo-planet', label: '米多星球', baseUrl: 'https://planet.example.org', appCode: 'map', redirectUri: 'https://map.example.org/login' }];
    api.getSsoOptions.mockResolvedValue({ success: true, data: {
      items, passwordLoginDisabled: true, passkeyEnabled: true, googleEnabled: true,
      loginPage: { title: '业务工作台', notice: '请用企业账号', methodOrder: ['miduo-planet', 'passkey', 'google', 'cds'] },
      cdsEnabled: true, cdsProjectStatusUrl: statusUrl, cdsProjectBrowserReady: false,
    } });
    const ready = vi.fn().mockResolvedValue(Response.json({ enabled }));
    vi.stubGlobal('fetch', ready);
    await mount('/login?returnUrl=%2Fsettings');
    expect(ready).toHaveBeenCalledWith(statusUrl, expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
    const entries = [...host.querySelectorAll('.login-sso')];
    expect(entries.map(entry => entry.textContent?.trim())).toEqual([
      '米多星球', '通行密钥', 'Google 登录', ...(enabled ? ['CDS 一键登录'] : []),
    ]);
    expect([...host.querySelectorAll('.login-sso-primary')]).toEqual([entries[0]]);
    expect(host.textContent).toContain('业务工作台');
    expect(host.textContent).toContain('请用企业账号');
    if (enabled) expect(host.querySelector('[data-cds-login-entry]')?.getAttribute('href')).toBe('/api/v1/auth/cds/start?returnUrl=%2Fsettings');
    expect(host.querySelector('input[autocomplete="current-password"]')).toBeNull();
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('密码单独开启时不渲染隐藏的授权入口、扩展标记或自动填充', async () => {
    const status = vi.fn();
    vi.stubGlobal('fetch', status);
    api.getSsoOptions.mockResolvedValue({ success: true, data: {
      items: [{ provider: 'miduo-planet', label: '企业登录' }], passwordLoginDisabled: false,
      cdsEnabled: true, passkeyEnabled: true, googleEnabled: true,
      loginPage: { title: '独立登录', notice: '', methodOrder: [] },
    } });
    await mount();
    expect(host.querySelector('.login-sso, [data-cds-login-entry], [autocomplete*="webauthn"]')).toBeNull();
    expect(host.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
    expect(host.textContent).not.toContain('Google');
    expect(status).not.toHaveBeenCalled();
    expect(methods.loginPasskey).not.toHaveBeenCalled();
  });

  it.each([true, false])('其他部署可独立排序，跳过不可用入口且保留密码和绑定说明 %s', async (passkeyEnabled) => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: {
      items: [{ provider: 'miduo-planet', label: '企业登录', baseUrl: 'https://id.example.org', appCode: 'app', redirectUri: 'https://map.example.org/login' }],
      passwordLoginDisabled: false, passkeyEnabled, googleEnabled: true, cdsEnabled: false,
      loginPage: { title: '', notice: '<b>登录提示</b>', methodOrder: ['passkey', 'google', 'miduo-planet'], methodLabels: { google: 'Google 账号' } },
    } });
    await mount();
    const entries = [...host.querySelectorAll('.login-sso')];
    expect(entries.map(entry => entry.textContent?.trim())).toEqual([...(passkeyEnabled ? ['通行密钥'] : []), 'Google 账号', '企业登录']);
    expect([...host.querySelectorAll('.login-sso-primary')]).toEqual([entries[0]]);
    expect(host.textContent).toContain('登录 MAP');
    expect(host.textContent).toContain('<b>登录提示</b>');
    expect(host.textContent).toContain('Google 登录仅限已绑定的 MAP 账号');
    expect(host.querySelector('input[autocomplete="current-password"]')).not.toBeNull();
    expect(host.querySelector('[data-cds-login-entry]')).toBeNull();
  });

  it.each([
    { panelBinding: true, passwordLoginDisabled: false, hidden: true },
    { panelBinding: false, passwordLoginDisabled: false, hidden: false },
    { panelBinding: true, passwordLoginDisabled: true, hidden: false },
  ])('CDS 浮窗登录入口兼顾旧版和仅 SSO 环境 $panelBinding/$passwordLoginDisabled', async ({ panelBinding, passwordLoginDisabled, hidden }) => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled, cdsEnabled: true } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ enabled: true, panelBinding }), {
      headers: { 'content-type': 'application/json' },
    })));
    await mount();
    const entry = host.querySelector<HTMLAnchorElement>('a[data-cds-login-entry][data-cds-project-account-selector]');
    expect(entry?.getAttribute('href')).toBe('/api/v1/auth/cds/start?returnUrl=%2F');
    expect(entry?.hidden).toBe(hidden);
    expect(entry?.hasAttribute('data-cds-binding-check')).toBe(false);
    expect(host.textContent?.includes('一键登录')).toBe(!hidden);
    expect(host.textContent?.includes('切换 CDS 账号')).toBe(!hidden);
  });

  it('浮窗预检只展示绑定指引，切换到已绑定账号后自动恢复且不触发登录', async () => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: false, cdsEnabled: true, cdsPreviewBindingCheck: true } });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ enabled: true, panelBinding: true })));
    await mount();
    expect(host.querySelector('a[data-cds-login-entry]')?.getAttribute('data-cds-binding-check')).toBe('/api/v1/auth/cds/binding/status');
    const report = (detail: string) => act(async () => { document.dispatchEvent(new CustomEvent('cds:binding-status', { detail })); });
    expect(host.querySelector('[data-cds-identity]')).toBeNull();
    await report('unbound');
    expect(host.querySelector('[data-cds-identity]')).toBeNull();
    expect(host.textContent).toContain('绑定当前账号');
    expect(host.textContent).toContain('切换 CDS 账号');
    await report('linked');
    expect(host.querySelector('[data-cds-identity="linked"]')).not.toBeNull();
    expect(host.textContent).not.toContain('绑定当前账号');
    expect(host.textContent).not.toContain('切换 CDS 账号');
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it.each(['unbound', 'denied'])('CDS 返回 %s 后撤回无效快捷登录，切换账号保留原目标', async (result) => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: false, cdsEnabled: true } });
    vi.stubGlobal('fetch', vi.fn().mockImplementation(async () => Response.json({ enabled: true, panelBinding: true })));
    await mount('/login?cdsSso=' + result + '&returnUrl=%2Fquick-creation-agent');
    expect(host.querySelector('a[data-cds-login-entry]')).toBeNull();
    expect(host.querySelector('a[href*="switchAccount=true"]')?.getAttribute('href'))
      .toBe('/api/v1/auth/cds/start?returnUrl=%2Fquick-creation-agent&switchAccount=true');
    expect(host.querySelectorAll('a[href*="switchAccount=true"]')).toHaveLength(1);
    expect(host.querySelector('[role="status"] + a')?.textContent).toBe('切换 CDS 账号');
    expect(host.querySelector('input[type="password"]')).not.toBeNull();
    expect(host.textContent).not.toContain('账户管理');
    expect(host.textContent?.includes('绑定当前账号')).toBe(result === 'unbound');
    expect(navigation.navigate).toHaveBeenCalledWith('/login?returnUrl=%2Fquick-creation-agent', { replace: true });
  });

  it('初次打开登录页遇到网关错误后会自动交出浮窗登录入口', async () => {
    vi.useFakeTimers();
    try {
      api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passwordLoginDisabled: false, cdsEnabled: true } });
      const fetch = vi.fn()
        .mockResolvedValueOnce(new Response('', { status: 503 }))
        .mockResolvedValueOnce(Response.json({ enabled: true, panelBinding: true }));
      vi.stubGlobal('fetch', fetch);

      await mount('/login?returnUrl=%2Fsettings');
      expect(host.querySelector('a[data-cds-login-entry]')).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });

      const entry = host.querySelector<HTMLAnchorElement>('a[data-cds-login-entry]');
      expect(entry?.hidden).toBe(true);
      expect(entry?.getAttribute('href')).toBe('/api/v1/auth/cds/start?returnUrl=%2Fsettings');
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(navigation.navigate).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('已登录的用户先完成企业 SSO 回跳，再返回业务页面', async () => {
    useAuthStore.setState({ isAuthenticated: true });
    sessionStorage.setItem('prd-miduo-sso-state', 'test-state');
    let finish!: (value: unknown) => void;
    api.loginWithMiduoPlanetToken.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
    api.getAdminAuthzMe.mockResolvedValue({ success: true, data: { effectivePermissions: ['admin.access'] } });
    await mount('/login?ssoProvider=miduo-planet&token=test-token&state=test-state&returnUrl=%2Fsettings');
    expect(api.loginWithMiduoPlanetToken).toHaveBeenCalledWith('test-token');
    expect(navigation.navigate).not.toHaveBeenCalled();
    await act(async () => finish({ success: true, data: { user: { username: 'admin' }, accessToken: 'next-token' } }));
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('/settings', { replace: true });
  });

  it('绑定验证回跳失败后保留原会话和返回入口', async () => {
    useAuthStore.setState({ isAuthenticated: true });
    sessionStorage.setItem('prd-miduo-sso-state', 'test-state');
    api.loginWithMiduoPlanetToken.mockResolvedValue({ success: false, error: { message: '企业登录失败' } });
    await mount('/login?ssoProvider=miduo-planet&token=test-token&state=test-state&returnUrl=%2Fsettings&cdsBindingReauth=1');
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('企业登录失败');
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(navigation.navigate).toHaveBeenCalledWith('/login?returnUrl=%2Fsettings&cdsBindingReauth=1', { replace: true });
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '返回原页面')!.click());
    expect(navigation.navigate).toHaveBeenLastCalledWith('/settings', { replace: true });
  });

  it('权限返回前保留原表单，权限通过后直接进入且无需等素材', async () => {
    let authorize!: (value: unknown) => void;
    api.login.mockResolvedValue({ success: true, data: { user: { username: 'admin' }, accessToken: 'test-token', refreshToken: '', sessionKey: '' } });
    api.getAdminAuthzMe.mockImplementation(() => new Promise(resolve => { authorize = resolve; }));
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(navigation.navigate).not.toHaveBeenCalled();
    const password = host.querySelector('input[autocomplete="current-password"]');
    await act(async () => authorize({ success: true, data: { effectivePermissions: ['admin.access'] } }));
    expect(host.querySelector('input[autocomplete="current-password"]')).toBe(password);
    expect(host.querySelector('.cinema-identity-result')).toBeNull();
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('/', { replace: true });
  });

  it('权限未通过不展示授权成功，也不进入工作空间', async () => {
    api.login.mockResolvedValue({ success: true, data: { user: { username: 'admin' }, accessToken: 'test-token', refreshToken: '', sessionKey: '' } });
    api.getAdminAuthzMe.mockResolvedValue({ success: false, error: { message: '暂无工作空间访问权限，请联系管理员' } });
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('暂无工作空间访问权限');
    expect(host.textContent).not.toContain('核验通过');
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('权限请求异常时退出未完成的会话并恢复可重试表单', async () => {
    api.login.mockResolvedValue({ success: true, data: { user: { username: 'admin' }, accessToken: 'test-token', refreshToken: '', sessionKey: '' } });
    api.getAdminAuthzMe.mockRejectedValue(new Error('暂时无法读取访问权限，请重试'));
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(host.querySelector('[role="alert"]')?.textContent).toContain('请重试');
    expect(host.querySelector('[data-phase="idle"]')).not.toBeNull();
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('减少动态效果时不等待片头且只导航一次', async () => {
    window.matchMedia = vi.fn().mockReturnValue({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    api.login.mockResolvedValue({ success: true, data: { user: { username: 'admin' }, accessToken: 'test-token', refreshToken: '', sessionKey: '' } });
    api.getAdminAuthzMe.mockResolvedValue({ success: true, data: { effectivePermissions: ['admin.access'] } });
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('/', { replace: true });
  });

});


describe('已绑定账号的登录方式', () => {
  const login = { success: true, data: {
    user: { userId: 'old-account', username: 'member' }, accessToken: 'test', refreshToken: 'test', sessionKey: 'session',
  } };
  beforeEach(() => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], passkeyEnabled: true, googleEnabled: true } });
    api.getAdminAuthzMe.mockResolvedValue({ success: true, data: { effectivePermissions: ['admin.access'] } });
  });

  it('已经输入密码时迟到的通行密钥选项保留用户名', async () => {
    let options!: (value: unknown) => void;
    api.getSsoOptions.mockImplementationOnce(() => new Promise(resolve => { options = resolve; }));
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => options({ success: true, data: { items: [], passkeyEnabled: true } }));
    expect(host.querySelector<HTMLInputElement>('input[autocomplete^="username"]')!.value).toBe('admin');
    expect([...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.disabled).toBe(false);
  });

  it('旧准入结果不提前完成另一轮登录', async () => {
    const pending: Array<(value: unknown) => void> = [];
    api.getAdminAuthzMe.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
    await mount();
    methods.loginPasskey.mockResolvedValueOnce(login).mockResolvedValueOnce(login);
    const button = [...host.querySelectorAll('button')].find(b => b.textContent === '通行密钥')!;
    await act(async () => { button.click(); button.click(); });
    expect(pending).toHaveLength(2);
    await act(async () => pending[0]({ success: false, error: { message: '过期' } }));
    expect(useAuthStore.getState().isAuthenticated).toBe(true);
    expect(navigation.navigate).not.toHaveBeenCalled();
    await act(async () => pending[1]({ success: true, data: { effectivePermissions: ['admin.access'] } }));
    expect(navigation.navigate).toHaveBeenCalledTimes(1);
  });

  it('完成改密后准入失败返回登录页，提示已保存并清空旧密码', async () => {
    api.getSsoOptions.mockResolvedValueOnce({ success: true, data: { items: [] } });
    api.login.mockResolvedValueOnce({ success: true, data: { ...login.data, mustResetPassword: true } });
    api.resetPassword.mockResolvedValueOnce({ success: true });
    api.getAdminAuthzMe.mockResolvedValueOnce({ success: false, error: { message: '暂无后台权限' } });
    await mount();
    await fill(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!, 'sample-secret');
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '开始身份确认')!.click());
    for (const field of host.querySelectorAll<HTMLInputElement>('input[autocomplete="new-password"]')) {
      await fill(field, 'example-password-1');
    }
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '确认设置')!.click());
    expect(host.textContent).toContain('新密码已保存。暂无后台权限');
    expect(host.querySelector('input[autocomplete="new-password"]')).toBeNull();
    expect(host.querySelector<HTMLInputElement>('input[autocomplete="current-password"]')!.value).toBe('');
  });

  it('浏览器自动填充与主动选择都走同一权限检查', async () => {
    useAuthStore.getState().logout('manual');
    await mount('/login?returnUrl=%2Fsettings');
    expect(host.querySelector('input[autocomplete="username webauthn"]')).not.toBeNull();
    expect(methods.loginPasskey).toHaveBeenCalledWith(expect.any(AbortSignal));
    methods.loginPasskey.mockResolvedValueOnce(login);
    await act(async () => [...host.querySelectorAll('button')].find(b => b.textContent === '通行密钥')!.click());
    expect(methods.cancelPasskey).toHaveBeenCalled();
    expect(api.getAdminAuthzMe).toHaveBeenCalledTimes(1);
    expect(useAuthStore.getState().cdsAutoLoginPaused).toBe(false);
    expect(navigation.navigate).toHaveBeenCalledWith('/settings', { replace: true });
  });

  it('通行密钥自动填充成功仍需 MAP 后台准入', async () => {
    useAuthStore.getState().logout('manual');
    methods.loginPasskey.mockResolvedValueOnce(login);
    api.getAdminAuthzMe.mockResolvedValueOnce({ success: false, error: { message: '没有后台权限' } });
    await mount();
    expect(host.textContent).toContain('没有后台权限');
    expect(useAuthStore.getState().cdsAutoLoginPaused).toBe(true);
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(navigation.navigate).not.toHaveBeenCalled();
  });

  it('Google 验证通过后单独提示后台准入故障，保留手动退出状态', async () => {
    useAuthStore.getState().logout('manual');
    methods.loginGoogle.mockResolvedValueOnce(login);
    api.getAdminAuthzMe.mockRejectedValueOnce(new Error('internal error'));
    await mount('/login?googleLogin=complete');
    expect(host.textContent).toContain('暂时无法确认 MAP 后台访问权限');
    expect(host.textContent).not.toContain('internal error');
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: false, cdsAutoLoginPaused: true });
  });

  it('Google 回调在 StrictMode 只兑换一次', async () => {
    methods.loginGoogle.mockResolvedValue(login);
    await act(async () => root.render(<StrictMode><MemoryRouter initialEntries={['/login?googleLogin=complete']}>
      <LoginPage />
    </MemoryRouter></StrictMode>));
    expect(methods.loginGoogle).toHaveBeenCalledTimes(1);
    expect(api.getAdminAuthzMe).toHaveBeenCalledTimes(1);
    expect(navigation.navigate).toHaveBeenCalledWith('/', { replace: true });
  });

  it('企业回调准入失败时移除登录参数并保留原目标', async () => {
    sessionStorage.setItem('prd-miduo-sso-state', 'test-state');
    api.loginWithMiduoPlanetToken.mockResolvedValueOnce(login);
    api.getAdminAuthzMe.mockRejectedValueOnce(new Error('internal error'));
    await mount('/login?ssoProvider=miduo-planet&token=test-token&state=test-state&returnUrl=%2Fsettings');
    expect(host.textContent).toContain('暂时无法确认 MAP 后台访问权限');
    expect(useAuthStore.getState().isAuthenticated).toBe(false);
    expect(navigation.navigate).toHaveBeenCalledWith('/login?returnUrl=%2Fsettings', { replace: true });
  });

  it('刷新恢复会话后通过权限检查才恢复自动登录，登出后的过期检查无效', async () => {
    const store = useAuthStore.getState();
    store.logout('manual');
    store.login({ ...login.data.user, displayName: '测试', role: 'PM' }, login.data.accessToken);
    store.setPermissionsLoaded(false);
    await useAuthStore.persist.rehydrate();
    expect(useAuthStore.getState()).toMatchObject({ isAuthenticated: true, cdsAutoLoginPaused: true });
    store.setPermissionsLoaded(true);
    expect(useAuthStore.getState().cdsAutoLoginPaused).toBe(false);
    store.logout('manual');
    store.setPermissionsLoaded(true);
    expect(useAuthStore.getState().cdsAutoLoginPaused).toBe(true);
  });

  it.each([true, false])('Google 登录与隐私说明同时显示，不触发授权，开关为 %s', async (googleEnabled) => {
    api.getSsoOptions.mockResolvedValue({ success: true, data: { items: [], googleEnabled, passwordLoginDisabled: true } });
    await mount('/login');
    const link = host.querySelector<HTMLAnchorElement>('a[href="/privacy.html"]');
    expect(host.querySelector('.login-sso-primary')).toBeNull();
    expect(Boolean(link)).toBe(googleEnabled);
    if (googleEnabled) {
      expect(host.textContent).toContain('仅限已绑定的 MAP 账号');
      expect(link?.target).toBe('_blank');
      expect(link?.relList.contains('noreferrer')).toBe(true);
    }
    expect(methods.loginGoogle).not.toHaveBeenCalled();
  });

  it('Google 未绑定时保留返回目标，不兑换、不登录', async () => {
    await mount('/login?googleLogin=unbound&returnUrl=%2Fsettings');
    expect(host.textContent).toContain('未绑定 MAP');
    expect(methods.loginGoogle).not.toHaveBeenCalled();
    expect(api.getAdminAuthzMe).not.toHaveBeenCalled();
    expect(navigation.navigate).toHaveBeenCalledWith('/login?returnUrl=%2Fsettings', { replace: true });
  });

  it('管理登录方式的二次验证不使用新登录方式', async () => {
    useAuthStore.setState({ isAuthenticated: true });
    await mount('/login?cdsBindingReauth=1');
    expect(host.textContent).toContain('验证当前 MAP 账号');
    expect(host.textContent).not.toContain('Google 登录');
    expect(methods.loginPasskey).not.toHaveBeenCalled();
  });

  it.each([['/login', false, true], ['/login', true, false], ['/login?cdsChecked=1', false, false],
    ['/login?cdsSso=cancelled', false, false]] as const)('只在允许自动登录的首次访问标出 CDS 项目入口 %s %s',
    async (url, paused, show) => {
      useAuthStore.setState({ cdsAutoLoginPaused: paused });
      api.getSsoOptions.mockResolvedValue({ success: true, data: {
        items: [], cdsEnabled: true, cdsProjectStatusUrl: 'https://cds.test/api/hosted-sso/project-ready',
      } });
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ enabled: true })));
      await mount(url);
      expect(Boolean(host.querySelector('[data-cds-identity="project"]'))).toBe(show);
      expect(navigation.navigate.mock.calls.some(([target]) => target.includes('/auth/cds'))).toBe(false);
    });
});
