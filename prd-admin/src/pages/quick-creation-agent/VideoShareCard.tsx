import { useCallback, useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { QuickSharePopover } from '@/components/web-hosting/QuickSharePopover';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { listSiteShares } from '@/services';
import type { ShareLinkItem } from '@/services/real/webPages';

export function VideoShareCard({ site }: { site: { id: string; title: string } }) {
  const navigate = useNavigate();
  const [snapshot, setSnapshot] = useState<ShareLinkItem[] | 'error'>();
  const load = useCallback(async (signal?: AbortSignal) => {
    const result = await listSiteShares(false, site.id);
    if (signal?.aborted) return;
    setSnapshot(result.success ? result.data.items : 'error');
  }, [site.id]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const hostingQuery = new URLSearchParams({ focusSite: site.id });
  if (!Array.isArray(snapshot)) return (
    <section aria-label="分享" className="rounded-xl border border-token-subtle p-3 text-sm" data-qc="share-card">
      {snapshot === 'error' ? (
        <div role="alert">暂时读不到分享链接。<button type="button" className="ml-2 underline" onClick={() => void load()}>重试</button></div>
      ) : <p role="status" className="flex items-center gap-2"><MapSpinner size={13} />正在读取分享链接…</p>}
    </section>
  );
  return <>
    <QuickSharePopover inline site={site} links={snapshot} onLinksChanged={() => void load()}
      onOpenAdvanced={() => {
        hostingQuery.set('share', '1');
        navigate(`/web-pages?${hostingQuery}`);
      }} />
    <Link to={`/web-pages?${hostingQuery}`} className="mt-2 inline-block text-xs text-token-secondary underline">在网页托管中查看</Link>
  </>;
}
