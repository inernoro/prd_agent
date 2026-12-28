// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { getMcpConsoleOverview, listMcpCalls } from '@/services';
import { MemoryRouter } from 'react-router-dom';
import { authorizeMcpCall, changeMcpLimit } from '@/services/real/mcpConsole';
import { McpCallsPanel } from '../McpCallsPanel';
import McpConsolePage from '../McpConsolePage';
import type { McpCallLogDto, McpClientDto } from '@/services/contracts/mcpConsole';

vi.mock('@/services', () => ({ getMcpConsoleOverview: vi.fn(), listMcpCalls: vi.fn() }));
vi.mock('../MapAgentSkillPanel', () => ({ MapAgentSkillPanel: () => null, useMapAgentSkillManifest: () => ({}) }));
vi.mock('@/services/real/mcpConsole', () => ({ authorizeMcpCall: vi.fn(), changeMcpLimit: vi.fn() }));
vi.mock('@/components/ui/PrdLoader', () => ({ PrdLoader: () => <span>正在加载</span> }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
const call: McpCallLogDto = { id: 'old', keyId: 'one', keyName: '历史客户端', toolName: 'knowledge_base_list_stores', status: 'success', isWrite: false, imageCount: 0, deduplicated: false, durationMs: 100, createdAt: '2026-01-01T01:00:00Z' };
const client: McpClientDto = { keyId: 'one', name: 'Codex', keyPrefix: 'test', scopes: [], scopeMode: 'manual', missingCapabilities: [], isActive: true, todayCalls: 0, dailyImageQuota: 50, dailyWriteQuota: 200, rateLimitPerMin: 60, todayImages: 0, todayWrites: 0 };
const result = (items: McpCallLogDto[] = [], total = items.length) => ({ success: true as const, error: null, data: { items, total, skip: 0, limit: 50 } });
async function mount(compact = false, current = client) {
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<McpCallsPanel clients={[current]} compact={compact} />));
}
async function change(label: string, value: string) {
  await act(async () => { const el = document.querySelector<HTMLSelectElement>(`[aria-label="${label}"]`)!; el.value = value; el.dispatchEvent(new Event('change', { bubbles: true })); });
}
async function click(text: string) { await act(async () => Array.from(document.querySelectorAll('button')).find(el => el.textContent === text)!.click()); }
afterEach(async () => { if (root) await act(async () => root.unmount()); vi.resetAllMocks(); document.body.innerHTML = ''; });

it('首页最近请求读取全部日期，显示跨天记录，不依赖今日统计', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([call]));
  await mount(true);
  expect(listMcpCalls).toHaveBeenCalledWith({ keyId: undefined, status: undefined, skip: 0, limit: 5 });
  expect(document.body.textContent).toContain('历史客户端');
  expect(document.body.textContent).toContain('01/01');
  expect(document.body.textContent).toContain('全部日期');
});

it('客户端筛选为空不声称整个历史为空，清除后恢复记录', async () => {
  vi.mocked(listMcpCalls).mockResolvedValueOnce(result([call])).mockResolvedValueOnce(result()).mockResolvedValueOnce(result([call]));
  await mount(); await change('筛选调用客户端', 'one');
  expect(document.body.textContent).toContain('当前筛选下没有记录');
  expect(document.body.textContent).not.toContain('当前环境暂无工具调用记录');
  await click('清除筛选'); expect(document.body.textContent).toContain('历史客户端');
});

it('网络异常显示读取失败，重试后才能判定空历史', async () => {
  vi.mocked(listMcpCalls).mockRejectedValueOnce(new Error('network down')).mockResolvedValueOnce(result());
  await mount();
  expect(document.body.textContent).toContain('调用记录没读到');
  expect(document.body.textContent).not.toContain('当前环境暂无工具调用记录');
  await click('重试'); expect(document.body.textContent).toContain('当前环境暂无工具调用记录');
});

it('历史支持翻页，修改筛选回到第一页', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([call], 51));
  await mount(); await click('下一页');
  expect(listMcpCalls).toHaveBeenLastCalledWith({ keyId: undefined, status: undefined, skip: 50, limit: 50 });
  await change('筛选调用结果', 'error');
  expect(listMcpCalls).toHaveBeenLastCalledWith({ keyId: undefined, status: 'error', skip: 0, limit: 50 });
});

it('慢返回的旧筛选不会覆盖新筛选数据', async () => {
  let resolveOld!: (value: ReturnType<typeof result>) => void;
  vi.mocked(listMcpCalls).mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; })).mockResolvedValueOnce(result([{ ...call, id: 'new', status: 'error', keyName: '新筛选结果' }]));
  await mount(); await change('筛选调用结果', 'error');
  await act(async () => resolveOld(result([call])));
  expect(document.body.textContent).toContain('新筛选结果');
  expect(document.body.textContent).not.toContain('历史客户端');
});

it('语音入队虽然已有历史链接，调用记录仍显示未完成，并可打开任务', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, toolName: 'map_speech_generate', isWrite: true, artifact: { kind: 'audio-run', id: 'speech-1', url: '/mcp-console?tab=speech&run=speech-1', status: 'queued' } }]));
  await mount();
  expect(document.body.textContent).toContain('还没出结果');
  expect(document.querySelector('a[href="/mcp-console?tab=speech&run=speech-1"]')?.textContent).toContain('查看语音任务');
});

it('语音结果不明显示待核查并指向历史，不建议再次提交', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, toolName: 'map_speech_generate', isWrite: true, artifact: { kind: 'audio-run', id: 'speech-1', url: '/mcp-console?tab=speech&run=speech-1', status: 'unknown' } }]));
  await mount();
  expect(document.body.textContent).toContain('待核查');
  await act(async () => Array.from(document.querySelectorAll('button')).find(button => button.textContent?.includes('map_speech_'))!.click());
  expect(document.body.textContent).toContain('确认前不要再次提交生成');
  expect(document.body.textContent).toContain('任务历史');
  expect(document.body.textContent).not.toContain('从发起到失败');
});

it('分组内语音每一步也依据业务状态显示，不把已入队的步骤写成成功', async () => {
  const artifact = { kind: 'audio-run', id: 'speech-1', url: '/mcp-console?tab=speech&run=speech-1', status: 'generating' };
  vi.mocked(listMcpCalls).mockResolvedValue(result([
    { ...call, id: 'poll', toolName: 'map_speech_get_run', createdAt: '2026-11-06T01:00:10Z', artifact },
    { ...call, id: 'enqueue', toolName: 'map_speech_generate', isWrite: true, createdAt: '2026-11-06T01:00:00Z', artifact },
  ]));
  await mount();
  await act(async () => Array.from(document.querySelectorAll('button')).find(button => button.textContent?.includes('map_speech_'))!.click());
  const steps = [...document.querySelectorAll('code')].filter(node => node.textContent?.startsWith('map_speech_')).map(node => node.parentElement?.textContent);
  expect(steps).toHaveLength(2);
  steps.forEach(text => { expect(text).toContain('还没出结果'); expect(text).not.toContain('成功'); });
});

it('列表直接显示所需权限和原因，快捷授权只在确认后发送', async () => {
  const denied = { ...call, status: 'denied', requestedScope: 'document-store:read', authorizationScope: 'document-store:read',
    permissionDenied: true, errorMessage: '调用时客户端缺少所需权限。' };
  vi.mocked(listMcpCalls).mockResolvedValueOnce(result([denied])).mockResolvedValueOnce(result([{ ...denied, authorizationScope: null }]));
  vi.mocked(authorizeMcpCall).mockResolvedValue({ success: true, error: null, data: { keyId: call.keyId, grantedScope: 'document-store:read' } });
  await mount();
  expect(document.body.textContent).toContain('所需权限 · document-store:read');
  expect(document.body.textContent).toContain('调用时客户端缺少所需权限。');
  expect(document.querySelector('.mcp-event-row')?.getAttribute('aria-expanded')).toBe('false');

  await click('快捷授权');
  expect(document.querySelector('[role="dialog"]')?.textContent).toContain('历史客户端');
  expect(authorizeMcpCall).not.toHaveBeenCalled();
  await click('取消');
  expect(authorizeMcpCall).not.toHaveBeenCalled();

  await click('快捷授权');
  await click('确认授权');
  expect(authorizeMcpCall).toHaveBeenCalledTimes(1);
  expect(authorizeMcpCall).toHaveBeenCalledWith(call.id, denied.requestedScope);
  expect(document.querySelector('.mcp-event-actions')).toBeNull();
});

it('历史列表按失效时间排序，刚断开的客户端出现在较早的过期记录前', async () => {
  const expired = { ...client, keyId: 'expired', name: '较早过期', isActive: false, unusableReason: 'expired' as const, historyAt: '2026-11-01T00:00:00Z' };
  const revoked = { ...client, keyId: 'revoked', name: '刚刚断开', isActive: false, unusableReason: 'revoked' as const, historyAt: '2026-12-01T00:00:00Z' };
  vi.mocked(getMcpConsoleOverview).mockResolvedValue({ success: true, error: null, data: {
    endpointUrl: 'https://map.example.test/api/mcp', clients: [client, expired], revokedClients: [revoked],
    capabilities: [], recentCalls: [], hasHistory: true,
    today: { sinceUtc: '2026-12-01T00:00:00Z', calls: 0, images: 0, writes: 0, denied: 0, failed: 0 },
  } });
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter><McpConsolePage /></MemoryRouter>));
  const inactiveTab = Array.from(document.querySelectorAll<HTMLButtonElement>('[role="tab"]'))
    .find(el => el.textContent?.startsWith('已停用'))!;
  await act(async () => inactiveTab.click());
  const names = [...document.querySelectorAll('[aria-label="客户端列表"] .mcp-client-heading strong')].map(item => item.textContent);
  expect(names).toEqual(['刚刚断开', '较早过期']);
});

const blocked: McpCallLogDto = {
  ...call, status: 'denied', isWrite: true, limitKind: 'write', deniedLimit: 200,
  errorMessage: '今天的写入额度用完了（已用 200/200 次，按 UTC 自然日计）。可以在密钥管理里调高。',
};
const limited: McpClientDto = {
  ...client, todayWrites: 200, dayUtc: '2026-01-01',
  limits: [{ kind: 'write', base: 200, current: 200, next: 500 }],
};

it('今日与全部日期的结果、总数和分页共用日期筛选', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([blocked], 73));
  await mount(); await click('下一页'); await change('筛选调用日期', 'today');
  expect(listMcpCalls).toHaveBeenLastCalledWith(expect.objectContaining({ todayOnly: true, skip: 0 }));
  await change('筛选调用日期', 'all');
  expect(listMcpCalls).toHaveBeenLastCalledWith({ keyId: undefined, status: undefined, skip: 0, limit: 50 });
});

it('从拦截行一键放行，关联密钥和来源，不重新发起工具调用', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([blocked]));
  vi.mocked(changeMcpLimit).mockResolvedValue({ success: true, error: null, data: { keyId: limited.keyId, stamp: {
    action: 'boost', kind: 'write', actorName: '张三', before: 200, after: 500, id: 'grant', at: '2026-01-01T02:00:00Z',
  } } });
  await mount(false, limited);
  expect(document.body.textContent).toContain('仍受限');
  await click('今日放行至 500 次');
  expect(changeMcpLimit).toHaveBeenCalledWith(limited, limited.limits![0], false, blocked.id);
  expect(authorizeMcpCall).not.toHaveBeenCalled();
});

it('老记录按当前用量展示已调高，不伪造操作者或要求重复放行', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([blocked, { ...blocked, id: 'second' }]));
  await mount(false, { ...limited, dailyWriteQuota: 500, limits: [{ kind: 'write', base: 500, current: 500, next: 1000 }] });
  expect(document.querySelectorAll('.mcp-limit-ok')).toHaveLength(2);
  expect(document.body.textContent).toContain('上限已调高 · 写入 500 次');
  expect(document.body.textContent).toContain('200/200');
  expect(document.body.textContent).not.toContain('今日放行至');
  expect(document.body.textContent).not.toContain('密钥管理里调高');
  await click('放行记录');
  expect(document.body.textContent).toContain('暂无操作记录');
});

it('历史权限拦截保留原结果，展示当下授权和真实操作人', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, status: 'denied', permissionDenied: true, requestedScope: 'active-tasks:use', currentlyAuthorized: true }]));
  await mount(false, { ...client, reliefHistory: [{ id: 'authority', actorName: '张三', action: 'authorize',
    kind: 'permission', scope: 'active-tasks:use', at: '2026-01-01T02:00:00Z' }] });
  expect(document.body.textContent).toContain('现已授权');
  expect(document.body.textContent).toContain('当时被拦截');
  expect(document.body.textContent).toContain('张三');
  await click('放行记录');
  expect(document.body.textContent).toContain('张三 手动操作');
});

it('生图剩余不够一批时可以放行，历史分钟限流允许临时扩容', async () => {
  vi.mocked(listMcpCalls).mockResolvedValue(result([
    { ...blocked, limitKind: 'image', deniedLimit: 50, imageCount: 3 },
    { ...blocked, id: 'rate', limitKind: 'rate', deniedLimit: 60 },
  ]));
  await mount(false, { ...client, todayImages: 49, limits: [
    { kind: 'image', base: 50, current: 50, next: 100 }, { kind: 'rate', base: 60, current: 60, next: 120 },
  ] });
  expect(document.body.textContent).toContain('今日放行至 100 张');
  expect(document.body.textContent).toContain('15 分钟放行至 120 次/分钟');
});

it('从其他窗口返回同步刷新记录和额度，保持仍然有效的授权确认', async () => {
  vi.mocked(getMcpConsoleOverview).mockResolvedValue({ success: true, error: null, data: {
    endpointUrl: 'https://map.example.test/api/mcp', clients: [client], capabilities: [], recentCalls: [], hasHistory: true,
    today: { sinceUtc: '2026-12-01T00:00:00Z', calls: 1, images: 0, writes: 0, denied: 1, failed: 0 },
  } });
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, status: 'denied', permissionDenied: true, authorizationScope: 'document-store:read' }]));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter initialEntries={['/mcp-console?tab=calls']}><McpConsolePage /></MemoryRouter>));
  await click('快捷授权');
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(getMcpConsoleOverview).toHaveBeenCalledTimes(2);
  expect(listMcpCalls).toHaveBeenCalledTimes(2);
  expect(document.body.textContent).toContain('确认授权');
  expect(authorizeMcpCall).not.toHaveBeenCalled();
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, status: 'denied', permissionDenied: true, currentlyAuthorized: true },
    { ...call, id: 'new-call', toolName: 'map_speech_list_runs' }]));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(document.body.textContent).toContain('现已授权');
  expect(document.body.textContent).toContain('map_speech_list_runs');
  expect(document.body.textContent).not.toContain('快捷授权');
  expect(document.body.textContent).not.toContain('确认授权');
  expect(authorizeMcpCall).not.toHaveBeenCalled();
});

it('频率窗口到期更新提示，保留展开记录且不重载列表', async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date('2026-12-01T04:01:59Z'));
    vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...blocked, limitKind: 'rate', deniedLimit: 60, createdAt: new Date().toISOString() }]));
    await mount(false, { ...client, limits: [{ kind: 'rate', base: 60, current: 60, next: 120 }] });
    await act(async () => document.querySelector<HTMLButtonElement>('.mcp-event-row')!.click());
    expect(document.body.textContent).toContain('仍受限');
    await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
    expect(listMcpCalls).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toContain('该分钟已结束');
    expect(document.body.textContent).toContain('记录编号');
  } finally {
    vi.useRealTimers();
  }
});

it('在接入配置停留到临时额度失效后，切回客户端读回基础额度', async () => {
  const temporary = { ...limited, todayWrites: 1, limits: [{
    kind: 'write' as const, base: 200, current: 500, next: 1000, expiresAt: new Date(Date.now() + 30000).toISOString(),
  }] };
  const snapshot = (row: McpClientDto) => ({ success: true as const, error: null, data: {
    endpointUrl: 'https://map.example.test/api/mcp', clients: [row], capabilities: [], recentCalls: [], hasHistory: true,
    today: { sinceUtc: '2026-12-01T00:00:00Z', calls: 1, images: 0, writes: 1, denied: 0, failed: 0 },
  } });
  vi.mocked(getMcpConsoleOverview).mockResolvedValue(snapshot(temporary));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter><McpConsolePage /></MemoryRouter>));
  expect(document.body.textContent).toContain('恢复至 200 次');
  const tab = async (title: string) => {
    const target = Array.from(document.querySelectorAll('button,[role=tab]')).find(el => el.textContent?.startsWith(title));
    await act(async () => { (target as HTMLElement).click(); });
  };
  await tab('接入配置');
  vi.mocked(getMcpConsoleOverview).mockResolvedValue(snapshot(client));
  await tab('客户端');
  expect(document.body.textContent).not.toContain('恢复至 200 次');
  expect(document.querySelector('.mcp-client-usage')?.textContent).toContain('/ 200 次');
});

it('授权成功但回读失败时保留历史，隐藏旧授权和放行操作直到重新读取成功', async () => {
  const grant = { ...call, status: 'denied', permissionDenied: true, authorizationScope: 'document-store:read' };
  const quota = { ...blocked, id: 'quota' };
  vi.mocked(listMcpCalls).mockResolvedValueOnce(result([grant, quota])).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(result([{ ...grant, authorizationScope: null, currentlyAuthorized: true }, quota]));
  vi.mocked(authorizeMcpCall).mockResolvedValue({ success: true, data: { keyId: 'one', grantedScope: 'document-store:read' }, error: null });
  await mount(false, limited);
  await click('快捷授权');
  await click('确认授权');
  expect(document.body.textContent).toContain('历史客户端');
  expect(document.body.textContent).toContain('当前状态待核实');
  expect(document.body.textContent).not.toContain('快捷授权');
  expect(document.body.textContent).not.toContain('今日放行至');
  await click('重新读取');
  expect(document.body.textContent).toContain('现已授权');
  expect(document.body.textContent).toContain('今日放行至 500 次');
  expect(authorizeMcpCall).toHaveBeenCalledTimes(1);
});

const overviewWithLimit = () => ({ success: true as const, error: null, data: {
  endpointUrl: 'https://map.example.test/api/mcp', clients: [{ ...limited, limits: [
    { kind: 'write' as const, base: 200, current: 500, next: 1000, expiresAt: new Date(Date.now() + 30000).toISOString() },
  ] }], capabilities: [], recentCalls: [], hasHistory: true,
  today: { sinceUtc: '2026-12-01T00:00:00Z', calls: 1, images: 0, writes: 1, denied: 1, failed: 0 },
} });

it('概览读取失败保留上次额度和到期时间，禁止重复放行', async () => {
  vi.mocked(getMcpConsoleOverview).mockResolvedValueOnce(overviewWithLimit()).mockRejectedValueOnce(new Error('offline'));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter><McpConsolePage /></MemoryRouter>));
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const last = document.querySelector('.mcp-client-row .mcp-relief');
  expect(last?.textContent).toContain('500 次');
  expect(last?.textContent).toContain('有效至');
  expect(last?.textContent).toContain('当前状态待核实');
  expect(last?.querySelector('button')).toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('保留上次加载的数据');
});

it('确认框在概览暂时不可用时保持打开，重新读取会同步核实概览和记录', async () => {
  vi.mocked(getMcpConsoleOverview).mockResolvedValueOnce(overviewWithLimit()).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(overviewWithLimit());
  vi.mocked(listMcpCalls).mockResolvedValue(result([{ ...call, status: 'denied', permissionDenied: true, authorizationScope: 'document-store:read' }]));
  document.body.innerHTML = '<div id="root"></div>';
  root = createRoot(document.getElementById('root')!);
  await act(async () => root.render(<MemoryRouter initialEntries={['/mcp-console?tab=calls']}><McpConsolePage /></MemoryRouter>));
  await click('快捷授权');
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  const confirm = () => Array.from(document.querySelectorAll('button')).find(b => b.textContent === '确认授权');
  expect(confirm()?.disabled).toBe(true);
  let releaseCalls!: (value: ReturnType<typeof result>) => void;
  vi.mocked(listMcpCalls).mockImplementationOnce(() => new Promise(resolve => { releaseCalls = resolve; }));
  await click('重新读取状态');
  // 概览已成功，但本次调用列表未到，旧权限不能先恢复。
  expect(confirm()?.disabled).toBe(true);
  expect(document.body.textContent).not.toContain('快捷授权');
  expect(document.body.textContent).toContain('正在核实');
  await act(async () => releaseCalls(result([{ ...call, status: 'denied', permissionDenied: true, authorizationScope: 'document-store:read' }])));
  expect(getMcpConsoleOverview).toHaveBeenCalledTimes(3);
  expect(listMcpCalls).toHaveBeenCalledTimes(3);
  expect(confirm()?.disabled).toBe(false);
  expect(authorizeMcpCall).not.toHaveBeenCalled();
});

it('两行放行同时完成时，任意一次较早的回读不能先恢复操作', async () => {
  const items = [blocked, { ...blocked, id: 'other' }];
  const reads: Array<(value: ReturnType<typeof result>) => void> = [];
  vi.mocked(listMcpCalls).mockResolvedValueOnce(result(items))
    .mockImplementation(() => new Promise(resolve => { reads.push(resolve); }));
  vi.mocked(changeMcpLimit).mockResolvedValue({ success: false, error: { code: 'LIMIT_CHANGED', message: '请核实' }, data: null });
  await mount(false, limited);
  const buttons = () => Array.from(document.querySelectorAll('button')).filter(b => b.textContent === '今日放行至 500 次');
  await act(async () => { buttons().forEach(b => b.click()); });
  expect(reads).toHaveLength(2);
  await act(async () => reads[0](result(items)));
  expect(buttons()).toHaveLength(0);
  await act(async () => reads[1](result(items)));
  expect(buttons()).toHaveLength(2);
});
