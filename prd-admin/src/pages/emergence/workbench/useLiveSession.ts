import { useEffect, useRef, useState } from 'react';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { closeLiveRoom, readLiveRoom, sendLiveWrite, type LiveReaction, type LiveRoom, type LiveSubmission, type LiveWrite } from '@/services/real/emergenceLive';

export type LiveCommand = Omit<LiveReaction, 'clientId'> | Omit<LiveSubmission, 'clientId'>;
export type LiveSend = (command: LiveCommand) => Promise<string>;

// 大屏只接收公开内容。即使主持人也用手机参与，投影时也不标出他发过什么。
export function projectRoom(room: LiveRoom): LiveRoom {
  const ideas = room.ideas.filter(i => i.isPublic).map(idea => ({
    ...idea, mine: false, echoed: false,
    takes: idea.takes.map(t => ({ mine: false, state: t.state, phase: t.phase, directions: room.audience ? [] : t.directions })),
  }));
  const allowed = new Set(ideas.map(i => i.id));
  const groups = room.groups.map(g => ({ ...g, ideaIds: g.ideaIds.filter(id => allowed.has(id)) }))
    .filter(g => g.ideaIds.length > 0);
  return { ...room, treeId: undefined, ideas, groups };
}

// 手机使用局域网 HTTP 时可能没有 randomUUID。用浏览器提供的随机字节构造同样的请求编号。
function clientId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  return Array.from(bytes, (n, i) => ([4,6,8,10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('');
}

const explain = (error: unknown) => toUserReadableErrorMessage(error, {
  fallbackMessage: '暂时无法确认现场状态', recoveryMessage: '请检查网络，刷新后再试',
});

/** 账号、会场、观看角色各自独立挂载。只轮询读取，网络中断不会自动重发投稿。 */
export function useLiveSession(id: string, stage: boolean, guest = false) {
  const [room, setRoom] = useState<LiveRoom>();
  const [error, fail] = useState('');
  const [busy, setBusy] = useState(false);
  const [check, refresh] = useState(0);
  const lock = useRef(false);
  const retry = useRef<LiveWrite>();
  // 大会场会批量提交，回执和读取可能同版同长度，不能据此丢掉本人的回执。
  const accept = (next: LiveRoom, receipt = false) => setRoom(previous => previous && (next.revision < previous.revision ||
    (next.revision === previous.revision && next.ideas.length <= previous.ideas.length && !(next.audience && receipt))) ? previous : next);
  const [resume] = useState(() => {
    if (stage || guest) return;
    try { return sessionStorage.getItem('live-take-' + id) || undefined; } catch { return; }
  });
  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let reading = false;
    let since: number | undefined;
    const poll = async () => {
      if (controller.signal.aborted || reading || document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      reading = true;
      let wait = stage ? 650 : 1500;
      try {
        const start = performance.now();
        const response = await readLiveRoom(id, stage, controller.signal, guest, { ideaId: resume }, since);
        if (controller.signal.aborted) return;
        if (!response.success) throw response.error;
        const next = response.data;
        if ('unchanged' in next) {
          if (since == null) throw new Error();
          fail('');
          return;
        }
        if (next.id !== id || (stage && !next.owner && !(guest && next.preview))) throw new Error();
        if (next.audience) since = next.revision;
        // 以同一服务器时钟计时，手机系统时间不影响两端动作。
        accept(stage && next.serverTime ? { ...next, serverTime: next.serverTime + (performance.now() - start) / 2 } : next);
        fail('');
        if (next.closed && !next.phase && !next.ideas.some(i => i.takes.some(t => t.state === 'queued' || t.state === 'running'))) wait = 30000;
      } catch (e) {
        if (!controller.signal.aborted) fail(explain(e));
        wait = 5000;
      } finally {
        reading = false;
        // 错开扫码后同一批手机再次读取的时间，投影保留稳定节奏。
        if (!controller.signal.aborted) timer = setTimeout(poll, wait + (since != null && !stage ? Math.random() * 800 : 0));
      }
    };
    void poll();
    document.addEventListener('visibilitychange', poll);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [id, stage, guest, check, resume]);

  const write = async (command?: LiveCommand) => {
    if (lock.current || !room || room.closed) return '现场状态已变化，请刷新后重试。';
    lock.current = true;
    setBusy(true);
    try {
      if (command) {
        // 同一次操作超时后，手动重试复用请求编号。新的内容会得到新的编号。
        const previous = retry.current;
        const repeated = previous && JSON.stringify({ ...previous, clientId: undefined }) === JSON.stringify(command);
        retry.current = repeated ? previous : { ...command, clientId: clientId() };
      }
      const result = command && retry.current ? await sendLiveWrite(id, retry.current) : await closeLiveRoom(id);
      if (!result.success) throw result.error;
      if (result.data.id !== id) throw new Error();
      retry.current = undefined;
      accept(result.data, true);
      fail('');
      return '';
    } catch (e) { return explain(e); }
    finally { lock.current = false; setBusy(false); }
  };
  return { room, busy, error, write, refresh: () => refresh(n => n + 1) };
}
