// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { useAuthStore } from '@/stores/authStore';
import { draftKey, readDraft, rememberEditor, resumeEditor, writeDraft } from '../drafts';
import { useWorkbench } from '../store';

const api = vi.hoisted(() => ({ create: vi.fn(), get: vi.fn(), start: vi.fn(), remove: vi.fn() }));
vi.mock('@/services', () => ({
  createEmergenceTree: api.create, getEmergenceTree: api.get,
  startEmergenceRun: api.start, deleteEmergenceTree: api.remove, watchEmergenceRun: () => new Promise(() => {}),
}));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), info: vi.fn() } }));

const current = useWorkbench.getState;
const user = { userId: 'alice', username: 'a', displayName: '甲', role: 'QA' as const };
const accepted = { success: true, data: { treeId: 't' } };
const rejected = { success: false, error: { code: 'INVALID_FORMAT', message: '未受理' } };

async function sendAndWaitForReceipt(launch = false, text = '怎么写？') {
  await current().open('t');
  current().patch({ draft: text });
  let reply!: (result: typeof accepted | typeof rejected) => void;
  const receipt = new Promise(resolve => { reply = resolve; });
  api.start.mockReturnValueOnce(receipt);
  const sending = launch ? current().launch() : current().ask(text);
  await vi.waitFor(() => expect(api.start).toHaveBeenCalledOnce());
  return async (result: typeof accepted | typeof rejected) => { reply(result); await sending; };
}

beforeEach(() => {
  useAuthStore.setState({ user });
  api.create.mockResolvedValue({ success: true, data: { tree: { id: 't' } } });
  api.get.mockImplementation(async (id: string) => ({
    success: true, data: { tree: { id }, nodes: [], messages: [], materials: [], works: [], canEdit: true },
  }));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  sessionStorage.clear();
  useAuthStore.setState({ user: null });
  current().startNew();
});

it.each(['提问', '涌现'])('%s回执中断后重开不重发，手动重试复用编号，明确拒绝或改稿才换编号', async action => {
  const text = '方'.repeat(199) + '𠮷田。';
  const send = () => action === '提问' ? current().ask(current().draft) : current().launch();
  const lost = { success: false, error: { code: 'DISCONNECTED', message: '连接断开' } };
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValueOnce(lost).mockResolvedValueOnce(rejected).mockResolvedValue(lost);
  await send();
  await current().open('t');
  expect(api.start).toHaveBeenCalledOnce();
  expect(current().draft).toBe(text);
  await send();
  await send();
  current().patch({ draft: text + '只改结尾' });
  await send();
  const [first, retry, fresh, edited] = api.start.mock.calls.map(call => call[2]);
  expect(first).toBeTruthy();
  expect(retry).toBe(first);
  expect(fresh).not.toBe(first);
  expect(edited).not.toBe(fresh);
  expect(current().draft).toBe(text + '只改结尾');
});

it('再涌现断线后重开原画布不重发，带原引文重试后跟到已受理的新画布', async () => {
  const focus = '方'.repeat(199) + '𠮷田。';
  const refs = ['甲', '乙'].map((quote, i) => ({ materialId: 'm', paragraph: i + 1, hash: 'h' + i, quote }));
  api.get.mockImplementation(async (id: string) => ({ success: true, data: {
    tree: { id, useSystem: false }, canEdit: true, materials: [{ id: 'm' }], works: [],
    nodes: [{ id: 'seed', nodeType: 'seed' }, {
      id: id + '-card', parentId: 'seed', parentIds: ['seed'], title: '方向', nodeType: 'capability', runId: id + '-run',
      description: '', bridgeAssumptions: [], missingCapabilities: [],
    }],
    messages: [{ role: 'assistant', refs: [...refs, refs[0]] }],
  } }));
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'DISCONNECTED' } })
    .mockResolvedValueOnce({ success: true, data: { treeId: 'fork', run: { id: 'fork-run', kind: 'launch', status: 'done' } } });
  await current().open('t');
  current().patch({ draft: focus, view: 'discussion' });
  await current().launch();
  await current().open('t', { discussion: true });
  expect(current().draft).toBe(focus);
  expect(api.start).toHaveBeenCalledOnce();
  await current().launch();
  expect(api.start).toHaveBeenCalledTimes(2);
  expect(api.start.mock.calls[0][1]).toEqual({ kind: 'launch', picked: ['m:h0', 'm:h1'], focus });
  expect(api.start.mock.calls[0][2]).toBeTruthy();
  expect(api.start.mock.calls[1]).toEqual(api.start.mock.calls[0]);
  expect(current().session.id).toBe('fork');
  expect(current().session.directions.map(d => d.id)).toEqual(['fork-card']);
  expect(readDraft(draftKey('t'))).toBeUndefined();
});

it('服务端确认已接单但回执还没到时只查原任务，读到已提交的问题才清稿', async () => {
  const text = '方'.repeat(199) + '𠮷田。';
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT' } })
    .mockResolvedValueOnce({ success: false, error: { code: 'TASK_ALREADY_ACCEPTED' } });
  await current().ask(text);
  expect(current().draft).toBe(text);
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], messages: [{ role: 'user', text, runId: 'existing' }], works: [], materials: [],
  } });
  await current().ask(text);
  expect(api.start).toHaveBeenCalledTimes(2);
  expect(api.start.mock.calls[1][2]).toBe(api.start.mock.calls[0][2]);
  expect(toast.info).toHaveBeenCalledOnce();
  expect(current().draft).toBe('');
  expect(readDraft(draftKey('t'))).toBeUndefined();
});

it('同一份长稿改用其他操作或换了材料时不复用旧请求', async () => {
  const text = '方'.repeat(199) + '𠮷田。';
  api.start.mockResolvedValue({ success: false, error: { code: 'TIMEOUT' } });
  await current().open('t');
  current().patch({ draft: text });
  await current().ask(text);
  await current().launch();
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], messages: [], works: [], materials: [{ id: '加上的材料' }],
  } });
  await current().open('t');
  await current().launch();
  expect(new Set(api.start.mock.calls.map(call => call[2])).size).toBe(3);
});

it('追问只提交所点的内容，成功或断线再打开也不清掉输入框里同文的草稿', async () => {
  const draft = '怎样隔离两个接口？';
  await current().open('t');
  current().patch({ draft });
  api.start.mockResolvedValueOnce(accepted).mockResolvedValueOnce({ success: false, error: { code: 'DISCONNECTED' } });
  await current().ask('共享线程池会怎样影响员工端？', 'followUp');
  expect(api.start.mock.calls[0][1]).toEqual({ kind: 'discuss', prompt: '共享线程池会怎样影响员工端？' });
  expect(current().draft).toBe(draft);
  await current().ask(draft, 'followUp');
  expect(api.start.mock.calls[1][1]).toEqual({ kind: 'discuss', prompt: draft });
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [],
    messages: [{ id: 'm', role: 'user', runId: 'new', text: draft, refs: [] }],
  } });
  await current().open('t');
  expect(current().draft).toBe(draft);
  expect(readDraft(draftKey('t'))?.text).toBe(draft);
  expect(api.start).toHaveBeenCalledTimes(2);
});

it('断线后重开重试只复用同一追问的编号，收到回执后下一次另算', async () => {
  const text = '怎么隔离客户流量？', follow = () => current().ask(text, 'followUp');
  const lost = { success: false, error: { code: 'DISCONNECTED' } };
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValueOnce(lost).mockResolvedValueOnce(lost).mockResolvedValueOnce(accepted).mockResolvedValue(rejected);
  await follow();
  current().patch({ draft: '新草稿' });
  await current().ask('要预留多少连接？', 'followUp');
  await current().open('t');
  expect(api.start).toHaveBeenCalledTimes(2);
  await follow();
  await follow();
  await follow();
  const [first, other, retry, fresh, afterReject] = api.start.mock.calls.map(call => call[2]);
  expect(first).toBeTruthy();
  expect(retry).toBe(first);
  expect(new Set([first, other, fresh, afterReject]).size).toBe(4);
  expect(current().draft).toBe('新草稿');
  expect(readDraft(draftKey('t'))?.text).toBe('新草稿');
});

it.each(['手写', '追问', '均未受理', '旧版无编号'])('同文手写和追问都断线，只确认实际入库的提交（%s）', async acceptedBy => {
  const text = '压测该比较哪些指标？', follow = () => current().ask(text, 'followUp');
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValue({ success: false, error: { code: 'DISCONNECTED' } });
  await current().ask(text);
  await follow();
  const [manual, clicked] = api.start.mock.calls.map(call => call[2]);
  const clientRequestId = acceptedBy === '追问' ? clicked : acceptedBy === '手写' ? manual : undefined;
  const messages = acceptedBy === '均未受理' ? [] : [{ role: 'user', runId: 'r', text, clientRequestId }];
  api.get.mockResolvedValue({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [], messages,
    run: { id: 'r', kind: 'discuss', prompt: text, status: 'Running' },
  } });
  await current().open('t');
  await current().open('t');
  expect(current().draft).toBe(acceptedBy === '手写' ? '' : text);
  expect(api.start).toHaveBeenCalledTimes(2);
  useWorkbench.setState(s => ({ session: { ...s.session, run: undefined } }));
  await follow();
  const next = api.start.mock.calls[2][2];
  if (acceptedBy === '追问') expect(next).not.toBe(clicked);
  else expect(next).toBe(clicked);
});

it('追问重试区分材料范围，和同文的手动提问互不占用编号', async () => {
  const text = '怎么限流？', follow = () => current().ask(text, 'followUp');
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValue({ success: false, error: { code: 'TIMEOUT' } });
  await current().ask(text);
  await follow();
  await current().ask(text);
  await follow();
  useWorkbench.setState(s => ({ session: { ...s.session, system: !s.session.system } }));
  await follow();
  const [manual, click, retryManual, retryClick, changed] = api.start.mock.calls.map(call => call[2]);
  expect(retryManual).toBe(manual);
  expect(retryClick).toBe(click);
  expect(new Set([manual, click, changed]).size).toBe(3);
  expect(current().draft).toBe(text);
});

it('再涌现超时后点同文追问，重开重试仍沿用原涌现编号', async () => {
  const text = '扫码至少要留多少个连接？';
  api.get.mockResolvedValue({ success: true, data: {
    tree: { id: 't' }, canEdit: true, materials: [], works: [], messages: [],
    nodes: [{ id: 'seed', nodeType: 'seed' }, {
      id: 'card', parentId: 'seed', parentIds: ['seed'], title: '方向', nodeType: 'capability', runId: 'old',
      description: '', bridgeAssumptions: [], missingCapabilities: [],
    }],
  } });
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT' } })
    .mockResolvedValueOnce(accepted).mockResolvedValueOnce(rejected);
  await current().open('t', { discussion: true });
  current().patch({ draft: text });
  await current().launch();
  await current().ask(text, 'followUp');
  await current().open('t', { discussion: true });
  expect(current().draft).toBe(text);
  await current().launch();
  expect(api.start.mock.calls.map(call => call[1].kind)).toEqual(['launch', 'discuss', 'launch']);
  const [launch, followUp, retry] = api.start.mock.calls.map(call => call[2]);
  expect(launch).toBeTruthy();
  expect(followUp).not.toBe(launch);
  expect(retry).toBe(launch);
});

it.each([
  ['成功', accepted],
  ['已受理', { success: false, error: { code: 'TASK_ALREADY_ACCEPTED' } }],
] as const)('手动发送超时后，点同文追问的回执（%s）不能清掉原稿', async (_, receipt) => {
  const text = '扫码至少要留多少个连接？', draft = '  ' + text + '\n';
  await current().open('t');
  current().patch({ draft });
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT' } }).mockResolvedValueOnce(receipt);
  await current().ask(draft);
  api.get.mockResolvedValue({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [],
    messages: [{ id: 'm', role: 'user', runId: 'follow-up', text, refs: [] }],
  } });
  await current().ask(text, 'followUp');
  expect(api.start).toHaveBeenCalledTimes(2);
  expect(current().draft).toBe(draft);
  await current().open('t');
  expect(current().draft).toBe(draft);
  expect(readDraft(draftKey('t'))?.text).toBe(draft);
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT' } });
  await current().ask(draft);
  expect(api.start.mock.calls[2][2]).toBe(api.start.mock.calls[0][2]);
});

it('同文追问已经成功，手动提交稍后入库仍能凭自己的编号清稿', async () => {
  const text = '怎么限流？';
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'DISCONNECTED' } }).mockResolvedValueOnce(accepted);
  await current().ask(text);
  await current().ask(text, 'followUp');
  const messages = api.start.mock.calls.map((call, i) => ({
    role: 'user', runId: 'r' + i, text, clientRequestId: call[2],
  }));
  const data = { tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [] };
  api.get.mockResolvedValueOnce({ success: true, data: { ...data, messages: [messages[1]] } });
  await current().refresh();
  expect(current().draft).toBe(text);
  api.get.mockResolvedValueOnce({ success: true, data: { ...data, messages } });
  await current().refresh();
  expect(current().draft).toBe('');
  expect(api.start).toHaveBeenCalledTimes(2);
});

it.each(['INVALID_FORMAT', 'DISCONNECTED'])('同文追问失败（%s）后，仍能核对上次超时的手动发送', async code => {
  const text = '小文件需要排队吗？';
  await current().open('t');
  current().patch({ draft: text });
  api.start.mockResolvedValueOnce({ success: false, error: { code: 'TIMEOUT' } })
    .mockResolvedValueOnce({ success: false, error: { code } });
  await current().ask(text);
  await current().ask(text, 'followUp');
  expect(current().draft).toBe(text);
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [],
    messages: [{ id: 'm', role: 'user', runId: 'manual', text, refs: [], clientRequestId: api.start.mock.calls[0][2] }],
  } });
  await current().open('t');
  expect(current().draft).toBe('');
  expect(readDraft(draftKey('t'))).toBeUndefined();
  expect(api.start).toHaveBeenCalledTimes(2);
});

it('发送问题按去除首尾空白后的长度校验，超限不建画布，缩短到边界只发一次', async () => {
  const full = '方'.repeat(1998) + '𠮷';
  const draft = '  ' + full + '田\n';
  api.start.mockResolvedValue(rejected);
  current().patch({ draft });
  await current().ask(draft);
  expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/未发送.*2000.*分段/));
  expect(api.create).not.toHaveBeenCalled();
  expect(api.start).not.toHaveBeenCalled();
  expect(current().draft).toBe(draft);
  expect(readDraft(draftKey(''))?.text).toBe(draft);

  const edited = '  ' + full + '\n';
  current().patch({ draft: edited });
  api.start.mockResolvedValueOnce(accepted);
  await current().ask(edited);
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.start).toHaveBeenCalledOnce();
  expect(api.start.mock.calls[0][1]).toEqual({ kind: 'discuss', prompt: full });
  expect(current().draft).toBe('');
});

it('发送问题超限的同一份长稿仍可完整提交给「开始涌现」', async () => {
  const draft = '方'.repeat(199) + '𠮷' + '案'.repeat(1800);
  api.start.mockResolvedValue(rejected);
  current().patch({ draft });
  await current().ask(draft);
  api.start.mockResolvedValueOnce(accepted);
  await current().launch();
  expect(api.create).toHaveBeenCalledOnce();
  expect(api.start).toHaveBeenCalledOnce();
  expect(api.start.mock.calls[0][1]).toMatchObject({ kind: 'launch', focus: draft });
  expect(current().draft).toBe('');
});

it('第一次创建失败留在首页，已建画布但未受理时跟着画布走，成功再清', async () => {
  const draft = '  写四项方案首页，怎么写？\n ';
  current().patch({ draft });
  api.create.mockResolvedValueOnce(rejected);
  await current().launch();
  current().startNew();
  expect(current().draft).toBe(draft);
  expect(api.start).not.toHaveBeenCalled();
  api.start.mockResolvedValueOnce(rejected);
  await current().launch();
  expect(api.start.mock.calls[0][1]).toMatchObject({ kind: 'launch', focus: draft });
  expect(current().draft).toBe(draft);
  current().startNew();
  expect(current().draft).toBe('');
  await current().open('t');
  expect(current().draft).toBe(draft);
  api.start.mockResolvedValueOnce(accepted);
  await current().launch();
  await current().open('t');
  expect(current().draft).toBe('');
});

it('受理前又写了相同的提问也保留，清空和其他画布互不影响', async () => {
  await current().open('t');
  const draft = '怎么写？';
  current().patch({ draft });
  api.start.mockResolvedValueOnce(accepted);
  const pending = current().ask(draft);
  current().patch({ draft: '换一句' });
  current().patch({ draft });
  await pending;
  await current().open('other');
  expect(current().draft).toBe('');
  await current().open('t');
  expect(current().draft).toBe(draft);
  current().patch({ draft: '' });
  expect(readDraft(draftKey('t'))).toBeUndefined();
});

it('打开历史记录失败回到首页时，仍能从首页原稿接着写，重试不串稿', async () => {
  current().patch({ draft: '首页问题' });
  writeDraft(draftKey('t'), { text: '讨论问题' });
  api.get.mockResolvedValueOnce(rejected);
  await current().open('t');
  expect(current().opening).toBe('missing');
  expect(current().session.id).toBe('');
  expect(current().draft).toBe('首页问题');
  current().patch({ draft: current().draft + '接着写' });
  await current().open('t');
  expect(current().draft).toBe('讨论问题');
  current().startNew();
  expect(current().draft).toBe('首页问题接着写');
});

it.each([
  ['方向正在生成', 'explore', true], ['原点已经生成', 'root', true],
  ['只有同文旧卡', 'explore', false], ['生成在别处', 'explore', false],
  ['改回同一句', 'explore', false], ['讨论已有新提问', 'discuss', true],
  ['提交被拒', 'root', false], ['同文但不同类型', 'explore', false],
  ['刷新中断请求', 'explore', true], ['断线且没有结果', 'explore', false],
] as const)('刷新时核对这次发送的实际结果，%s', async (scenario, kind, clear) => {
  const text = '怎么写？', node = kind === 'root' ? 'origin' : kind === 'explore' ? 'a' : '';
  const key = draftKey('t', node);
  const child = (id: string, parentId: string) => ({
    id, parentId, parentIds: [parentId], title: id, description: '', nodeType: 'capability',
    runId: id, wish: text, bridgeAssumptions: [], missingCapabilities: [],
  });
  const nodes = [{ id: 'seed', nodeType: 'seed' }, child('a', 'seed'), child('b', 'seed'), child('old', 'a')];
  const data = { tree: { id: 't' }, canEdit: true, nodes, works: [], materials: [], messages: [] };
  api.get.mockResolvedValue({ success: true, data });
  await current().open('t');
  if (node) writeDraft(key, { text });
  else current().patch({ draft: text });
  let finish!: (result: typeof rejected) => void;
  api.start.mockReturnValueOnce(new Promise(done => { finish = done; }));
  const sending = current().grow({ kind, nodeId: kind === 'explore' ? node : undefined, prompt: text });
  await vi.waitFor(() => expect(api.start).toHaveBeenCalledOnce());
  if (scenario === '提交被拒') { finish(rejected); await sending; }
  if (scenario === '刷新中断请求' || scenario === '断线且没有结果') {
    finish({ success: false, error: { code: 'NETWORK_ERROR', message: '连接已中断' } });
    await sending;
  }
  if (scenario === '刷新中断请求') nodes.push(child('new', 'a'));
  if (scenario === '改回同一句') { writeDraft(key, { text: '新稿' }); writeDraft(key, { text }); }
  if (scenario === '原点已经生成' || scenario === '提交被拒') nodes.push(child('new', 'seed'));
  if (scenario === '改回同一句' || scenario === '生成在别处') nodes.push(child('new', scenario === '生成在别处' ? 'b' : 'a'));
  if (scenario === '同文但不同类型') nodes.push(Object.assign(child('new', 'a'), { wishKind: 'limit' }));
  if (scenario === '讨论已有新提问') api.get.mockResolvedValueOnce({ success: true, data: {
    ...data, messages: [{ role: 'user', text, runId: 'new' }],
  } });
  if (scenario === '方向正在生成') api.get.mockResolvedValueOnce({ success: true, data: {
    ...data, run: { id: 'new', nodeId: node, kind, prompt: text, status: 'Running' },
  } });
  try { await current().open('t'); } finally { finish(rejected); await sending; }
  expect(readDraft(key)?.text).toBe(clear ? undefined : text);
  expect(api.start).toHaveBeenCalledOnce();
});

it.each(['未改', '已改', '明确拒绝'] as const)('首次读取早于受理，后续画布更新核对中断的提问（%s）', async state => {
  const reply = await sendAndWaitForReceipt();
  await reply(state === '明确拒绝' ? rejected : { success: false, error: { code: 'NETWORK_ERROR', message: '连接中断' } });
  await current().open('t');
  expect(current().draft).toBe('怎么写？');
  if (state === '已改') current().patch({ draft: '重新问' });
  api.get.mockResolvedValue({ success: true, data: {
    tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [],
    messages: [{ role: 'user', text: '怎么写？', runId: 'new' }],
  } });
  await current().refresh();
  const expected = state === '未改' ? '' : state === '已改' ? '重新问' : '怎么写？';
  expect(current().draft).toBe(expected);
  expect(readDraft(draftKey('t'))?.text ?? '').toBe(expected);
  expect(api.start).toHaveBeenCalledOnce();
});

it.each(['已打开', '读取中'] as const)('切回原画布时才受理，主动读回结果（%s）', async state => {
  const reply = await sendAndWaitForReceipt();
  current().startNew();
  const stale = await api.get('t');
  let release!: () => void;
  api.get.mockReturnValueOnce(new Promise(resolve => { release = () => resolve(stale); }));
  const opened = current().open('t');
  if (state === '已打开') { release(); await opened; }
  api.get.mockResolvedValue({ success: true, data: { ...stale.data, messages: [{ role: 'user', text: '怎么写？', runId: 'new' }] } });
  await reply(accepted);
  release(); await opened;
  expect(current().session.messages[0]?.runId).toBe('new');
  expect(current().draft).toBe('');
  expect(api.start).toHaveBeenCalledOnce();
});

it.each(['稍后落卡', '未受理', '已离开'])('首次读取还没有结果时仅短暂补读，%s', async state => {
  const reply = await sendAndWaitForReceipt();
  await reply({ success: false, error: { code: 'DISCONNECTED', message: '已断开' } });
  vi.useFakeTimers();
  try {
    await current().open('t');
    api.get.mockClear();
    if (state === '稍后落卡') api.get.mockResolvedValue({ success: true, data: {
      tree: { id: 't' }, canEdit: true, nodes: [], materials: [], works: [],
      messages: [{ role: 'user', text: '怎么写？', runId: 'new' }],
    } });
    if (state === '已离开') current().startNew();
    await vi.advanceTimersByTimeAsync(60000);
    expect(api.get).toHaveBeenCalledTimes(state === '已离开' ? 0 : state === '未受理' ? 3 : 1);
    expect(readDraft(draftKey('t'))?.text).toBe(state === '稍后落卡' ? undefined : '怎么写？');
    expect(api.start).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

const boundary = '方'.repeat(198) + 'A，';
const prefix199 = '方'.repeat(197) + 'A，';
it.each([true, false])('两份长稿显示同一摘要，重开后只按本次提交编号清稿（本人这次 %s）', async same => {
  const text = prefix199 + '𠮷田。\n再看一次，统一四项写法。';
  const reply = await sendAndWaitForReceipt(true, text);
  const requestId = api.start.mock.calls[0][2];
  await reply({ success: false, error: { code: 'DISCONNECTED', message: '连接断开' } });
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't', focus: prefix199 + '…', launchRequestId: same ? requestId : crypto.randomUUID() },
    canEdit: true, materials: [], messages: [], works: [], nodes: [],
    run: { id: 'fresh', kind: 'launch', status: 'Running' },
  } });
  await current().open('t');
  expect(current().draft).toBe(same ? '' : text);
  expect(readDraft(draftKey('t'))?.text).toBe(same ? undefined : text);
  expect(api.start).toHaveBeenCalledOnce();
});

it.each([
  ['怎么写？', '怎么写？', true, true], ['怎么写？', '怎么写？', false, false],
  [boundary, boundary, true, true], [boundary + '怎么写？', boundary + '…', true, true],
  [boundary + '未受理', boundary + '…', false, false], [boundary + '另一题', '内容不同', true, false],
  [prefix199 + '𠮷田。', prefix199 + '…', true, true],
  [prefix199 + '𠮷田。', prefix199 + '…', false, false],
  [prefix199 + '𠮷田。', prefix199.slice(0, -2) + '…', true, false],
  ['方'.repeat(198) + '𠮷田', '方'.repeat(198) + '𠮷…', true, true],
  ['方'.repeat(198) + '𠮷', '方'.repeat(198) + '𠮷', true, true],
] as const)('新建画布后按保存的目标和新任务核对，保留未发全文（第 %# 组）', async (text, focus, landed, clear) => {
  const reply = await sendAndWaitForReceipt(true, text);
  expect(api.start.mock.calls[0][1].focus).toBe(text);
  api.get.mockResolvedValueOnce({ success: true, data: {
    tree: { id: 't', focus }, canEdit: true, materials: [], messages: [], works: [],
    nodes: landed ? [{ id: 'seed', nodeType: 'seed' }, {
      id: 'a', runId: 'new', parentIds: [], nodeType: 'capability', description: '', bridgeAssumptions: [], missingCapabilities: [],
    }] : [],
  } });
  try { await current().open('t'); } finally { await reply(rejected); }
  expect(current().draft).toBe(clear ? '' : text);
  expect(readDraft(draftKey('t'))?.text).toBe(clear ? undefined : text);
  expect(api.start).toHaveBeenCalledOnce();
});

it('长问题断线后按运行编号核对，改写相同前缀的新稿不被旧任务清掉', async () => {
  const text = prefix199 + '𠮷田。';
  const reply = await sendAndWaitForReceipt(true, text);
  await reply({ success: false, error: { code: 'NETWORK_ERROR', message: '连接中断' } });
  await current().open('t');
  expect(current().draft).toBe(text);
  const edited = prefix199 + '𠮷川。';
  current().patch({ draft: edited });
  api.get.mockResolvedValue({ success: true, data: {
    tree: { id: 't', focus: prefix199 + '…' }, canEdit: true, materials: [], messages: [], works: [], nodes: [],
    run: { id: 'accepted', kind: 'launch', status: 'Running' },
  } });
  await current().open('t');
  expect(current().draft).toBe(edited);
  expect(readDraft(draftKey('t'))?.text).toBe(edited);
  expect(api.start).toHaveBeenCalledOnce();
});

it.each([true, false])('提问后先离开，迟到的回执只处理原画布的草稿（已受理 %s）', async success => {
  const reply = await sendAndWaitForReceipt();
  current().startNew();
  current().patch({ draft: '第二份草稿' });
  await reply(success ? accepted : rejected);
  expect(current().session.id).toBe('');
  expect(current().draft).toBe('第二份草稿');
  await current().open('t');
  expect(current().draft).toBe(success ? '' : '怎么写？');
  expect(readDraft(draftKey(''))?.text).toBe('第二份草稿');
});

it('切回原画布又重写相同内容时，迟到的成功回执不能清掉新稿', async () => {
  const reply = await sendAndWaitForReceipt(true);
  current().startNew();
  await current().open('t');
  current().patch({ draft: '' });
  current().patch({ draft: '怎么写？' });
  await reply(accepted);
  expect(current().draft).toBe('怎么写？');
  expect(readDraft(draftKey('t'))?.text).toBe('怎么写？');
});

it('换账号后进入同一画布，上一位用户的回执不能清掉当前草稿', async () => {
  const reply = await sendAndWaitForReceipt();
  useAuthStore.getState().login({ ...user, userId: 'bob' }, 'test');
  await current().open('t');
  current().patch({ draft: '另一份' });
  await reply(accepted);
  expect(current().draft).toBe('另一份');
  expect(readDraft(draftKey('t'))?.text).toBe('另一份');
});

it('只接续同一浏览位置的有效草稿，不覆盖显式跳转，删除成功才清掉对应画布', async () => {
  const mark = { tree: 't', id: 'd', offset: -5, top: 665 };
  for (const tree of ['t', 'tt']) writeDraft(draftKey(tree, 'd'), { text: '先写一个真实案例', kind: 'limit' });
  rememberEditor('entry', 't', 'd', mark);
  expect(resumeEditor('entry', 't')).toEqual({ node: 'd', mark });
  expect(resumeEditor('link', 't')).toBeUndefined();
  expect(resumeEditor('entry', 'tt')).toBeUndefined();
  api.remove.mockResolvedValueOnce(rejected).mockResolvedValueOnce(accepted);
  await current().remove('t');
  expect(resumeEditor('entry', 't')?.node).toBe('d');
  await current().remove('t');
  expect(resumeEditor('entry', 't')).toBeUndefined();
  expect(readDraft(draftKey('tt', 'd'))?.text).toBe('先写一个真实案例');
});

it('换账号同时清理首页和方向草稿，较晚的创建结果不能写到别人名下', async () => {
  current().patch({ draft: '第一份' });
  writeDraft(draftKey('t', 'a'), { text: '另一份' });
  const pending = current().launch();
  useAuthStore.getState().login({ ...user, userId: 'bob' }, 'test');
  await pending;
  expect(current().draft).toBe('');
  expect(current().session.id).toBe('');
  expect(api.start).not.toHaveBeenCalled();
  useAuthStore.setState({ user });
  expect(readDraft(draftKey(''))).toBeUndefined();
  expect(readDraft(draftKey('t', 'a'))).toBeUndefined();
});

it('损坏、写满和禁用存储都不阻碍继续输入，也不读出已过期的旧句', () => {
  const key = draftKey('')!;
  sessionStorage.setItem(key, '{');
  expect(readDraft(key)).toBeUndefined();
  sessionStorage.setItem(key, JSON.stringify({ text: '旧句', kind: 'constructor' }));
  expect(readDraft(key)?.kind).toBeUndefined();
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('full'); });
  current().patch({ draft: '新句' });
  expect(current().draft).toBe('新句');
  expect(readDraft(key)).toBeUndefined();
  vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('disabled'); });
  expect(readDraft(key)).toBeUndefined();
});
