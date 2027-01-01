/**
 * 通用对话智能体 —— 打开就能聊的多轮对话入口。
 *
 * 这个页面只做三件事：显示会话与消息、把输入发出去、订阅事件流把增量画出来。
 * 对话循环在 agent 运行时的官方 SDK 里，前后端都没有循环代码
 * （见 doc/design.platform.chat-agent.md「写与不写的分界线」）。
 *
 * 断线恢复：事件流按 afterSeq 续订。刷新页面、切走再回来、换设备登录，
 * 都从上次收到的序号接着补，内容不丢。
 */
import { useAuthStore } from '@/stores/authStore';
import { hasEffectivePermission } from '@/lib/permissionAccess';
import { CapabilityRows, useCapabilityChat } from '@/pages/ai-toolbox/components/CapabilityConversation';
import { AiPending } from '@/components/streaming/AiPending';
import { AiAnswer } from '@/components/streaming/AiAnswer';
import { useFollowAnswer } from '@/components/streaming/useFollowAnswer';
import { AiComposer } from '@/components/design/AiComposer';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { SidebarResizeHandle } from '@/components/ui/SidebarResizeHandle';
import { useHistorySidebar } from '@/components/context-ask/ReaderSidebar';
import {
  MessageSquare, Plus, Trash2, Pencil, Check, X, History,
  AlertTriangle, RotateCcw, Sparkles, Wrench, ExternalLink,
} from 'lucide-react';
import {
  listChatSessions, createChatSession, renameChatSession, deleteChatSession,
  listChatMessages, sendChatMessage, stopChatTurn, streamChatEvents,
  type ChatSession, type ChatMessage, type ChatToolCard,
} from '@/services/real/chatAgentService';
import './chat.css';

/** 空会话给三条起手式，免得用户对着空白输入框发呆。 */
const STARTERS = [
  '帮我画一张发布日海报，横版，暖色调',
  '把刚才这段结论记进知识库',
  '我之前存过的配色方案是什么来着',
];

export function ChatPage() {
  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loading, setLoading] = useState(true);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [sending, setSending] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  /** 当前会话是否有轮次在跑。决定输入框禁用与等待动画。 */
  const [running, setRunning] = useState(false);
  const [turn, setTurn] = useState('');
  const [stopping, setStopping] = useState('');
  const [interrupted, setInterrupted] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const sidebar = useHistorySidebar();
  const [unavailable, setUnavailable] = useState('');
  const [checking, setChecking] = useState(false);
  const [usingText, setUsingText] = useState(false);
  const canUseText = useAuthStore(s => hasEffectivePermission(s.permissions, 'ai-toolbox.use', s.isRoot));
  // 只有用户主动切换，才用百宝箱的文本生成。保留输入框，历史、权限和请求互相独立。
  const text = useCapabilityChat('text-gen');
  const temporary = usingText && canUseText;
  const textStream = useRef<HTMLDivElement>(null);
  useFollowAnswer(textStream, text.exchanges.length);

  /** 本轮的工具卡。按 toolUseId 收敛，开始时进来，结束时更新为产物或失败。 */
  const [toolCards, setToolCards] = useState<ChatToolCard[]>([]);

  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  useFollowAnswer(streamRef, activeId + '/' + (messages.at(-1)?.id ?? ''));
  const activeIdRef = useRef<string | null>(null);
  // 发送新轮后，先前启动的历史快照不再拥有消息、运行态或订阅游标。
  const historyVersionRef = useRef(0);
  /**
   * 刚由「发送」这一步新建出来的会话 id。切会话的副作用会清空消息再从服务端重拉，
   * 而这一步紧接着就要画上乐观气泡——不打这个标记的话，用户自己那句话会被副作用
   * 当场抹掉（新会话服务端还没有任何消息可拉回来），直到刷新才重新出现。
   */
  const freshSessionRef = useRef<string | null>(null);

  activeIdRef.current = activeId;

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeId) ?? null,
    [sessions, activeId],
  );

  // ── 会话列表 ────────────────────────────────────────────
  const loadSessions = useCallback(async (selectFirst: boolean) => {
    const res = await listChatSessions().catch(() => null);
    if (!res?.success) {
      setNotice(res?.error?.message ?? '会话列表加载失败');
      setLoading(false);
      return;
    }
    const items = res.data?.items ?? [];
    const status = res.data.runtime;
    setUnavailable(status?.available === false ? status.reason || '通用对话暂时不可用' : '');
    setSessions(items);
    if (selectFirst && items.length > 0 && !activeIdRef.current) setActiveId(items[0].id);
    setLoading(false);
  }, []);

  useEffect(() => {
    const invalidateHistory = () => { historyVersionRef.current++; };
    void loadSessions(true);
    return () => {
      abortRef.current?.abort();
      invalidateHistory();
    };
  }, [loadSessions]);

  // ── 切换会话：拉历史 + 接事件流 ──────────────────────────
  useEffect(() => {
    // 新建即发送的这一次由 handleSend 自己接管（乐观气泡 + 起订序号 + 开流），
    // 这里不要插手，否则等于把用户刚说的那句话擦掉。
    if (activeId && freshSessionRef.current === activeId) {
      freshSessionRef.current = null;
      setHistoryLoading(false);
      return;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    setMessages([]);
    setToolCards([]);
    setRunning(false);
    setSending(false);
    setTurn('');
    setStopping('');
    setNotice(null);
    setInterrupted(false);
    seqRef.current = 0;
    setHistoryLoading(!!activeId);
    if (!activeId) return;

    let cancelled = false;
    const historyVersion = ++historyVersionRef.current;

    void (async () => {
      const res = await listChatMessages(activeId).catch(() => null);
      if (cancelled || activeIdRef.current !== activeId || historyVersionRef.current !== historyVersion) return;
      setHistoryLoading(false);
      if (!res?.success) {
        setNotice(res?.error?.message ?? '消息加载失败');
        return;
      }
      setMessages(res.data?.items ?? []);
      const session = sessions.find((s) => s.id === activeId);
      const pending = res.data?.items.at(-1);
      const isRunning = pending?.role === 'assistant' ? pending.status === 'running' : !!session?.running;
      setTurn(isRunning ? pending?.turnId ?? '' : '');
      setRunning(isRunning);
      // 历史正文已经由消息接口给全了，事件流只需要补「还没落进消息里的增量」。
      // 在跑：从本轮起始序号起订，正好补齐这一轮（不漏长回答的前半段，
      // 也不会把上一轮的增量灌进来）。空闲：从当前水位起订，立刻收到 idle 收流。
      seqRef.current = isRunning
        ? (session?.runningTurnStartSeq ?? session?.eventSeq ?? 0)
        : (session?.eventSeq ?? 0);
      openStream(activeId);
    })();

    return () => { cancelled = true; abortRef.current?.abort(); };
    // sessions 变化不该重连流，只有会话切换才重连
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeId]);

  // ── 事件流 ──────────────────────────────────────────────
  const openStream = useCallback((sessionId: string) => {
    abortRef.current?.abort();
    const ctrl = new AbortController();
    abortRef.current = ctrl;
    setInterrupted(false);
    const finish = () => {
      setRunning(false);
      setTurn('');
      setStopping('');
      setToolCards(cards => cards.filter(c => c.status !== 'running'));
      setSessions(items => items.map(item => item.id === sessionId && item.running
        ? { ...item, running: false, runningTurnStartSeq: null } : item));
    };

    void streamChatEvents(sessionId, seqRef.current, (evt) => {
      if (ctrl.signal.aborted || activeIdRef.current !== sessionId) return;
      if (evt.seq > seqRef.current) seqRef.current = evt.seq;

      switch (evt.type) {
        case 'turn_started': {
          setRunning(true);
          const started = String(evt.payload.turnId ?? '');
          setTurn(started);
          setStopping(current => current === started ? current : '');
          setToolCards([]);
          break;
        }
        case 'tool_started': {
          const card: ChatToolCard = {
            toolUseId: String(evt.payload.toolUseId ?? `t${evt.seq}`),
            tool: String(evt.payload.tool ?? ''),
            label: String(evt.payload.label ?? '工具'),
            steps: Array.isArray(evt.payload.steps) ? (evt.payload.steps as string[]) : ['执行'],
            status: 'running',
          };
          setToolCards((prev) => (prev.some((c) => c.toolUseId === card.toolUseId) ? prev : [...prev, card]));
          break;
        }
        case 'tool_finished': {
          const id = String(evt.payload.toolUseId ?? '');
          const ok = evt.payload.ok !== false;
          setToolCards((prev) => prev.map((c) => (c.toolUseId !== id ? c : {
            ...c,
            status: ok ? 'done' : 'failed',
            message: (evt.payload.message as string) ?? null,
            imageUrl: (evt.payload.imageUrl as string) ?? null,
            entryId: (evt.payload.entryId as string) ?? null,
            storeName: (evt.payload.storeName as string) ?? null,
            title: (evt.payload.title as string) ?? null,
            openPath: (evt.payload.openPath as string) ?? null,
          })));
          break;
        }
        case 'text_delta': {
          const text = String(evt.payload.text ?? '');
          if (!text) break;
          setMessages((prev) => appendDelta(prev, text));
          break;
        }
        case 'done': {
          const text = String(evt.payload.text ?? '');
          setMessages((prev) => finishAssistant(prev, text, evt.payload.stopped === true));
          finish();
          break;
        }
        case 'error': {
          if (evt.payload.code === 'stream_failed') {
            setInterrupted(true);
            break;
          }
          const message = String(evt.payload.message ?? '这一轮失败了，可以重新发一次。');
          setMessages((prev) => failAssistant(prev, message));
          finish();
          break;
        }
        case 'idle': {
          finish();
          break;
        }
        default:
          break;
      }
    }, ctrl.signal).catch(() => {
      if (!ctrl.signal.aborted && activeIdRef.current === sessionId) setInterrupted(true);
    });
  }, []);

  // 接受停止请求不等于回答已停止。终态从服务端事件回放，与刷新后的历史一致。
  const handleStop = async () => {
    if (!activeId || !turn || stopping === turn) return;
    const ctrl = abortRef.current;
    setStopping(turn);
    const res = await stopChatTurn(activeId, turn).catch(() => null);
    if (ctrl?.signal.aborted || activeIdRef.current !== activeId) return;
    if (!res?.success || !res.data?.accepted) {
      setStopping(current => current === turn ? '' : current);
      setNotice(res?.error?.message ?? '尚未确认停止，请查看回答状态。');
    } else if (interrupted) openStream(activeId);
  };

  // ── 动作 ────────────────────────────────────────────────
  const handleCreate = useCallback(async () => {
    const res = await createChatSession();
    if (!res.success || !res.data?.item) {
      setNotice(res.error?.message ?? '新建会话失败');
      return;
    }
    const item = res.data.item;
    setSessions((prev) => [item, ...prev]);
    setActiveId(item.id);
    setShowHistory(false);
  }, []);

  const handleSend = useCallback(async () => {
    const content = input.trim();
    if (!content || unavailable || loading || sending || running || historyLoading) return;

    // 不能让这次提交之前的 GET 在接单后擦掉乐观消息，或重开旧游标中断本轮流。
    const version = ++historyVersionRef.current;
    setSending(true);
    setNotice(null);
    let sessionId = activeId;
    if (!sessionId) {
      const created = await createChatSession().catch(() => null);
      if (version !== historyVersionRef.current || activeIdRef.current !== activeId) return;
      if (!created?.success || !created.data?.item) {
        setSending(false);
        setNotice(created?.error?.message ?? '新建会话失败');
        return;
      }
      sessionId = created.data.item.id;
      setSessions((prev) => [created.data!.item, ...prev]);
      // 先打标记再切 activeId，副作用跑到时才认得出「这一次不用重拉」。
      freshSessionRef.current = sessionId;
      activeIdRef.current = sessionId;
      setActiveId(sessionId);
      // 切会话的副作用被跳过了，属于它的现场重置在这里补上。
      abortRef.current?.abort();
      abortRef.current = null;
      setMessages([]);
      seqRef.current = 0;
    }

    setInput('');
    // 先把这两条画上去，用户立刻看到反馈；服务端事件到了再覆盖助手那条。
    const now = new Date().toISOString();
    setMessages((prev) => [
      ...prev,
      makeLocal('user', content, now),
      makeLocal('assistant', '', now),
    ]);
    setRunning(true);
    setTurn('');
    setStopping('');
    setInterrupted(false);
    abortRef.current?.abort();
    setToolCards([]);

    const res = await sendChatMessage(sessionId, content).catch(() => null);
    if (version !== historyVersionRef.current || activeIdRef.current !== sessionId) return;
    setSending(false);
    if (!res?.success) {
      setInput(input);
      if (res?.error?.code === 'CHAT_RUNTIME_UNAVAILABLE') {
        // 服务端没有接单，移除本次临时气泡。保留之前的会话与用户原稿。
        setMessages(messages);
        setUnavailable(res.error.message || '通用对话暂时不可用');
      } else {
        setMessages((prev) => failAssistant(prev, res?.error?.message ?? '发送失败'));
      }
      setRunning(false);
      return;
    }

    // 空闲时服务端会推 idle 并收流，所以此刻没有任何流在听。
    // 必须用本轮的起始序号重新起订，否则增量到不了页面（只有刷新才看得见）。
    setTurn(res.data?.turnId ?? '');
    seqRef.current = res.data?.seq ?? seqRef.current;
    openStream(sessionId);

    // 会话标题可能被首条消息改写，顺手刷新一下列表
    void loadSessions(false);
  }, [input, messages, loading, unavailable, sending, running, historyLoading, activeId, loadSessions, openStream]);

  const handleDelete = useCallback(async (id: string) => {
    const res = await deleteChatSession(id);
    if (!res.success) {
      setNotice(res.error?.message ?? '删除失败');
      return;
    }
    setSessions((prev) => prev.filter((s) => s.id !== id));
    if (activeIdRef.current === id) setActiveId(null);
  }, []);

  const commitRename = useCallback(async (id: string) => {
    const title = renameDraft.trim();
    setRenamingId(null);
    if (!title) return;
    const res = await renameChatSession(id, title);
    if (!res.success) {
      setNotice(res.error?.message ?? '改名失败');
      return;
    }
    setSessions((prev) => prev.map((s) => (s.id === id ? { ...s, title } : s)));
  }, [renameDraft]);

  const selectHistory = (sessionId: string) => {
    setUsingText(false);
    setActiveId(sessionId);
    setShowHistory(false);
  };
  const recheck = async () => {
    setChecking(true);
    setNotice(null);
    try { await loadSessions(false); } finally { setChecking(false); }
  };

  // ── 渲染 ────────────────────────────────────────────────
  return (
    <div className="chat-page" data-history={showHistory || undefined}
      style={{ '--chat-history-width': sidebar.width + 'px' } as React.CSSProperties}
      onKeyDown={event => { if (event.key === 'Escape') setShowHistory(false); }}>
      <aside className="chat-sidebar" aria-label="对话历史">
        <SidebarResizeHandle {...sidebar} side="left" label="调整对话历史宽度" className="reader-resize-handle" />
        <button type="button" className="chat-history-action" onClick={() => setShowHistory(false)} aria-label="返回对话"><X size={18} /></button>
        {unavailable || temporary ? <span className="chat-hint">对话历史</span> :
          <button type="button" className="chat-new mobile-touch" disabled={loading} onClick={() => void handleCreate()}>
            <Plus size={14} /> 新建会话
          </button>}

        <div className="chat-session-list">
          {loading && <div className="chat-hint">正在加载会话…</div>}
          {!loading && sessions.length === 0 && (
            <div className="chat-hint">{unavailable ? '暂无历史会话' : '发送第一条消息后，会话会保存在这里。'}</div>
          )}
          {sessions.map((s) => (
            <div
              key={s.id}
              className={`chat-session${!temporary && s.id === activeId ? ' is-active' : ''}`}
              onClick={() => { selectHistory(s.id); }}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => { if (e.target === e.currentTarget && e.key === 'Enter') { selectHistory(s.id); } }}
            >
              {renamingId === s.id ? (
                <div className="chat-session-rename" onClick={(e) => e.stopPropagation()}>
                  <input
                    value={renameDraft}
                    autoFocus
                    onChange={(e) => setRenameDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void commitRename(s.id);
                      if (e.key === 'Escape') setRenamingId(null);
                    }}
                  />
                  <button type="button" aria-label="确定" onClick={() => void commitRename(s.id)}>
                    <Check size={13} />
                  </button>
                  <button type="button" aria-label="取消" onClick={() => setRenamingId(null)}>
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <>
                  <div className="chat-session-main">
                    <b>{s.title}</b>
                    <span>{formatTime(s.updatedAt)}{s.running ? ' · 进行中' : ''}</span>
                  </div>
                  <div className="chat-session-ops" onClick={(e) => e.stopPropagation()}>
                    <button
                      type="button"
                      aria-label="改名"
                      onClick={() => { setRenamingId(s.id); setRenameDraft(s.title); }}
                    >
                      <Pencil size={13} />
                    </button>
                    <button type="button" aria-label="删除" onClick={() => void handleDelete(s.id)}>
                      <Trash2 size={13} />
                    </button>
                  </div>
                </>
              )}
            </div>
          ))}
        </div>
      </aside>

      <section className="chat-main">
        <header className="chat-head">
          <button type="button" className="chat-history-action" onClick={() => setShowHistory(true)} aria-label="对话历史">
            <History size={19} />
          </button>
          <MessageSquare size={16} />
          <span className="chat-title">{temporary ? '临时文本对话' : activeSession?.title ?? '通用对话'}</span>
          {temporary ? <>
            {text.model && <span className="chat-model">{text.model}</span>}
            <button type="button" className="chat-mode" onClick={() => setUsingText(false)}>返回历史</button>
          </> : !unavailable && <span className="chat-model">模型：{activeSession?.effectiveModel ?? '跟随平台默认'}</span>}
        </header>

        {temporary ? <>
          <div className="chat-stream" ref={textStream}>
            {text.exchanges.length === 0 ? <div className="chat-empty">
              <b>在这里继续提问</b>
              <p>使用百宝箱的文本生成。只发送你接下来输入的内容，不读取历史会话或调用工具。</p>
            </div> : <div className="ai-conversation-width space-y-4">
              <CapabilityRows exchanges={text.exchanges} />
            </div>}
          </div>
          <footer className="chat-composer ai-conversation-width">
            <div className="chat-hint">仅在本页保留，刷新或离开后清空</div>
            <AiComposer value={input} onChange={setInput}
              placeholder={text.exchanges.length ? '继续追问' : '想聊什么？'}
              onSubmit={() => void text.send(input, () => setInput(''))}
              busy={text.busy} onStop={text.stopAnswer} stopLabel="停止接收"
              disabled={!input.trim()} blocked={!!text.preparing} />
          </footer>
        </> : <>
          {notice && (
            <div className="chat-notice">
              <AlertTriangle size={14} />
              <span>{notice}</span>
              <button type="button" onClick={() => setNotice(null)} aria-label="关闭"><X size={13} /></button>
            </div>
          )}

          {interrupted && <div className="chat-notice" role="alert">
            回答连接中断
            <button type="button" onClick={() => activeId && openStream(activeId)}>继续接收</button>
          </div>}
          <div className="chat-stream" ref={streamRef}>
            {messages.length === 0 && !running && !historyLoading && !loading && (unavailable ?
              <div className="chat-empty">
                <b>已有会话仍可查看</b>
                <p>{canUseText ? '切换到临时文本对话可保留输入框里的草稿。' : unavailable}</p>
              </div> :
              <div className="chat-empty">
                <Sparkles size={22} />
                <b>在。想聊什么直接说。</b>
                <p>能多轮对话、在对话里出图、把结论存进知识库、也能翻你存过的东西。说到一半刷新页面不会丢。目前还不会上网、不会读你上传的文件。</p>
                <div className="chat-starters">
                  {STARTERS.map((s) => (
                    <button key={s} type="button" onClick={() => setInput(s)}>{s}</button>
                  ))}
                </div>
              </div>
            )}

            {messages.map((m, i) => (
              <div key={m.id || `${m.role}-${i}`} className={`chat-msg is-${m.role}`}>
                <div className="chat-body">
                  {m.content && (m.role === 'user'
                    ? <div className="ai-question">{m.content}</div>
                    : <AiAnswer text={m.content} streaming={m.status === 'running'} breaks={false} />)}
                  {m.status === 'stopped' && <span className="chat-hint">已停止回答</span>}
                  {m.status === 'failed' && (
                    <div className="chat-bubble is-failed">
                      <div className="chat-fail-head"><AlertTriangle size={14} /> 这一轮没成功</div>
                      <p>{m.error ?? '未知原因'}</p>
                      <button
                        type="button"
                        className="chat-retry"
                        onClick={() => setInput(previousUserContent(messages, i))}
                      >
                        <RotateCcw size={12} /> 把上一句填回输入框
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ))}

            {toolCards.length > 0 && (
              <div className="chat-msg is-assistant">
                <div className="chat-avatar">AI</div>
                <div className="chat-body">
                  {toolCards.map((c) => (
                    <div key={c.toolUseId} className={`chat-tool is-${c.status}`}>
                      <div className="chat-tool-head">
                        <Wrench size={13} />
                        <b>{c.label}</b>
                        <span className="chat-tool-state">
                          {c.status === 'running' ? '执行中' : c.status === 'done' ? '完成' : '失败'}
                        </span>
                      </div>
                      <div className="chat-tool-steps">
                        {c.steps.map((st, i) => (
                          <s key={st} className={c.status === 'running' ? (i === 0 ? 'on' : '') : 'ok'}>{st}</s>
                        ))}
                      </div>
                      {c.status === 'running' && <div className="chat-tool-bar"><i /></div>}
                      {c.status === 'done' && c.imageUrl && (
                        <img className="chat-tool-image" src={c.imageUrl} alt={c.title ?? '生成的图片'} />
                      )}
                      {c.status === 'done' && c.openPath && (
                        <div className="chat-tool-link">
                          <span>已写入{c.storeName ? ` ${c.storeName}` : ''}{c.title ? ` / ${c.title}` : ''}</span>
                          <a href={c.openPath} target="_blank" rel="noreferrer">
                            打开这篇 <ExternalLink size={11} />
                          </a>
                        </div>
                      )}
                      {c.status === 'done' && !c.imageUrl && !c.openPath && c.message && (
                        <div className="chat-tool-note">{c.message}</div>
                      )}
                      {c.status === 'failed' && (
                        <div className="chat-tool-note is-bad">{c.message ?? '这一步没成功'}</div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}

            {running && !interrupted && lastAssistantIsEmpty(messages) && toolCards.length === 0 && (
              <div className="ai-conversation-width"><AiPending /></div>
            )}
          </div>

          {historyLoading && (
            <div className="chat-notice" role="status">
              <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
              <span>正在加载历史消息，加载完成后可发送</span>
            </div>
          )}
          <footer className="chat-composer ai-conversation-width">
            {unavailable && !running && !sending && <div className="chat-unavailable" role="status">
              <span title={unavailable}>通用对话暂不可用</span>
              {canUseText && <button className="chat-mode" type="button" onClick={() => setUsingText(true)}>
                {text.exchanges.length ? '继续临时对话' : '用临时文本对话'}
              </button>}
              <button type="button" className="chat-recheck" aria-label="重新检查通用对话" title="重新检查通用对话"
                disabled={checking} onClick={() => void recheck()}><RotateCcw size={16} /></button>
            </div>}
            <AiComposer value={input} onChange={setInput} onSubmit={handleSend}
              placeholder={historyLoading ? '正在加载历史消息' : running ? '正在回答…' : unavailable ? (canUseText ? '可以先写下问题' : '当前仅可查看历史') : messages.length ? '继续追问' : '想聊什么？'}
              blocked={running || historyLoading || sending || (!!unavailable && !canUseText)}
              disabled={!input.trim() || !!unavailable || loading} title={unavailable || undefined}
              busy={running || sending} busyLabel="正在发送" stopPending={!!turn && stopping === turn}
              onStop={turn ? handleStop : undefined} />
          </footer>
        </>}
      </section>
    </div>
  );
}

// ── 纯函数：消息列表的局部更新 ─────────────────────────────

function makeLocal(role: 'user' | 'assistant', content: string, now: string): ChatMessage {
  return {
    id: `local-${role}-${now}-${Math.round(performance.now())}`,
    turnId: 'local',
    role,
    content,
    status: role === 'user' ? 'completed' : 'running',
    error: null,
    errorCode: null,
    inputTokens: null,
    outputTokens: null,
    createdAt: now,
    completedAt: null,
  };
}

/** 增量只往最后一条助手消息上追加；没有在跑的助手消息就补一条。 */
function appendDelta(prev: ChatMessage[], text: string): ChatMessage[] {
  const idx = lastAssistantIndex(prev);
  if (idx < 0 || prev[idx].status !== 'running') {
    return [...prev, { ...makeLocal('assistant', text, new Date().toISOString()) }];
  }
  const next = [...prev];
  next[idx] = { ...next[idx], content: next[idx].content + text };
  return next;
}

function finishAssistant(prev: ChatMessage[], text: string, stopped: boolean): ChatMessage[] {
  const idx = lastAssistantIndex(prev);
  if (idx < 0) return prev;
  const next = [...prev];
  next[idx] = {
    ...next[idx],
    // 服务端给了定稿就以定稿为准，避免增量丢包导致正文残缺
    content: text || next[idx].content,
    status: stopped ? 'stopped' : 'completed',
    completedAt: new Date().toISOString(),
  };
  return next;
}

function failAssistant(prev: ChatMessage[], message: string): ChatMessage[] {
  const idx = lastAssistantIndex(prev);
  if (idx < 0) return prev;
  const next = [...prev];
  next[idx] = { ...next[idx], status: 'failed', error: message };
  return next;
}

function lastAssistantIndex(list: ChatMessage[]): number {
  for (let i = list.length - 1; i >= 0; i--) if (list[i].role === 'assistant') return i;
  return -1;
}

function lastAssistantIsEmpty(list: ChatMessage[]): boolean {
  const idx = lastAssistantIndex(list);
  return idx < 0 || list[idx].content.length === 0;
}

function previousUserContent(list: ChatMessage[], fromIndex: number): string {
  for (let i = fromIndex; i >= 0; i--) if (list[i].role === 'user') return list[i].content;
  return '';
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diff = Date.now() - d.getTime();
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

export default ChatPage;
