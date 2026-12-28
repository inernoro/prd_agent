import { useCallback, useEffect, useState } from 'react';
import { Check, UserRoundCheck } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import type { PerceptionAction, PerceptionCase, PerceptionView } from '../../../../src/shared/perception';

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
      try {
        const result = await apiRequest<Reading>(activity ? '/api/uptime/perception?activity=1' : '/api/uptime/perception', { signal, retryTransient: false });
        if (!controller.signal.aborted) set(result.perception ? result : {
          perceptionIssue: result.perceptionIssue || '未读取到可见的感知结果。请核对挂载与订阅。',
        });
      } catch {
        if (!controller.signal.aborted) set({ perceptionIssue: '感知结果暂时不可用，正在重新连接。' });
      }
      if (!controller.signal.aborted) timer = window.setTimeout(read, document.hidden ? 8000 : 1300);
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
  useEffect(() => setNotice(''), [item.id, item.observedAt]);
  if (!enabled || item.review === 'investigated' || item.review === 'tested') return null;
  const act = async (operation: PerceptionAction) => {
    setBusy(true);
    setNotice('');
    try {
      const body = { id: item.id, operation, observedAt: item.observedAt };
      await apiRequest('/api/uptime/perception/respond', { method: 'POST', body, retryTransient: false });
      setNotice('');
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '登记未确认，请刷新核对');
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
