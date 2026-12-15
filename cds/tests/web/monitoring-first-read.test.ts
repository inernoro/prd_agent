import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstRead } from '../../web/src/components/monitoring/firstRead.js';

afterEach(()=>vi.useRealTimers());
describe('运维面板首读',()=>{
  it('仅本页第一次读取复用在途请求，其他页面、刷新与轮询重新读取',async()=>{
    const page=firstRead<number>(),other=firstRead<number>();
    let done!:(value:number)=>void;
    const request=new Promise<number>(resolve=>{done=resolve;});
    const clear=page.offer(request);
    expect(other.take(new AbortController().signal)).toBeUndefined();
    const pending=page.take(new AbortController().signal);
    expect(page.take(new AbortController().signal)).toBeUndefined();
    done(1); expect(await pending).toBe(1);
    clear();
  });
  it('离开、失败、超期与旧请求清理不能返回错误的样本',async()=>{
    vi.useFakeTimers();
    const page=firstRead<number>();
    const old=page.offer(Promise.resolve(1));
    const clear=page.offer(Promise.resolve(2)); old();
    expect(await page.take(new AbortController().signal)).toBe(2); clear();
    page.offer(Promise.resolve(3))();
    expect(page.take(new AbortController().signal)).toBeUndefined();
    page.offer(Promise.reject(new Error('failed')));
    await Promise.resolve(); expect(page.take(new AbortController().signal)).toBeUndefined();
    page.offer(Promise.resolve(4)); vi.advanceTimersByTime(5000);
    expect(page.take(new AbortController().signal)).toBeUndefined();
  });
  it('面板超时会退出首读等待，自动轮询不再复用仍在途的页面请求',async()=>{
    vi.useFakeTimers();
    const page=firstRead<number>(),controller=new AbortController();
    let finish!:(value:number)=>void;
    const original=new Promise<number>(resolve=>{finish=resolve;});
    page.offer(original);
    const result=page.take(controller.signal);
    const rejected=expect(result).rejects.toMatchObject({name:'AbortError'});
    setTimeout(()=>controller.abort(),15_000);
    await vi.advanceTimersByTimeAsync(15_000);
    await rejected;
    expect(page.take(new AbortController().signal)).toBeUndefined();
    finish(12);
    expect(await original).toBe(12);
  });
  it('已取消不继续等待，成功读取移除取消监听',async()=>{
    const page=firstRead<number>(),controller=new AbortController();
    page.offer(Promise.resolve(1));
    const detach=vi.spyOn(controller.signal,'removeEventListener');
    expect(await page.take(controller.signal)).toBe(1);
    expect(detach).toHaveBeenCalledOnce();
    controller.abort();
    page.offer(new Promise<number>(()=>{}));
    await expect(page.take(controller.signal)).rejects.toMatchObject({name:'AbortError'});
  });
});
