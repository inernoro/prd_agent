import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { listInfraConnections, type InfraConnectionPublicView as Connection } from '@/services/real/infraConnections';
import {
  approveInfraAgentTool, createInfraAgentSession, getInfraAgentRuntimeStatus, listInfraAgentEvents,
  listInfraAgentMessages, listInfraAgentRuntimeProfiles, listInfraAgentSessions, sendInfraAgentMessage,
  startInfraAgentSession, type InfraAgentEventView, type InfraAgentMessageView, type InfraAgentSessionView as Session,
} from '@/services/real/infraAgentSessions';
import { useAuthStore } from '@/stores/authStore';
import type { ApiResponse } from '@/types/api';
import { resolveSessionRuntimeState } from '../../cds-agent/cdsAgentReadiness';

type Message = { id: string; role: 'user' | 'assistant'; content: string };
type Approval = { approvalId: string; toolName: string; argsSummary: string; risk: string };
type State = {
  connections: Connection[]; connection?: Connection; sessionId?: string;
  messages: Message[]; approvals: Approval[]; approving: boolean;
  busy: boolean; loading: boolean; phase: string; error: string; model?: string; runtime?: string;
};
const empty: State = { connections: [], messages: [], approvals: [], approving: false, busy: false, loading: true, phase: '', error: '' };
const policy = 'code-writable-confirm';
const noPermission = '当前项目没有开发智能体的操作权限。请重新授权 CDS 连接或选择其他项目。';
const unavailable = '开发智能体暂不可用。请在 CDS 智能体中检查运行服务和模型配置，再刷新。';
const invalidSession = '无法核对原会话所属的账号和项目。请检查所选项目后刷新。';
const unknownResult = '暂时无法确认处理结果。请刷新查看会话，避免重复提交。';
const writable = (c: Connection) => c.scopes?.includes('shared-service:deploy') && c.scopes.includes('deployment:stream');
class Notice extends Error {}
function checked<T>(result: ApiResponse<T>): T {
  if (result.success) return result.data;
  switch (result.error?.code?.toLowerCase()) {
    case 'forbidden': case 'permission_denied': case 'token_unavailable': case 'connection_not_active':
    case 'connection_not_found': throw new Notice(noPermission);
    case 'runtime_unavailable': case 'runtime_profile_invalid': case 'runtime_profile_incompatible': throw new Notice(unavailable);
    case 'session_not_found': throw new Notice(invalidSession);
    case 'unauthorized': throw new Notice('登录已失效，请重新登录后打开这个方向。');
    case 'session_still_running': case 'message_dispatch_pending': case 'session_creation_pending':
      throw new Notice('上一项操作仍在处理。请刷新查看进度，无需重复发送。');
    default: throw new Notice(unknownResult);
  }
}

// 只记项目和会话编号。离开本方向时丢弃正文与工具参数，重进后以 MAP 返回为准。
function readId(key: string) { try { return localStorage.getItem(key); } catch { return null; } }
function saveId(key: string, id: string) { try { localStorage.setItem(key, id); } catch { /* 禁用存储时保留当前页会话 */ } }
const inFlight = new Map<string, Promise<boolean>>();

/** 只从当前轮事件补齐暂未落库的助手消息。原始 HTML 留给展示层隔离，工具输出不进入正文。 */
function conversation(session: Session, items: InfraAgentMessageView[], events: InfraAgentEventView[], from: number) {
  const messages: Message[] = [];
  // done 可能先于 assistant 消息到达。按发言时间归到对应轮次，落库后由服务端正文替换。
  const replies = events.filter(e => e.type === 'done');
  let last: InfraAgentMessageView | undefined;
  for (const item of items) {
    if (item.sessionId !== session.id || (item.role !== 'assistant' && item.role !== 'user')) continue;
    if (last?.role === 'user' && last.status !== 'failed' && item.role === 'user') {
      const start = Date.parse(last.createdAt), end = Date.parse(item.createdAt);
      const reply = replies.find(e => Date.parse(e.createdAt) >= start && Date.parse(e.createdAt) < end);
      if (reply) {
        try {
          const content: unknown = JSON.parse(reply.payloadJson)?.finalText;
          if (typeof content === 'string' && content) messages.push({ id: `reply-${last.id}`, role: 'assistant', content });
        } catch { /* 消息正文尚未到达，不能把诊断当回复。 */ }
      }
    }
    last = item;
    if (item.status !== 'failed') messages.push({ id: item.id, role: item.role, content: item.content });
  }
  const waiting = new Map<string, Approval>();
  let text = '', phase = '', done = false, failed = false;
  for (const event of events) {
    if (event.seq <= from || (last && Date.parse(event.createdAt) < Date.parse(last.createdAt))) continue;
    let data: Record<string, unknown>;
    try { data = JSON.parse(event.payloadJson); } catch { continue; }
    if (!data) continue;
    const str = (key: string) => typeof data[key] === 'string' ? data[key] : '';
    const approvalId = str('approvalId');
    if (event.type === 'thinking') phase = '正在分析任务';
    if (event.type === 'text_delta') { text += str('text'); phase = '正在回复'; }
    if (event.type === 'tool_call') {
      phase = '正在调用工具';
      if (approvalId && data.status === 'waiting') waiting.set(approvalId, {
        approvalId, toolName: str('toolName'), risk: str('risk'),
        argsSummary: str('argsSummary') || (data.input != null ? JSON.stringify(data.input) : str('content')),
      });
    }
    if (event.type === 'tool_result') { waiting.delete(approvalId); phase = '正在整理结果'; }
    if (event.type === 'done') { done = true; text = str('finalText') || text; waiting.clear(); }
    if (event.type === 'error' || (event.type === 'status' && ['failed', 'timed_out'].includes(str('status')))) { failed = true; waiting.clear(); }
  }
  const status = resolveSessionRuntimeState(session).effectiveStatus;
  failed ||= last?.status === 'failed' || status === 'timed_out' || status === 'failed';
  const approvals = failed || status === 'stopped' ? [] : [...waiting.values()];
  if (last?.role === 'user' && text && !failed) messages.push({ id: `reply-${last.id}`, role: 'assistant', content: text });
  const pending = (last?.role === 'user' && !(done && text)) || last?.status === 'streaming';
  const busy = !failed && status !== 'stopped' && (Boolean(approvals.length) || status === 'creating' || status === 'stopping' || pending);
  return {
    messages, approvals, busy,
    phase: approvals.length ? '等待你确认工具操作' : busy ? phase || '等待开发智能体回复' : '',
    error: failed ? '本轮未能正常完成，请核对会话记录和运行配置后再继续。' : '',
  };
}

/** 每个账号、涌现树和方向各自持有一个控制器。切换后迟到的请求不能继续发送或更新当前面板。 */
function controller(userId: string, scope: string) {
  const key = 'emergence.builder.' + JSON.stringify([userId, scope]);
  const listeners = new Set<() => void>();
  let state = empty, generation = 0, mounted = false, posting = false, blocked = '';
  let timer: ReturnType<typeof setTimeout> | undefined;
  let session: Session | undefined, profile: { id: string; model: string; runtime: string } | undefined;
  let events: InfraAgentEventView[] = [], from = 0, awaitUser: string | undefined;
  const decided = new Set<string>();
  let selected = readId(key) ?? '';
  const sessionKey = (c: Connection) => key + JSON.stringify([c.id, c.projectId]);
  const active = (turn: number) => mounted && turn === generation;
  const patch = (change: Partial<State>) => { state = { ...state, ...change }; listeners.forEach(fn => fn()); };
  const report = (error: unknown) => {
    blocked = error instanceof Notice ? error.message : unknownResult;
    if (blocked === invalidSession) patch({ sessionId: undefined, messages: [] });
    patch({ loading: false, busy: false, approving: false, phase: '', error: blocked, approvals: [] });
  };
  function verify(item: Session | undefined, c: Connection, id?: string) {
    if (!item?.id || (id && item.id !== id) || item.isArchived || item.userId !== userId
      || item.connectionId !== c.id || item.cdsProjectId !== c.projectId) throw new Notice(invalidSession);
    return item;
  }

  async function poll(turn: number) {
    const c = state.connection, id = session?.id;
    if (!active(turn) || !c || !id) return;
    try {
      const cursor = events.at(-1)?.seq ?? 0;
      const [sessions, messages, next] = await Promise.all([
        listInfraAgentSessions(100), listInfraAgentMessages(id, 200), listInfraAgentEvents(id, cursor, 200),
      ]);
      if (!active(turn)) return;
      session = verify(checked(sessions).items.find(s => s.id === id), c, id);
      const rows = checked(messages).items.filter(m => m.sessionId === id);
      const batch = checked(next).items.filter(e => e.sessionId === id && e.seq > cursor).sort((a, b) => a.seq - b.seq);
      for (const e of batch) if (e.seq > (events.at(-1)?.seq ?? 0)) events.push(e);
      const user = rows.filter(m => m.role === 'user').at(-1);
      if (user && user.id !== awaitUser) awaitUser = undefined;
      if (rows.length >= 200) throw new Notice('会话记录较长，请到 CDS 智能体核对最新进度。');
      const view = conversation(session, rows, events, from);
      if (view.approvals.length) {
        view.approvals = view.approvals.filter(a => !decided.has(a.approvalId));
        if (!view.approvals.length) view.phase = '正在同步工具结果';
      }
      const more = batch.length >= 200;
      if (session.manualTakeoverEnabled) blocked = '当前会话已由人工接管。请在 CDS 智能体恢复自动处理后刷新。';
      if (session.toolPolicy !== policy) blocked = '原会话未开启写入确认，请在 CDS 智能体核对项目权限。';
      if (blocked) { view.approvals = []; view.busy = false; }
      else if ((awaitUser !== undefined || more) && !view.error) { view.busy = true; view.phase = '正在同步会话'; view.approvals = []; }
      patch({ ...view, error: blocked || view.error, loading: false, approving: false,
        model: session.model || profile?.model, runtime: session.runtime || profile?.runtime });
      if (view.busy || more) timer = setTimeout(() => void poll(turn), more ? 0 : 1600);
    } catch (e) { if (active(turn)) report(e); }
  }

  async function load() {
    if (posting || !mounted) return;
    const turn = ++generation;
    clearTimeout(timer);
    blocked = '';
    patch({ loading: true, phase: '正在读取 CDS 项目', error: '', approvals: [] });
    if (!userId || !scope) return report(new Notice(!userId ? '请先登录 MAP。' : '请先选定一个涌现方向。'));
    try {
      const [links, profiles, runtime] = await Promise.all([
        listInfraConnections(), listInfraAgentRuntimeProfiles(), getInfraAgentRuntimeStatus(),
      ]);
      if (!active(turn)) return;
      const connections = checked(links).items.filter(c => c.partner === 'cds' && c.status === 'active' && c.projectId);
      const connection = selected ? connections.find(c => c.id === selected) : connections.find(writable) ?? connections[0];
      patch({ connections, connection });
      if (!connection) throw new Notice(connections.length ? '原项目连接已停用，请重新选择 CDS 项目。' : '没有可用的 CDS 项目。请先在设置中连接 CDS，再刷新。');
      selected = connection.id;
      saveId(key, selected);
      const diagnostics = runtime.success && runtime.data.diagnostics;
      const options = profiles.success ? profiles.data.items : [];
      const preferred = options.find(p => p.isDefault) ?? options[0] ?? (diagnostics ? diagnostics.defaultRuntimeProfile : undefined);
      profile = preferred ?? undefined;
      if (!writable(connection)) blocked = noPermission;
      else if (!diagnostics || !diagnostics.healthyCount || !preferred?.hasApiKey || !preferred.runtime
        || (diagnostics.defaultRuntimeProfile?.id === preferred.id && diagnostics.defaultRuntimeProfile.compatibleWithDesiredRuntimeAdapter === false)) blocked = unavailable;
      patch({ model: profile?.model, runtime: profile?.runtime });
      const binding = sessionKey(connection);
      await inFlight.get(binding);
      if (!active(turn)) return;
      const id = session?.id || readId(binding);
      if (!id) return patch({ loading: false, busy: false, error: blocked, phase: '' });
      const item = checked(await listInfraAgentSessions(100)).items.find(s => s.id === id);
      if (!active(turn)) return;
      session = verify(item, connection, id);
      patch({ sessionId: id, phase: '正在读取开发会话' });
      await poll(turn);
    } catch (e) { if (active(turn)) report(e); }
  }

  function submit(text: string, decision?: { id: string; value: 'allow' | 'deny' }): Promise<boolean> {
    const c = state.connection, p = profile;
    if (!mounted || blocked || !c || !p || posting || state.loading || inFlight.has(sessionKey(c))) return Promise.resolve(false);
    if (decision ? !['allow', 'deny'].includes(decision.value) || !state.approvals.some(a => a.approvalId === decision.id)
      : state.busy || !text.trim()) return Promise.resolve(false);
    const turn = ++generation, binding = sessionKey(c);
    clearTimeout(timer);
    posting = true;
    patch({ busy: true, approving: Boolean(decision), error: '', phase: decision ? '正在提交决定' : '正在准备开发会话' });
    const job = (async () => {
      try {
        if (decision) {
          if (!session) throw new Notice(invalidSession);
          const result = checked(await approveInfraAgentTool(session.id, decision.id, decision.value));
          if (!active(turn)) return false;
          session = verify(result.item, c, session.id);
          decided.add(decision.id);
          patch({ approvals: state.approvals.filter(a => a.approvalId !== decision.id) });
        } else {
          if (!session) {
            const result = checked(await createInfraAgentSession({ connectionId: c.id, runtime: p.runtime, model: p.model,
              runtimeProfileId: p.id, title: '涌现开发 · ' + text.split('\n【涌现任务】')[0].trim().slice(0, 28), toolPolicy: policy }));
            const created = verify(result.item, c);
            saveId(binding, created.id);
            if (!active(turn)) return false;
            session = created;
            patch({ sessionId: session.id });
          }
          if (session.toolPolicy !== policy || session.manualTakeoverEnabled) throw new Notice(noPermission);
          if (!session.cdsSessionId || ['failed', 'stopped'].includes(session.status)) {
            patch({ phase: '正在启动开发智能体' });
            const started = checked(await startInfraAgentSession(session.id));
            if (!active(turn)) return false;
            session = verify(started.item, c, session.id);
            if (session.toolPolicy !== policy || session.manualTakeoverEnabled) throw new Notice(noPermission);
          }
          if (!session.cdsSessionId || !['idle', 'running'].includes(session.status)) throw new Notice('开发会话尚未就绪，指令未发送。请刷新查看进度。');
          patch({ phase: '正在发送任务' });
          const sent = checked(await sendInfraAgentMessage(session.id, text.trim()));
          if (!active(turn)) return false;
          session = verify(sent.item, c, session.id);
          from = events.at(-1)?.seq ?? 0;
          awaitUser = state.messages.filter(m => m.role === 'user').at(-1)?.id ?? '';
        }
        patch({ phase: '正在同步会话' });
        return true;
      } catch (e) {
        if (active(turn)) report(e);
        return false;
      }
    })().finally(() => {
      inFlight.delete(binding);
      posting = false;
      if (active(turn) && !blocked) void poll(turn);
    });
    inFlight.set(binding, job);
    return job;
  }
  return {
    snapshot: () => state,
    subscribe: (notify: () => void) => { listeners.add(notify); return () => { listeners.delete(notify); }; },
    mount() { mounted = true; void load(); return () => { mounted = false; generation++; clearTimeout(timer); }; },
    selectConnection(id: string) {
      if (!mounted || posting || id === selected || !state.connections.some(c => c.id === id)) return;
      selected = id;
      session = undefined; events = []; from = 0; awaitUser = undefined; decided.clear();
      patch({ ...empty, sessionId: undefined, connection: undefined, model: undefined, runtime: undefined, connections: state.connections });
      void load();
    },
    refresh: () => { void load(); },
    send: (text: string) => submit(text),
    approve: (approvalId: string, decision: 'allow' | 'deny') => submit('', { id: approvalId, value: decision }),
  };
}

export function useBuilderAgent(scope: string) {
  const userId = useAuthStore(s => s.user?.userId ?? '');
  const agent = useMemo(() => controller(userId, scope), [userId, scope]);
  const state = useSyncExternalStore(agent.subscribe, agent.snapshot, agent.snapshot);
  useEffect(() => agent.mount(), [agent]);
  return { ...state, send: agent.send, approve: agent.approve, selectConnection: agent.selectConnection, refresh: agent.refresh };
}
