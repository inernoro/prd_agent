// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { ReprocessChatDrawer } from '../ReprocessChatDrawer';

const api = vi.hoisted(() => ({
  read: vi.fn(), chat: vi.fn(), invoke: vi.fn(), general: false,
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
  sessionStorage.clear();
  vi.clearAllMocks();
});

describe('问问 AI', () => {
  it('通用体未启用时，点推荐问题只填入，发送时带上当前正文', async () => {
    const input = await mount();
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
    expect(api.invoke).toHaveBeenCalledWith(expect.objectContaining({ agentKey: 'chat-agent', documentContent: '下周五提交方案' }));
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
