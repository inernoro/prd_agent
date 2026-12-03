import { useEffect, useState } from 'react';
import { AlertCircle, CheckCircle2, Clock, FileSearch, LoaderCircle } from 'lucide-react';
import { getKnowledgeIndexStatus } from '@/services/real/documentStore';
import type { KnowledgeIndexStatus as IndexStatus } from '@/services/contracts/documentStore';

const STATUS_ICONS = {
  not_indexed: FileSearch,
  stale: Clock,
  pending: LoaderCircle,
  ready: CheckCircle2,
  failed: AlertCircle,
} as const;

/** 状态只观察服务端结果；切换文档或保存版本后，旧请求不得覆盖当前文章。 */
export function KnowledgeIndexStatus({ entryId, revision, inline = false, onlyActionable = false }: {
  entryId?: string;
  revision?: string;
  /**
   * 行内形态：住在阅读器头部那一行里，只占一小截。
   * 失败与读取失败仍然出字——那是要人去处理的；其余状态只是背景信息，图标加一句短话就够。
   */
  inline?: boolean;
  /** 条状形态里，没有要等、要处理的事就整条不出（手机沉浸阅读：每一行高度都是正文的） */
  onlyActionable?: boolean;
}) {
  const [checkVersion, setCheckVersion] = useState(0);
  const [observation, setObservation] = useState<{ key: string; data?: IndexStatus; error?: string }>();
  const key = `${entryId ?? ''}\0${revision ?? ''}\0${checkVersion}`;

  useEffect(() => {
    if (!entryId) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const controller = new AbortController();
    const check = async () => {
      try {
        const response = await getKnowledgeIndexStatus(entryId, controller.signal);
        if (disposed) return;
        if (!response.success) {
          setObservation({ key, error: response.error.message });
          return;
        }
        setObservation({ key, data: response.data });
        if (response.data.pollingRecommended) timer = setTimeout(() => { void check(); }, 3000);
      } catch {
        if (!disposed) setObservation({ key, error: '暂时无法读取问答索引状态，请重新查看。' });
      }
    };
    void check();
    return () => {
      disposed = true;
      controller.abort();
      clearTimeout(timer);
    };
  }, [entryId, key]);

  if (!entryId) return null;
  const current = observation?.key === key ? observation : undefined;
  const data = current?.data;
  const Icon = data ? (STATUS_ICONS[data.status] ?? AlertCircle) : current?.error ? AlertCircle : LoaderCircle;
  const busy = !current || data?.status === 'pending';

  // 「没建索引 / 已就绪」不需要人做什么；要等、要处理的才值得出字
  const quiet = !current?.error && (data?.status === 'not_indexed' || data?.status === 'ready');
  if (onlyActionable && (quiet || !current)) return null;

  if (inline) {
    const message = current?.error ?? data?.displayMessage ?? '正在读取知识库问答索引状态…';
    const failed = !!current?.error || data?.status === 'failed';
    return (
      <span
        role="status"
        aria-live="polite"
        title={[message, data?.errorMessage].filter(Boolean).join(' ')}
        className="inline-flex min-w-0 items-center gap-1"
        style={failed ? { color: 'var(--semantic-warning-text)' } : undefined}
      >
        <Icon aria-hidden="true" size={13} className={busy ? 'shrink-0 animate-spin' : 'shrink-0'} />
        <span className={quiet ? 'sr-only' : 'truncate'}>{message}</span>
        {current?.error && (
          <button type="button" className="shrink-0 cursor-pointer underline" onClick={() => setCheckVersion(v => v + 1)}>
            重新查看
          </button>
        )}
      </span>
    );
  }

  return (
    <div role="status" aria-live="polite" className="mx-3 mb-3 flex shrink-0 items-center gap-2 rounded-[10px] border border-[var(--border-subtle)] px-3 py-2 text-[12px] text-token-secondary">
      <Icon aria-hidden="true" size={14} className={busy ? 'shrink-0 animate-spin' : 'shrink-0'} />
      <span className="min-w-0 flex-1">
        {current?.error ?? data?.displayMessage ?? '正在读取知识库问答索引状态…'}
        {data?.errorMessage && <span className="ml-1">{data.errorMessage}</span>}
      </span>
      {current?.error && (
        <button type="button" className="shrink-0 underline" onClick={() => setCheckVersion(v => v + 1)}>
          重新查看
        </button>
      )}
    </div>
  );
}
