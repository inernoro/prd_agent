import { useState, useRef, useCallback, useEffect } from 'react';
import { readSseStream, type SseEvent } from '@/lib/sse';
import { useAuthStore } from '@/stores/authStore';
import { tryRefreshAdminToken } from '@/services/real/apiClient';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';

export type SsePhase = 'idle' | 'connecting' | 'streaming' | 'done' | 'error';

const SESSION_CHANGED_MESSAGE = '登录会话已切换，请重新发起操作；原文已保留。';
class AuthSessionChangedError extends Error {
  constructor() { super(SESSION_CHANGED_MESSAGE); }
}
function ensureAuthSession(epoch: number): void {
  if (useAuthStore.getState().authSessionEpoch !== epoch) throw new AuthSessionChangedError();
}

export interface UseSseStreamOptions<T = unknown> {
  /** SSE 端点 URL（可被 start() 覆盖） */
  url: string;
  /** HTTP 方法（默认 GET） */
  method?: 'GET' | 'POST';
  /** POST 请求体（可被 start() 覆盖） */
  body?: unknown;
  /** 额外请求头 */
  headers?: Record<string, string>;
  /** 事件处理映射：{ eventName: handler } */
  onEvent?: Record<string, (data: unknown) => void>;
  /** 收到 typing/delta 事件时的文本追加回调 */
  onTyping?: (text: string) => void;
  /** 收到结构化数据项（score/item/result）时的回调 */
  onItem?: (item: T) => void;
  /** 阶段变更回调 */
  onPhase?: (message: string) => void;
  /** 完成回调 */
  onDone?: (data: unknown) => void;
  /** 错误回调 */
  onError?: (message: string) => void;
  /** 自定义 typing 事件名称（默认: "typing"） */
  typingEvent?: string;
  /** 自定义 item 事件名称（默认: "item"） */
  itemEvent?: string;
  /** 自定义阶段事件名称（默认: "phase"） */
  phaseEvent?: string;
}

/** start() 可传入的覆盖参数 */
export interface SseStartOverrides {
  url?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface UseSseStreamReturn {
  /** 当前阶段 */
  phase: SsePhase;
  /** 当前阶段描述文本 */
  phaseMessage: string;
  /** LLM 流式打字文本 */
  typing: string;
  /** 是否正在流式传输 */
  isStreaming: boolean;
  /** 是否已完成 */
  isDone: boolean;
  /** 启动 SSE 连接（可传入覆盖参数） */
  start: (overrides?: SseStartOverrides) => Promise<void>;
  /** 停止接收，立即恢复可操作状态，保留已到达的文字。不会取消服务端持久任务。 */
  abort: () => void;
  /** 重置状态 */
  reset: () => void;
}

/**
 * 通用 SSE 流式 hook — 封装连接管理、认证、状态追踪
 *
 * 使用方式：
 * ```tsx
 * const { phase, typing, start, abort } = useSseStream<ScoreItem>({
 *   url: `/api/xxx/stream`,
 *   onTyping: (text) => console.log(text),
 *   onItem: (item) => setItems(prev => [...prev, item]),
 *   onPhase: (msg) => console.log(msg),
 * });
 * ```
 */
export function useSseStream<T = unknown>(
  options: UseSseStreamOptions<T>,
): UseSseStreamReturn {
  const [phase, setPhase] = useState<SsePhase>('idle');
  const [phaseMessage, setPhaseMessage] = useState('');
  const [typing, setTyping] = useState('');
  const abortRef = useRef<AbortController | null>(null);

  const {
    url,
    method: defaultMethod = 'GET',
    body: defaultBody,
    headers: defaultHeaders,
    onEvent,
    onTyping,
    onItem,
    onPhase,
    onDone,
    onError,
    typingEvent = 'typing',
    itemEvent = 'item',
    phaseEvent = 'phase',
  } = options;

  const reset = useCallback(() => {
    abortRef.current?.abort();
    setPhase('idle');
    setPhaseMessage('');
    setTyping('');
  }, []);

  const abort = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    setPhase(current => current === 'connecting' || current === 'streaming' ? 'idle' : current);
  }, []);

  const start = useCallback(async (overrides?: SseStartOverrides) => {
    abort();
    setPhase('connecting');
    setPhaseMessage('连接中…');
    setTyping('');

    const ac = new AbortController();
    abortRef.current = ac;
    let terminal = false;
    const authEpoch = useAuthStore.getState().authSessionEpoch;

    const finalUrl = overrides?.url ?? url;
    const finalBody = overrides?.body ?? defaultBody;
    const finalHeaders = { ...defaultHeaders, ...overrides?.headers };

    try {
      const res = await fetchSseWithRefresh({
        url: finalUrl,
        method: defaultMethod,
        body: finalBody,
        headers: finalHeaders,
        signal: ac.signal,
      });
      if (ac.signal.aborted) return;
      ensureAuthSession(authEpoch);

      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        if (ac.signal.aborted) return;
        ensureAuthSession(authEpoch);
        const errMsg = toUserReadableErrorMessage(errText, {
          fallbackMessage: '智能处理未完成',
          recoveryMessage: '请稍后重试，或保留原文继续操作。',
          code: res.status === 401 ? 'UNAUTHORIZED' : undefined,
        });
        setPhase('error');
        setPhaseMessage(errMsg);
        onError?.(errMsg);
        return;
      }

      setPhase('streaming');

      await readSseStream(
        res,
        (evt: SseEvent) => {
          if (!evt.data || ac.signal.aborted || terminal) return;
          ensureAuthSession(authEpoch);
          try {
            const data = JSON.parse(evt.data);

            // 内置事件处理
            if (evt.event === phaseEvent) {
              const msg = data.message || data.phase || '';
              setPhaseMessage(msg);
              onPhase?.(msg);
            } else if (evt.event === typingEvent || (evt.event === undefined && data.type === 'delta')) {
              // 兼容标准 typing 事件和 {type:'delta', content} 格式
              const text = data.text || data.content || '';
              setTyping((prev) => prev + text);
              onTyping?.(text);
            } else if (evt.event === itemEvent || evt.event === 'score') {
              onItem?.(data as T);
            } else if (evt.event === 'done' || (evt.event === undefined && data.type === 'done')) {
              terminal = true;
              setPhase('done');
              setPhaseMessage(data.message || '完成');
              onDone?.(data);
            } else if (evt.event === 'error' || (evt.event === undefined && data.type === 'error')) {
              terminal = true;
              setPhase('error');
              const msg = toUserReadableErrorMessage({
                code: data.code || data.errorCode,
                message: data.message || data.errorMessage,
              }, {
                fallbackMessage: '智能处理未完成',
                recoveryMessage: '请稍后重试，或保留原文继续操作。',
              });
              setPhaseMessage(msg);
              onError?.(msg);
            }

            // 自定义事件处理
            if (evt.event && onEvent?.[evt.event]) {
              onEvent[evt.event](data);
            }
            // 无 event 字段时，用 data.type 作为事件名分发
            if (!evt.event && data.type && onEvent?.[data.type]) {
              onEvent[data.type](data);
            }
          } catch {
            /* ignore JSON parse errors */
          }
        },
        ac.signal,
      );

      // stream ended naturally
      if (!terminal && !ac.signal.aborted) {
        ensureAuthSession(authEpoch);
        setPhase('done');
      }
    } catch (err) {
      if (!terminal && !ac.signal.aborted && (err as Error).name !== 'AbortError') {
        setPhase('error');
        const message = err instanceof AuthSessionChangedError ? err.message : '连接中断，请检查网络后重试；原文已保留。';
        setPhaseMessage(message);
        onError?.(message);
      }
    }
  }, [url, defaultMethod, defaultBody, defaultHeaders, onEvent, onTyping, onItem, onPhase, onDone, onError, typingEvent, itemEvent, phaseEvent, abort]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  return {
    phase,
    phaseMessage,
    typing,
    isStreaming: phase === 'connecting' || phase === 'streaming',
    isDone: phase === 'done',
    start,
    abort,
    reset,
  };
}

// ─── 服务层 SSE 工具函数 ───────────────────────────────

export interface ConnectSseOptions {
  url: string;
  method?: 'GET' | 'POST';
  body?: unknown;
  headers?: Record<string, string>;
  onEvent: (evt: SseEvent) => void;
  signal: AbortSignal;
  /** 跳过自动 token 注入（默认 false） */
  skipAuth?: boolean;
}

/** 只在消费响应体前恢复一次会话；刷新等待期间取消的请求不得重发。 */
async function fetchSseWithRefresh(
  opts: Omit<ConnectSseOptions, 'onEvent'>,
): Promise<Response> {
  const { url, method = 'GET', body, headers = {}, signal, skipAuth } = opts;
  const isPost = method === 'POST' || body !== undefined;
  // 首次发送和重试使用同一传输快照，避免刷新等待时调用方修改正文。
  const requestBody = isPost && body !== undefined ? JSON.stringify(body) : undefined;
  const authEpoch = useAuthStore.getState().authSessionEpoch;

  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    if (!skipAuth) ensureAuthSession(authEpoch);
    const token = skipAuth ? null : useAuthStore.getState().token;
    const res = await fetch(url, {
      method: isPost ? 'POST' : method,
      headers: {
        Accept: 'text/event-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(isPost ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      signal,
    });
    signal.throwIfAborted();
    if (!skipAuth) ensureAuthSession(authEpoch);
    if (res.status !== 401 || skipAuth || attempt > 0) return res;

    const refreshed = await tryRefreshAdminToken();
    signal.throwIfAborted();
    ensureAuthSession(authEpoch);
    if (!refreshed) return res;
  }
}

/**
 * 服务层 SSE 连接工具 — 封装 fetch + auth + 401 处理 + readSseStream
 *
 * 用于 service 文件中替代重复的 SSE 连接样板代码。
 * 返回 { success, errorCode?, errorMessage? }
 */
export async function connectSse(opts: ConnectSseOptions): Promise<{ success: boolean; errorCode?: string; errorMessage?: string }> {
  const { onEvent, signal, skipAuth } = opts;
  const authEpoch = useAuthStore.getState().authSessionEpoch;
  if (!skipAuth && !useAuthStore.getState().token) {
    return { success: false, errorCode: 'UNAUTHORIZED', errorMessage: '未登录' };
  }

  let res: Response;
  try {
    res = await fetchSseWithRefresh(opts);
  } catch (error) {
    if (signal.aborted) return { success: true };
    if (error instanceof AuthSessionChangedError) return { success: false, errorCode: 'AUTH_SESSION_CHANGED', errorMessage: error.message };
    return { success: false, errorCode: 'NETWORK_ERROR', errorMessage: '网络连接异常，请检查网络后重试。' };
  }

  if (res.status === 401) {
    if (useAuthStore.getState().authSessionEpoch !== authEpoch) return { success: false, errorCode: 'AUTH_SESSION_CHANGED', errorMessage: SESSION_CHANGED_MESSAGE };
    const authStore = useAuthStore.getState();
    if (authStore.isAuthenticated) {
      authStore.logout();
      window.location.href = '/login';
    }
    return { success: false, errorCode: 'UNAUTHORIZED', errorMessage: '登录状态已过期，请重新登录后重试。' };
  }

  if (!res.ok) {
    if (res.status === 403) {
      return { success: false, errorCode: 'PERMISSION_DENIED', errorMessage: '当前账号没有执行此操作的权限。' };
    }
    if (res.status === 429) {
      return { success: false, errorCode: 'RATE_LIMITED', errorMessage: '请求较多，请稍后重试。' };
    }
    if (res.status >= 500) {
      return { success: false, errorCode: 'SERVER_UNAVAILABLE', errorMessage: '服务暂时不可用，请稍后重试。' };
    }
    return { success: false, errorCode: 'REQUEST_REJECTED', errorMessage: '当前请求未被接受，请检查输入后重试。' };
  }

  try {
    await readSseStream(res, event => {
      if (!skipAuth) ensureAuthSession(authEpoch);
      onEvent(event);
    }, signal);
    if (!skipAuth) ensureAuthSession(authEpoch);
  } catch (error) {
    if (signal.aborted) return { success: true };
    if (error instanceof AuthSessionChangedError) return { success: false, errorCode: 'AUTH_SESSION_CHANGED', errorMessage: error.message };
    return { success: false, errorCode: 'NETWORK_ERROR', errorMessage: '连接中断，请检查网络后重试。' };
  }

  return { success: true };
}
