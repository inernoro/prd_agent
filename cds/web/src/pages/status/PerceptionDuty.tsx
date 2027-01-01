import { useCallback, useEffect, useState } from 'react';
import { Check, UserRoundCheck } from 'lucide-react';
import { ApiError, apiRequest } from '@/lib/api';
import type { PerceptionAction, PerceptionCase, PerceptionView } from '../../../../src/shared/perception-duty';

type Reading = { perception?: PerceptionView; perceptionIssue?: string };

/** Only an open detail view polls. Discard superseded responses, including a read started before a receipt. */
export function usePerception(open: boolean, initial?: PerceptionView, activity = false) {
  const [data, set] = useState<Reading>();
  const [cycle, setCycle] = useState(0);
  const reload = useCallback(() => setCycle(n => n + 1), []);
  useEffect(() => {
    if (!open) {
      set(undefined);
      return;
    }
    const controller = new AbortController();
    let timer = 0;
    async function read() {
      const limit = AbortSignal.timeout(5500);
      const signal = AbortSignal.any([controller.signal, limit]);
      let delay = 1300;
      try {
        const result = await apiRequest<Reading>(activity ? '/api/uptime/perception?activity=1' : '/api/uptime/perception', { signal, retryTransient: false });
        // A short, visible handover window. Keep normal polling for older or already owned cases.
        const view = result.perception;
        if (view?.canRespond && view.cases.some(item =>
          !item.taken && (item.state === 'warn' || item.state === 'failed') &&
          view.generatedAt >= item.openedAt && view.generatedAt - item.openedAt < 15_000 &&
          Date.now() - item.openedAt < 15_000)) delay = 500;
        if (!controller.signal.aborted) set(result.perception ? result : {
          perceptionIssue: result.perceptionIssue || '未读取到可见的感知结果。请核对挂载与订阅。',
        });
      } catch {
        if (!controller.signal.aborted) set({ perceptionIssue: '感知结果暂时不可用，正在重新连接。' });
      }
      if (!controller.signal.aborted) timer = window.setTimeout(read, document.hidden ? 8000 : delay);
    }
    void read();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [open, cycle, activity]);
  const view = data ? data.perception : initial;
  return { view, reload, issue: data?.perceptionIssue };
}

export function PerceptionDuty({ item, enabled, reload }: { item: PerceptionCase; enabled?: boolean; reload(): void }) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  // A refresh after a conflict must not erase the explanation before the operator reads it.
  useEffect(() => setNotice(''), [item.id]);
  if (!enabled || item.review === 'investigated' || item.review === 'tested') return null;
  const act = async (operation: PerceptionAction) => {
    setBusy(true);
    setNotice('');
    try {
      const body = { id: item.id, operation, observedAt: item.observedAt };
      await apiRequest('/api/uptime/perception/respond', { method: 'POST', body, retryTransient: false });
      setNotice('');
    } catch (e) {
      setNotice(e instanceof ApiError && e.status === 409
        ? '本次登记未生效。请核对最新证据和接手人，再决定是否重试。'
        : '暂时无法确认登记结果，请刷新核对处置记录。');
    } finally {
      reload();
      setBusy(false);
    }
  };
  return <div className="pc-duty">
    {!item.taken
      ? <button type="button" disabled={busy} onClick={() => void act('verify')}><UserRoundCheck size={16} />接手核查</button>
      : <>
        <button type="button" disabled={busy} onClick={() => void act('investigated')}><Check size={16} />{item.review === 'incomplete' ? '补充核查结果' : '登记已核查'}</button>
        {!item.review && <button type="button" disabled={busy} onClick={() => void act('incomplete')}>证据不足</button>}
      </>}
    {notice && <span role="status">{notice}</span>}
  </div>;
}
