import { useEffect, useMemo, useRef, useState } from 'react';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';
import { readBuilderTree, sendBuilderTask, type BuilderJob, type BuilderTask, type BuilderTree } from '@/services/real/emergenceBuilder';
import { resultUrl, type Delivery, type readDelivery } from './builderDelivery';

const notice = (reason: unknown) => toUserReadableErrorMessage(reason, {
  fallbackMessage: '暂时无法确认开发任务的进度', recoveryMessage: '请刷新会话核对结果后再操作',
});
const active = (item: BuilderJob) => item.state === 'queued' || item.state === 'running';

function toDelivery(job: BuilderJob): Delivery {
  const d = job.delivery, delivery: Delivery = {};
  if (d.boardId && d.frames?.length === 2) delivery.board = { boardId: d.boardId, revision: d.revision, frames: d.frames };
  if (delivery.board && d.designId && d.version > 0 && d.prototype) {
    delivery.design = { designId: d.designId, version: d.version, frameId: d.frameId, checks: d.checks, html: d.prototype };
    delivery.confirmed = d.frozen === d.version;
  }
  if (delivery.confirmed && d.previewHtml && resultUrl(d.previewUrl)) {
    delivery.previewUrl = d.previewUrl;
    delivery.previewHtml = d.previewHtml;
  }
  return delivery;
}

function dialogue(job?: BuilderJob): ReturnType<typeof readDelivery> {
  const turns: ReturnType<typeof readDelivery>['turns'] = [];
  for (const t of job?.turns ?? []) {
    turns.push({ id: t.id, role: 'user', content: t.words, step: t.step === 'revise' ? 'design' : t.step === 'redraw' ? 'board' : t.step });
    if (t.failure) {
      const step = { board: '创建画板', redraw: '调整画板', design: '发布设计稿', revise: '修订设计稿', confirm: '定稿', build: '开发预览' }[t.step];
      turns.push({ id: t.id + '/reply', role: 'assistant', content: toUserReadableErrorMessage(t.failure, {
        code: 'EMERGENCE_BUILDER_FAILED', fallbackMessage: step + '未完成', recoveryMessage: '请先核对项目和已有成果，再重新发送',
      }) });
    } else if (t.reply) turns.push({ id: t.id + '/reply', role: 'assistant', content: t.reply, result: t.result || undefined });
  }
  return { turns, delivery: job ? toDelivery(job) : {}, pending: undefined };
}

type Snapshot = { key: string; data?: BuilderTree; error?: string; sending?: boolean };
type Choice = Pick<BuilderTask, 'step' | 'words' | 'brief' | 'frameId' | 'shareConsent' | 'confirmed'>;

/** 切换账号、树或方向立即隔离快照。轮询只读取，不重发任务。 */
export function useBuilderJobs(userId: string | undefined, treeId: string, nodeId?: string) {
  const key = JSON.stringify([userId, treeId, nodeId]);
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [revision, refresh] = useState(0);
  const current = snapshot?.key === key ? snapshot : undefined;
  const tree = JSON.stringify([userId, treeId]);
  const sending = useRef(new Map<string, { tree: string; done: ReturnType<typeof sendBuilderTask> }>());
  const generation = useRef(0);
  useEffect(() => {
    const epoch = ++generation.current;
    if (!treeId || !userId) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const read = async () => {
      try {
        // 点击发送后立即回树或重开该方向，先让刚才的写入落定，避免读到旧空态。
        const pending = [...sending.current.entries()].filter(([id, task]) => task.tree === tree && (!nodeId || id === key));
        if (pending.length) await Promise.allSettled(pending.map(([, task]) => task.done));
        if (controller.signal.aborted || epoch !== generation.current) return;
        const response = await readBuilderTree(treeId, nodeId, controller.signal);
        if (controller.signal.aborted || epoch !== generation.current) return;
        if (!response.success) throw response.error;
        const data = response.data;
        if (typeof data?.configured !== 'boolean') throw new Error();
        if (data.configured && data.items.some(i => i.treeId !== treeId || (nodeId && i.nodeId !== nodeId))) throw new Error();
        failures = 0;
        setSnapshot({ key, data });
        if (data.configured && data.items.some(active)) timer = setTimeout(read, 1500);
      } catch (error) {
        if (controller.signal.aborted || epoch !== generation.current) return;
        setSnapshot(old => ({ key, data: old?.key === key ? old.data : undefined, error: notice(error) }));
        if (++failures <= 2) timer = setTimeout(read, 1500 * failures);
      }
    };
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [key, tree, userId, treeId, nodeId, revision]);
  const data = current?.data;
  const project = data?.configured ? data : undefined;
  const job = nodeId ? project?.items.find(i => i.nodeId === nodeId) : undefined;
  const index = useMemo(() => new Map(project?.items.map(i => [i.nodeId, toDelivery(i)])), [project]);
  const history = useMemo(() => dialogue(job), [job]);
  const busy = !!current?.sending || !!job && active(job);
  const submit = async (choice: Choice) => {
    if (!nodeId || !project?.online || busy || current?.error || sending.current.has(key)) return false;
    const epoch = ++generation.current;
    setSnapshot({ key, data, sending: true });
    try {
      const d = job?.delivery;
      const done = sendBuilderTask({
        ...choice, treeId, nodeId, requestId: crypto.randomUUID(), projectId: project.projectId,
        previousId: job?.requestId || '', boardId: d?.boardId || '', revision: d?.revision || 0,
        designId: d?.designId || '', version: d?.version || 0,
      });
      sending.current.set(key, { tree, done });
      const response = await done;
      if (!response.success) throw response.error;
      if (epoch === generation.current) refresh(n => n + 1);
      return true;
    } catch (error) {
      if (epoch === generation.current) setSnapshot({ key, data, error: notice(error) });
      return false;
    } finally {
      sending.current.delete(key);
    }
  };
  const error = current?.error || (!userId && treeId ? '请先登录，再打开开发智能体。'
    : project && !project.online ? '项目的开发智能体已离线，请连接工作区后刷新。'
    : job?.state === 'interrupted' ? '开发连接已中断，请先在 CDS 核对结果，再刷新会话。' : '');
  return {
    index, project, history, submit, busy, error, configured: data?.configured,
    loading: !data && !error, phase: current?.sending ? '正在发送任务' : job?.phase,
    startedAt: job && active(job) ? job.turns?.at(-1)?.startedAt : undefined,
    refresh: () => { if (!current?.sending) refresh(n => n + 1); },
  };
}
