import { useState } from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { apiRequest, ApiError } from '@/lib/api';
import type { mongoMemorySample } from '../../../../src/services/mongo-read';

type Memory = NonNullable<ReturnType<typeof mongoMemorySample>>;
const size = (bytes: number | null) => bytes === null ? '未提供'
  : bytes > 0 && bytes < 10486 ? '< 0.01 MiB' : (bytes / 1048576).toLocaleString('zh-CN', { maximumFractionDigits: 2 }) + ' MiB';

export function MongoMemory({ base }: { base: string }) {
  const [sample, setSample] = useState<Memory>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function refresh() {
    setBusy(true);
    setError('');
    try {
      const data = await apiRequest<Memory>(base + '/memory');
      if (data.scope !== 'instance' || !data.wiredTiger) throw new Error();
      setSample(data);
    } catch (e) {
      setSample(undefined);
      setError(e instanceof ApiError && e.status === 403
        ? '未取得指标，请核对项目访问和 MongoDB 的 serverStatus 监控权限。'
        : '未取得内存指标，请核对实例运行状态和 CDS 版本后重试。');
    } finally { setBusy(false); }
  }

  const cache = sample?.wiredTiger;
  const percent = cache && cache.usedBytes !== null && cache.maxBytes !== null && cache.maxBytes > 0
    ? cache.usedBytes / cache.maxBytes * 100 : null;
  return <section aria-label="MongoDB 实例内存" className="mt-2 rounded-md bg-muted/50 px-2 text-xs tabular-nums max-lg:text-[0.9375rem]">
    <button type="button" className="flex min-h-9 w-full items-center justify-between gap-2 text-left hover:text-primary"
      onClick={() => void refresh()} disabled={busy || !base}>
      {busy ? '读取实例内存…' : sample ? '刷新实例内存' : '查看实例内存 · RSS / WiredTiger'}
      {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
    </button>
    {error && <p role="alert" className="pb-2 text-destructive">{error}</p>}
    {sample && cache && <div role="status" className="space-y-1 pb-2 leading-5">
      <p>进程 RSS　<strong>{sample.rssMiB === null ? '未提供' : '约 ' + sample.rssMiB.toLocaleString('zh-CN') + ' MiB'}</strong></p>
      <p>WiredTiger 用量 / 上限　{percent !== null && <strong>{percent.toLocaleString('zh-CN', { maximumFractionDigits: 1 })}%</strong>}</p>
      {percent !== null && <div aria-hidden="true" className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div className="h-full rounded-full bg-primary" style={{ width: Math.min(100, percent) + '%' }} />
      </div>}
      <p><strong>{size(cache.usedBytes)} / {size(cache.maxBytes)}</strong></p>
      <p>脏数据　{size(cache.dirtyBytes)}</p>
      <details>
        <summary className="w-fit cursor-pointer py-1 max-lg:min-h-[var(--cds-touch-min,3.25rem)] max-lg:py-3">累计读写页数</summary>
        <p>读入 {cache.pagesRead?.toLocaleString('zh-CN') ?? '未提供'}　写出 {cache.pagesWritten?.toLocaleString('zh-CN') ?? '未提供'}</p>
      </details>
      <p className="text-muted-foreground">{new Date(sample.sampledAt).toLocaleTimeString('zh-CN')} · 整个实例，缓存与 RSS 不能相加。{sample.partial && '部分指标不可用。'}</p>
    </div>}
  </section>;
}
