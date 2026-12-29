import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '@/lib/api';

interface Preview {
  canExecute?: boolean;
  canAdopt?: boolean;
  catalogError?: string;
  scanStatus: string;
}
interface Execution<T> {
  id: string;
  startedAt: string;
  status: string;
  report?: T;
  error?: string;
}
interface Snapshot<T> {
  execution: Execution<T> | null;
  canExecute: boolean;
  canAdopt?: boolean;
}
type Endpoint = '/api/janitor/tasks' | '/api/janitor/tasks/images';
type Action = 'reconcile' | 'cancel';

function knownJob<T>(job?: Execution<T> | null): job is Execution<T> {
  return !!job && /^[a-f0-9]{32}$/.test(job.id) &&
    ['running', 'completed', 'failed', 'interrupted'].includes(job.status);
}

const readFailure = (error: unknown) =>
  error instanceof Error ? error.message : '未确认回收状态，请重新读取。';

/** 打开仅取执行记录。只有显式预览能扫描宿主，历史记录不能作为下一次执行的依据。 */
export function useRetentionInspection<T extends Preview>(path: Endpoint) {
  const [snapshot, setSnapshot] = useState<Snapshot<T> | null>(null);
  const [preview, setPreview] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [pending, setPending] = useState<'state' | 'preview' | Action | null>('state');
  const [seconds, setSeconds] = useState(0);
  const reads = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const mounted = useRef(false);
  const execution = snapshot?.execution;
  const running = execution?.status === 'running';
  const busy = pending !== null || running;

  const read = useCallback(async (kind: 'state' | 'poll' | 'preview', last?: Execution<T> | null) => {
    if (!mounted.current || submitting.current) return;
    reads.current?.abort();
    const request = new AbortController();
    reads.current = request;
    const { signal } = request;
    if (kind !== 'poll') {
      setPending(kind);
      setSeconds(0);
      setPreview(null);
      setError('');
    }
    const timeout = setTimeout(() => {
      if (signal.aborted) return;
      request.abort();
      setError('读取超时，请重新确认执行状态。');
      setPending(null);
    }, kind === 'preview' ? 60_000 : 10_000);
    try {
      const options = { signal, retryTransient: false };
      const result = kind === 'preview' ? await apiRequest<T>(path, options) : null;
      if (signal.aborted) return;
      // 盘点可能持续数十秒，再读一次权限与执行身份，不能沿用扫描前的状态。
      const state = await apiRequest<Snapshot<T>>(path + '/state', options);
      if (signal.aborted) return;
      if (!state || typeof state.canExecute !== 'boolean' ||
        !(state.execution === null || knownJob(state.execution))) {
        throw new Error('未读到完整的任务状态，当前无法回收。');
      }
      setSnapshot(state);
      const job = state.execution;
      if (kind === 'preview' && job?.status !== 'running' &&
          (job?.id !== last?.id || job?.status !== last?.status || job?.startedAt !== last?.startedAt)) {
        throw new Error('盘点期间执行记录已改变，请重新预览。');
      }
      if (kind === 'preview' && !['complete', 'partial'].includes(result?.scanStatus ?? '')) {
        throw new Error('未读到有效盘点结果，请重新预览。');
      }
      setPreview(job?.status === 'running' ? null : result);
      setError('');
    } catch (err) {
      if (!signal.aborted) {
        setPreview(null);
        setError(readFailure(err));
      }
    } finally {
      clearTimeout(timeout);
      if (!signal.aborted) setPending(null);
    }
  }, [path]);

  useEffect(() => {
    mounted.current = true;
    void read('state');
    return () => { mounted.current = false; reads.current?.abort(); };
  }, [read]);

  // 每次等上一条状态请求结束。读取失败就暂停并提供重读入口，避免后台持续重试。
  useEffect(() => {
    if (!running || pending || error) return;
    const timer = setTimeout(() => void read('poll'), 1000);
    return () => clearTimeout(timer);
  }, [read, snapshot, running, pending, error]);
  useEffect(() => {
    if ((!running && pending !== 'preview') || error) return;
    const timer = setInterval(() => setSeconds(v => v + 1), 1000);
    return () => clearInterval(timer);
  }, [running, pending, error]);

  const mayManageData = !error && snapshot?.canExecute === true;
  const canExecute = !busy && mayManageData && preview?.canExecute === true && !preview.catalogError;
  const canAdopt = !busy && !error && snapshot?.canAdopt === true && preview?.canAdopt === true && !preview.catalogError;
  const canStop = !pending && !error && running && (mayManageData || snapshot?.canAdopt === true);

  async function post(action: Action) {
    if (submitting.current || !mounted.current || (action === 'cancel' ? !canStop : !canExecute)) return;
    submitting.current = true;
    reads.current?.abort();
    setPending(action);
    setSeconds(0);
    setPreview(null);
    try {
      const body = action === 'cancel' ? { id: execution?.id } : {};
      const result = await apiRequest<{ execution?: Execution<T> }>(path + '/' + action, {
        method: 'POST', body, retryTransient: false,
      });
      if (!mounted.current || action === 'cancel') return;
      const job = result?.execution;
      if (!knownJob(job)) throw new Error('任务提交结果未确认，请重新读取状态。');
      setSnapshot(current => current && { ...current, execution: job });
    } catch (err) {
      if (mounted.current) setError(readFailure(err));
    } finally {
      submitting.current = false;
      if (mounted.current) setPending(null);
    }
  }

  return {
    execution, busy, canExecute, canAdopt, canStop, mayManageData, error, seconds,
    mayReviewImages: !busy && !error && snapshot?.canAdopt === true,
    execute: () => post('reconcile'), cancel: () => post('cancel'),
    refresh: () => !busy && read('preview', execution),
    reload: () => !pending && read('state'),
    report: preview ?? execution?.report ?? null,
    history: !preview && !!execution?.report,
    stateOnly: !preview && !running && !pending && !error,
    loading: pending === 'state',
    scanning: pending === 'preview' || (running && !error),
  };
}
