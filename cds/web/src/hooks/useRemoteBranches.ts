import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '@/lib/api';
import { listRemoteBranches, type RemoteBranch } from '@/lib/remoteBranches';

type Snapshot = {
  projectId: string;
  branches: RemoteBranch[];
  loading: boolean;
  error?: string;
};
const empty: Snapshot = { projectId: '', branches: [], loading: false };

/** Local to this picker. Opening it reads local refs only. A user action is required to fetch origin. */
export function useRemoteBranches(projectId: string | undefined | null, open: boolean) {
  const [snapshot, setSnapshot] = useState<Snapshot>(empty);
  const request = useRef<AbortController | null>(null);
  const freshUntil = useRef(0);

  useEffect(() => {
    setSnapshot(empty);
    return () => {
      request.current?.abort();
      request.current = null;
      freshUntil.current = 0;
    };
  }, [projectId]);

  const read = useCallback(async (force: boolean) => {
    if (!projectId || request.current || (!force && Date.now() < freshUntil.current)) return;
    const ctrl = new AbortController();
    request.current = ctrl;
    freshUntil.current = 0;
    setSnapshot(prev => ({
      projectId, loading: true, branches: prev.projectId === projectId ? prev.branches : [],
    }));
    try {
      const branches = await listRemoteBranches(projectId, force, ctrl.signal);
      if (ctrl.signal.aborted) return;
      freshUntil.current = Date.now() + 30_000;
      setSnapshot({ projectId, branches, loading: false });
    } catch (error) {
      if (ctrl.signal.aborted) return;
      // Never retain refs on a project/access failure. A transient read failure is not an empty repository.
      const denied = error instanceof ApiError && [401, 403, 404, 409].includes(error.status);
      const busy = error instanceof ApiError && (error.body as { error?: string } | null)?.error === 'remote_refs_busy';
      setSnapshot(prev => ({
        projectId, loading: false,
        branches: denied || prev.projectId !== projectId ? [] : prev.branches,
        error: denied ? '项目仓库不可用或没有读取权限。'
          : busy ? 'CDS 执行器繁忙，请稍后重新打开分支选择器。'
            : '远程分支读取失败，请刷新重试。',
      }));
    } finally {
      if (request.current === ctrl) request.current = null;
    }
  }, [projectId]);

  useEffect(() => { if (open) void read(false); }, [open, read]);
  const current = snapshot.projectId === projectId ? snapshot : empty;
  return { ...current, refresh: () => read(true) };
}
