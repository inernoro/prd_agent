import { useEffect, useState } from 'react';
import { ArrowRight, Globe } from 'lucide-react';
import { Link } from 'react-router-dom';
import { listQuickCreationWorks } from '@/services/real/quickCreation';
import type { QcWork } from '@/pages/quick-creation-agent/types';

export function useActiveHostingWebRuns(ownerKey: string | undefined, onSettled: () => void) {
  const [snapshot, setSnapshot] = useState<{ ownerKey: string; runs: QcWork[] }>();

  useEffect(() => {
    if (!ownerKey) { setSnapshot(undefined); return; }
    let mounted = true;
    let loading = false;
    let activeIds: string[] = [];
    const refresh = async () => {
      if (!mounted || loading || document.hidden) return;
      loading = true;
      try {
        const result = await listQuickCreationWorks({ activeWeb: true });
        if (!mounted || !result.success) return;
        const items = result.data.items;
        const next = items.map(item => item.runId);
        if (activeIds.some(id => !next.includes(id))) onSettled();
        activeIds = next;
        setSnapshot({ ownerKey, runs: items });
      } finally {
        loading = false;
      }
    };
    void refresh();
    const interval = window.setInterval(refresh, 15000);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      mounted = false;
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [ownerKey, onSettled]);
  return ownerKey && snapshot?.ownerKey === ownerKey ? snapshot.runs : [];
}

export function ActiveHostingWebRuns({ runs }: { runs: QcWork[] }) {
  if (!runs.length) return null;
  return (
    <div className="mb-4 grid grid-cols-[repeat(auto-fill,minmax(min(100%,14rem),1fr))] gap-3" aria-label="进行中的网页">
      {runs.map(run => (
        <Link key={run.runId} data-hosting-web-run={run.runId} data-web-generating={run.status === 'running' ? '' : undefined}
          to={`/quick-creation-agent?run=${encodeURIComponent(run.runId)}&from=web-pages`}
          className="relative flex min-w-0 items-center gap-2.5 rounded-xl border border-token-subtle bg-[var(--bg-site-card)] px-3 py-2.5 text-token-primary hover-bg-soft">
          <Globe size={16} className="shrink-0 text-token-muted" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-medium">{run.title}</span>
            <span className="block text-xs text-token-secondary">{run.status === 'running' ? '正在生成网页' : '网页排队中'}</span>
          </span>
          <ArrowRight size={14} className="shrink-0 text-token-muted" aria-hidden />
        </Link>
      ))}
    </div>
  );
}
