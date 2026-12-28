import type { ReferencePreview } from './visualReferencePreview.worker';

/** 每个输入框最多持有一个工作线程。选图对话框打开期间可预先加载，取消选图后限时回收。 */
export function createReferencePreview() {
  let worker: Worker | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;

  const dispose = () => {
    clearTimeout(idleTimer);
    worker?.terminate();
    worker = undefined;
  };

  const prepare = () => {
    if (worker || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return;
    try {
      const next = new Worker(new URL('./visualReferencePreview.worker.ts', import.meta.url), { type: 'module' });
      worker = next;
      next.onerror = () => { if (worker === next) dispose(); };
      idleTimer = setTimeout(dispose, 60_000);
    } catch {
      dispose();
    }
  };

  const startReferencePreview = (file: File, ready: (preview: ReferencePreview | null) => void) => {
    // 已经在解码的任务直接终止，旧结果不能替换新图。
    if (worker?.onmessage) dispose();
    if (file.type === 'image/gif' || file.type === 'image/svg+xml') {
      dispose();
      ready(null);
      return;
    }
    prepare();
    const current = worker;
    if (!current) return ready(null);
    clearTimeout(idleTimer);
    const finish = (preview: ReferencePreview | null) => {
      if (worker !== current) return;
      dispose();
      ready(preview);
    };
    current.onmessage = (event: MessageEvent<ReferencePreview | null>) => finish(event.data);
    current.onerror = () => finish(null);
    try {
      current.postMessage(file);
    } catch {
      finish(null);
    }
  };

  return { prepare, startReferencePreview, dispose };
}
