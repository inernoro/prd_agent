// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { ReprocessChatDrawer } from '../ReprocessChatDrawer';

const api = vi.hoisted(() => ({
  search: vi.fn(), memory: vi.fn(), change: vi.fn(),
  read: vi.fn(), chat: vi.fn().mockReturnValue(() => {}), invoke: vi.fn().mockReturnValue(() => {}), general: false,
}));
vi.mock('@/services/real/knowledgeAsk', () => ({
  searchKnowledge: api.search, readAskMemory: api.memory, changeAskMemory: api.change,
}));
vi.mock('@/services', () => ({
  getDocumentContent: api.read,
  getDocumentStoreFolders: async () => ({ success: true, data: { folders: [] } }),
  listReprocessAgents: async () => ({ success: true, data: { items: [
    { id: 'review', key: 'review', label: '方案审查', systemPrompt: '指出潜在风险' },
  ] } }),
  getActiveReprocessRun: async () => ({ success: true, data: null }),
  getReprocessConversation: async () => ({ success: true, data: null }),
  saveReprocessConversation: vi.fn(),
}));
vi.mock('@/services/real/aiToolbox', () => ({
  streamDirectChat: api.chat, listToolboxItems: async () => ({ success: true, data: { items: [] } }),
}));
vi.mock('@/services/real/marketplaceSkills', () => ({
  listMarketplaceSkillsReal: async () => ({ success: true, data: { items: [
    { id: 'market-review', title: '交付核对', kind: 'skill', hasSkillMd: true },
  ] } }),
}));
vi.mock('@/services/real/agentUniverse', () => ({
  invokeAgent: api.invoke,
  listAgentCapabilities: async () => ({ success: true, data: {
    capabilities: [], general: { available: api.general, delegates: [] },
  } }),
}));
vi.mock('@/components/visual-creation/VisualCreationMiniPanel', () => ({ VisualCreationMiniPanel: () => null }));
vi.mock('@/components/weekly-poster/WeeklyPosterModal', () => ({ PosterFeedCardView: () => null }));
vi.mock('@/components/ui/VideoLoader', () => ({ MapSpinner: () => null, MapSectionLoader: () => null }));
vi.mock('@/components/markdown/ChatMarkdown', () => ({ ChatMarkdown: ({ content }: { content: string }) => <span>{content}</span> }));
vi.mock('@/components/streaming', () => ({ StreamingText: () => null }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root;
const button = (label: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.includes(label))!;
async function mount({ content = '下周五提交方案', permitted = true, general = false } = {}) {
  api.general = general;
  api.read.mockResolvedValue({ success: true, data: { content } });
  useAuthStore.setState({ isRoot: false, permissions: permitted ? ['ai-toolbox.use'] : [] });
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(<ReprocessChatDrawer storeId="store" entryId="entry"
    entryTitle="交付安排" onClose={() => {}} />));
  return document.querySelector<HTMLTextAreaElement>('#reprocess-chat-input')!;
}
afterEach(async () => {
  await act(async () => root.unmount());
  useAuthStore.setState({ user: null });
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe('问问 AI', () => {
  it('通用体未启用时，点推荐问题只填入，发送时带上当前正文', async () => {
    const input = await mount();
    expect(input.placeholder).toBe('就这篇文档提个问题');
    const composer = input.closest('.context-ask-input')!;
    expect(composer.textContent?.match(/引用技能/g)).toHaveLength(1);
    expect(composer.querySelector('[aria-label="选择问答技能"]')?.getAttribute('title')).toContain('@ 或 /');
    await act(async () => button('核心结论').click());
    expect(input.value).toContain('核心结论');
    expect(sessionStorage.getItem('reprocess-chat-drawer:history:entry')).toBeNull();
    expect(api.chat).not.toHaveBeenCalled();
    await act(async () => button('发送').click());
    expect(api.chat).toHaveBeenCalledOnce();
    expect(api.chat.mock.calls[0][0].message).toMatch(/下周五提交方案[\s\S]*核心结论/);
    expect(api.invoke).not.toHaveBeenCalled();
  });
  it.each(['', '已生成的一段'])('回答中断时只显示一次原因并保留草稿和已有内容 %s', async partial => {
    const input = await mount();
    await act(async () => button('核心结论').click());
    const draft = input.value;
    await act(async () => button('发送').click());
    const stream = api.chat.mock.calls[0][0];
    await act(async () => {
      if (partial) stream.onText(partial);
      stream.onError('当前服务额度不足');
    });
    expect(input.value).toBe(draft);
    expect(document.body.textContent?.match(/当前服务额度不足/g)).toHaveLength(1);
    if (partial) expect(document.body.textContent).toContain(partial);
  });
  it.each(['直接重发', '重试回答'])('网络在回答前断开，%s 复用这一轮并保留另写的草稿', async action => {
    const input = await mount();
    await act(async () => button('核心结论').click());
    const question = input.value;
    await act(async () => button('发送').click());
    await act(async () => api.chat.mock.calls[0][0].onError('Failed to fetch'));
    expect(input.value).toBe(question);
    expect(document.body.textContent).not.toContain('Failed to fetch');
    expect(document.querySelector('.ask-response-error [role=alert]')?.textContent).toContain('网络连接失败');
    const retry = button('重试回答');
    expect(retry).toBeTruthy();
    const newDraft = '再整理一份清单';
    if (action === '重试回答') {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, newDraft);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { retry.click(); retry.click(); });
    } else await act(async () => button('发送').click());
    expect(api.chat).toHaveBeenCalledTimes(2);
    const second = api.chat.mock.calls[1][0];
    expect(second.message).toBe(api.chat.mock.calls[0][0].message);
    expect(second.history).toBeUndefined();
    await act(async () => { second.onText('下周五提交'); second.onDone(); });
    expect(input.value).toBe(action === '重试回答' ? newDraft : '');
    expect(document.querySelectorAll('[id^="ask-msg-"]')).toHaveLength(2);
    expect(button('重试回答')).toBeUndefined();
  });

  it('上游恢复前只显示重试，不自动重发。恢复后在原轮重试并保留新草稿', async () => {
    const input = await mount();
    const service = await vi.importActual<typeof import('@/services/real/aiToolbox')>('@/services/real/aiToolbox');
    const message = '上游账户需要处理，恢复后再重试。';
    const frame = JSON.stringify({ message, retryAfterRecovery: true });
    const fetchCall = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(`event: error\ndata: ${frame}\n\n`, { headers: { 'Content-Type': 'text/event-stream' } }),
    );
    try {
      api.chat.mockImplementationOnce(service.streamDirectChat);
      await act(async () => button('核心结论').click());
      const question = input.value;
      await act(async () => button('发送').click());
      expect(fetchCall).toHaveBeenCalledOnce();
      expect(document.querySelector('.ask-response-error [role=alert]')?.textContent).toBe(message);
      expect(input.value).toBe(question);
      const retry = button('重试回答');
      expect(retry).toBeTruthy();
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, '我的第二个问题');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => { retry.click(); retry.click(); });
      expect(api.chat).toHaveBeenCalledTimes(2);
      const next = api.chat.mock.calls[1][0];
      expect(next.message).toBe(api.chat.mock.calls[0][0].message);
      expect(next.history).toBeUndefined();
      await act(async () => { next.onText('新的回答'); next.onDone(); });
      expect(input.value).toBe('我的第二个问题');
      expect(document.querySelectorAll('[id^="ask-msg-"]')).toHaveLength(2);
      expect(document.body.textContent).not.toContain(message);
    } finally {
      fetchCall.mockRestore();
    }
  });

  it('服务恢复后再试也不跨范围或覆盖部分回答，不能凭文案猜测允许重试', async () => {
    await mount();
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    const message = '上游 AI 服务账户余额不足，本次操作未完成。';
    await act(async () => api.chat.mock.calls[0][0].onError(message));
    expect(button('重试回答')).toBeUndefined();
    await act(async () => button('发送').click());
    const partial = api.chat.mock.calls[1][0];
    await act(async () => { partial.onText('保留已收内容'); partial.onError(message, true); });
    expect(document.body.textContent).toContain('保留已收内容');
    expect(button('重试回答')).toBeUndefined();
    await act(async () => button('发送').click());
    await act(async () => api.chat.mock.calls[2][0].onError(message, true));
    expect(button('重试回答')).toBeTruthy();
    await chooseScope('当前知识库');
    expect(button('重试回答')).toBeUndefined();
  });

  it('网络中断后不能跨知识范围重发，已收到的回答不会被新提问覆盖', async () => {
    await mount();
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    const first = api.chat.mock.calls[0][0];
    await act(async () => { first.onText('保留这段内容'); first.onError('Load failed'); });
    expect(document.body.textContent).toContain('保留这段内容');
    expect(document.body.textContent).not.toContain('Load failed');
    expect(button('重试回答')).toBeUndefined();
    await act(async () => button('发送').click());
    expect(document.querySelectorAll('[id^="ask-msg-"]')).toHaveLength(4);
    await act(async () => api.chat.mock.calls[1][0].onError('NetworkError when attempting to fetch resource.'));
    expect(button('重试回答')).toBeTruthy();
    await chooseScope('当前知识库');
    expect(button('重试回答')).toBeUndefined();
  });

  it('模型未配置时只给读者展示处理办法，保留可重发的问题', async () => {
    const input = await mount();
    await act(async () => button('核心结论').click());
    const draft = input.value;
    await act(async () => button('发送').click());
    await act(async () => api.chat.mock.calls[0][0].onError(
      '没有对外模型能接住这次请求: AppCallerCode=ai-toolbox.orchestration::chat, ModelType=chat',
    ));
    expect(input.value).toBe(draft);
    expect(document.body.textContent?.match(/模型配置尚未就绪/g)).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/AppCallerCode|ModelType/);
  });
  it('选择快捷技能不会自动发送，发送时把技能和正文一并传递', async () => {
    await mount();
    await act(async () => button('引用技能').click());
    await act(async () => button('方案审查').click());
    expect(api.chat).not.toHaveBeenCalled();
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    expect(api.chat.mock.calls[0][0].message).toMatch(/指出潜在风险[\s\S]*下周五提交方案/);
  });
  it('重发保留临时市场技能，移除技能后不再沿用上轮重试', async () => {
    await mount();
    await act(async () => button('引用技能').click());
    await act(async () => button('海鲜市场').click());
    await act(async () => button('交付核对').click());
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    await act(async () => api.chat.mock.calls[0][0].onError('恢复后可重试', true));
    await act(async () => button('重试回答').click());
    const second = api.chat.mock.calls[1][0];
    expect(second.readingSkill).toEqual({ id: 'market-review', kind: 'market' });
    expect(second.history).toBeUndefined();
    await act(async () => second.onError('恢复后可重试', true));
    expect(button('重试回答')).toBeTruthy();
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="移除技能"]')!.click());
    expect(button('重试回答')).toBeUndefined();
    expect(api.chat).toHaveBeenCalledTimes(2);
  });

  it('重开文档继续使用临时技能，移除后不再恢复', async () => {
    await mount();
    await act(async () => button('引用技能').click());
    await act(async () => button('海鲜市场').click());
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
    await act(async () => button('交付核对').click());
    const key = 'reprocess-chat-drawer:history:entry';
    expect(JSON.parse(sessionStorage.getItem(key)!).activeRef).toEqual({
      kind: 'document', skill: { kind: 'market', id: 'market-review', label: '交付核对' },
    });
    await act(async () => root.unmount());
    await mount({ general: true });
    expect(document.querySelector('[aria-label="选择问答技能"]')?.textContent).toBe('交付核对');
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    expect(api.chat.mock.calls[0][0].readingSkill).toEqual({ id: 'market-review', kind: 'market' });
    await act(async () => api.chat.mock.calls[0][0].onDone());
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="移除技能"]')!.click());
    expect(JSON.parse(sessionStorage.getItem(key)!).activeRef).toEqual({ kind: 'general' });
  });
  it('通用体可用时仍通过原有接口传递正文', async () => {
    await mount({ general: true });
    await act(async () => button('核心结论').click());
    await act(async () => button('发送').click());
    expect(api.invoke).toHaveBeenCalledWith(expect.objectContaining({ agentKey: 'chat-agent', documentContent: '下周五提交方案', readingSource: { start: 0, length: '下周五提交方案'.length } }));
    expect(api.chat).not.toHaveBeenCalled();
  });
  it('无百宝箱权限时不启用普通文档问答', async () => {
    await mount({ permitted: false });
    expect(button('选择智能体').textContent).not.toContain('文档问答');
    expect(button('核心结论')).toBeUndefined();
  });
  it('正文为空时不允许按文档发送', async () => {
    const input = await mount({ content: '' });
    expect(input.disabled).toBe(true);
    expect(button('发送').disabled).toBe(true);
    expect(api.chat).not.toHaveBeenCalled();
  });
});

it('在停靠和手机抽屉间重开同一份草稿，文档隔离，清空或发送后不恢复旧文字', async () => {
  const drafts = new Map();
  await mount();
  const open = async (entry: string, docked = false) => {
    await act(async () => root.render(<ReprocessChatDrawer key={entry + String(docked)} storeId="store"
      entryId={entry} entryTitle="报名安排" onClose={() => {}} docked={docked} drafts={drafts} />));
    return document.querySelector<HTMLTextAreaElement>('#reprocess-chat-input')!;
  };
  const type = async (el: HTMLTextAreaElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  const input = await open('a', true);
  expect(document.querySelector('[role=complementary]')).toBeTruthy();
  expect(document.activeElement).toBe(input);
  await type(input, '线上/线下都能报名吗');
  await act(async () => {
    input.setSelectionRange(3, 3);
    document.dispatchEvent(new Event('selectionchange'));
  });
  expect((await open('b')).value).toBe('');
  const restored = await open('a');
  expect(restored.value).toBe('线上/线下都能报名吗');
  expect(restored.selectionStart).toBe(3);
  await type(restored, '');
  expect((await open('a', true)).value).toBe('');
  await type(await open('b'), '报名截止时间');
  await act(async () => button('发送').click());
  expect(api.chat).toHaveBeenCalledOnce();
  expect((await open('b', true)).value).toBe('');
});

const librarySources = [
  { entryId: 'one', title: '当日值班', storeName: '现场安排', storeId: 'event', excerpt: '青竹市集 37 个名额' },
  { entryId: 'two', title: '用餐安排', storeName: '后勤', storeId: 'supply', excerpt: '12 点发餐' },
];
const matches = (items = librarySources) => ({ success: true, data: { items, total: items.length, hasMore: false, storeCount: 2 } });
async function sendQuestion(text: string) {
  const el = document.querySelector<HTMLTextAreaElement>('#reprocess-chat-input')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(el, text);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => button('发送').click());
  return el;
}
async function chooseScope(scope: string) {
  await act(async () => document.querySelector<HTMLButtonElement>('[aria-label^="提问范围"]')!.click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>('.kb-scope-options > button')]
    .find(b => b.textContent === scope)!.click());
}
async function finishAnswer(text: string, followUps?: string[]) {
  const stream = api.chat.mock.calls.at(-1)![0];
  await act(async () => { stream.onText(text); if (followUps) stream.onFollowUps(followUps); stream.onDone(); });
}

describe('知识库提问范围', () => {
  it('跨库带出来源、延续历史、回到单篇不混用旧资料，技能依然可用', async () => {
    await mount();
    await chooseScope('全部知识库');
    await act(async () => button('引用技能').click());
    await act(async () => button('方案审查').click());
    api.search.mockResolvedValue(matches());
    await sendQuestion('青竹市集有多少名额，几点发餐？');
    const query = api.search.mock.calls[0][0];
    expect(query).toMatchObject({ scope: 'all', forAnswer: true, query: '青竹市集有多少名额，几点发餐？' });
    expect(query.storeId).toBeUndefined();
    const first = api.chat.mock.calls[0][0];
    expect(first.message).toMatch(/指出潜在风险[\s\S]*37 个名额[\s\S]*12 点发餐/);
    expect(first.message).not.toContain('下周五提交方案');
    expect(first.readingSource.searchResults).toBe(true);
    const { start, length } = first.readingSource;
    const source = first.message.slice(start, start + length);
    expect(JSON.parse(source)).toHaveLength(2);
    expect(source).toContain('12 点发餐');
    expect(source).not.toContain('指出潜在风险');
    expect(source).not.toContain('几点发餐？');
    await finishAnswer('现场 37 人 [1]，12 点发餐 [2]。', ['发餐地点在哪？', '如何清洗电脑？']);
    const links = [...document.querySelectorAll<HTMLAnchorElement>('.kb-answer-sources a')];
    expect(links).toHaveLength(2);
    expect(links[1].getAttribute('href')).toContain('/document-store?store=supply&entry=two');
    expect(JSON.stringify(sessionStorage)).not.toContain('青竹市集 37 个名额');
    await sendQuestion('这两篇还有什么要注意？');
    expect(api.search.mock.calls[1][0].previousEntryIds).toEqual(['one','two']);
    expect(api.chat.mock.calls[1][0].history).toHaveLength(2);
    expect(api.chat.mock.calls[1][0].seenFollowUps).toEqual(['发餐地点在哪？']);
    expect(JSON.stringify(api.chat.mock.calls[1][0].history)).not.toContain('发餐地点');
    await finishAnswer('查看当日值班 [1]。');
    await chooseScope('当前文档');
    await sendQuestion('什么时候提交方案？');
    expect(api.chat.mock.calls[2][0].seenFollowUps).toBeUndefined();
    expect(api.search).toHaveBeenCalledTimes(2);
    expect(api.chat.mock.calls[2][0].history).toBeUndefined();
    const single = api.chat.mock.calls[2][0];
    expect(single.readingSource.searchResults).toBeUndefined();
    expect(single.message.slice(single.readingSource.start, single.readingSource.start + single.readingSource.length)).toBe('下周五提交方案');
  });

  it('本库没搜到时不发送模型请求，保留草稿；停止检索后迟到结果不触发回答', async () => {
    await mount();
    await chooseScope('当前知识库');
    api.search.mockResolvedValueOnce(matches([]));
    const el = await sendQuestion('不存在的代号');
    expect(api.search.mock.calls[0][0]).toMatchObject({ scope: 'store', storeId: 'store' });
    expect(api.chat).not.toHaveBeenCalled();
    expect(el.value).toBe('不存在的代号');
    expect(document.body.textContent).toContain('没有找到相关资料');
    let complete!: (value: ReturnType<typeof matches>) => void;
    api.search.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    await sendQuestion('青竹市集');
    expect(document.body.textContent).toContain('正在检索当前知识库');
    const signal = api.search.mock.calls[1][1];
    await act(async () => root.render(null));
    expect(signal.aborted).toBe(true);
    await act(async () => complete(matches()));
    expect(api.chat).not.toHaveBeenCalled();
  });

  it('首页直接问全部，保留搜索词、正常发送和查看来源，无选中文档时无写入按钮', async () => {
    api.general = false;
    useAuthStore.setState({ isRoot: false, permissions: ['ai-toolbox.use'] });
    root = createRoot(document.createElement('div'));
    await act(async () => root.render(<ReprocessChatDrawer storeId="" initialMode="knowledge"
      entryTitle="全部知识库" initialInput="青竹市集" onClose={() => {}} />));
    const input = document.querySelector<HTMLTextAreaElement>('#reprocess-chat-input')!;
    expect(input.value).toBe('青竹市集');
    expect(api.read).not.toHaveBeenCalled();
    expect(api.chat).not.toHaveBeenCalled();
    api.search.mockResolvedValue(matches());
    await act(async () => button('发送').click());
    expect(api.search.mock.calls[0][0].scope).toBe('all');
    await finishAnswer('有 37 个名额 [1]。');
    expect(document.querySelector('.kb-answer-sources')).toBeTruthy();
    expect(button('替换全文')).toBeUndefined();
    expect(button('追加到文末')).toBeUndefined();
  });

  it('当前知识库交给通用智能体的引用范围只包含逐篇编码的片段', async () => {
    await mount({ general: true });
    await chooseScope('当前知识库');
    const excerpt = '配置项 "maxRetries" 为 3。\n等待两秒。';
    api.search.mockResolvedValueOnce(matches([{ ...librarySources[0], excerpt }]));
    await sendQuestion('配置项允许重试几次？');
    const { documentContent, readingSource } = api.invoke.mock.calls[0][0];
    expect(readingSource.searchResults).toBe(true);
    const { start, length } = readingSource;
    expect(JSON.parse(documentContent.slice(start, start + length))).toEqual([
      { 编号: 1, 知识库: '现场安排', 文档: '当日值班', 片段: excerpt },
    ]);
  });

  it('通用智能体按当前范围收证据，撤权后不再传含旧来源的历史', async () => {
    await mount({ general: true });
    await chooseScope('全部知识库');
    api.search.mockResolvedValueOnce(matches()).mockResolvedValueOnce(matches(librarySources.slice(0, 1)));
    await sendQuestion('活动时间安排');
    const call = api.invoke.mock.calls[0][0];
    expect(call.documentContent).toContain('12 点发餐');
    await act(async () => { call.onText('12 点 [2]'); call.onDone(); });
    await sendQuestion('那当天呢？');
    expect(api.invoke.mock.calls[1][0].documentContent).not.toContain('12 点发餐');
    expect(api.invoke.mock.calls[1][0].history).toBeUndefined();
  });

  it('连续两次问同一方面才记住短标签，重复发送同一问不会误学，也不重传搜索内容', async () => {
    const blank = { enabled: true, revision: 0, items: [] };
    api.memory.mockResolvedValue({ success: true, data: blank });
    api.change.mockResolvedValue({ success: true, data: { ...blank, revision: 1, items: [
      { id: 't1', kind: 'topic', text: '常问 · 日期和时间安排' },
    ] } });
    useAuthStore.setState({ user: { userId: 'me', username: 'reader', displayName: '读者', role: 'ADMIN' } });
    await mount();
    await sendQuestion('几点集合？');
    await finishAnswer('上午。');
    await sendQuestion('几点集合?');
    await finishAnswer('上午九点。');
    expect(api.change).not.toHaveBeenCalled();
    await sendQuestion('几点收摊？');
    await finishAnswer('下午。');
    expect(api.change).toHaveBeenCalledWith(0, { action: 'learn', focus: 'time' });
    expect(document.body.textContent).toContain('常问 · 日期和时间安排');
  });

  it('另找资料时明确标出新增来源，不泄露被排除的原文和历史答案', async () => {
    await mount();
    await chooseScope('全部知识库');
    api.search.mockResolvedValueOnce(matches(librarySources.slice(0, 1))).mockResolvedValueOnce(matches(librarySources.slice(1)));
    await sendQuestion('活动有哪些安排？');
    expect(api.chat.mock.calls[0][0].message).not.toContain('本轮新增来源');
    await finishAnswer('有 37 个名额 [1]。');
    await sendQuestion('还有其他文档提到发餐吗？');
    const next = api.chat.mock.calls[1][0];
    expect(next.message).toContain('本轮新增来源为 [1]');
    expect(next.message).toContain('12 点发餐');
    expect(next.message).not.toMatch(/37 个名额|当日值班/);
    expect(next.history).toBeUndefined();
    await finishAnswer('有，用餐安排中写了 12 点发餐 [1]。');
  });

  it('两篇资料按相关性互换位置后，不把上轮的引用编号带入新的回答', async () => {
    await mount();
    await chooseScope('全部知识库');
    api.search.mockResolvedValueOnce(matches()).mockResolvedValueOnce(matches([...librarySources].reverse()));
    await sendQuestion('活动有哪些安排？');
    await finishAnswer('现场 37 人 [1]，12 点发餐 [2]。', ['发餐地点在哪？', '如何清洗电脑？']);
    await sendQuestion('发餐时间和人数对得上吗？');
    const next = api.chat.mock.calls[1][0];
    expect(next.message).not.toContain('本轮新增来源');
    expect(next.message).toMatch(/12 点发餐[\s\S]*37 个名额/);
    expect(next.history).toBeUndefined();
    expect(next.seenFollowUps).toBeUndefined();
  });

  it('撤权导致原编号变化时，问第一篇不会误用第二篇', async () => {
    await mount();
    await chooseScope('全部知识库');
    api.search.mockResolvedValueOnce(matches()).mockResolvedValueOnce(matches(librarySources.slice(1)));
    await sendQuestion('活动有哪些安排？');
    await finishAnswer('可以看 [1] 和 [2]。');
    const input = await sendQuestion('第一篇的原文呢？');
    expect(input.value).toBe('第一篇的原文呢？');
    expect(document.body.textContent).toContain('参考资料已变化');
    expect(api.chat).toHaveBeenCalledOnce();
  });

  it('提问记忆只从成功回答的用户原话学习，下轮生效，另一窗口关闭后立即停止使用', async () => {
    const initial = { success: true, data: { enabled: true, revision: 0, items: [] } };
    const saved = { success: true, data: { enabled: true, revision: 1, items: [
      { id: 'format', kind: 'format', text: '比较多项内容时用表格' },
    ] } };
    api.memory.mockResolvedValue(initial);
    api.change.mockResolvedValue(saved);
    useAuthStore.setState({ user: { userId: 'me', username: 'reader', displayName: '读者', role: 'ADMIN' } });
    await mount();
    const question = '以后用表格，哪天提交？';
    await sendQuestion(question);
    expect(api.change).not.toHaveBeenCalled();
    await finishAnswer('下周五。');
    expect(api.change).toHaveBeenCalledWith(0, { action: 'learn', question });
    expect(document.body.textContent).toContain('已记住');
    api.memory.mockResolvedValue(saved);
    await sendQuestion('提交安排？');
    expect(api.chat.mock.calls[1][0].message).toContain('比较多项内容时用表格');
    await finishAnswer('周五。');
    api.memory.mockResolvedValue({ success: true, data: { ...saved.data, revision: 2, enabled: false } });
    await sendQuestion('周几？');
    expect(api.chat.mock.calls[2][0].message).not.toContain('比较多项内容时用表格');
    expect(api.change).toHaveBeenCalledTimes(1);
  });
});
