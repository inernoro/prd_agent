import { useState } from 'react';
import { cancelImageGenRun, getImageGenRun } from '@/services';
import { toUserReadableErrorMessage } from '@/lib/userReadableError';

type ActiveCanvasItem = { status?: string; runId?: string; prompt?: string };

type Props = {
  items: readonly ActiveCanvasItem[];
  onCancelled?: (runId: string) => void;
};

/** 只有单个进行中的任务且没有新草稿时，发送原位变为停止。多任务仍能按内容逐一取消。 */
export function useImageGenerationActions({ items, onCancelled }: Props, hasDraft: boolean) {
  const [requestingId, setRequestingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const runs = [...new Map(items.filter((item) => item.status === 'running' && item.runId?.trim())
    .map((item) => [item.runId!.trim(), item] as const)).entries()];
  const inline = runs.length === 1 && !hasDraft;

  async function cancel(runId: string) {
    setRequestingId(runId);
    setError(null);
    try {
      const result = await cancelImageGenRun({ runId });
      if (!result.success) {
        setError(toUserReadableErrorMessage(result.error, {
          fallbackMessage: '取消请求未完成', recoveryMessage: '请重试；若任务已经结束，请以任务结果为准',
        }));
      } else if (onCancelled) {
        const confirmed = await getImageGenRun({ runId });
        if (confirmed.success && confirmed.data?.run.status === 'Cancelled') onCancelled(runId);
      }
    } catch (cause) {
      setError(toUserReadableErrorMessage(cause, {
        fallbackMessage: '取消请求未完成', recoveryMessage: '请重试；若持续出现，请联系管理员',
      }));
    } finally {
      setRequestingId(null);
    }
  }

  const current = runs.some(([id]) => id === requestingId);
  const submit = inline ? {
    busy: true,
    stopPending: current,
    onStop: () => void cancel(runs[0][0]),
    stopLabel: '取消生成 1',
  } : {};
  const actions = runs.length === 0 || (inline && !error) ? null : (
    <div className="mt-2 shrink-0 space-y-1" role="group" aria-label="正在生成的任务">
      {!inline && runs.map(([runId, item], index) => (
        <div key={runId} className="flex min-w-0 items-center gap-2 text-xs text-token-muted">
          <span className="min-w-0 flex-1 truncate" title={item.prompt}>生成任务 {index + 1}：{item.prompt || '图片'}</span>
          <button type="button" className="surface-action shrink-0 rounded-full px-3 py-1 max-sm:min-h-11 max-sm:px-4 disabled:opacity-50"
            disabled={current} onClick={() => void cancel(runId)}
            aria-label={`取消生成 ${index + 1}`}>
            {requestingId === runId ? '正在取消…' : '取消生成'}
          </button>
        </div>
      ))}
      {error && <p role="alert" className="text-xs text-token-error">{error}</p>}
    </div>
  );
  return { submit, actions };
}

export function ImageGenerationCancelActions(props: Props) {
  return useImageGenerationActions(props, true).actions;
}
