import { useCallback, useEffect, useRef, useState } from 'react';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import {
  readLesson, readTeachingList, sendTeachingAction, type Lesson, type TeachingAction,
} from '@/services/real/emergenceTeaching';

export const teachingBusy = (item: Lesson) => item.state === 'queued' || item.state === 'running';
export const teachingError = (reason: unknown) => toUserReadableErrorMessage(reason, {
  fallbackMessage: '暂时无法确认教学分支的状态', recoveryMessage: '请刷新后核对结果再操作',
});

type Inbox = { key: string; items: Lesson[]; online: boolean; error?: string };
const empty: Lesson[] = [];

/** 首页收件、开发者树上的教学成果和课堂进度共用轻量列表。切换用户立即丢弃旧快照。 */
export function useTeachingList(userId?: string, treeId = '') {
  const key = JSON.stringify([userId, treeId]);
  const [snapshot, update] = useState<Inbox>();
  const [version, bump] = useState(0);
  const refresh = useCallback(() => bump(n => n + 1), []);
  useEffect(() => {
    if (!userId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let loading = false;
    const tick = async () => {
      if (loading || controller.signal.aborted || document.visibilityState === 'hidden') return;
      clearTimeout(timer);
      loading = true;
      let wait = 12000;
      try {
        const result = await readTeachingList(treeId, controller.signal);
        if (controller.signal.aborted) return;
        if (!result.success) throw result.error;
        const items = result.data.items.filter(i => (!treeId || i.treeId === treeId) && i.state !== 'revoked');
        update({ key, items, online: result.data.online });
        if (items.some(teachingBusy)) wait = 1800;
      } catch (error) {
        if (!controller.signal.aborted) update({ key, items: empty, online: false, error: teachingError(error) });
      } finally {
        loading = false;
        if (!controller.signal.aborted) timer = setTimeout(tick, wait);
      }
    };
    void tick();
    document.addEventListener('visibilitychange', tick);
    return () => {
      controller.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', tick);
    };
  }, [userId, key, treeId, version]);
  const current = snapshot?.key === key ? snapshot : undefined;
  return { items: current?.items ?? empty, online: current?.online, ready: !!current, error: current?.error, refresh };
}

function sameFiles(a: Lesson, b: Lesson) {
  return a.source.hash === b.source.hash && a.artifacts.length === b.artifacts.length &&
    a.artifacts.every((file, i) => file.siteId === b.artifacts[i].siteId && file.version === b.artifacts[i].version);
}

/** 详情组件按账号与交接编号重新挂载。只有新增作品才重新取正文，进度更新不重载视频。 */
export function useTeachingDetail(userId: string | undefined, id: string) {
  const [lesson, update] = useState<Lesson>();
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [version, bump] = useState(0);
  const pending = useRef(false);
  const read = useRef<AbortController>();
  const list = useTeachingList(lesson ? userId : undefined, lesson?.treeId);
  const summary = list.items.find(item => item.id === id);
  const missing = list.ready && !list.error && !summary;
  const latest = lesson && summary && summary.updatedAt >= lesson.updatedAt ? summary : undefined;
  const changed = !!lesson && !!latest && !sameFiles(lesson, latest);
  const refreshedFiles = useRef('');
  const requestKey = changed ? JSON.stringify(latest?.artifacts.map(a => [a.siteId, a.version])) : '';
  const refresh = () => { setError(''); bump(n => n + 1); list.refresh(); };

  useEffect(() => {
    if (!userId || missing || pending.current) return;
    // 从列表看到新版本就读一次详情，合并成功后不再重读整套课件。
    if (!requestKey && refreshedFiles.current) {
      refreshedFiles.current = '';
      return;
    }
    const controller = new AbortController();
    read.current = controller;
    void (async () => {
      try {
        const result = await readLesson(id, controller.signal);
        if (controller.signal.aborted) return;
        if (!result.success) throw result.error;
        if (result.data.id !== id) throw new Error();
        refreshedFiles.current = requestKey;
        update(result.data);
      } catch (e) {
        if (!controller.signal.aborted) setError(teachingError(e));
      }
    })();
    return () => controller.abort();
  }, [userId, id, missing, requestKey, version]);

  const submit = async (action: TeachingAction) => {
    if (pending.current || !lesson || missing || changed) return false;
    pending.current = true;
    read.current?.abort();
    setSending(true);
    setError('');
    try {
      const result = await sendTeachingAction(id, { previousId: (latest ?? lesson).turns.at(-1)?.requestId ?? '', ...action });
      if (!result.success) throw result.error;
      if (result.data.id !== id) throw new Error();
      update(result.data);
      list.refresh();
      return true;
    } catch (e) {
      setError(teachingError(e));
      return false;
    } finally {
      pending.current = false;
      setSending(false);
    }
  };

  // 已收回的分支立即卸下 iframe，避免保留有权时取回的正文。
  const revoked = missing || lesson?.state === 'revoked';
  const visible = !lesson || revoked ? undefined : latest && !changed
    ? { ...latest, source: lesson.source, artifacts: lesson.artifacts } : lesson;
  return {
    lesson: visible, submit, refresh, sending, online: list.online,
    error: revoked ? '这份交接已收回，请向开发者确认。' : error || list.error,
    revoked,
  };
}
