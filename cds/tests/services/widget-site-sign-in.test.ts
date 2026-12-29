import { afterEach, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { buildWidgetScript } from '../../src/widget-script.js';

const projectStatusUrl = '/_cds/api/hosted-sso/panel/status';
const authoritySessionUrl = 'https://cds.example.test/api/hosted-sso/panel/session';
const loginEntry = 'https://map.example.test/api/v1/auth/cds/start';

it('短阶段合并，运行异常、构建失败、部署中断和取消立即覆盖，撤销旧定时器', () => {
  const script = buildWidgetScript('example', 'main');
  const start = script.indexOf('function showV13Delivery(');
  const source = script.slice(start, script.indexOf('function readV13Log(', start));
  for (const phase of ['build_failed', 'compile_failed', 'cds_interrupted', 'deploy_failed', 'deploy_cancelled', 'runtime_down']) {
    const previous = { phase: 'building', tone: 'active' };
    const cancel = vi.fn();
    const state = {
      v13VisibleDelivery: previous, v13StageShownAt: 0, v13StageTimer: null,
      performance: { now: () => 250 }, render: vi.fn(), setTimeout: () => 9, clearTimeout: cancel,
    };
    const show = vm.runInNewContext(source + '\nshowV13Delivery', state);
    expect(show({ phase: 'deploying', tone: 'active' })).toBe(previous);
    const failure = { phase, tone: 'failed' };
    expect(show(failure)).toBe(failure);
    expect(cancel).toHaveBeenCalledWith(9);
    expect(state.v13StageTimer).toBeNull();
  }
});

it('运行采样未知时仍显示同一提交的排队和失败，不能把旧结果当成当前状态或报成功', () => {
  const script = buildWidgetScript('owned', 'main');
  const code = script.slice(script.indexOf('function getPreviewDelivery('), script.indexOf('function showV13Delivery('));
  const delivery = vm.runInNewContext('(' + code.trim() + ')');
  const commitSha = 'a'.repeat(40);
  const facts = { githubCommitSha: commitSha, ciTargetSha: commitSha, ciImageStatus: 'ready', previewRuntime: 'unknown' };
  const failed = { commitSha, status: 'failed', failure: { owner: 'cds', code: 'cds.start.memory_timeout', retryable: true } };
  const withRun = (status: string) => ({ ...facts, previewDeployment: { commitSha, status } });
  expect(delivery(withRun('queued'), null, 'building').phase).toBe('await_deploy');
  const queued = { ...facts, lastDeployDispatchCommitSha: commitSha, lastDeployDispatchStatus: 'queued' };
  expect(delivery(queued, null, 'running')).toMatchObject({ phase: 'await_deploy', chip: '部署排队中', tone: 'active' });
  expect(delivery({ ...queued, previewRuntime: 'paused' }, null, 'running').phase).toBe('runtime_paused');
  expect(delivery({ ...queued, lastDeployDispatchStatus: 'failed', previewRuntime: undefined }, null, 'running').phase).toBe('deploy_failed');
  expect(delivery({ ...queued, lastDeployDispatchCommitSha: 'stale', previewRuntime: undefined }, null, 'running').chip).toBe('等待部署');
  expect(delivery(withRun('starting'), null, 'starting').phase).toBe('deploying');
  expect(delivery(withRun('cancelled'), null, 'error').phase).toBe('deploy_cancelled');
  expect(delivery({ ...facts, previewDeployment: failed }, null, 'error'))
    .toMatchObject({ phase: 'cds_failed', label: '启动内存不足', tone: 'failed', retry: false });
  expect(delivery({ ...facts, previewRuntime: 'down', previewDeployment: failed }, null, 'error').retry).toBe(true);
  expect(delivery({ ...facts, previewDeployment: { ...failed, commitSha: 'b'.repeat(40) } }, null, 'error').phase)
    .toBe('runtime_unknown');
  expect(delivery(withRun('running'), commitSha, 'running').phase).toBe('runtime_unknown');
  expect(delivery({ ...withRun('queued'), previewRuntime: 'paused' }, null, 'idle').phase).toBe('runtime_paused');
});

it('only a verified incremental manifest may stand in for a missing uniform commit', () => {
  const script = buildWidgetScript('owned', 'main');
  const code = script.slice(script.indexOf('function getPreviewDelivery('), script.indexOf('function showV13Delivery('));
  const delivery = vm.runInNewContext('(' + code.trim() + ')');
  const commitSha = 'a'.repeat(40);
  const run = { commitSha, status: 'running', servingVersionVerified: true };
  const facts = { githubCommitSha: commitSha, previewDeployment: run };
  expect(delivery(facts, null, 'running')).toMatchObject({ phase: 'deployed', servingVersion: commitSha });
  expect(delivery(facts, 'b'.repeat(40), 'running').phase).toBe('confirming');
  const reused = { ...facts, previewDeployment: { ...run, verifiedImageSha: 'b'.repeat(40) } };
  expect(delivery(reused, 'b'.repeat(40), 'running')).toMatchObject({ phase: 'deployed', servingVersion: commitSha });
  expect(delivery(reused, 'c'.repeat(40), 'running').phase).toBe('confirming');
  const retained = { githubCommitSha: commitSha, ciTargetSha: commitSha, ciImageStatus: 'ready',
    verifiedServingManifest: { commitSha, verifiedImageSha: 'b'.repeat(40) } };
  expect(delivery(retained, 'b'.repeat(40), 'running')).toMatchObject({ phase: 'deployed', servingVersion: commitSha });
  expect(delivery(retained, 'c'.repeat(40), 'running').phase).toBe('await_deploy');
  expect(delivery({ ...retained, ciImageStatus: 'failed' }, 'b'.repeat(40), 'running').phase).toBe('build_failed');
  const next = 'c'.repeat(40);
  const pushed = { ...retained, githubCommitSha: next, targetCommitSha: next };
  expect(delivery(pushed, 'b'.repeat(40), 'running')).toMatchObject({ target: next, phase: 'pushed' });
  expect(delivery({ ...pushed, ciTargetSha: next }, 'b'.repeat(40), 'running'))
    .toMatchObject({ target: next, phase: 'await_deploy' });
  expect(delivery({ ...retained, previewDeployment: { commitSha, status: 'starting' } },
    'b'.repeat(40), 'running').phase).toBe('deploying');
  expect(delivery(facts, null, 'error').phase).toBe('runtime_down');
  expect(delivery({ ...facts, previewDeployment: { ...run, servingVersionVerified: false } }, null, 'running').phase).toBe('confirming');
  expect(delivery({ ...facts, githubCommitSha: 'b'.repeat(40) }, null, 'running').phase).toBe('pushed');
});

it('V13 用已核实的部署版本确认完成，同时保留镜像来源', () => {
  const script = buildWidgetScript('owned', 'main');
  const commitSha = 'a'.repeat(40), runningSha = 'b'.repeat(40);
  const manifest = { commitSha, verifiedImageSha: runningSha };
  const update = vi.fn();
  const render = vm.runInNewContext([
    script.slice(script.indexOf('function shortSha('), script.indexOf('function clearSyncResetTimer(')),
    script.slice(script.indexOf('function getPreviewDelivery('), script.indexOf('function showV13Delivery(')),
    script.slice(script.indexOf('function renderV13('), script.indexOf("    v13Root.toggleAttribute('data-pending'", script.indexOf('function renderV13('))) + '}',
    "(facts, sha) => renderV13(getPreviewDelivery(facts, sha, 'running'), facts, sha)",
  ].join('\n'), {
    projectId: 'demo', BRANCH_NAME: 'main', deliveryFacts: {}, branchConnectionState: 'connected',
    v13Panel: { update }, v13Payload: '', v13LastPush: commitSha, v13DeployNotice: '', v13PushNotice: '',
    v13Log: '', siteSignInEnabled: false, loginEntry: () => null, syncV13Log: vi.fn(),
    v13PhaseTiming: () => ({}), showV13Delivery: (candidate: unknown) => candidate,
  });
  const facts = { githubCommitSha: commitSha, ciTargetSha: commitSha, ciImageStatus: 'ready' };
  const panel = script.indexOf('function mountCdsPanel(');
  const start = script.indexOf('function update(next) {', panel);
  const updateTitle = vm.runInNewContext(`
    let loaded, s, label;
    const root = { dataset: {}, toggleAttribute() {}, style: { setProperty() {} } };
    ${script.slice(script.indexOf('const STAGE =', panel), script.indexOf('const RING =', panel))}
    const $ = () => ({}), set = () => {};
    ${script.slice(start, script.indexOf("set('.cds-sub'", start))}
      return label;
    }
    update
  `);
  render(facts, runningSha);
  expect(updateTitle(update.mock.lastCall?.[0])).toBe('等待部署');
  render({ ...facts, lastDeployDispatchStatus: 'queued', lastDeployDispatchCommitSha: commitSha }, runningSha);
  expect(updateTitle(update.mock.lastCall?.[0])).toBe('部署排队中');
  render({ ...facts, previewDeployment: { commitSha, status: 'starting' } }, runningSha);
  expect(updateTitle(update.mock.lastCall?.[0])).toBe('部署中');
  for (const proof of [{ verifiedServingManifest: manifest },
    { previewDeployment: { ...manifest, status: 'running', servingVersionVerified: true } }]) {
    render({ ...facts, ...proof }, runningSha);
    expect(updateTitle(update.mock.lastCall?.[0])).toBe('部署完成');
    expect(update.mock.lastCall?.[0]).toMatchObject({ stage: 'deployed', running: { sha: 'aaaaaaa' },
      target: { sha: 'aaaaaaa', msg: expect.stringContaining('bbbbbbb') } });
    render({ ...facts, ...proof }, 'c'.repeat(40));
    expect(update.mock.lastCall?.[0].running.sha).toBe('ccccccc');
  }
  render(facts, commitSha);
  expect(updateTitle(update.mock.lastCall?.[0])).toBe('新版本已上线');
});

function client(fetch: typeof globalThis.fetch, path?: string, pageUrl = loginEntry) {
  vi.useFakeTimers();
  const script = buildWidgetScript('owned', 'main');
  const start = script.indexOf('async function readSiteSignInStatus(');
  const probeStart = start === -1 ? script.indexOf('function checkSiteSignIn(') : start;
  const end = script.indexOf('function probeProjectAccount()', start);
  expect(probeStart).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(probeStart);
  let entry = loginEntry;
  const hint = { remove: vi.fn() };
  const state = {
    loginIssuer: '',
    API: '/_cds/api', authEntry: () => entry, root: { isConnected: true },
    consoleOrigin: 'https://cds.example.test', navigator: { connection: { saveData: false } },
    location: new URL(pageUrl), CustomEvent, HOSTED_CDS: false, performance: { now: () => Date.now() }, clearTimeout,
    onLoginPage: () => new URL(pageUrl).pathname === '/login',
    document: { querySelector: () => ({ href: entry, hasAttribute: () => path !== undefined, getAttribute: () => path }),
      hidden: false, head: { appendChild: vi.fn() }, createElement: vi.fn(() => hint), dispatchEvent: vi.fn() },
    siteLoginEntry: '', siteSignInCheck: 0, siteSignInPending: false, siteSignInRefresh: false, siteSignInEnabled: false,
    previewSetup: { acceptStatus: vi.fn() },
    URL, siteAccountAction: '', siteAccountLogin: '', accountTip: '',
    fetch, setTimeout, AbortSignal, render: vi.fn(),
    checkSiteSignIn: (_force?: boolean) => Promise.resolve(),
  };
  vm.runInNewContext(script.slice(probeStart, end), state);
  return { state, setEntry: (next: string) => { entry = next; } };
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
});

const standardCheck = '/api/v1/auth/cds/binding/status';
const page = 'https://map.example.test/login';
it.each([
  ['?returnUrl=%2Fnotes', '/api/v1/auth/cds/start', true],
  ['', '/api/v1/auth/cds/start', true],
  ['?returnUrl=%2F%2Fother.test', '/api/v1/auth/cds/start', false],
  ['?returnUrl=%2F%5Cother.test', '/api/v1/auth/cds/start', false],
  ['?cdsSso=denied', '/api/v1/auth/cds/start', false],
  ['?state=callback', '/api/v1/auth/cds/start', false],
  ['#callback', '/api/v1/auth/cds/start', false],
  ['', 'https://other.test/start', false],
] as const)('only the live registered path can precede app initialization (%s %s)', async (suffix, loginPath, enabled) => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () =>
    Response.json({ ready: true, binding: 'linked', loginPath }));
  const { state } = client(fetch, standardCheck, page + suffix);
  const script = buildWidgetScript('owned', 'main');
  const scope = Object.assign(state, { window: { top: {} }, projectAccount: { state: 'hidden' },
    document: { ...state.document, querySelector: () => null }, loginIssuer: state.consoleOrigin });
  scope.window.top = scope.window;
  vm.runInNewContext(script.slice(script.indexOf('function loginEntry('), script.indexOf('async function readSiteSignInStatus(')), scope);
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(10);
  expect(state.siteSignInEnabled).toBe(enabled);
  expect(fetch).toHaveBeenCalledOnce();
  if (enabled) {
    expect(state.siteLoginEntry).toBe(loginEntry + '?returnUrl=' + (suffix ? '%2Fnotes' : '%2F'));
    fetch.mockResolvedValueOnce(Response.json({ ready: false, switchAccount: true }));
    await state.checkSiteSignIn(true);
    await vi.advanceTimersByTimeAsync(5);
    expect(state.siteSignInEnabled).toBe(false);
    expect(state.siteLoginEntry).toBe('');
  }
});

it.each(['linked', 'unbound', 'denied', 'retry', undefined])('one live request overlaps bootstrap, waits for the application and requires a verified binding (%s)', async binding => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ ready: true, binding }));
  const { state, setEntry } = client(fetch, standardCheck, page);
  state.loginIssuer = state.consoleOrigin;
  setEntry('');
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(50);
  expect(fetch).toHaveBeenCalledWith(authoritySessionUrl + '?bindingCheck=live',
    expect.objectContaining({ credentials: 'include', cache: 'no-store', redirect: 'error', priority: 'high' }));
  expect(state.siteSignInEnabled).toBe(false);
  setEntry(loginEntry);
  await state.checkSiteSignIn();
  expect(fetch).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(binding === 'linked');
  expect(state.document.dispatchEvent.mock.calls[0][0].detail).toBe(binding ?? 'retry');
});

it('a focus change invalidates an early positive result and queries the new session', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ready: true, binding: 'linked' }))
    .mockResolvedValueOnce(Response.json({ ready: false, switchAccount: true }));
  const { state, setEntry } = client(fetch, standardCheck, page);
  state.loginIssuer = state.consoleOrigin;
  setEntry('');
  await state.checkSiteSignIn();
  await state.checkSiteSignIn(true);
  setEntry(loginEntry);
  await state.checkSiteSignIn();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.siteAccountAction).toBe('switch');
});

it.each(['away', 'rejected', 'hidden', 'saveData', 'invalid', 'hosted'])('no eager authenticated request for %s', async mode => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ enabled: false }));
  const { state, setEntry } = client(fetch, standardCheck, mode === 'away' ? page + '/other' : mode === 'rejected' ? page + '?cdsSso=denied' : page);
  state.loginIssuer = mode === 'invalid' ? 'https://bad.example.test/other' : state.consoleOrigin;
  state.document.hidden = mode === 'hidden';
  state.HOSTED_CDS = mode === 'hosted';
  state.navigator.connection.saveData = mode === 'saveData';
  setEntry('');
  await state.checkSiteSignIn();
  expect(fetch.mock.calls.every(([url, opts]) => url === projectStatusUrl && opts?.credentials === 'omit')).toBe(true);
  if (mode === 'away' || mode === 'hosted') expect(fetch).not.toHaveBeenCalled();
});

it('an unsupported topology still requires the original single-use browser check', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ ready: false, unsupported: true }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: true, ticket: 'A'.repeat(43) }))
    .mockResolvedValueOnce(Response.json({ state: 'unbound' }));
  const { state } = client(fetch, standardCheck, page);
  state.loginIssuer = state.consoleOrigin;
  await state.checkSiteSignIn();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([authoritySessionUrl + '?bindingCheck=live', projectStatusUrl,
    authoritySessionUrl + '?bindingCheck=1', new URL(standardCheck, page).href]);
  expect(state.siteSignInEnabled).toBe(false);
});

function gatewayClient(url = 'https://map.example.test/', mode = 'portal', pathname = '/login') {
  const origin = 'https://map.example.test';
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({ enabled: false, setup: { mode, url } }));
  const { state } = client(fetch, undefined, 'https://gateway.example.test' + pathname);
  const script = buildWidgetScript('owned', 'main');
  const attrs: Record<string, string> = {
    'data-cds-portal-login': 'map.gateway.cds', action: origin + '/api/v1/auth/cds/gateway/start',
  };
  const form = { hidden: true, method: 'post', target: '_self', elements: [{ type: 'hidden', name: 'returnTo' }],
    getAttribute: (name: string) => attrs[name], removeAttribute: (name: string) => { delete attrs[name]; },
    requestSubmit: vi.fn() };
  const frame = { contentWindow: {}, src: '', setAttribute: vi.fn(), remove: vi.fn() };
  const appendChild = vi.fn();
  const win = new EventTarget();
  const button = { disabled: false, lastChild: { nodeValue: '' }, setAttribute: vi.fn(), removeAttribute: vi.fn() };
  let present = true;
  const scope = Object.assign(state, {
    window: Object.assign(win, { top: win }), projectAccount: { state: 'hidden' },
    document: { ...state.document, querySelector: (selector: string) => present && selector.startsWith('form[hidden]') ? form : null,
      createElement: () => frame, body: { appendChild } },
    branchConnectionState: 'connected', branchStreamInterrupted: false, loginNavigation: null, setInterval, clearInterval,
    v13Root: { querySelector: (selector: string) => selector.includes('.cds-login') ? button : null },
  });
  vm.runInNewContext(script.slice(script.indexOf('function onLoginPage('), script.indexOf('async function readSiteSignInStatus(')), scope);
  const click = vm.runInNewContext(script.slice(script.indexOf('function syncLoginNavigation('),
    script.indexOf('  var avoidanceFrame=')) + 'signInToPreview', scope);
  const send = (status: string, from = origin, source = frame.contentWindow, type = 'map.gateway.cds') =>
    win.dispatchEvent(Object.assign(new Event('message'), { origin: from, source, data: { type, status } }));
  return { state, attrs, form, frame, appendChild, fetch, win, click, button, send, leave: () => { present = false; } };
}

it.each(['/login', '/llmgw/login', '/llmgw/login/'])('网关 %s 只认配对主入口的当前窗口，点击后立即反馈且只提交一次 POST', async pathname => {
  const { state, frame, fetch, appendChild, win, send, click, form, button } = gatewayClient(undefined, undefined, pathname);
  const check = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(projectStatusUrl, expect.objectContaining({ credentials: 'omit', redirect: 'error' }));
  expect(appendChild).toHaveBeenCalledWith(frame);
  expect(frame.src).toBe('https://map.example.test/api/v1/auth/cds/gateway/status');
  send('linked', 'https://other.example.test');
  send('linked', undefined, {});
  send('linked', undefined, undefined, 'other');
  send('invalid');
  expect(frame.remove).not.toHaveBeenCalled();
  expect(state.siteSignInEnabled).toBe(false);
  send('linked');
  await check;
  expect(frame.remove).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(true);
  expect(form.requestSubmit).not.toHaveBeenCalled();
  const pending = click();
  click();
  expect(form.requestSubmit).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  expect(button.lastChild.nodeValue).toBe('正在登录');
  await vi.advanceTimersByTimeAsync(2100);
  expect(button.lastChild.nodeValue).toContain('2s');
  win.dispatchEvent(new Event('pagehide'));
  await pending;
  expect(button.disabled).toBe(false);
});

it.each(['/llmgw/login', '/llmgw/usage', '/other/login'])('非网关登录页或缺少接入声明时 %s 不预读也不显示登录', async pathname => {
  const { state, fetch, leave } = gatewayClient(undefined, undefined, pathname);
  if (pathname === '/llmgw/login') leave();
  await state.checkSiteSignIn();
  expect(fetch).not.toHaveBeenCalled();
  expect(state.siteSignInEnabled).toBe(false);
});

it.each([['unbound', 'portal-bind'], ['signed-out', 'login'], ['switch-account', 'switch'],
  ['unavailable', 'retry'], ['timeout', 'retry']])('网关状态 %s 只提供恢复操作', async (hint, action) => {
  const { state, send, form, frame } = gatewayClient();
  const check = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(hint === 'timeout' ? 9001 : 1);
  send(hint);
  await check;
  send('linked');
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.siteAccountAction).toBe(action);
  if (hint === 'unbound') expect(state.siteAccountLogin).toBe('https://map.example.test/');
  expect(frame.remove).toHaveBeenCalledOnce();
  expect(form.requestSubmit).not.toHaveBeenCalled();
});

it.each([['https://other.example.test', 'portal'], ['http://map.example.test', 'portal'],
  ['https://map.example.test/login', 'portal'], ['https://map.example.test', 'project']])(
  '网关拒绝未配对入口 %s (%s)，不探测也不提交', async (url, mode) => {
    const { state, appendChild, form } = gatewayClient(url, mode);
    await state.checkSiteSignIn();
    expect(appendChild).not.toHaveBeenCalled();
    expect(state.siteSignInEnabled).toBe(false);
    expect(form.requestSubmit).not.toHaveBeenCalled();
  });

it('网关离开登录页撤销未完成的检查，不复用过期结果', async () => {
  const { state, send, leave, frame } = gatewayClient();
  const check = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  leave();
  await state.checkSiteSignIn();
  expect(frame.remove).toHaveBeenCalledOnce();
  send('linked');
  await check;
  expect(state.siteSignInEnabled).toBe(false);
});

it('网关被动过期声明 data-cds-auto-renew 时，仅在已绑定在线账号下自动提交一次续签', async () => {
  const signedOut = gatewayClient();
  signedOut.attrs['data-cds-auto-renew'] = '1';
  const unauthedCheck = signedOut.state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  signedOut.send('signed-out');
  await unauthedCheck;
  expect(signedOut.form.requestSubmit).not.toHaveBeenCalled();

  const linked = gatewayClient();
  linked.attrs['data-cds-auto-renew'] = '1';
  // 分支流暂时中断时 signInToPreview 提前返回，不得提前消耗单次自动续签锁
  (linked.state as Record<string, unknown>).branchStreamInterrupted = true;
  const interruptedCheck = linked.state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  linked.send('linked');
  await interruptedCheck;
  expect(linked.form.requestSubmit).not.toHaveBeenCalled();
  expect(linked.attrs['data-cds-auto-renew']).toBe('1');

  // 连接恢复后再次检查，成功提交一次并锁定不再重复提交
  (linked.state as Record<string, unknown>).branchStreamInterrupted = false;
  const firstCheck = linked.state.checkSiteSignIn(true);
  await vi.advanceTimersByTimeAsync(1);
  linked.send('linked');
  await firstCheck;
  expect(linked.form.requestSubmit).toHaveBeenCalledOnce();
  expect(linked.attrs['data-cds-auto-renew']).toBeUndefined();
  linked.win.dispatchEvent(new Event('pagehide'));

  const secondCheck = linked.state.checkSiteSignIn(true);
  await vi.advanceTimersByTimeAsync(1);
  linked.send('linked');
  await secondCheck;
  expect(linked.form.requestSubmit).toHaveBeenCalledOnce();
});

it('跳转被取消或浏览器拒绝时允许手动重试，不会自动重复登录', async () => {
  vi.useFakeTimers();
  const script = buildWidgetScript('owned', 'main');
  const navigation = script.slice(script.indexOf('function syncLoginNavigation('), script.indexOf('  var avoidanceFrame='));
  const assign = vi.fn();
  const button = { disabled: false, lastChild: { nodeValue: '' }, setAttribute: vi.fn(), removeAttribute: vi.fn() };
  const feedback = { dataset: { result: '' }, textContent: '', replaceChildren() { this.textContent = ''; } };
  const signIn = vm.runInNewContext(navigation + 'signInToPreview', {
    root: { isConnected: true }, authEntry: () => loginEntry, siteLoginEntry: loginEntry, siteSignInEnabled: true,
    branchConnectionState: 'connected', branchStreamInterrupted: false,
    siteAccountAction: '', loginNavigation: null, feedbackTimer: null, location: { assign }, window: new EventTarget(),
    v13Root: { querySelector: (selector: string) => selector.includes('.cds-login') ? button :
      selector === '.cds-feedback' || selector.startsWith('[data-result') ? feedback : null },
    setTimeout, clearTimeout, setInterval, clearInterval, URL, performance,
  });
  const pending = signIn();
  signIn(true);
  await vi.advanceTimersByTimeAsync(14999);
  expect(assign).toHaveBeenCalledOnce();
  expect(button.disabled).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  await pending;
  expect(button.disabled).toBe(false);
  expect(feedback.textContent).toContain('重试');
  expect(assign).toHaveBeenCalledOnce();
  assign.mockImplementationOnce(() => { throw new Error('navigation blocked'); });
  await signIn(true);
  expect(assign).toHaveBeenLastCalledWith(loginEntry + '?useCurrentAccount=true&chooseProjectAccount=true');
  expect(button.disabled).toBe(false);
  await vi.advanceTimersByTimeAsync(5000);
  expect(feedback.textContent).toBe('');
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['unbound', 'denied'])('a legacy app does not offer the same rejected login again (%s)', async result => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: true }));
  const { state } = client(fetch, undefined, 'https://map.example.test/login?cdsSso=' + result);
  state.location.search = '';
  await state.checkSiteSignIn();
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.siteAccountAction).toBe('');
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each(['linked', 'unbound', 'denied', 'invalid'])('checks the current preview before enabling login (%s)', async result => {
  const ticket = 'a'.repeat(43);
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: true, ticket }))
    .mockResolvedValueOnce(Response.json({ state: result }));
  const { state } = client(fetch, '/api/v1/auth/cds/binding/status');
  await state.checkSiteSignIn();
  expect(fetch.mock.calls[1]?.[0]).toBe(authoritySessionUrl + '?bindingCheck=1');
  expect(fetch.mock.calls[1]?.[1]?.priority).toBe('auto');
  expect(fetch.mock.calls[2]?.[0]).toBe('https://map.example.test/api/v1/auth/cds/binding/status');
  expect(fetch.mock.calls[2]?.[1]).toMatchObject({ credentials: 'omit', method: 'POST', redirect: 'error', body: JSON.stringify({ ticket }) });
  expect(state.siteSignInEnabled).toBe(result === 'linked');
  expect(state.siteAccountAction).toBe(result === 'invalid' ? 'retry' : '');
  expect(state.document.dispatchEvent.mock.calls[0][0].detail).toBe(result === 'invalid' ? 'retry' : result);
});

it.each(['//other.example/path', 'https://other.example/path', '/path?next=1'])('never sends a lookup to %s', async path => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: true, ticket: 'A'.repeat(43) }));
  const { state } = client(fetch, path);
  await state.checkSiteSignIn();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(state.siteSignInEnabled).toBe(false);
});

it('recovers both checks on the first page and does not duplicate an in-flight check', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response('', { status: 503 }))
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockRejectedValueOnce(new DOMException('timeout', 'TimeoutError'))
    .mockResolvedValueOnce(Response.json({ ready: true }));
  const { state } = client(fetch);

  const initialCheck = state.checkSiteSignIn();
  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();
  await initialCheck;

  expect(fetch.mock.calls.map(([url, init]) => [url, init?.credentials])).toEqual([
    [projectStatusUrl, 'omit'], [projectStatusUrl, 'omit'],
    [authoritySessionUrl, 'include'], [authoritySessionUrl, 'include'],
  ]);
  expect(new Set(fetch.mock.calls.map(([, init]) => init?.signal)).size).toBe(4);
  expect(state.siteSignInEnabled).toBe(true);
  expect(state.render).toHaveBeenCalledOnce();
});

it.each([false, true])('coalesces focus events and ignores a stale ready=%s result', async (stale) => {
  let finish!: (result: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const site = () => Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl });
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(site()).mockReturnValueOnce(pending)
    .mockResolvedValueOnce(site()).mockResolvedValueOnce(Response.json({ ready: !stale }));
  const { state } = client(fetch);

  const first = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(0);
  expect(fetch).toHaveBeenCalledTimes(2);
  await state.checkSiteSignIn(true);
  await state.checkSiteSignIn(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  finish(Response.json({ ready: stale }));
  await first;

  expect(fetch).toHaveBeenCalledTimes(4);
  expect(state.siteSignInEnabled).toBe(!stale);
  expect(state.siteAccountAction).toBe(stale ? 'login' : '');
  expect(state.render).toHaveBeenCalledOnce();
});

it('offers a CDS login without enabling one-click for a guest', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: false }));
  const { state } = client(fetch);

  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();

  expect(fetch).toHaveBeenCalledTimes(2);
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.siteAccountAction).toBe('login');
  expect(state.siteAccountLogin).toBe('https://cds.example.test/login?choose_account=1');
  expect(state.render).toHaveBeenCalledOnce();
});

it('offers a switch without binding, then rechecks in the same document', async () => {
  const site = () => Response.json({ enabled: true, sessionCheckUrl: authoritySessionUrl });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(site)
    .mockResolvedValueOnce(Response.json({ ready: false, switchAccount: true }))
    .mockImplementationOnce(site).mockResolvedValueOnce(Response.json({ ready: true }));
  const { state, setEntry } = client(fetch);
  setEntry('bind');
  await state.checkSiteSignIn();
  expect(state.previewSetup.acceptStatus).toHaveBeenCalledWith({ enabled: true, sessionCheckUrl: authoritySessionUrl });
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.siteAccountAction).toBe('switch');
  await state.checkSiteSignIn(true);
  expect(state.siteSignInEnabled).toBe(true);
  expect(state.siteAccountAction).toBe('');
  setEntry('');
  await state.checkSiteSignIn();
  expect(state.siteAccountLogin).toBe('');
  expect(state.siteSignInEnabled).toBe(false);
});

it.each([{}, { enabled: false }, { enabled: true, sessionCheckUrl: 'javascript:alert(1)' }])(
  'does not advertise CDS on an unregistered or invalid site %o', async data => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ enabled: false, ...data }));
    const { state } = client(fetch);
    await state.checkSiteSignIn();
    expect(fetch).toHaveBeenCalledOnce();
    expect(state.siteAccountAction).toBe('');
    expect(state.siteSignInEnabled).toBe(false);
  },
);

it('discards delayed results and stops retries after leaving the login page', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(new Response('', { status: 503 }));
  const { state, setEntry } = client(fetch);
  const initialCheck = state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(1);
  setEntry('');
  await state.checkSiteSignIn();
  await vi.runAllTimersAsync();
  await initialCheck;

  expect(fetch).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(false);
  expect(state.render).not.toHaveBeenCalled();
});

it.each(['leave', 'expire', 'focus'])('discards public login discovery on %s without speculative credentials', async (reason) => {
  const site = () => Response.json({ enabled: true, panelBinding: true, sessionCheckUrl: authoritySessionUrl });
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(site)
    .mockResolvedValueOnce(Response.json({ enabled: false }));
  const { state, setEntry } = client(fetch, '/binding', 'https://map.example.test/login');
  setEntry('');
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(299);
  expect(state.render).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.render).toHaveBeenCalledOnce();
  expect(fetch.mock.calls[0]?.[1]).toMatchObject({ credentials: 'omit', cache: 'no-store', redirect: 'error' });
  expect(state.document.head.appendChild).toHaveBeenCalledTimes(1);
  expect(state.document.head.appendChild).toHaveBeenCalledWith(expect.objectContaining({
    rel: 'preconnect', href: state.consoleOrigin, crossOrigin: 'use-credentials',
  }));
  if (reason === 'leave') {
    state.onLoginPage = () => false;
    await state.checkSiteSignIn();
    state.onLoginPage = () => true;
  } else if (reason === 'expire') {
    await vi.advanceTimersByTimeAsync(5000);
  } else {
    await state.checkSiteSignIn(true);
  }
  expect(state.render).toHaveBeenCalledTimes(2);
  setEntry(loginEntry);
  await state.checkSiteSignIn();
  expect(state.document.createElement.mock.results[0].value.remove).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([projectStatusUrl, projectStatusUrl]);
  expect(state.siteSignInEnabled).toBe(false);
});

it('后台打开后在项目入口出现前聚焦，只恢复一次预连接，后续依旧重新查授权', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, panelBinding: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ enabled: false }));
  const { state, setEntry } = client(fetch, '/binding', 'https://map.example.test/login');
  setEntry('');
  state.document.hidden = true;
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(350);
  expect(state.document.createElement).not.toHaveBeenCalled();
  state.document.hidden = false;
  await state.checkSiteSignIn(true);
  await state.checkSiteSignIn(true);
  expect(state.document.head.appendChild).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  setEntry(loginEntry);
  await state.checkSiteSignIn();
  expect(state.document.createElement.mock.results[0].value.remove).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([projectStatusUrl, projectStatusUrl]);
  expect(state.siteSignInEnabled).toBe(false);
});

it.each(['other', 'hidden', 'saveData', 'invalid', 'disabled'])('跳过不适合预连接的登录页 %s', async reason => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({
    enabled: reason !== 'disabled', panelBinding: true,
    sessionCheckUrl: reason === 'invalid' ? authoritySessionUrl + '/other' : authoritySessionUrl,
  }));
  const { state, setEntry } = client(fetch, '/binding', 'https://map.example.test/login');
  if (reason === 'other') state.consoleOrigin = 'https://other.example.test';
  state.navigator.connection.saveData = reason === 'saveData';
  state.document.hidden = reason === 'hidden';
  setEntry('');
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(5000);
  expect(state.document.createElement).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
});

it('只提高登录页有效入口的会话和绑定检查优先级，预连接不产生身份请求', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ enabled: true, panelBinding: true, sessionCheckUrl: authoritySessionUrl }))
    .mockResolvedValueOnce(Response.json({ ready: true, ticket: 't'.repeat(43) }))
    .mockResolvedValueOnce(Response.json({ state: 'linked' }));
  const { state, setEntry } = client(fetch, '/binding', 'https://map.example.test/login');
  setEntry('');
  await state.checkSiteSignIn();
  await vi.advanceTimersByTimeAsync(400);
  expect(fetch).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(false);
  setEntry(loginEntry);
  await state.checkSiteSignIn();
  expect(fetch.mock.calls.map(([, options]) => [options?.priority, options?.credentials])).toEqual([
    ['auto', 'omit'], ['high', 'include'], ['high', 'omit'],
  ]);
  expect(state.document.createElement.mock.results[0].value.remove).toHaveBeenCalledOnce();
  expect(state.siteSignInEnabled).toBe(true);
});

it('does not start login discovery, timers or session requests on a business page', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const { state, setEntry } = client(fetch);
  setEntry('');
  await state.checkSiteSignIn();
  await state.checkSiteSignIn(true);
  expect(vi.getTimerCount()).toBe(0);
  expect(state.document.createElement).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});
