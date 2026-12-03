import { useEffect, useState } from 'react';
import { apiRequest } from '@/services/real/apiClient';

export function useHostedPackageReader(
  site: { id: string; siteUrl: string; sourceType?: string; contentShape?: string; packageAnnotationCandidate?: boolean } | null | undefined,
  share?: { token: string; password?: string },
): { url?: string; pending: boolean } {
  const eligible = site?.contentShape === 'multi-file'
    && (site.packageAnnotationCandidate || site.sourceType === 'design-agent');
  const siteId = eligible ? site.id : undefined;
  const siteUrl = eligible ? site.siteUrl : undefined;
  const token = share?.token, password = share?.password;
  const [reader, setReader] = useState<{ key: string; url?: string }>();
  const key = siteId ? JSON.stringify([siteId, siteUrl, token, password]) : undefined;

  useEffect(() => {
    if (!key || !siteId || !siteUrl) return;
    const controller = new AbortController();
    const params = new URLSearchParams({ siteId });
    if (password) params.set('password', password);
    const path = token
      ? `/api/web-pages/shares/view/${encodeURIComponent(token)}/annotation-reader?${params}`
      : `/api/web-pages/${encodeURIComponent(siteId)}/annotation-reader`;
    void apiRequest<{ url: string | null }>(path, { signal: controller.signal, timeoutMs: 13000 }).then(result => {
      if (controller.signal.aborted) return;
      const candidate = result.success ? result.data?.url : null;
      let url: string | undefined;
      if (candidate) {
        try {
          const next = new URL(candidate);
          if (next.protocol === 'https:' && next.origin === new URL(siteUrl).origin) url = next.href;
        } catch { /* A malformed reader URL falls back to the saved webpage. */ }
      }
      setReader({ key, url });
    });
    return () => controller.abort();
  }, [key, siteId, siteUrl, token, password]);

  return { url: reader?.key === key ? reader?.url : undefined, pending: key != null && reader?.key !== key };
}
