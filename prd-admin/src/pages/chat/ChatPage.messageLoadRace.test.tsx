// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage, ChatSession, ChatStreamEvent, ChatTurnAccepted } from '@/services/real/chatAgentService';
import type { ApiResponse } from '@/types/api';
import { ChatPage } from './ChatPage';

const service = vi.hoisted(() => ({
  listChatSessions: vi.fn(), createChatSession: vi.fn(), renameChatSession: vi.fn(),
  deleteChatSession: vi.fn(), listChatMessages: vi.fn(), sendChatMessage: vi.fn(), stopChatTurn: vi.fn(), streamChatEvents: vi.fn(),
}));
vi.mock('@/services/real/chatAgentService', () => service);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const session: ChatSession = {
  id: 'session', title: '本轮合成会话', model: null, effectiveModel: 'default', running: false,
  eventSeq: 7, runningTurnStartSeq: null, createdAt: '', updatedAt: '',
};
function wire<T>(data: T): ApiResponse<T> { return { success: true, data, error: null }; }

function enterText(element: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(element, value);
  element.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ChatPage pending history response ownership', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { value: vi.fn(), configurable: true });
    service.listChatSessions.mockResolvedValue(wire({ items: [session] }));
    service.sendChatMessage.mockResolvedValue(wire({ turnId: 'turn', userMessageId: 'u', assistantMessageId: 'a', seq: 8 }));
  });
  afterEach(() => { vi.clearAllMocks(); vi.unstubAllGlobals(); });

  it('reopens finished turns without replay, keeps tool cards on their own answer and deduplicates stream events', async () => {
    const history: ChatMessage = {
      id: 'answer', turnId: 'old', role: 'assistant', content: '上轮已核对', status: 'completed',
      error: null, errorCode: null, inputTokens: null, outputTokens: null, createdAt: '', completedAt: '',
      resolvedModel: { model: '此前模型', platform: '历史平台' },
      resumeAfterSeq: 7, tools: [{ toolUseId: 'id', tool: 'kb_read', label: '核对原文', steps: ['读取'], status: 'done' }],
    };
    service.listChatMessages.mockResolvedValue(wire({ items: [history] }));
    const streams: ((event: ChatStreamEvent) => void)[] = [];
    service.streamChatEvents.mockImplementation((_id, _cursor, emit) => {
      streams.push(emit);
      return new Promise<void>(() => {});
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      expect(streams).toHaveLength(0);
      expect(container.querySelector('.chat-model')?.textContent).toBe('此前模型 · 历史平台');
      expect(container.querySelector('.chat-tool')?.textContent).toContain('核对原文');
      await act(async () => { enterText(container.querySelector('textarea')!, '看看别的资料'); });
      await act(async () => { (container.querySelector('[aria-label="发送"]') as HTMLButtonElement).click(); });
      expect(streams).toHaveLength(1);
      await act(async () => {
        streams[0]({ seq: 9, type: 'model', payload: { model: '本轮模型', platform: '实际平台' } });
      });
      expect(container.querySelector('.chat-model')?.textContent).toBe('本轮模型 · 实际平台');
      await act(async () => {
        streams[0]({ seq: 10, type: 'tool_started', payload: { toolUseId: 'id', tool: 'kb_search', label: '查找资料' } });
        streams[0]({ seq: 11, type: 'tool_finished', payload: { toolUseId: 'id', ok: true } });
        streams[0]({ seq: 12, type: 'text_delta', payload: { text: '检索结果' } });
        streams[0]({ seq: 12, type: 'text_delta', payload: { text: '重放不应追加' } });
        streams[0]({ seq: 13, type: 'done', payload: {} });
      });
      const answers = container.querySelectorAll('.chat-msg.is-assistant');
      expect(answers).toHaveLength(2);
      expect(answers[0].querySelector('.chat-tool.is-done')?.textContent).toContain('核对原文');
      expect(answers[1].querySelector('.chat-tool.is-done')?.textContent).toContain('查找资料');
      expect(answers[1].textContent).toContain('检索结果');
      expect(container.textContent).not.toContain('重放不应追加');
    } finally { await act(async () => { root.unmount(); }); }
  });

  it('does not offer to repeat a confirmed save if the follow-up model response failed', async () => {
    const failed: ChatMessage = {
      id: 'a', turnId: 't', role: 'assistant', content: '', status: 'failed',
      error: '模型网关中断', errorCode: 'UPSTREAM_OUTCOME_UNKNOWN', inputTokens: null, outputTokens: null,
      createdAt: '', completedAt: '',
      tools: [{ toolUseId: 'save', tool: 'chat_save_note', label: '写入知识库', steps: [], status: 'done',
        entryId: 'entry-1', title: '骑行清单', openPath: '/document-store?store=s&entry=entry-1' }],
    };
    service.listChatMessages.mockResolvedValue(wire({ items: [failed, { ...failed, id: 'b', turnId: 'other', tools: [] }] }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      const [saved, next] = container.querySelectorAll('.chat-msg.is-assistant');
      expect(saved.textContent).toContain('笔记已保存，后续回答中断');
      expect(saved.querySelector('.chat-tool a')?.getAttribute('href')).toBe('/document-store?store=s&entry=entry-1');
      expect(saved.querySelector('.chat-retry')).toBeNull();
      expect(next.textContent).toContain('模型网关中断');
      expect(next.querySelector('.chat-retry')).not.toBeNull();
      expect(service.sendChatMessage).not.toHaveBeenCalled();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each(['stop', 'error'])('removes the active tool indicator on %s while keeping completed work', async outcome => {
    service.listChatMessages.mockResolvedValue(wire({ items: [] }));
    const streams: ((event: ChatStreamEvent) => void)[] = [];
    service.streamChatEvents.mockImplementation((_id, _cursor, emit) => {
      streams.push(emit);
      return new Promise<void>(() => {});
    });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      await act(async () => { enterText(container.querySelector('textarea')!, '保存这段，再帮我分析'); });
      await act(async () => { (container.querySelector('[aria-label="发送"]') as HTMLButtonElement).click(); });
      // 空历史会先订阅空闲流。发送后只向当前请求的订阅交付事件。
      expect(service.sendChatMessage).toHaveBeenCalledOnce();
      const emit = streams.at(-1)!;
      await act(async () => {
        emit({ seq: 9, type: 'tool_started', payload: { toolUseId: 'save', tool: 'chat_save_note', label: '写入知识库' } });
        emit({ seq: 10, type: 'tool_finished', payload: { toolUseId: 'save', ok: true, entryId: '1', openPath: '/document-store?entry=1' } });
        emit({ seq: 11, type: 'tool_started', payload: { toolUseId: 'agent', tool: 'agent_prd_analyze', label: '分析' } });
      });
      expect(container.querySelector('.chat-tool.is-running')).not.toBeNull();
      await act(async () => {
        emit(outcome === 'stop' ? { seq: 12, type: 'done', payload: { stopped: true } }
          : { seq: 12, type: 'error', payload: { code: 'UPSTREAM_OUTCOME_UNKNOWN', message: '模型网关中断' } });
      });
      expect(container.querySelector('.chat-tool.is-running')).toBeNull();
      expect(container.querySelector('.chat-tool.is-done a')?.textContent).toContain('打开这篇');
      expect(container.textContent).toContain(outcome === 'stop' ? '已停止回答' : '笔记已保存，后续回答中断');
      expect(container.querySelector('.chat-retry')).toBeNull();
      expect(container.querySelector('[aria-label="发送"]')).not.toBeNull();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it('uses the current turn cursor from history when returning mid-answer with a stale sidebar', async () => {
    service.listChatMessages.mockResolvedValue(wire({ items: [{
      id: 'running', role: 'assistant', turnId: 'turn', status: 'running', resumeAfterSeq: 22, content: '',
    }] }));
    service.streamChatEvents.mockResolvedValue(undefined);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      expect(service.streamChatEvents).toHaveBeenCalledWith('session', 22, expect.any(Function), expect.anything());
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each(['before-acceptance', 'running', 'runtime-error'] as const)('blocks sending until nonempty history is visible, then preserves history and the new stream: %s', async (phase) => {
    const history = deferred<ReturnType<typeof wire<{ items: ChatMessage[] }>>>();
    service.listChatMessages.mockReturnValue(history.promise);
    const acceptance = deferred<ReturnType<typeof wire<ChatTurnAccepted>>>();
    if (phase === 'before-acceptance') service.sendChatMessage.mockReturnValue(acceptance.promise);
    const streams: { afterSeq: number; signal: AbortSignal; emit: (event: ChatStreamEvent) => void }[] = [];
    service.streamChatEvents.mockImplementation((_id, afterSeq, emit, signal) => {
      streams.push({ afterSeq, emit, signal });
      return new Promise<void>(() => {});
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      expect(service.listChatMessages).toHaveBeenCalledWith('session');
      const input = container.querySelector('textarea')!;
      expect(input.disabled).toBe(true);
      expect(container.querySelector('[role="status"]')?.textContent).toContain('正在加载历史消息');
      expect(container.querySelector('.chat-dots')).not.toBeNull();
      await act(async () => { enterText(input, '只索引本轮指定文档'); });
      await act(async () => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        (container.querySelector('[aria-label="发送"]') as HTMLButtonElement).click();
      });
      expect(service.sendChatMessage).not.toHaveBeenCalled();
      expect(streams).toHaveLength(0);
      const stored: ChatMessage[] = [
        { id: 'old-user', turnId: 'old', role: 'user', content: '先前的完整问题', status: 'completed',
          error: null, errorCode: null, inputTokens: null, outputTokens: null, createdAt: '', completedAt: null },
        { id: 'old-assistant', turnId: 'old', role: 'assistant', content: '先前的完整回答', status: 'completed',
          error: null, errorCode: null, inputTokens: null, outputTokens: null, createdAt: '', completedAt: null },
      ];
      await act(async () => { history.resolve(wire({ items: stored })); });
      expect(container.textContent).toContain('先前的完整问题');
      expect(container.textContent).toContain('先前的完整回答');
      expect(input.disabled).toBe(false);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(streams).toHaveLength(1);
      const historyStream = streams[0];
      await act(async () => { (container.querySelector('[aria-label="发送"]') as HTMLButtonElement).click(); });
      expect(service.sendChatMessage).toHaveBeenCalledOnce();
      expect(container.textContent).toContain('只索引本轮指定文档');
      if (phase === 'before-acceptance') {
        expect(streams).toHaveLength(1);
        await act(async () => { acceptance.resolve(wire({ turnId: 'turn', userMessageId: 'u', assistantMessageId: 'a', seq: 8 })); });
      }
      expect(streams).toHaveLength(2);
      expect(historyStream.signal.aborted).toBe(true);
      expect(streams[1].afterSeq).toBe(8);
      if (phase !== 'running') {
        await act(async () => { streams[1].emit({ seq: 9, type: 'error', payload: {
          code: 'sidecar_not_configured', message: '对话运行时还没配置好，管理员需要先启用它。',
        } }); });
        expect(container.textContent).toContain('对话运行时还没配置好');
      }
      expect(container.textContent).toContain('先前的完整问题');
      expect(container.textContent).toContain('先前的完整回答');
      expect(container.textContent).toContain('只索引本轮指定文档');
      expect(container.textContent).not.toContain('在。想聊什么直接说。');
      expect(streams).toHaveLength(2);
      expect(streams[1].signal.aborted).toBe(false);
      expect(input.disabled || input.readOnly).toBe(phase === 'running');
      if (phase !== 'running') expect(container.textContent).toContain('对话运行时还没配置好');
    } finally {
      await act(async () => { root.unmount(); });
      container.remove();
    }
  });

  it.each(['response', 'transport'] as const)('ends history loading after a %s failure without permanently disabling sending', async (failure) => {
    const history = deferred<ReturnType<typeof wire<{ items: ChatMessage[] }>>>();
    service.listChatMessages.mockReturnValue(history.promise);
    service.streamChatEvents.mockResolvedValue(undefined);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      const input = container.querySelector('textarea')!;
      expect(input.disabled).toBe(true);
      await act(async () => {
        if (failure === 'transport') history.reject(new Error('connection lost'));
        else history.resolve({ success: false, data: null, error: { code: 'LOAD_FAILED', message: '历史读取失败' } });
      });
      expect(input.disabled).toBe(false);
      expect(container.querySelector('[role="status"]')).toBeNull();
      expect(container.textContent).toContain(failure === 'transport' ? '消息加载失败' : '历史读取失败');
      await act(async () => { enterText(input, '加载失败后明确发送'); });
      await act(async () => { (container.querySelector('[aria-label="发送"]') as HTMLButtonElement).click(); });
      expect(service.sendChatMessage).toHaveBeenCalledOnce();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it('keeps loading owned by the selected session when an older session history arrives late', async () => {
    const oldHistory = deferred<ReturnType<typeof wire<{ items: ChatMessage[] }>>>();
    const selectedHistory = deferred<ReturnType<typeof wire<{ items: ChatMessage[] }>>>();
    service.listChatSessions.mockResolvedValue(wire({ items: [session, { ...session, id: 'selected', title: '切换后的会话', eventSeq: 12 }] }));
    service.listChatMessages.mockImplementation((id) => id === 'session' ? oldHistory.promise : selectedHistory.promise);
    service.streamChatEvents.mockResolvedValue(undefined);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      await act(async () => { (container.querySelectorAll('.chat-session')[1] as HTMLElement).click(); });
      const input = container.querySelector('textarea')!;
      expect(input.disabled).toBe(true);
      await act(async () => { oldHistory.resolve(wire({ items: [] })); });
      expect(input.disabled).toBe(true);
      expect(container.querySelector('[role="status"]')).not.toBeNull();
      expect(service.streamChatEvents).not.toHaveBeenCalled();
      const selected: ChatMessage = {
        id: 'selected-history', turnId: 'old', role: 'user', content: '当前会话的历史问题', status: 'completed',
        error: null, errorCode: null, inputTokens: null, outputTokens: null, createdAt: '', completedAt: null,
      };
      await act(async () => { selectedHistory.resolve(wire({ items: [selected] })); });
      expect(input.disabled).toBe(false);
      expect(container.textContent).toContain('当前会话的历史问题');
      expect(service.streamChatEvents).toHaveBeenCalledOnce();
      expect(service.streamChatEvents).toHaveBeenCalledWith('selected', 12, expect.any(Function), expect.any(AbortSignal));
    } finally { await act(async () => { root.unmount(); }); }
  });

  it('still loads stored history and opens the idle stream when no new turn supersedes it', async () => {
    const message: ChatMessage = {
      id: 'stored', turnId: 'old', role: 'user', content: '已保存的历史问题', status: 'completed',
      error: null, errorCode: null, inputTokens: null, outputTokens: null, createdAt: '', completedAt: null,
    };
    service.listChatMessages.mockResolvedValue(wire({ items: [message] }));
    service.streamChatEvents.mockResolvedValue(undefined);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      expect(container.textContent).toContain('已保存的历史问题');
      expect(service.streamChatEvents).toHaveBeenCalledWith('session', 7, expect.any(Function), expect.any(AbortSignal));
      expect(service.sendChatMessage).not.toHaveBeenCalled();
    } finally { await act(async () => { root.unmount(); }); }
  });

  it.each([true, false])('waits for the authoritative stopped event after stop accepted=%s', async accepted => {
    service.listChatMessages.mockResolvedValue(wire({ items: [] }));
    const streams: Array<(evt: ChatStreamEvent) => void> = [];
    service.streamChatEvents.mockImplementation((_id, _seq, emit) => { streams.push(emit); return Promise.resolve(); });
    service.stopChatTurn.mockResolvedValue(wire({ accepted }));
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => { root.render(<ChatPage />); });
      const input = container.querySelector('textarea')!;
      const action = container.querySelector<HTMLButtonElement>('.ai-submit')!;
      await act(async () => { enterText(input, '只发一次'); });
      await act(async () => { action.click(); });
      await act(async () => {
        streams[0]({ seq: 7, type: 'idle', payload: {} });
        streams[1]({ seq: 9, type: 'text_delta', payload: { text: '已经返回的回答' } });
      });
      expect(container.querySelector('.ai-submit')).toBe(action);
      expect(action.getAttribute('aria-label')).toBe('停止回答');
      await act(async () => { action.click(); });
      expect(service.stopChatTurn).toHaveBeenCalledWith('session', 'turn');
      await act(async () => {
        streams[1]({ seq: 10, type: 'turn_started', payload: { turnId: 'turn' } });
      });
      expect(action.disabled).toBe(accepted);
      expect(action.getAttribute('aria-label')).toBe(accepted ? '正在停止' : '停止回答');
      expect(container.textContent).not.toContain('已停止回答');
      await act(async () => {
        streams[1]({ seq: 11, type: 'done', payload: { stopped: accepted, text: '已经返回的回答' } });
      });
      expect(container.textContent).toContain('已经返回的回答');
      expect(container.textContent?.includes('已停止回答')).toBe(accepted);
      expect(action.getAttribute('aria-label')).toBe('发送');
      expect(input.disabled || input.readOnly).toBe(false);
    } finally { await act(async () => { root.unmount(); }); }
  });
});
