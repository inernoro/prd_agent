/**
 * 通用对话智能体的前端服务层。
 *
 * 只有两类调用：普通 REST 走 apiRequest，事件流走 fetch + readSseStream
 * （EventSource 设不了 Authorization header，所以流式必须自己读）。
 */
import { api } from '@/services/api';
import { readSseStream } from '@/lib/sse';
import { useAuthStore } from '@/stores/authStore';
import type { ApiResponse } from '@/types/api';
import { apiRequest } from './apiClient';

export interface ChatSession {
  id: string;
  title: string;
  model: string | null;
  effectiveModel: string;
  running: boolean;
  eventSeq: number;
  /** 当前这一轮的起始事件序号；没有在跑时为 null。断线重连从这里起订。 */
  runningTurnStartSeq: number | null;
  createdAt: string;
  updatedAt: string;
}

export type ChatMessageStatus = 'running' | 'completed' | 'failed' | 'stopped';

export interface ChatMessage {
  id: string;
  turnId: string;
  role: 'user' | 'assistant';
  content: string;
  status: ChatMessageStatus;
  tools?: ChatToolCard[] | null;
  resumeAfterSeq?: number | null;
  resolvedModel?: { model: string; platform?: string | null } | null;
  error: string | null;
  errorCode: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  createdAt: string;
  completedAt: string | null;
}

export interface ChatTurnAccepted {
  turnId: string;
  userMessageId: string;
  assistantMessageId: string;
  seq: number;
}

/** 事件流推回来的一条事件。type 与后端 ChatAgentEventTypes 对齐，另加一个 idle 收流标记。 */
export interface ChatStreamEvent {
  seq: number;
  type:
    | 'turn_started' | 'model' | 'text_delta' | 'thinking' | 'usage'
    | 'tool_started' | 'tool_finished'
    | 'done' | 'error' | 'log' | 'idle';
  payload: Record<string, unknown>;
}

/** 消息流里的一张工具卡。运行中显示阶段推进，完成后显示产物。 */
export interface ChatToolCard {
  toolUseId: string;
  tool: string;
  /** 给用户看的名字，如「生成图片」。后端给，前端不写死。 */
  label: string;
  steps: string[];
  status: 'running' | 'done' | 'failed';
  message?: string | null;
  /** 出图产物：图片地址。 */
  imageUrl?: string | null;
  /** 入库产物：可点开的知识库条目。 */
  entryId?: string | null;
  storeName?: string | null;
  title?: string | null;
  openPath?: string | null;
}

interface SessionsResult {
  items: ChatSession[];
  // Older servers only returned the list.
  runtime?: { available: boolean; reason?: string | null };
}

export async function listChatSessions(): Promise<ApiResponse<SessionsResult>> {
  return await apiRequest<SessionsResult>(api.chatAgent.sessions(), { method: 'GET' });
}

export async function createChatSession(title?: string): Promise<ApiResponse<{ item: ChatSession }>> {
  // apiRequest 内部会 JSON.stringify，这里必须传原始对象
  return await apiRequest<{ item: ChatSession }>(api.chatAgent.sessions(), {
    method: 'POST',
    body: { title: title ?? null, model: null },
  });
}

export async function renameChatSession(
  id: string,
  title: string,
): Promise<ApiResponse<{ item: ChatSession }>> {
  return await apiRequest<{ item: ChatSession }>(api.chatAgent.session(encodeURIComponent(id)), {
    method: 'PATCH',
    body: { title },
  });
}

export async function deleteChatSession(id: string): Promise<ApiResponse<{ deleted: boolean }>> {
  return await apiRequest<{ deleted: boolean }>(api.chatAgent.session(encodeURIComponent(id)), {
    method: 'DELETE',
  });
}

export async function listChatMessages(
  id: string,
  limit = 200,
): Promise<ApiResponse<{ items: ChatMessage[] }>> {
  return await apiRequest<{ items: ChatMessage[] }>(
    `${api.chatAgent.messages(encodeURIComponent(id))}?limit=${limit}`,
    { method: 'GET' },
  );
}

export async function sendChatMessage(
  id: string,
  content: string,
): Promise<ApiResponse<ChatTurnAccepted>> {
  return await apiRequest<ChatTurnAccepted>(api.chatAgent.messages(encodeURIComponent(id)), {
    method: 'POST',
    body: { content },
  });
}

export function stopChatTurn(id: string, turnId: string) {
  return apiRequest<{ accepted: boolean }>(
    api.chatAgent.stop(encodeURIComponent(id), encodeURIComponent(turnId)), { method: 'POST' },
  );
}

/**
 * 订阅会话事件流。afterSeq 给上次收到的最后一个序号，服务端把之后的补齐再继续推——
 * 这就是刷新页面 / 换设备回来内容不丢的机制。
 * 服务端在「追平且没有轮次在跑」时会推一条 idle 然后收流，正常结束不算错误。
 */
export async function streamChatEvents(
  id: string,
  afterSeq: number,
  onEvent: (evt: ChatStreamEvent) => void,
  signal: AbortSignal,
): Promise<void> {
  const baseUrl = ((import.meta.env.VITE_API_BASE_URL as string | undefined) ?? '').replace(/\/+$/, '');
  const path = `${api.chatAgent.stream(encodeURIComponent(id))}?afterSeq=${afterSeq}`;
  const token = useAuthStore.getState().token;

  const res = await fetch(`${baseUrl}${path}`, {
    method: 'GET',
    headers: {
      Accept: 'text/event-stream',
      'X-Client': 'admin',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    signal,
  });

  if (!res.ok) throw new Error(`对话事件流连接失败：HTTP ${res.status}`);

  let terminal = false;
  await readSseStream(
    res,
    (evt) => {
      if (!evt.event) return;
      let payload: Record<string, unknown> = {};
      if (evt.data) {
        try {
          payload = JSON.parse(evt.data) as Record<string, unknown>;
        } catch {
          // 载荷解析不了不该让整条流挂掉，降级成空对象继续走
          payload = {};
        }
      }
      // A proxy may close a 200 stream at a chunk boundary. Only a business event
      // can confirm completion. A later turn invalidates an earlier terminal event.
      terminal = evt.event === 'idle' || evt.event === 'done' || evt.event === 'error';
      onEvent({
        seq: Number(evt.id ?? 0),
        type: evt.event as ChatStreamEvent['type'],
        payload,
      });
    },
    signal,
  );
  if (!terminal && !signal.aborted) throw new Error('连接中断，请继续接收回答。');
}
