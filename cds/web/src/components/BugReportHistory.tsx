import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { apiRequest, apiUrl } from '@/lib/api';

interface HistoryResult {
  forwardConfigured: boolean;
  mapOrigin?: string;
  items: Array<{
    id: string; createdAt: string; title: string; reporter: string; description: string;
    mapOrigin?: string; reference?: string; delivery: 'local' | 'forwarded'; degradeReason?: string;
    attachments: Array<{ name: string; file: string; mimeType: string }>;
  }>;
}

export function BugReportHistory() {
  const [result, setResult] = useState<HistoryResult>();
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState('');
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const ctrl = new AbortController();
    setFailed(false);
    void apiRequest<HistoryResult>('/api/bug-reports?limit=200', { signal: ctrl.signal })
      .then(value => { if (!ctrl.signal.aborted) setResult(value); })
      .catch(() => { if (!ctrl.signal.aborted) setFailed(true); });
    return () => ctrl.abort();
  }, [attempt]);
  const items = result?.items.filter(item => [item.title, item.description, item.reporter, item.reference, item.id]
    .some(value => value?.toLowerCase().includes(query.trim().toLowerCase()))) ?? [];
  return <div className="min-h-0 space-y-3 overflow-y-auto overscroll-contain p-4 text-sm">
    {failed ? <Button variant="outline" onClick={() => setAttempt(n => n + 1)}>读取失败，重试</Button>
      : !result ? <p role="status">正在读取提交记录…</p> : <>
        <p className="text-xs leading-5 text-muted-foreground">本实例最近 200 条记录 · MAP 转发{result.forwardConfigured ? '已配置' : '未配置'}。
          <a className="ml-1 text-primary underline" href="/cds-settings#connections">外部接入</a>
          {result.mapOrigin && <a href={`${result.mapOrigin}/defect-agent`} className="ml-3 text-primary underline" target="_blank" rel="noreferrer">打开 MAP 缺陷管理</a>}
          <br />仅本地保存的记录不会自动补发。在 MAP 的「缺陷自动化」中授权客户端，把每日计划复制到 Codex 即可按范围处理缺陷。</p>
        {!!result.items.length && <input type="search" aria-label="搜索提交记录" placeholder="搜索描述、提交人或编号" value={query}
          onChange={e => setQuery(e.target.value)} className="h-9 w-full rounded-md border border-input bg-background px-3" />}
        {!items.length && <p className="py-5 text-center text-muted-foreground">{result.items.length ? '没有匹配的缺陷' : '暂无提交记录'}</p>}
        {items.map(item => <details key={item.id} className="rounded-md border border-border">
          <summary className="cursor-pointer break-words p-3">
            <span className="font-medium">{item.title}</span>
            <span className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
              <span className="font-medium text-foreground">
                {item.delivery === 'local' ? '仅本地保存' : item.degradeReason ? 'MAP 待核对' : '已转发至 MAP'} {item.reference}
              </span>
              <span>{new Date(item.createdAt).toLocaleString()}</span><span>{item.reporter}</span>
              {!!item.attachments.length && <span>{item.attachments.length} 张截图</span>}
            </span>
          </summary>
          <div className="space-y-3 border-t border-border p-3">
            <p className="whitespace-pre-wrap break-words">{item.description}</p>
            {item.degradeReason && <p className="text-xs text-muted-foreground">{item.delivery === 'local'
              ? item.degradeReason.includes('未配置') ? '提交时未配置 MAP 转发。' : '提交时未能转发，请检查外部接入。'
              : 'MAP 已创建记录，提交或截图上传未完全成功，请按编号核对。'}</p>}
            {item.attachments.map((file, index) => {
              const url = apiUrl(`/api/bug-reports/${encodeURIComponent(item.id)}/attachments/${index}`);
              return file.file && /^image\/(png|jpeg|gif|webp)$/.test(file.mimeType)
                ? <a key={index} href={url} target="_blank" rel="noreferrer" className="block">
                    <img className="max-h-64 max-w-full rounded-md object-contain" loading="lazy" alt={file.name || '缺陷截图'} src={url} />
                  </a>
                : <p className="text-xs text-muted-foreground" key={index}>截图 {index + 1} 不可用</p>;
            })}
            {item.reference && item.delivery === 'forwarded' && result.mapOrigin && result.mapOrigin === item.mapOrigin &&
              <a href={`${result.mapOrigin}/defect-agent?defectId=${encodeURIComponent(item.reference)}`} target="_blank" rel="noreferrer"
                className="block text-primary underline">在 MAP 查看 {item.reference}</a>}
            <p className="break-all text-xs text-muted-foreground">本地编号 {item.id}</p>
          </div>
        </details>)}
      </>}
  </div>;
}
