// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAuthStore } from '@/stores/authStore';
import { ChatPage } from './ChatPage';

const service = vi.hoisted(() => ({
  listChatSessions: vi.fn(), listChatMessages: vi.fn(), createChatSession: vi.fn(),
  sendChatMessage: vi.fn(), streamChatEvents: vi.fn(),
}));
const capabilities = vi.hoisted(() => ({ streamCapabilityChat: vi.fn(), abort: vi.fn() }));
vi.mock('@/services/real/chatAgentService', () => service);
vi.mock('@/services/real/aiToolbox', () => capabilities);

const session = { id: 'existing', title: '旧会话', running: false, eventSeq: 6 };
const list = (available: boolean) => ({
  success: true, data: { items: [session], runtime: { available, reason: available ? null : '通用对话尚未启用' } },
});

async function mount() {
  const page = document.createElement('div');
  document.body.appendChild(page);
  const root = createRoot(page);
  await act(async () => { root.render(<ChatPage />); });
  const button = (label: string) => Array.from(page.querySelectorAll('button'))
    .find(el => (el.getAttribute('aria-label') || el.textContent?.trim()) === label);
  const click = async (label: string) => {
    const b = button(label);
    expect(b, label).toBeDefined();
    await act(async () => { b!.click(); });
  };
  const field = () => page.querySelector('textarea')!;
  const enter = async (text: string) => {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
  };
  return {
    page, button, click, field, enter,
    close: async () => { await act(async () => { root.unmount(); }); page.remove(); },
  };
}

describe('通用对话的运行条件', () => {
  const { permissions, isRoot } = useAuthStore.getState();
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    useAuthStore.setState({ permissions: ['chat-agent.use', 'ai-toolbox.use'], isRoot: false });
    service.listChatSessions.mockResolvedValue(list(false));
    service.listChatMessages.mockResolvedValue({ success: true, data: { items: [
      { id: 'past', role: 'user', content: '不能发到百宝箱的旧问题', status: 'completed' },
    ] } });
    service.streamChatEvents.mockResolvedValue(undefined);
    capabilities.streamCapabilityChat.mockReturnValue(capabilities.abort);
  });
  afterEach(() => {
    useAuthStore.setState({ permissions, isRoot });
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });

  it('故障时保留历史和草稿，恢复后不自动发送或借用百宝箱', async () => {
    const t = await mount();
    try {
      expect(t.page.textContent).toContain('不能发到百宝箱的旧问题');
      expect(t.button('新建会话')).toBeUndefined();
      expect(t.field().closest('footer')?.querySelector('[role="status"]')?.textContent).toContain('通用对话暂不可用');
      await t.enter('这是一份草稿');
      expect(t.button('发送')?.disabled).toBe(true);
      await act(async () => { t.field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
      expect(t.button('用临时文本对话')).toBeUndefined();
      expect(service.sendChatMessage).not.toHaveBeenCalled();
      service.listChatSessions.mockResolvedValue(list(true));
      await t.click('重新检查通用对话');
      expect(t.field().value).toBe('这是一份草稿');
      expect(t.button('发送')?.disabled).toBe(false);
      expect(service.sendChatMessage).not.toHaveBeenCalled();
      expect(capabilities.streamCapabilityChat).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('通用对话独立于百宝箱权限。服务恢复后原入口可以继续发送', async () => {
    useAuthStore.setState({ permissions: ['chat-agent.use'] });
    const t = await mount();
    try {
      expect(t.button('用临时文本对话')).toBeUndefined();
      expect(t.button('发送')?.disabled).toBe(true);
      service.listChatSessions.mockResolvedValue(list(true));
      await t.click('重新检查通用对话');
      expect(t.field().disabled).toBe(false);
      expect(t.button('新建会话')?.disabled).toBe(false);
      await t.enter('恢复以后再问');
      expect(t.button('发送')?.disabled).toBe(false);
      expect(capabilities.streamCapabilityChat).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });

  it('打开后才停服时，收回未接单的临时消息，原会话和问题仍在', async () => {
    service.listChatSessions.mockResolvedValue(list(true));
    service.sendChatMessage.mockResolvedValue({
      success: false, error: { code: 'CHAT_RUNTIME_UNAVAILABLE', message: '通用对话未启用' },
    });
    const t = await mount();
    try {
      expect(t.button('用临时文本对话')).toBeUndefined();
      await t.enter('保留输入');
      await t.click('发送');
      expect(t.field().value).toBe('保留输入');
      expect(t.page.querySelectorAll('.chat-msg')).toHaveLength(1);
      expect(t.page.textContent).toContain('不能发到百宝箱的旧问题');
      expect(t.button('用临时文本对话')).toBeUndefined();
      expect(t.button('重新检查通用对话')).toBeDefined();
      expect(capabilities.streamCapabilityChat).not.toHaveBeenCalled();
    } finally { await t.close(); }
  });
});
