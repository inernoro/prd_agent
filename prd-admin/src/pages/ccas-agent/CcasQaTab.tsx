import { useFollowAnswer } from '@/components/streaming/useFollowAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Globe, BookOpen, Sparkles, MessageSquarePlus,
  AlertCircle, Loader2, X, ChevronUp, ChevronDown,
} from 'lucide-react';
import { connectSse } from '@/lib/useSseStream';
import { CCAS_QA_STREAM_URL } from '@/services';
import type { CcasMeta, CcasQaReferencePayload } from '@/services';
import { Button } from '@/components/design/Button';
import { MarkdownContent } from '@/components/ui/MarkdownContent';
import { toast } from '@/lib/toast';
import { CcasKnowledgePickerDrawer, type SelectedEntrySnapshot } from './CcasKnowledgePickerDrawer';

interface Props {
  meta: CcasMeta;
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  /** 助手消息的引用快照（生成时 reference 事件返回的命中条目） */
  references?: CcasQaReferencePayload['items'];
  /** 助手消息所用模型（流式过程中由 model 事件填充） */
  model?: { name?: string; platform?: string };
  /** 助手消息生成时联网开关状态（用于显示标识） */
  webSearchOn?: boolean;
  /** 是否仍在流式中 */
  streaming?: boolean;
  /** 错误信息 */
  errorMsg?: string;
}

const EXAMPLE_PROMPTS = [
  { label: '什么是瓶箱垛关联模式？', q: '什么是瓶箱垛关联模式？请结合知识库中的实际案例说明。' },
  { label: '裹包机如何与赋码工位联动？', q: '裹包机如何与赋码工位联动？需要哪些通信接口？' },
  { label: '产线 NC 剔除如何配置？', q: '产线 NC 剔除如何配置？知识库里有没有标准操作步骤？' },
  { label: '工业相机选型注意事项', q: '工业相机用于产线赋码采集时，选型有哪些注意事项？' },
];

/**
 * CCAS 智能客服 Tab —— 基于知识库的严格 RAG 问答（DeepSeek 风格对话）
 *
 * 核心约束：
 *   - 默认严格 RAG：只能答知识库覆盖到的内容，否则明说"知识库中没有"
 *   - 联网开关：放宽到"知识库优先 + 模型公开知识补充"，UI 上明确标注
 *   - 引用脚注：助手回复下方显示本次回答用到的知识库条目（[N] 与系统提示对应）
 *   - 模型可见性：每条助手回复底下显示 "● 模型 · 平台"
 */
export function CcasQaTab({ meta: _meta }: Props) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [webSearch, setWebSearch] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [referenceSelected, setReferenceSelected] = useState<SelectedEntrySnapshot[]>([]);
  const [showRefList, setShowRefList] = useState(true);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const sessionIdRef = useRef<string>(`qa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);

  const isStreaming = useMemo(() => messages.some((m) => m.streaming), [messages]);

  useFollowAnswer(scrollRef, messages.length);
  useEffect(() => () => abortRef.current?.abort(), []);

  const startNewSession = useCallback(() => {
    abortRef.current?.abort();
    setMessages([]);
    setInput('');
    sessionIdRef.current = `qa-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }, []);

  const abort = useCallback(() => {
    abortRef.current?.abort();
    setMessages((arr) =>
      arr.map((m) => (m.streaming ? { ...m, streaming: false, content: m.content || '_（已中止）_' } : m))
    );
  }, []);

  const send = useCallback(async () => {
    const q = input.trim();
    if (!q || isStreaming) return;

    const userMsg: ChatMessage = {
      id: `u-${Date.now()}`,
      role: 'user',
      content: q,
    };
    const assistantId = `a-${Date.now()}`;
    const assistantMsg: ChatMessage = {
      id: assistantId,
      role: 'assistant',
      content: '',
      references: [],
      streaming: true,
      webSearchOn: webSearch,
    };

    // 将历史（含本轮用户输入）切片为后端 history 格式 —— 包含历史轮次但不含当前用户问题
    const history = messages
      .filter((m) => !m.streaming && !m.errorMsg && (m.content?.trim() || '').length > 0)
      .map<{ role: 'user' | 'assistant'; content: string }>((m) => ({ role: m.role, content: m.content }));

    setMessages([...messages, userMsg, assistantMsg]);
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
      message: q,
      history,
      referenceEntryIds: referenceEntryIds.length > 0 ? referenceEntryIds : undefined,
      referenceStoreIds: referenceStoreIds.length > 0 ? referenceStoreIds : undefined,
      webSearch,
      sessionId: sessionIdRef.current,
    };

    const updateAssistant = (mut: (m: ChatMessage) => ChatMessage) => {
      setMessages((arr) => arr.map((m) => (m.id === assistantId ? mut(m) : m)));
    };

    const { success, errorMessage } = await connectSse({
      url: CCAS_QA_STREAM_URL,
      method: 'POST',
      body,
      signal: ac.signal,
      onEvent: (evt) => {
        if (ac.signal.aborted) return;
        const data = evt.data ? safeJson(evt.data) : null;
        if (!data) return;
        switch (evt.event) {
          case 'phase':
            // phase 事件用于早期反馈，但不阻塞 UI；在助手气泡里显示一条短状态
            if (typeof data.message === 'string') {
              updateAssistant((m) => ({ ...m, content: m.content || '' }));
            }
            break;
          case 'model':
            updateAssistant((m) => ({
              ...m,
              model: {
                name: typeof data.model === 'string' ? data.model : undefined,
                platform: typeof data.platform === 'string' ? data.platform : undefined,
              },
            }));
            break;
          case 'reference': {
            const items = Array.isArray(data.items) ? (data.items as CcasQaReferencePayload['items']) : [];
            updateAssistant((m) => ({ ...m, references: items }));
            break;
          }
          case 'typing':
            if (typeof data.text === 'string') {
              updateAssistant((m) => ({ ...m, content: (m.content || '') + data.text }));
            }
            break;
          case 'done':
            updateAssistant((m) => ({ ...m, streaming: false }));
            break;
          case 'error':
            updateAssistant((m) => ({
              ...m,
              streaming: false,
              errorMsg: typeof data.message === 'string' ? data.message : '生成失败',
            }));
            break;
        }
      },
    });

    if (!success && !ac.signal.aborted) {
      updateAssistant((m) => ({
        ...m,
        streaming: false,
        errorMsg: m.errorMsg || errorMessage || '连接失败',
      }));
    }
  }, [input, isStreaming, messages, referenceSelected, webSearch]);

  const totalRefChars = referenceSelected.reduce((s, x) => s + x.approxChars, 0);

  const model = messages.at(-1)?.model;

  return (
    <div className="flex-1 min-h-0 min-w-0 flex flex-col">
      {/* 顶部状态栏 */}
      <div className="shrink-0 py-2 flex items-center gap-2 text-xs text-token-secondary">
        <Sparkles className="w-3.5 h-3.5 shrink-0" />
        <span className="truncate text-token-primary">{webSearch ? '知识库与模型知识' : '仅参考知识库'}</span>
        {model?.name && <span className="truncate" title={model.name}>{model.name}{model.platform && ` · ${model.platform}`}</span>}
        <div className="flex-1" />
        <Button
          variant="ghost"
          onClick={startNewSession}
          className="shrink-0 !h-8 !px-2 !text-xs"
          disabled={isStreaming}
        >
          <MessageSquarePlus className="w-3 h-3 mr-1" /> 新对话
        </Button>
      </div>

      {/* 已引用知识库条目折叠面板 */}
      {referenceSelected.length > 0 && (
        <div className="shrink-0 py-2 bg-amber-500/[0.04]">
          <button
            type="button"
            onClick={() => setShowRefList((v) => !v)}
            className="w-full flex items-center justify-between text-[11px] text-[color:var(--accent-fg-amber)]"
          >
            <span className="flex items-center gap-1.5">
              <BookOpen className="w-3.5 h-3.5" />
              已挂载 {referenceSelected.length} 个知识来源 · 约 {totalRefChars.toLocaleString()} 字符
            </span>
            {showRefList ? <ChevronUp className="w-3 h-3" /> : <ChevronDown className="w-3 h-3" />}
          </button>
          {showRefList && (
            <div className="mt-2 flex flex-col gap-1" style={{ maxHeight: 120, overflowY: 'auto', overscrollBehavior: 'contain' }}>
              {referenceSelected.map((s) => (
                <div
                  key={referenceKey(s)}
                  className="flex items-center gap-2 text-[11px] bg-amber-500/8 rounded px-2 py-1"
                >
                  <span className="text-[color:var(--accent-fg-amber)] flex-1 min-w-0 truncate">
                    <span className="opacity-60">{s.storeName}</span>
                    <span className="opacity-40 mx-1">/</span>
                    {s.kind === 'store' ? `整库：${s.title}` : s.title}
                  </span>
                  <span className="text-token-muted shrink-0">~{Math.round(s.approxChars / 1000)}k 字</span>
                  <button
                    type="button"
                    onClick={() => setReferenceSelected((arr) => arr.filter((x) => referenceKey(x) !== referenceKey(s)))}
                    className="text-token-muted hover-text-primary"
                    disabled={isStreaming}
                  >
                    <X className="w-3 h-3" />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 消息流 */}
      <div
        ref={scrollRef}
        className="flex-1 min-w-0 px-2 py-4 flex flex-col gap-5"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {messages.length === 0 ? (
          <Welcome
            onPick={(q) => setInput(q)}
            hasReference={referenceSelected.length > 0}
            onPickRef={() => setPickerOpen(true)}
          />
        ) : (
          messages.map((m) => <MessageBubble key={m.id} msg={m} />)
        )}
      </div>

      {/* Composer */}
      <div className="ai-conversation-width shrink-0 pt-3">
        <AiComposer value={input} onChange={setInput} placeholder={referenceSelected.length || webSearch ? '输入你的问题' : '选择知识库后提问'}
          onSubmit={() => void send()} disabled={!input.trim()} busy={isStreaming} onStop={abort}
          context={<div className="ai-composer-context">
            <button type="button" className="inline-flex items-center gap-1 min-h-8 px-1 hover:text-token-primary"
              onClick={() => setPickerOpen(true)} disabled={isStreaming}>
              <BookOpen size={15} /> {referenceSelected.length ? `已选 ${referenceSelected.length} 个来源` : '引用知识库'}
            </button>
            <button type="button" className="inline-flex items-center gap-1 min-h-8 px-1 hover:text-token-primary aria-pressed:text-token-primary"
              title="开启后可补充模型公开知识，不实时联网" aria-pressed={webSearch}
              onClick={() => setWebSearch((v) => !v)} disabled={isStreaming}>
              <Globe size={15} /> {webSearch ? '已允许补充' : '补充模型知识'}
            </button>
          </div>}
        />
      </div>
      <CcasKnowledgePickerDrawer
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        selectedSnapshot={referenceSelected}
        onConfirm={(arr) => {
          setReferenceSelected(arr);
          if (arr.length > 0 && referenceSelected.length === 0) {
            toast.success(`已挂载 ${arr.length} 个知识来源`);
          }
        }}
      />
    </div>
  );
}

// ──────────────────────────────────────────────
// 子组件
// ──────────────────────────────────────────────

function Welcome({
  onPick,
  hasReference,
  onPickRef,
}: {
  onPick: (q: string) => void;
  hasReference: boolean;
  onPickRef: () => void;
}) {
  return (
    <div className="flex-1 flex flex-col items-center justify-center text-center max-w-xl mx-auto px-4 py-8">
      <div className="w-12 h-12 rounded-full bg-amber-500/10 flex items-center justify-center mb-4">
        <Sparkles className="w-6 h-6 text-[color:var(--accent-fg-amber)]" />
      </div>
      <h2 className="text-lg font-semibold text-token-primary mb-1.5">CCAS 智能客服</h2>
      <p className="text-sm text-token-secondary mb-1">
        基于<span className="text-[color:var(--accent-fg-amber)]">米多内部知识库</span>回答问题。
      </p>
      <p className="text-[12px] text-token-muted mb-6 leading-relaxed">
        默认只回答知识库覆盖到的内容；若想让 AI 在知识库不足时补充模型公开知识，可开启「补充模型知识」。
      </p>

      {!hasReference && (
        <div className="mb-5 w-full rounded-lg bg-amber-500/8 px-4 py-3 text-[12px] text-[color:var(--accent-fg-amber)]">
          <div className="flex items-center gap-2 mb-1.5">
            <BookOpen className="w-3.5 h-3.5" />
            <span className="font-medium">先选择参考资料</span>
          </div>
          <p className="text-token-secondary">
            从已有资料中选择要参考的内容。
          </p>
          <Button onClick={onPickRef} variant="primary" className="!h-7 !px-3 !text-[11px] mt-2">
            <BookOpen className="w-3 h-3 mr-1" /> 引用知识库
          </Button>
        </div>
      )}

      <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2">
        {EXAMPLE_PROMPTS.map((p) => (
          <button
            key={p.label}
            type="button"
            onClick={() => onPick(p.q)}
            className="text-left rounded-xl bg-token-nested hover-bg-soft hover-border-token transition px-3 py-2.5"
          >
            <div className="text-[12px] text-token-primary">{p.label}</div>
            <div className="text-[10px] text-token-muted mt-0.5 truncate">{p.q}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function MessageBubble({ msg }: { msg: ChatMessage }) {
  const isUser = msg.role === 'user';
  return (
    <div className="ai-conversation-width">
      <div className={isUser ? 'ai-question' : 'min-w-0'}>
        {isUser ? (
          msg.content
        ) : (
          <>
            {msg.errorMsg ? (
              <div className="text-sm text-[color:var(--accent-fg-danger)] flex items-start gap-1.5">
                <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" /> <span>{msg.errorMsg}</span>
              </div>
            ) : msg.content ? (
              <MarkdownContent content={msg.content} streaming={!!msg.streaming} />
            ) : (
              <div className="text-sm text-token-muted inline-flex items-center gap-1.5">
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                正在思考…
              </div>
            )}

            {msg.streaming && msg.content && (
              <div className="mt-1 text-[10px] text-[color:var(--accent-fg-amber)] inline-flex items-center gap-1">
                <Loader2 className="w-2.5 h-2.5 animate-spin" />
                生成中…
              </div>
            )}

            {!msg.streaming && msg.references && msg.references.length > 0 && (
              <div className="mt-3 pt-2 border-t border-token-subtle">
                <div className="text-[10px] text-token-muted mb-1">引用脚注（与回答中 [N] 对应）</div>
                <ol className="text-[11px] text-token-secondary space-y-0.5 list-decimal list-inside">
                  {msg.references.map((r) => (
                    <li key={r.entryId}>
                      <span className="text-token-primary">{r.title}</span>
                      <span className="text-token-muted ml-1">~{Math.round(r.chars / 1000)}k 字</span>
                    </li>
                  ))}
                </ol>
              </div>
            )}

            {!msg.streaming && (msg.model?.name || msg.webSearchOn) && (
              <div className="mt-1.5 text-[10px] text-token-muted font-mono flex items-center gap-2">
                {msg.model?.name && (
                  <span>
                    ● {msg.model.name}
                    {msg.model.platform ? ` · ${msg.model.platform}` : ''}
                  </span>
                )}
                {msg.webSearchOn && <span className="text-[color:var(--accent-fg-success)]">· 已允许补充模型知识</span>}
              </div>
            )}
          </>
        )}
      </div>
    </div>
  );
}

function safeJson(s: string): Record<string, unknown> | null {
  try {
    return JSON.parse(s) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function referenceKey(ref: SelectedEntrySnapshot) {
  return ref.kind === 'store' ? `store:${ref.storeId}` : `entry:${ref.entryId ?? ref.storeId}`;
}
