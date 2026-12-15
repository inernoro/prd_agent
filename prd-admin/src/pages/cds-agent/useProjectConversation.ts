import { useEffect, useState } from 'react';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { listCodeProjects } from '@/services/real/infraConnections';
import {
  getInfraAgentSession, listInfraAgentMessages, sendInfraAgentMessage, startInfraAgentSession,
  type InfraAgentMessageView, type InfraAgentSessionView as Session, type ProjectExecutor,
} from '@/services/real/infraAgentSessions';
import { useAuthStore } from '@/stores/authStore';
import { resolveSessionRuntimeState } from './cdsAgentReadiness';
import { CLOUD_APP, projectLinks } from './cloudProject';

interface Conversation {
  session: Session | null;
  messages: InfraAgentMessageView[];
  loading: boolean;
  busy: boolean;
  needsRefresh: boolean;
  progress: string;
  error: string;
  send: (text: string, executor?: ProjectExecutor) => Promise<boolean>;
  refresh: () => void;
}

const empty: Conversation = {
  session: null, messages: [], loading: false, needsRefresh: false, busy: false, progress: '', error: '',
  send: async () => false, refresh: () => {},
};
const unavailable = '无法打开这条对话，请检查账号或重新选择项目。';
const reconnect = '项目连接或授权已变更，请重新连接原项目后刷新。';
const uncertain = '尚未确认消息是否送达，请先刷新原对话查看记录，避免重复发送。';

function turnState(item: Session) {
  // 旧轮结束的状态与本轮标记可能同时到达，仍按本轮开始时间计算超时。
  return resolveSessionRuntimeState(item.status === 'idle' && item.activeTurnStartedAt
    ? { ...item, status: 'running' } : item);
}

function sameProject(a: Session, b: Session) {
  return a.connectionId === b.connectionId && a.cdsProjectId === b.cdsProjectId
    && a.runtimeProfileId === b.runtimeProfileId && a.gitRepository === b.gitRepository && a.gitRef === b.gitRef;
}

function blocked(item: Session, justStarted = false): string {
  if (item.clientApp !== CLOUD_APP || item.isArchived) return '请先打开或恢复原项目对话。';
  if (item.toolPolicy !== 'code-writable-confirm' || !item.connectionId?.startsWith('project-'))
    return '此对话不支持直接修改，请选择已授权的开发项目。';
  if (item.manualTakeoverEnabled) return '当前由人工接管，请先在管理页恢复智能体。';
  if (turnState(item).effectiveStatus === 'timed_out')
    return '这一轮已超时，请先在管理页停止任务，再回来继续修改。';
  if (item.activeTurnStartedAt) return '上一轮仍未结束，请刷新查看进度或在管理页停止任务。';
  // CDS 启动原工作区成功时也会返回 running。只有这次 start 的直接响应可按已连接处理。
  if (justStarted && item.cdsSessionId && item.status === 'running') return '';
  if (item.status === 'idle' || (!justStarted && ['stopped', 'failed'].includes(item.status))) return '';
  return '工作区还没有准备好，请稍后刷新原对话。';
}

function sendError(error: unknown) {
  return toUserReadableErrorMessage(error, {
    fallbackMessage: '尚未确认消息是否送达', recoveryMessage: '请先刷新原对话查看记录，避免重复发送。',
  });
}

export function useProjectConversation(id: string, userId: string): Conversation {
  const [view, setView] = useState({ ...empty, id: '', userId: '' });

  useEffect(() => {
    if (!id || !userId) {
      setView({ ...empty, id, userId });
      return;
    }

    const controller = new AbortController();
    const { signal } = controller;
    let session: Session | null = null;
    let reading = false;
    let posting = false;
    let needsRefresh = false;
    let timer: number | undefined;
    let tick = 0;
    const owns = (item?: Session | null): item is Session => item?.id === id && item.userId === userId;
    const update = (patch: Partial<Conversation>) => {
      if (!signal.aborted) setView(prev => ({ ...prev, ...patch }));
    };

    // 以单条会话的当前轮次为准。旧容器会回放 done，不能用它判定新一轮已完成。
    async function read(immediate = false, received?: Session, notice = '') {
      if (signal.aborted || reading || posting) return;
      window.clearTimeout(timer);
      reading = true;
      try {
        let item = received;
        if (!item) {
          const result = await getInfraAgentSession(id, signal);
          if (!result.success && !['session_not_found', 'permission_denied', 'unauthorized'].includes(result.error.code.toLowerCase())) {
            update({ error: notice || '暂时无法读取对话，请稍后刷新。' });
            return;
          }
          item = result.data?.item;
        }
        if (signal.aborted) return;
        if (!owns(item)) {
          session = null;
          update({ session, messages: [], error: notice || unavailable, busy: false, progress: '' });
          return;
        }
        session = item;
        if (item.clientApp !== CLOUD_APP || item.isArchived) {
          update({ session, messages: [], error: item.isArchived ? '对话已归档，请先恢复对话。' : '', busy: false, progress: '' });
          return;
        }

        const runtime = turnState(item);
        const live = runtime.isLive;
        const phase = item.status === 'creating' ? '正在连接工作区' : item.status === 'stopping' ? '正在停止' : '正在修改';
        const error = notice || (live ? '' : blocked(item) ||
          (item.status === 'failed' ? '上一轮没有完成，请检查对话后继续修改。' : ''));
        update({ session, error, progress: live ? phase + ' · 已用 ' + runtime.elapsedSeconds + ' 秒' : '' });
        // 消息接口会同步远端记录。首次、接收、终态都读一次，运行中降低读取频率。
        if (immediate || !live || ++tick % 3 === 0) {
          const result = await listInfraAgentMessages(id, 500, signal);
          if (result.success && Array.isArray(result.data?.items)) {
            if (immediate && !received && !notice && !live) needsRefresh = false;
            update({ needsRefresh, messages: result.data.items.filter(message => message.sessionId === id) });
          }
          else update({ error: error || '暂时读不到对话内容，请刷新重试。' });
        }
      } catch {
        update({ error: notice || '暂时无法读取对话，请稍后刷新。' });
      } finally {
        reading = false;
        const live = session?.clientApp === CLOUD_APP && !session.isArchived && turnState(session).isLive;
        update(live ? { loading: false, busy: true } : { loading: false, busy: false, progress: '' });
        if (!signal.aborted && live) timer = window.setTimeout(() => void read(), 3000);
      }
    }

    async function send(text: string, executor?: ProjectExecutor) {
      const content = text.trim();
      const original = session;
      if (signal.aborted || !content || posting || needsRefresh || !original) return false;
      const reason = blocked(original);
      if (reason) { update({ error: reason }); return false; }
      if (reading) { update({ error: '正在更新原对话，请稍后再发送。' }); return false; }
      posting = true;
      window.clearTimeout(timer);
      update({ busy: true, progress: '正在核对原项目', error: '' });
      let result: Session | undefined;
      let error = '';
      let dispatched = false;
      try {
        const [check, connections] = await Promise.all([getInfraAgentSession(id, signal), listCodeProjects()]);
        const item = check.data?.item;
        const authorized = () => !signal.aborted && useAuthStore.getState().user?.userId === userId;
        if (!authorized()) return false;
        if (!connections.success || !check.success) {
          error = '未能核对项目和对话，消息未发送。请稍后刷新。';
          return false;
        }
        if (!owns(item)) { error = unavailable; return false; }
        const connection = connections.data?.items?.find(c => c.id === original.connectionId);
        if (!connection || connection.workspaceOnly || !projectLinks([connection], item)
          || !connection.codeRuntimeProfileId || connection.codeRuntimeProfileId !== item.runtimeProfileId
          || !sameProject(item, original)) {
          error = reconnect;
          return false;
        }
        error = blocked(item);
        if (error) return false;
        if (item.status !== 'idle') {
          update({ progress: '正在重新连接原工作区' });
          const start = await startInfraAgentSession(id);
          const next = start.data?.item;
          if (!authorized()) return false;
          if (!owns(next) || !sameProject(next, item) || !next.cdsSessionId || blocked(next, true)) {
            error = '尚未连接到原工作区，消息未发送。请稍后刷新原对话。';
            return false;
          }
        }
        update({ progress: '正在发送修改要求' });
        dispatched = true;
        const sent = await sendInfraAgentMessage(id, content, executor);
        if (!authorized()) return false;
        if (!sent.success || !owns(sent.data?.item) || sent.data.item.clientApp !== CLOUD_APP) {
          error = sent.success ? uncertain : sendError(sent.error);
          return false;
        }
        result = sent.data.item;
        return true;
      } catch {
        error = dispatched ? uncertain : '暂时无法连接原项目，消息未发送。请稍后刷新。';
        return false;
      } finally {
        posting = false;
        if (dispatched && !result) {
          needsRefresh = true;
          update({ needsRefresh });
        }
        if (!signal.aborted && useAuthStore.getState().user?.userId === userId) void read(true, result, error);
      }
    }

    setView({ ...empty, id, userId, loading: true, send, refresh: () => void read(true) });
    void read(true);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [id, userId]);

  // 切换后第一帧也不能泄露上一条会话的消息或复用其发送函数。
  return view.id === id && view.userId === userId ? view : { ...empty, loading: !!id && !!userId };
}
