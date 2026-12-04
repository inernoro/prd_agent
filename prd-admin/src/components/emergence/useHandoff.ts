import { useEffect, useState } from 'react';
import { getEmergenceHandoff } from '@/services';
import type { EmergenceHandoff } from '@/services/contracts/emergence';

/**
 * 接手的页面按地址里的编号取交接内容。没有编号就什么都不做，原来的用法不受影响。
 * 读不到时给出原因，页面照常能用。
 */
export function useEmergenceHandoff(workId: string | null | undefined): { handoff?: EmergenceHandoff; error?: string; loading: boolean } {
  const [state, setState] = useState<{ id?: string; handoff?: EmergenceHandoff; error?: string }>({});
  useEffect(() => {
    if (!workId) return;
    let alive = true;
    void getEmergenceHandoff(workId).then((r) => {
      if (alive) setState(r.success ? { id: workId, handoff: r.data } : { id: workId, error: r.error?.message ?? '从涌现带来的内容暂时打不开，请稍后再试' });
    });
    return () => { alive = false; };
  }, [workId]);
  const mine = workId && state.id === workId ? state : undefined;
  return { handoff: mine?.handoff, error: mine?.error, loading: Boolean(workId) && !mine };
}
