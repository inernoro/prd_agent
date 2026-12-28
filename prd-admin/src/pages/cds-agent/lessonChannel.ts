import { readProgress, saveProgress, type LessonAction, type LessonEdit, type ProjectLesson } from '@/services/real/projectLessons';

// iframe 只能操作当前项目的学习记录。课程脚本既不选择账号、接口和目标地址，也不接收登录信息。
export function lessonSource(entry: string, parent: string) {
  try {
    const url = new URL(entry);
    if (url.origin === parent || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash ||
      !/^\/(?:[\w-]+\/)*[\w-]+\.html$/.test(url.pathname)) return null;
    url.searchParams.set('map', '1');
    return url;
  } catch { return null; }
}

const isAction = (x: unknown): x is LessonAction =>
  x === 0 || x === 1 || x === 2 || x === 'next' || x === 'retry';

export function parseOperation(input: Record<string, unknown>): LessonEdit | { op: 'load' } | null {
  const { op, revision, action, history } = input;
  if (op === 'load') return { op };
  if (typeof revision !== 'string' || !/^[0-9a-f]{32}$/.test(revision)) return null;
  if (op === 'reset') return { op, revision };
  if (op === 'step' && isAction(action)) return { op, revision, action };
  if (op === 'import' && Array.isArray(history) && history.length > 0 && history.length <= 16384 && history.every(isAction))
    return { op, revision, history };
  return null;
}

type Channel = {
  lesson: ProjectLesson;
  source: HTMLIFrameElement;
  origin: string;
  current: () => boolean;
  ready: () => void;
};

export function listenForLesson({ lesson, source, origin, current, ready }: Channel) {
  const lifetime = new AbortController();
  const { signal } = lifetime;
  let connected = false;
  let writing = false;
  async function receive(event: MessageEvent) {
    const frame = source.contentWindow;
    if (!frame || event.origin !== origin || event.source !== frame || !current() || signal.aborted) return;
    const message = event.data;
    if (message?.type !== 'map:lesson:request' || typeof message.id !== 'string'
      || !/^[a-f0-9-]{36}$/i.test(message.id)) return;
    const reply = (result: object) => {
      if (signal.aborted || !current() || source.contentWindow !== frame) return;
      frame.postMessage({ type: 'map:lesson:result', id: message.id, ...result }, origin);
    };
    const error = (code?: string) => reply({ status: 'error', code });
    if (message.version !== lesson.version) return error('LESSON_VERSION');
    const request = parseOperation(message);
    if (!request || writing || (!connected && request.op !== 'load')) return error('LESSON_INVALID_ACTION');

    // 只有当前版本课件主动读取进度才能打开画面。错误回执或页面自身的 load 事件不能代替握手。
    if (!connected) {
      connected = true;
      ready();
    }
    writing = true;
    try {
      const response = request.op === 'load' ? await readProgress(lesson, signal)
        : await saveProgress(lesson, request, signal);
      if (!current() || signal.aborted) return;
      const stale = !response.success && response.error.code === 'LESSON_STALE';
      // 写冲突只重读，不重新提交。另一个设备已确认的选择必须保留。
      const result = stale ? await readProgress(lesson, signal) : response;
      if (!result.success) {
        const code = result.error.code;
        if (code === 'LESSON_VERSION' || code === 'LESSON_STORAGE_UNAVAILABLE' || code === 'LESSON_INVALID_ACTION')
          return error(code);
        return error(code === 'UNAUTHORIZED' || code === 'SESSION_EXPIRED' ? 'SESSION_ENDED' : undefined);
      }
      const { history, revision, allowImport, updatedAt } = result.data;
      reply({ status: stale ? 'conflict' : 'ok', progress: { history, revision, allowImport, updatedAt } });
    } catch {
      error();
    } finally {
      writing = false;
    }
  }
  window.addEventListener('message', receive);
  return () => {
    window.removeEventListener('message', receive);
    lifetime.abort();
  };
}
