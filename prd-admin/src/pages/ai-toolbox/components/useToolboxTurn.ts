import { useCallback, useEffect, useRef, useState } from 'react';
import { uploadAttachment } from '@/services/real/aiToolbox';
import { toast } from '@/lib/toast';

/** 会话准备、附件上传和回答属于同一轮。任何阶段取消都不能在稍后发起下一步。 */
export function useToolboxTurn() {
  const active = useRef<AbortController>();
  const [phase, setPhase] = useState<string>();
  const stop = useCallback(() => {
    active.current?.abort();
    active.current = undefined;
    setPhase(undefined);
  }, []);
  useEffect(() => () => active.current?.abort(), []);

  const begin = useCallback(async (files: File[]) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    const { signal } = controller;
    const finish = () => {
      if (controller !== active.current) return;
      active.current = undefined;
      setPhase(undefined);
    };
    const ids: string[] = [];
    setPhase('正在准备对话');
    try {
      for (const file of files) {
        const label = `上传 ${ids.length + 1}/${files.length} · ${file.name}`;
        setPhase(label);
        const result = await uploadAttachment(file, { signal, onProgress: (loaded, total) => {
          if (!signal.aborted && total) setPhase(`${label} · ${Math.round(loaded * 100 / total)}%`);
        } });
        if (signal.aborted) return;
        if (!result.success || !result.data.attachmentId) {
          throw new Error(`${file.name}：${result.error?.message || '文件未上传'}`);
        }
        ids.push(result.data.attachmentId);
      }
    } catch (error) {
      if (!signal.aborted) toast.error('附件未传完，问题尚未发送', error instanceof Error ? error.message : '请重试');
      finish();
      return;
    }
    if (signal.aborted) return;
    setPhase('正在准备对话');
    return {
      ids, signal, finish,
      receive: (unsubscribe: () => void) => {
        if (signal.aborted) { unsubscribe(); return; }
        if (active.current !== controller) return;
        setPhase('');
        signal.addEventListener('abort', unsubscribe, { once: true });
      },
    };
  }, []);
  return { begin, stop, busy: phase !== undefined, preparing: phase || undefined };
}
