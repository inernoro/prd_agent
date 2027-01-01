import { useFollowAnswer } from '@/components/streaming/useFollowAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { MessageSquarePlus, Loader2, AlertCircle } from 'lucide-react';
import { connectSse } from '@/lib/useSseStream';
import { CCAS_PRD_REVISE_STREAM_URL } from '@/services';
import { Button } from '@/components/design/Button';
import { toast } from '@/lib/toast';
import type { SelectedEntrySnapshot } from './CcasKnowledgePickerDrawer';

interface ReviseHistoryItem {
  role: 'user' | 'assistant';
  content: string;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  streaming?: boolean;
  errorMsg?: string;
  model?: { name?: string; platform?: string };
}

export interface CcasPrdReviseChatProps {
  templateKey: string;
  currentMarkdown: string;
  originalInput: string;
  referenceSelected: SelectedEntrySnapshot[];
  onDocumentChange: (markdown: string) => void;
  onPreview: (markdown: string) => void;
  enabled: boolean;
  onBusyChange?: (busy: boolean) => void;
}

const EXAMPLE_PROMPTS = [
  '把产线设备清单改成 6 台工业相机，并补充型号占位',
  '在 Part B 补充 NC 剔除异常处理与告警流程',
  '第三章现状背景写得更具体，补充瓶箱垛关联场景',
  '把所有 [待补充] 标成表格，列出需 PM 确认的问题清单',
];

export function CcasPrdReviseChat({
  templateKey,
  currentMarkdown,
  originalInput,
  referenceSelected,
  onDocumentChange,
  onPreview,
  enabled,
  onBusyChange,
}: CcasPrdReviseChatProps) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef(`prd-revise-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  const docBaseRef = useRef(currentMarkdown);

  const isStreaming = useMemo(() => messages.some((m) => m.streaming), [messages]);

  useEffect(() => {
    onBusyChange?.(isStreaming);
  }, [isStreaming, onBusyChange]);

  useEffect(() => {
    if (!isStreaming) {
      docBaseRef.current = currentMarkdown;
    }
  }, [currentMarkdown, isStreaming]);

  useFollowAnswer(scrollRef, messages.length);
  useEffect(() => () => abortRef.current?.abort(), []);

  const startNewSession = useCallback(() => {
    abortRef.current?.abort();
    setMessages([]);
    setInput('');
    sessionIdRef.current = `prd-revise-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }, []);

  const abort = useCallback(() => {
    abortRef.current?.abort();
    setMessages((arr) =>
      arr.map((m) => (m.streaming ? { ...m, streaming: false, content: m.content || '已停止，原文未改动' } : m))
    );
  }, []);

  const send = useCallback(
    async (textOverride?: string) => {
      const q = (textOverride ?? input).trim();
      if (!q || isStreaming || !enabled) return;
      if (!currentMarkdown.trim()) {
        toast.error('请先生成 Part A 后再改稿');
        return;
      }

      const userMsg: ChatMessage = { id: `u-${Date.now()}`, role: 'user', content: q };
      const assistantId = `a-${Date.now()}`;
      const assistantMsg: ChatMessage = {
        id: assistantId,
        role: 'assistant',
        content: '',
        streaming: true,
      };

      const history: ReviseHistoryItem[] = messages
        .filter((m) => !m.streaming && !m.errorMsg && m.content.trim())
        .map((m) => ({ role: m.role, content: m.content }));

      setMessages((prev) => [...prev, userMsg, assistantMsg]);
      setInput('');

      const ac = new AbortController();
      abortRef.current?.abort();
      abortRef.current = ac;

      const referenceEntryIds = referenceSelected
        .filter((s) => s.kind === 'entry' && !!s.entryId)
        .map((s) => s.entryId!);
      const referenceStoreIds = referenceSelected
        .filter((s) => s.kind === 'store')
        .map((s) => s.storeId);

      const body = {
        templateKey,
        currentMarkdown: docBaseRef.current,
        message: q,
        history,
        originalInput: originalInput.trim() || undefined,
        referenceEntryIds: referenceEntryIds.length > 0 ? referenceEntryIds : undefined,
        referenceStoreIds: referenceStoreIds.length > 0 ? referenceStoreIds : undefined,
        sessionId: sessionIdRef.current,
      };

      let streamed = '';
      let settled = false;
      onPreview('');

      const updateAssistant = (mut: (m: ChatMessage) => ChatMessage) => {
        setMessages((arr) => arr.map((m) => (m.id === assistantId ? mut(m) : m)));
      };

      const { errorMessage } = await connectSse({
        url: CCAS_PRD_REVISE_STREAM_URL,
        method: 'POST',
        body,
        signal: ac.signal,
        onEvent: (evt) => {
          if (ac.signal.aborted || settled) return;
          const data = evt.data ? safeJson(evt.data) : null;
          if (!data) return;
          switch (evt.event) {
            case 'model':
              updateAssistant((m) => ({
                ...m,
                model: {
                  name: typeof data.model === 'string' ? data.model : undefined,
                  platform: typeof data.platform === 'string' ? data.platform : undefined,
                },
              }));
              break;
            case 'typing':
              if (typeof data.text === 'string') {
                streamed += data.text;
                onPreview(streamed);
              }
              break;
            case 'done': {
              settled = true;
              const chars = streamed.trim() ? streamed.length : 0;
              const summary =
                chars > 0
                  ? `已按你的要求更新文档（共 ${chars.toLocaleString()} 字）。可在上方预览核对，不满意可继续追问。`
                  : '改稿完成，但未收到正文，请重试或缩短指令。';
              updateAssistant((m) => ({ ...m, streaming: false, content: summary }));
              if (chars > 0) {
                docBaseRef.current = streamed;
                onDocumentChange(streamed);
              }
              break;
            }
            case 'error':
              settled = true;
              updateAssistant((m) => ({
                ...m,
                streaming: false,
                errorMsg: typeof data.message === 'string' ? data.message : '改稿失败',
                content: typeof data.message === 'string' ? data.message : '改稿失败',
              }));
              break;
            default:
              break;
          }
        },
      });

      if (!settled && !ac.signal.aborted) {
        updateAssistant((m) => ({
          ...m,
          streaming: false,
          errorMsg: m.errorMsg || errorMessage || '连接失败',
          content: m.content || errorMessage || '连接失败',
        }));
      }
    },
    [
      input,
      isStreaming,
      enabled,
      currentMarkdown,
      messages,
      templateKey,
      originalInput,
      referenceSelected,
      onDocumentChange,
      onPreview,
    ]
  );

  if (!enabled) return null;

  return (
    <section className="shrink-0 rounded-lg bg-amber-500/5 flex flex-col min-h-0 max-h-[42vh]">
      <div className="shrink-0 px-3 py-2 border-b border-amber-400/15 flex items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-xs font-medium text-[color:var(--accent-fg-amber)]">改稿助手</h3>
          <p className="text-xs text-token-muted truncate">
            可以继续修改上方文档
          </p>
        </div>
        <Button
          variant="ghost"
          onClick={startNewSession}
          disabled={isStreaming}
          className="!h-7 !px-2 !text-xs shrink-0"
          title="清空改稿对话记录（不撤销文档内容）"
        >
          <MessageSquarePlus className="w-3 h-3 mr-1" />
          新对话
        </Button>
      </div>

      {messages.length > 0 && (
        <div
          ref={scrollRef}
          className="flex-1 min-h-0 overflow-y-auto px-3 py-2 space-y-2"
          style={{ overscrollBehavior: 'contain', maxHeight: '160px' }}
        >
          {messages.map((m) => (
            <div
              key={m.id}
              className={`text-sm leading-relaxed ${
                m.role === 'user' ? 'text-token-primary' : 'text-token-secondary'
              }`}
            >
              <span className="text-token-muted mr-1.5">{m.role === 'user' ? '你' : '助手'}</span>
              {m.streaming ? (
                <span className="inline-flex items-center gap-1 text-[color:var(--accent-fg-amber)]">
                  <Loader2 className="w-3 h-3 animate-spin" />
                  正在改稿，请看上方案件实时更新…
                </span>
              ) : m.errorMsg ? (
                <span className="text-[color:var(--accent-fg-danger)] inline-flex items-center gap-1">
                  <AlertCircle className="w-3 h-3" />
                  {m.content}
                </span>
              ) : (
                <span className="whitespace-pre-wrap">{m.content}</span>
              )}
              {m.model?.name && !m.streaming && (
                <div className="mt-0.5 text-xs font-mono text-token-muted">
                  {m.model.name}
                  {m.model.platform ? ` · ${m.model.platform}` : ''}
                </div>
              )}
            </div>
          ))}
        </div>
      )}

      {messages.length === 0 && (
        <div className="px-3 py-2 flex flex-wrap gap-1.5">
          {EXAMPLE_PROMPTS.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => void send(p)}
              disabled={isStreaming}
              className="text-xs px-2 py-1 rounded-md border border-token-subtle bg-token-nested text-token-secondary hover-bg-soft hover:text-token-secondary transition text-left"
            >
              {p}
            </button>
          ))}
        </div>
      )}

      <div className="shrink-0 px-3 py-2 border-t border-amber-400/10 flex gap-2 items-end">
        <AiComposer value={input} onChange={setInput} placeholder="希望怎么改？"
          onSubmit={() => void send()} disabled={!input.trim()} busy={isStreaming} onStop={abort} stopLabel="停止改稿" />
      </div>
    </section>
  );
}

function safeJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function mergeCcasPrdParts(partA: string, partB: string): string {
  const a = partA.trim();
  const b = partB.trim();
  if (!a) return b;
  if (!b) return a;
  return `${a}\n\n---\n\n${b}`;
}

export function splitCcasPrdMerged(
  merged: string,
  hadPartB: boolean
): { partA: string; partB: string } {
  const text = merged.trim();
  if (!hadPartB) return { partA: text, partB: '' };
  const sep = '\n\n---\n\n';
  const idx = text.indexOf(sep);
  if (idx === -1) return { partA: text, partB: '' };
  return {
    partA: text.slice(0, idx).trim(),
    partB: text.slice(idx + sep.length).trim(),
  };
}
