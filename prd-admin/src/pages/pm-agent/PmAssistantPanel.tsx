/**
 * 项目管理智能体 — 首页「AI助手」面板（问答形式，首页主区常驻）。
 *
 * 以当前用户为中心、跨其全部相关项目（项目/目标/里程碑/任务/风险摘要）为上下文，SSE 流式问答；
 * 并支持通过对话创建项目/目标/里程碑/任务（后端 <<<ACTIONS>>> 动作协议，action 事件回执卡片可直达）。
 * 对话保存在 sessionStorage（用户级），切 tab / 刷新不丢，支持手动清除。
 * 结构参考 product-agent/ProductAssistantPanel（蓝色强调）。
 */
import { useEffect, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Sparkles, Trash2, ExternalLink, CircleAlert } from 'lucide-react';
import { useFollowAnswer } from '@/components/streaming/useFollowAnswer';
import { AssistantComposer, AiRow, UserRow } from '@/components/assistant/AssistantConversation';
import { useSseStream } from '@/lib/useSseStream';
import { useSpeechInput } from '@/lib/useSpeechInput';
import { useAuthStore } from '@/stores/authStore';
import { resolveAvatarUrl } from '@/lib/avatar';
import { toast } from '@/lib/toast';
import { api } from '@/services/api';
import type { AssistantAttachment } from '@/components/assistant/AssistantAttachments';

const PRESETS = ['我的任务概览', '哪个项目风险最高', '本周到期的里程碑和逾期任务'];

/** 后端 SSE action 事件载荷：助手替用户创建对象的执行结果 */
interface PmAssistantActionResult {
  kind: 'project' | 'goal' | 'milestone' | 'task' | string;
  ok: boolean;
  id?: string | null;
  projectId?: string | null;
  projectTitle?: string | null;
  title?: string;
  error?: string | null;
}

interface QA {
  q: string;
  a: string;
  actions?: PmAssistantActionResult[];
  /** 随该问题携带的附件名（仅展示用） */
  files?: string[];
}

export function PmAssistantPanel({ prefill }: { prefill?: { text: string; nonce: number } | null }) {
  const storageKey = 'pm-ai-assistant';
  const me = useAuthStore((s) => s.user);
  const myAvatar = resolveAvatarUrl({ username: me?.username, avatarFileName: me?.avatarFileName });

  const [history, setHistory] = useState<QA[]>(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      return raw ? (JSON.parse(raw) as QA[]) : [];
    } catch {
      return [];
    }
  });
  const [pendingQ, setPendingQ] = useState<string | null>(null);
  const [liveAnswer, setLiveAnswer] = useState('');
  const [liveActions, setLiveActions] = useState<PmAssistantActionResult[]>([]);
  const [uploading, setUploading] = useState(false);
  const [input, setInput] = useState('');
  // 附件作为上下文（md/pdf，先经后端提取为纯文本驻留前端，随提问回传）
  const [files, setFiles] = useState<AssistantAttachment[]>([]);
  const [pendingFiles, setPendingFiles] = useState<string[]>([]);
  const answerRef = useRef('');
  const actionsRef = useRef<PmAssistantActionResult[]>([]);
  const pendingRef = useRef<string | null>(null);
  const pendingFilesRef = useRef<string[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 便捷操作「创建目标/里程碑/任务」预填模板 → 填进输入框并聚焦，由用户补全后发送
  useEffect(() => {
    if (!prefill || !prefill.text) return;
    setInput(prefill.text);
    inputRef.current?.focus();
  }, [prefill]);

  // 对话持久化（sessionStorage：切走重回不丢，手动清除才没）
  useEffect(() => {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(history));
    } catch {
      /* ignore quota */
    }
  }, [history]);

  const finalize = (a: string) => {
    const q = pendingRef.current;
    const actions = actionsRef.current;
    const qFiles = pendingFilesRef.current;
    if (q != null) setHistory((h) => [...h, { q, a, ...(actions.length > 0 ? { actions } : {}), ...(qFiles.length > 0 ? { files: qFiles } : {}) }]);
    pendingRef.current = null;
    actionsRef.current = [];
    pendingFilesRef.current = [];
    setPendingQ(null);
    setPendingFiles([]);
    setLiveAnswer('');
    setLiveActions([]);
    answerRef.current = '';
  };

  const sse = useSseStream({
    url: api.pm.assistantAsk(),
    method: 'POST',
    onTyping: (t) => {
      answerRef.current += t;
      setLiveAnswer(answerRef.current);
    },
    onEvent: {
      // 助手创建对象的执行结果（项目/目标/里程碑/任务），流尾随 done 一起到达
      action: (d) => {
        actionsRef.current = [...actionsRef.current, d as PmAssistantActionResult];
        setLiveActions(actionsRef.current);
      },
    },
    onDone: () => finalize(answerRef.current || '暂未生成内容'),
    onError: (m) => finalize(`出错：${m}`),
  });

  // 语音输入（Web Speech API；不支持的浏览器自动隐藏麦克风按钮）
  const speechBaseRef = useRef('');
  const speech = useSpeechInput({
    onResult: (finalText, interim) => setInput(speechBaseRef.current + finalText + interim),
    onError: (msg) => toast.error('语音输入', msg),
  });
  const toggleVoice = () => {
    if (!speech.listening) speechBaseRef.current = input;
    speech.toggle();
  };

  const ask = (q: string) => {
    const text = q.trim();
    if (!text || uploading || sse.isStreaming) return;
    if (speech.listening) speech.cancel();
    speechBaseRef.current = '';
    answerRef.current = '';
    actionsRef.current = [];
    setLiveAnswer('');
    setLiveActions([]);
    pendingRef.current = text;
    setPendingQ(text);
    setInput('');
    // 附件随本次提问消费：回传已提取文本，发送后清空
    const fileNames = files.map((f) => f.name);
    pendingFilesRef.current = fileNames;
    setPendingFiles(fileNames);
    const attachments = files.map((f) => ({ name: f.name, text: f.text }));
    setFiles([]);
    void sse.start({ body: { question: text, ...(attachments.length > 0 ? { attachments } : {}) } });
  };

  const clearAll = () => {
    sse.reset();
    pendingRef.current = null;
    answerRef.current = '';
    actionsRef.current = [];
    pendingFilesRef.current = [];
    setPendingQ(null);
    setPendingFiles([]);
    setFiles([]);
    setLiveAnswer('');
    setLiveActions([]);
    setHistory([]);
    try {
      sessionStorage.removeItem(storageKey);
    } catch {
      /* ignore */
    }
  };

  useFollowAnswer(scrollRef, history.length + (pendingQ ? 1 : 0));

  const stopReceiving = () => {
    sse.reset();
    finalize([answerRef.current, '已停止接收，已提交的操作仍可能继续。'].filter(Boolean).join('\n\n'));
  };

  return (
    <div className="h-full min-h-0 flex flex-col">
      {/* 头部 */}
      <div className={`shrink-0 flex items-center gap-2 px-5 py-3.5 border-b border-token-subtle ${history.length ? '' : 'max-md:hidden'}`}>
        <Sparkles size={16} className="text-token-secondary" />
        <div className="flex flex-col min-w-0">
          <span className="text-sm font-semibold text-token-primary">AI助手</span>
          <span className="text-[11px] text-token-muted truncate">基于你全部相关项目的数据，跨项目问答与操作</span>
        </div>
        {history.length > 0 && (
          <button
            onClick={clearAll}
            className="ml-auto flex items-center gap-1 text-[11px] text-token-muted hover-text-primary px-1.5 py-1 rounded hover-bg-soft"
            title="清除全部对话"
          >
            <Trash2 size={13} /> 清除
          </button>
        )}
      </div>

      {/* 消息区 */}
      <div
        ref={scrollRef}
        className="flex-1 px-5 py-4 space-y-3"
        style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}
      >
        {history.length === 0 && !pendingQ && (
          <div className="min-h-full flex flex-col items-center justify-center gap-3 text-center md:px-6">
            <div className="w-12 h-12 rounded-2xl flex items-center justify-center bg-blue-500/10">
              <Sparkles size={22} className="text-token-secondary" />
            </div>
            <div className="text-sm text-token-secondary font-medium">问点什么吧</div>
            <div className="text-[12px] text-token-muted leading-relaxed max-w-md">
              我能基于你相关的全部项目（目标 / 里程碑 / 任务 / 风险）跨项目回答问题，也能直接替你创建。
              试试下方的快捷分析，或者对我说：「帮我创建一个项目：官网改版，目标是上线新官网」。
              也可以点左下角回形针上传 md / pdf 文档，让我基于文档内容分析或批量创建。
            </div>
          </div>
        )}
        {history.map((m, i) => (
          <div key={i} className="ai-conversation-width space-y-2.5">
            <UserRow text={m.q} avatar={myAvatar} files={m.files} />
            <AiRow text={m.a} />
            {m.actions && m.actions.length > 0 && <ActionResults items={m.actions} />}
          </div>
        ))}
        {pendingQ && (
          <div className="ai-conversation-width space-y-2.5">
            <UserRow text={pendingQ} avatar={myAvatar} files={pendingFiles} />
            <AiRow text={liveAnswer} streaming phase={sse.phaseMessage} />
            {liveActions.length > 0 && <ActionResults items={liveActions} />}
          </div>
        )}
      </div>

      {/* 快捷问题 */}
      <div className="ai-conversation-width shrink-0 px-3 md:px-5 pt-2 flex md:flex-wrap max-md:overflow-x-auto max-md:whitespace-nowrap gap-1.5">
        {PRESETS.map((p) => (
          <button
            key={p}
            disabled={sse.isStreaming || uploading}
            onClick={() => ask(p)}
            className="mobile-tap-compact max-md:shrink-0 max-md:text-[13px] text-[12px] px-2.5 py-1 rounded-full text-[color:var(--accent-fg-blue)] bg-blue-500/10 hover:bg-blue-500/20 disabled:opacity-40"
          >
            {p}
          </button>
        ))}
      </div>

      <div className="ai-conversation-width shrink-0 px-3 md:px-5 py-3">
        <AssistantComposer inputRef={inputRef} value={input} onChange={setInput} onSubmit={() => ask(input)}
          busy={sse.isStreaming} onStop={stopReceiving} files={files} setFiles={setFiles}
          uploading={uploading} onUploadChange={setUploading} speech={speech} onToggleVoice={toggleVoice}
          extractUrl={api.pm.assistantAttachments()} />
      </div>
    </div>
  );
}

const ACTION_KIND_META: Record<string, { label: string; color: string }> = {
  project: { label: '项目', color: '#3B82F6' },
  goal: { label: '目标', color: '#FBBF24' },
  milestone: { label: '里程碑', color: '#A78BFA' },
  task: { label: '任务', color: '#34D399' },
};

/** 助手创建对象的结果卡片：成功可点击直达对应项目页/任务页，失败显示原因。 */
function ActionResults({ items }: { items: PmAssistantActionResult[] }) {
  const navigate = useNavigate();
  const open = (r: PmAssistantActionResult) => {
    if (!r.ok || !r.projectId) return;
    if (r.kind === 'project') navigate(`/pm-agent/p/${r.projectId}`);
    else if (r.kind === 'task' && r.id) navigate(`/pm-agent/p/${r.projectId}/task/${r.id}`);
    else if (r.kind === 'goal') navigate(`/pm-agent/p/${r.projectId}?tab=goals`);
    else if (r.kind === 'milestone') navigate(`/pm-agent/p/${r.projectId}?tab=milestones`);
  };
  return (
    <div className="flex flex-col gap-1.5" style={{ marginLeft: 36 }}>
      {items.map((r, i) => {
        const meta = ACTION_KIND_META[r.kind] ?? { label: r.kind, color: '#94A3B8' };
        if (!r.ok) {
          return (
            <div key={i} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-red-500/10 text-[12px] text-[color:var(--accent-fg-danger)]">
              <CircleAlert size={14} className="shrink-0" />
              <span className="truncate">创建{meta.label}「{r.title}」失败：{r.error || '未知错误'}</span>
            </div>
          );
        }
        return (
          <button
            key={i}
            onClick={() => open(r)}
            className="group flex items-center gap-2 px-3 py-2 rounded-lg border border-token-subtle bg-token-nested hover-bg-soft text-left transition-colors"
          >
            <span className="text-[10px] px-1.5 py-0.5 rounded shrink-0" style={{ color: meta.color, background: `${meta.color}1a` }}>
              已创建{meta.label}
            </span>
            {r.projectTitle && r.kind !== 'project' && (
              <span className="text-[11px] text-token-muted shrink-0 truncate" style={{ maxWidth: 120 }}>{r.projectTitle}</span>
            )}
            <span className="text-[12px] text-token-primary truncate flex-1">{r.title}</span>
            <span className="flex items-center gap-1 text-[11px] text-token-muted opacity-0 group-hover:opacity-100 transition-opacity shrink-0">
              查看 <ExternalLink size={11} />
            </span>
          </button>
        );
      })}
    </div>
  );
}
