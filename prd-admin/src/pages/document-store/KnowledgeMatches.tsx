import { useEffect, useRef, useState } from 'react';
import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router-dom';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { searchKnowledge, type KnowledgeResults } from '@/services/real/knowledgeAsk';
import { withDocumentStoreEntry } from './documentStoreDeepLink';

function Match({ value, query }: { value: string; query: string }) {
  const at = value.toLocaleLowerCase().indexOf(query.toLocaleLowerCase());
  if (at < 0) return <>{value}</>;
  // 开头是长段落时仍让命中词落在手机可见的两行内，保留完整标题供读屏与悬停查看。
  const prefix = Array.from(value.slice(0, at));
  return <>{prefix.length > 12 ? '…' + prefix.slice(-12).join('') : value.slice(0, at)}
    <mark>{value.slice(at, at + query.length)}</mark>{value.slice(at + query.length)}</>;
}

/** 与按名称和标签筛库并存。关键字或账号改变时父级会换 key 并取消旧请求。 */
export function KnowledgeMatches({ query }: { query: string }) {
  const [result, setResult] = useState<KnowledgeResults>();
  const [limit, setLimit] = useState(3);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [request, setRequest] = useState({ page: 1 });
  const pending = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    if (query.length > 120) {
      setError('搜索词请控制在 120 字以内，较长的问题可以直接问问。');
      setLoading(false);
      return;
    }
    const timer = window.setTimeout(async () => {
      pending.current = true;
      try {
        const response = await searchKnowledge({ scope: 'all', query, page: request.page }, controller.signal);
        if (controller.signal.aborted) return;
        if (!response.success) { setError(response.error?.message || '未能搜索文档'); return; }
        const data = response.data;
        setResult(prev => {
          if (!prev || request.page === 1) return data;
          const ids = new Set(prev.items.map(item => item.entryId));
          return { ...data, items: [...prev.items, ...data.items.filter(item => !ids.has(item.entryId))] };
        });
      } catch {
        if (!controller.signal.aborted) setError('未能搜索文档');
      } finally {
        if (!controller.signal.aborted) { setLoading(false); pending.current = false; }
      }
    }, request.page === 1 ? 320 : 0);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [query, request]);

  const fetch = (page: number) => {
    if (loading || pending.current) return;
    setError(''); setLoading(true); setRequest({ page });
  };
  return <section className="kb-matches" aria-label="跨库文档搜索" aria-busy={loading}>
    <header aria-live="polite">
      <strong>全部知识库</strong>
      {loading ? <><MapSpinner size={14} />正在查找文档…</> : error
        ? <><span role="alert">{error}</span>{query.length <= 120 &&
          <Button size="sm" variant="ghost" onClick={() => fetch(request.page)}>重试</Button>}</>
        : result?.total ? result.total + ' 篇文档' : '未找到相关文档'}
    </header>
    {result?.items.slice(0, limit).map(hit => <Link key={hit.entryId} className="kb-hit"
      to={{ pathname: '/document-store', search: withDocumentStoreEntry('', hit.storeId, hit.entryId) }}>
      <div>
        <div><strong title={hit.title} aria-label={hit.title}><Match value={hit.title} query={query} /></strong><span>{hit.storeName}</span></div>
        {hit.excerpt && <p><Match value={hit.excerpt.replace(/\s+/g, ' ')} query={query} /></p>}
      </div>
      <ChevronRight size={16} aria-hidden />
    </Link>)}
    {result && (limit < result.items.length || result.hasMore) && !error && (
      <Button variant="ghost" size="sm" disabled={loading} className="mt-1 max-md:min-h-11" onClick={() => {
        if (limit >= result.items.length) fetch(request.page + 1);
        setLimit(n => n === 3 ? 12 : n + 12);
      }}>查看更多文档</Button>
    )}
  </section>;
}
