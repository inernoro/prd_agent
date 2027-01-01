import { afterEach, expect, it, vi } from 'vitest';
import vm from 'node:vm';
import { buildWidgetScript } from '../../src/widget-script.js';

class Source {
  static instances: Source[] = [];
  handlers = new Map<string, (event: { data: string }) => void>();
  onerror?: () => void;
  closed = false;
  constructor(readonly url: string) { Source.instances.push(this); }
  addEventListener(name: string, handler: (event: { data: string }) => void) { this.handlers.set(name, handler); }
  close() { this.closed = true; }
  emit(name: string, data: unknown) { this.handlers.get(name)?.({ data: JSON.stringify(data) }); }
}

function client(bootFromActualEntry = false) {
  Source.instances = [];
  vi.useFakeTimers();
  const script = buildWidgetScript('owned', 'main');
  const terminal: string[] = [];
  const state: Record<string, any> = {
    API: '/_cds/api', BRANCH_ID: 'owned', BRANCH_NAME: 'main',
    branchStatus: 'building', branchConnectionState: 'connecting', branchTags: [], branchEventSource: null,
    branchStreamRetryTimer: null, branchInfoFetchTimer: null, branchWatchdogDelay: 0, syncClearTimer: null,
    syncState: { visible: true, phase: 'syncing', progress: 34, stepsSeen: {} },
    profiles: [], commitSha: '', commitMsg: '', branchInfoFetchSequence: 0,
    initialBranchPending: bootFromActualEntry, branchStreamInterrupted: false, getPreviewDelivery: () => null, AbortController,
    EventSource: Source, setTimeout, clearTimeout, Date,
    render: () => { terminal.push(state.syncState.phase); },
    unwatchTitle: () => {},
    fetch: async (url: string) => ({ ok: true, json: async () => url.split('?')[0].endsWith('/branches')
      ? { tabTitleEnabled: false, branches: [{ id: 'owned', projectId: 'project-owned', status: 'error', runningCommitSha: 'a'.repeat(40) }] }
      : { profiles: [] } }),
  };
  vm.createContext(state);
  vm.runInContext(script.slice(script.indexOf('function shortSha('), script.indexOf('  var root=document.createElement')), state);
  vm.runInContext(script.slice(script.indexOf('function fetchBranchInfo(){'), script.indexOf('function doDeploy(')), state);
  if (bootFromActualEntry) {
    state.initAiStream = () => {};
    vm.runInContext(script.slice(script.indexOf('// ── Initial:'), script.lastIndexOf('})();')), state);
  } else state.initBranchStream();
  return { state, terminal };
}

afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });

it.each([
  ['connecting', '正在核对状态'], ['connected', '运行中'], ['refreshing', '正在核对状态'],
  ['reconnecting', '正在重连'], ['unavailable', '状态暂不可用'], ['forbidden', '无权读取状态'],
  ['missing', '未找到分支'],
])('首次读取和恢复都由 V13 显示 %s，不能用缓存冒充本次部署', (connection, label) => {
  const script = buildWidgetScript('owned', 'main');
  const renderV13 = vi.fn();
  const state = { renderV13, initialBranchPending: connection === 'connecting', projectId: 'owned',
    branchConnectionState: connection, liveDeliverySnapshot: null, commitSha: 'old', branchStatus: 'running',
    deliveryFacts: { branch: 'main' }, navigator: { onLine: true }, alternateConsole: null, peerStatus: '',
    clearTimeout, v13StageTimer: null, v13VisibleDelivery: { phase: 'deployed' }, v13LogSequence: 1,
    v13Log: 'old log', v13LogKey: 'old', document: { hidden: true }, getPreviewDelivery: vi.fn(() => null) };
  vm.runInNewContext(script.slice(script.indexOf('function statusOnly('), script.indexOf('function fetchBranchInfo(')) + 'render();', state);
  expect(renderV13).toHaveBeenCalledWith({ phase: 'status', target: '', label, message: expect.any(String) },
    connection === 'connected' ? state.deliveryFacts : {}, connection === 'connected' ? 'old' : '');
  expect(state.v13VisibleDelivery).toBeNull();
  if (connection !== 'connected') {
    expect(state.v13Log).toBe('');
    expect(state.getPreviewDelivery).not.toHaveBeenCalled();
  }
});

it('首屏按真实初始化入口执行，流尚无快照时仍采用成功的权威读取', async () => {
  const { state } = client(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(Source.instances).toHaveLength(1);
  expect(state.branchStatus).toBe('error');
  expect(state.commitSha).toBe('a'.repeat(40));
  expect(state.branchConnectionState).toBe('connected');
});

it.each(['disconnect', 'reconnecting', 'unavailable', 'forbidden'])('首读期间遇到%s仍可展示控件，不把断开的流标为正常', async reason => {
  const { state } = client(true);
  if (reason === 'disconnect') Source.instances[0].onerror?.();
  else Source.instances[0].emit('cds.transport', { state: reason });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.initialBranchPending).toBe(false);
  expect(state.branchConnectionState).toBe(reason === 'disconnect' ? 'reconnecting' : reason);
  expect(state.commitSha).toBe(reason === 'forbidden' ? '' : 'a'.repeat(40));
});

it.each([false, true])('删除通知优先于首次读取和断流，首次读取已完成 %s', async loaded => {
  const { state } = client(true);
  if (loaded) await vi.advanceTimersByTimeAsync(1);
  const source = Source.instances[0];
  source.emit('branch.removed', { branchId: 'owned' });
  await vi.advanceTimersByTimeAsync(10);
  expect(state.initialBranchPending).toBe(false);
  expect(state.commitSha).toBe('');
  expect(state.branchConnectionState).toBe('missing');
  source.onerror?.();
  await vi.advanceTimersByTimeAsync(3000);
  expect(state.branchConnectionState).toBe('missing');
  const replacement = Source.instances[1];
  replacement.emit('cds.transport', { state: 'reconnecting' });
  expect(state.branchConnectionState).toBe('missing');
  replacement.emit('cds.transport', { state: 'connected' });
  replacement.emit('snapshot', {});
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('connected');
  expect(state.commitSha).toBe('a'.repeat(40));
});

it.each([false, true])('首次真实握手不把首读%s完成的正常连接改成过期', async loaded => {
  const { state } = client(true);
  if (loaded) await vi.advanceTimersByTimeAsync(1);
  const expected = loaded ? 'connected' : 'connecting';
  expect(state.branchConnectionState).toBe(expected);
  Source.instances[0].emit('cds.transport', { state: 'connected' });
  expect(state.branchConnectionState).toBe(expected);
});

it.each(['disconnect', 'reconnecting', 'forbidden', 'unavailable'])('已排队补读遇到%s必须取消，不能在流断开后把连接刷绿', async reason => {
  const { state } = client();
  state.fetch = vi.fn(state.fetch);
  const source = Source.instances[0];
  source.emit('snapshot', {});
  if (reason === 'disconnect') source.onerror?.();
  else source.emit('cds.transport', { state: reason });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.fetch).not.toHaveBeenCalled();
  expect(state.branchStatus).toBe('building');
  expect(state.branchConnectionState).toBe(reason === 'disconnect' ? 'reconnecting' : reason);
});

it.each(['forbidden', 'unavailable'])('已知%s随后真实连接关闭的onerror不能抹去原因，下一次授权补读成功才恢复', async reason => {
  const { state } = client();
  Source.instances[0].emit('cds.transport', { state: reason });
  Source.instances[0].onerror?.();
  expect(state.branchConnectionState).toBe(reason);
  await vi.advanceTimersByTimeAsync(3000);
  expect(Source.instances).toHaveLength(2); // 保留原重连动作，不引入永久禁重连。
  Source.instances[1].emit('cds.transport', { state: 'reconnecting' });
  Source.instances[1].onerror?.();
  expect(state.branchConnectionState).toBe(reason);
  await vi.advanceTimersByTimeAsync(3000);
  expect(Source.instances).toHaveLength(3);
  Source.instances[2].emit('cds.transport', { state: 'connected' });
  Source.instances[2].emit('snapshot', {});
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('connected');
  expect(state.branchStatus).toBe('error');
});

it('重连快照触发真实权威补读，补到离线期间的失败终态', async () => {
  const { state } = client();
  Source.instances[0].emit('snapshot', { branches: [{ id: 'unrelated', status: 'running' }] });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchStatus).toBe('error');
  expect(state.syncState.phase).toBe('error');
});

it('空标题和含空白的分支标签不会反复触发标题观察器，业务更新标题后仍可加前缀', () => {
  const script = buildWidgetScript('owned', 'main');
  let title = '';
  let writes = 0;
  const document = {
    get title() { return title; },
    set title(value: string) { writes++; title = value.trim().replace(/\s+/g, ' '); },
  };
  const apply = vm.runInNewContext(script.slice(script.indexOf('function applyTitlePrefix('),
    script.indexOf('function watchTitle(')) + 'applyTitlePrefix', { document, titlePrefix: 'demo  [main]' });
  apply();
  apply();
  expect(title).toBe('[demo [main]]');
  expect(writes).toBe(1);
  title = 'MAP [主页]';
  apply();
  apply();
  expect(title).toBe('[demo [main]] MAP [主页]');
  expect(writes).toBe(2);
});

it('直连预览断线后仅收到 snapshot 也能在补读成功后恢复，不沿用旧的部署中', async () => {
  const { state } = client();
  Source.instances[0].onerror?.();
  await vi.advanceTimersByTimeAsync(3000);
  Source.instances[1].emit('snapshot', {});
  expect(state.branchConnectionState).not.toBe('connected');
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('connected');
  expect(state.branchStatus).toBe('error');
});

it.each(['running', 'failed'])('同一部署丢失末帧时，后发补读的 %s 取代验证中的快照', async status => {
  const { state } = client();
  const target = 'b'.repeat(40);
  const branch = { id: 'owned', projectId: 'project-owned', status: 'running', runningCommitSha: null,
    githubCommitSha: target, targetCommitSha: target, ciTargetSha: target, ciImageStatus: 'ready' };
  const run = { id: 'run', commitSha: target };
  Source.instances[0].emit('branch.status', { branchId: branch.id, status: branch.status, branch: {
    ...branch, previewDeployment: { ...run, status: 'verifying' },
  } });
  const confirmed = { ...branch, previewDeployment: { ...run, status, servingVersionVerified: status === 'running' } };
  state.fetch = async () => ({ ok: true, json: async () => ({ tabTitleEnabled: false, branches: [confirmed] }) });
  await vi.advanceTimersByTimeAsync(500);
  expect((state.liveDeliverySnapshot || state.deliveryFacts).previewDeployment).toEqual(confirmed.previewDeployment);
});

it('补读开始之后收到的新推送不能被迟到的旧读取覆盖', async () => {
  const { state } = client();
  state.fetchBranchInfo();
  const newer = { id: 'owned', runningCommitSha: null, githubCommitSha: 'c'.repeat(40), ciImageStatus: 'waiting' };
  Source.instances[0].emit('branch.updated', { branchId: 'owned', branch: newer });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.liveDeliverySnapshot).toEqual(newer);
});

it('重复错误只安排一个重连，替换后的旧流不能改写当前分支状态', async () => {
  const { state } = client();
  const old = Source.instances[0];
  old.onerror?.(); old.onerror?.(); old.onerror?.();
  await vi.advanceTimersByTimeAsync(3000);
  expect(Source.instances).toHaveLength(2);
  state.branchStatus = 'running';
  old.emit('branch.status', { branchId: 'owned', status: 'error' });
  expect(state.branchStatus).toBe('running');
  expect(old.closed).toBe(true);
});

it.each([0, 0.999999])('连续断开保留两次快速重连，再分散重试并封顶（随机值 %s）', async random => {
  const { state } = client();
  vm.runInContext(`Math.random = () => ${random}`, state);
  for (const [i, limit] of [3000, 3000, 6000, 12000, 24000, 48000, 60000, 60000].entries()) {
    const source = Source.instances[i];
    source.onerror?.();
    source.onerror?.();
    expect(source.closed).toBe(true);
    expect(state.branchConnectionState).toBe(i < 2 ? 'reconnecting' : 'unavailable');
    const delay = i < 2 ? limit : Math.round(limit * (0.8 + random * 0.2));
    await vi.advanceTimersByTimeAsync(delay - 1);
    expect(Source.instances).toHaveLength(i + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(Source.instances).toHaveLength(i + 2);
  }
});

it.each(['forbidden', 'missing', 'unavailable'])('慢速重试保留 %s，手动重读立即生效并撤销旧计时器', async reason => {
  const { state } = client();
  state.branchConnectionState = reason;
  for (let i = 0; i < 3; i++) {
    Source.instances[i].onerror?.();
    expect(state.branchConnectionState).toBe(reason);
    if (i < 2) await vi.advanceTimersByTimeAsync(3000);
  }
  const retired = Source.instances[2];
  retired.emit('snapshot', {});
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe(reason);
  state.initBranchStream();
  expect(Source.instances).toHaveLength(4);
  Source.instances[3].emit('snapshot', {});
  await vi.advanceTimersByTimeAsync(7000);
  expect(state.branchConnectionState).toBe('connected');
  expect(Source.instances).toHaveLength(4);
});

it.each(['no-snapshot', 'failed-read', 'brief', 'stable'])('只在流稳定且分支补读通过后重置重试间隔（%s）', async mode => {
  const { state } = client();
  for (let i = 0; i < 2; i++) {
    Source.instances[i].onerror?.();
    await vi.advanceTimersByTimeAsync(3000);
  }
  const replacement = Source.instances[2];
  replacement.emit('cds.transport', { state: 'connected' });
  if (mode === 'failed-read') state.fetch = async () => ({ ok: false, status: 403 });
  if (mode !== 'no-snapshot') replacement.emit('snapshot', {});
  else state.fetchBranchInfo();
  await vi.advanceTimersByTimeAsync(mode === 'brief' ? 1000 : 30000);
  replacement.onerror?.();
  if (mode === 'failed-read') expect(state.branchConnectionState).toBe('forbidden');
  await vi.advanceTimersByTimeAsync(3000);
  expect(Source.instances).toHaveLength(mode === 'stable' ? 4 : 3);
  await vi.advanceTimersByTimeAsync(3000);
  expect(Source.instances).toHaveLength(4);
});

it('Bridge关闭时不订阅没有消费者的AI活动流，启用后保留该能力', () => {
  const { state } = client();
  const script = buildWidgetScript('owned', 'main');
  state.BRIDGE_ENABLED = false;
  vm.runInContext(script.slice(script.indexOf('function initAiStream(){'), script.indexOf('  // Periodic TTL check')), state);
  state.initAiStream();
  expect(Source.instances).toHaveLength(1);
  state.BRIDGE_ENABLED = true;
  state.initAiStream();
  expect(Source.instances).toHaveLength(2);
});

it('先发后到的旧权威读取不能覆盖已恢复的失败终态', async () => {
  const { state } = client();
  let release!: (value: unknown) => void;
  const first = new Promise(resolve => { release = resolve; });
  let reads = 0;
  state.fetch = async (url: string) => {
    if (url.split('?')[0].endsWith('/branches') && ++reads === 1) return first;
    return { ok: true, json: async () => url.split('?')[0].endsWith('/branches')
      ? { tabTitleEnabled: false, branches: [{ id: 'owned', projectId: 'project-owned', status: 'error' }] }
      : { profiles: [] } };
  };
  state.fetchBranchInfo(); state.fetchBranchInfo();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchStatus).toBe('error');
  release({ ok: true, json: async () => ({ tabTitleEnabled: false, branches: [{ id: 'owned', status: 'running' }] }) });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchStatus).toBe('error');
});

it.each(['failed', 'timeout', 'malformed'])('首次分支读取成功后配置请求%s不应误报分支失联', async reason => {
  const { state } = client();
  const sha = 'f'.repeat(40);
  state.initialBranchPending = true;
  state.getPreviewDelivery = () => ({ target: sha });
  state.profiles = [{ id: 'previous' }];
  let shownBeforeProfiles = false;
  state.syncState.visible = false;
  state.fetch = async (url: string) => {
    if (url.includes('/branches?')) return { ok: true, json: async () => ({ tabTitleEnabled: false,
      branches: [{ id: 'owned', projectId: 'project-owned', status: 'running', runningCommitSha: sha }] }) };
    shownBeforeProfiles = !state.initialBranchPending && state.commitSha === sha;
    if (reason === 'timeout') throw new Error('timeout');
    return { ok: reason !== 'failed', json: async () => ({ profiles: {} }) };
  };
  state.fetchBranchInfo();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('connected');
  expect(state.branchStatus).toBe('running');
  expect(shownBeforeProfiles).toBe(true);
  expect(state.commitSha).toBe(sha);
  expect(state.profiles).toEqual([]);
});

it('传输恢复不是分支健康，必须等权威补读；读取失败明确不可用且不伪造注销', async () => {
  const { state } = client();
  const source = Source.instances[0];
  state.branchStatus = 'running';
  source.emit('cds.transport', { state: 'reconnecting' });
  expect(state.branchConnectionState).toBe('reconnecting');
  source.emit('cds.transport', { state: 'connected' });
  expect(state.branchConnectionState).toBe('refreshing');
  state.fetch = async () => ({ ok: false });
  state.fetchBranchInfo();
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('unavailable');
  expect(state.branchStatus).toBe('running');
  state.fetch = async (url: string) => ({ ok: true, json: async () => url.split('?')[0].endsWith('/branches')
    ? { tabTitleEnabled: false, branches: [{ id: 'owned', projectId: 'project-owned', status: 'error' }] } : { profiles: [] } });
  source.emit('snapshot', {});
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('connected');
  expect(state.branchStatus).toBe('error');
});

it('上游明确进入恢复后，之前尚未返回的读取不能把未知状态刷绿', async () => {
  const { state } = client();
  let release!: (value: unknown) => void;
  const pending = new Promise(resolve => { release = resolve; });
  state.fetch = async (url: string) => url.split('?')[0].endsWith('/branches') ? pending
    : { ok: true, json: async () => ({ profiles: [] }) };
  state.fetchBranchInfo();
  Source.instances[0].emit('cds.transport', { state: 'reconnecting' });
  release({ ok: true, json: async () => ({ tabTitleEnabled: false, branches: [{ id: 'owned', status: 'running' }] }) });
  await vi.advanceTimersByTimeAsync(1);
  expect(state.branchConnectionState).toBe('reconnecting');
  expect(state.branchStatus).toBe('building');
});
