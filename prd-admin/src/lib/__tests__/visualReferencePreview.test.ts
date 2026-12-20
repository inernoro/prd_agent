import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReferencePreview } from '../visualReferencePreview';

const workers: PreviewWorker[] = [];
class PreviewWorker {
  terminate = vi.fn();
  postMessage = vi.fn();
  onmessage?: (event: { data: unknown }) => void;
  onerror?: () => void;
  constructor() { workers.push(this); }
}
const file = new File(['photo'], 'photo.jpg', { type: 'image/jpeg' });

describe('参考图后台预览', () => {
  beforeEach(() => {
    workers.length = 0;
    vi.useFakeTimers();
    vi.stubGlobal('Worker', PreviewWorker);
    vi.stubGlobal('OffscreenCanvas', class {});
  });
  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('选图前仅启动线程，选好后复用，预览完成释放', () => {
    const job = createReferencePreview();
    const ready = vi.fn();
    job.prepare();
    job.prepare();
    expect(workers[0].postMessage).not.toHaveBeenCalled();
    job.startReferencePreview(file, ready);
    expect(workers).toHaveLength(1);
    expect(workers[0].postMessage).toHaveBeenCalledWith(file);
    workers[0].onmessage?.({ data: { thumbnail: file, size: { w: 4032, h: 3024 } } });
    expect(ready).toHaveBeenCalledTimes(1);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
  });

  it('取消选图后超时回收，换图或离开页面后旧结果无效', () => {
    const job = createReferencePreview();
    const ready = vi.fn();
    job.prepare();
    vi.advanceTimersByTime(60_000);
    expect(workers[0].terminate).toHaveBeenCalledTimes(1);
    job.startReferencePreview(file, ready);
    job.startReferencePreview(file, ready);
    expect(workers[1].terminate).toHaveBeenCalledTimes(1);
    workers[1].onmessage?.({ data: null });
    job.dispose();
    workers[2].onmessage?.({ data: null });
    expect(ready).not.toHaveBeenCalled();
  });

  it('不支持后台绘图或解码异常时回退到原生预览', () => {
    const job = createReferencePreview();
    const ready = vi.fn();
    job.startReferencePreview(file, ready);
    workers[0].onerror?.();
    expect(ready).toHaveBeenCalledWith(null);
    vi.stubGlobal('OffscreenCanvas', undefined);
    job.startReferencePreview(file, ready);
    expect(ready).toHaveBeenCalledTimes(2);
    expect(workers).toHaveLength(1);
  });
});
