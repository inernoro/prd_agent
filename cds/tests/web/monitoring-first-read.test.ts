import { afterEach, describe, expect, it, vi } from 'vitest';
import { firstRead } from '../../web/src/components/monitoring/firstRead.js';

afterEach(()=>vi.useRealTimers());
describe('运维面板首读',()=>{
  it('仅本页第一次读取复用在途请求，其他页面、刷新与轮询重新读取',async()=>{
    const page=firstRead<number>(),other=firstRead<number>();
    let done!:(value:number)=>void;
    const request=new Promise<number>(resolve=>{done=resolve;});
    const clear=page.offer(request);
    expect(other.take()).toBeUndefined();
    expect(page.take()).toBe(request);
    expect(page.take()).toBeUndefined();
    done(1); expect(await request).toBe(1);
    clear();
  });
  it('离开、失败、超期与旧请求清理不能返回错误的样本',async()=>{
    vi.useFakeTimers();
    const page=firstRead<number>();
    const old=page.offer(Promise.resolve(1));
    const clear=page.offer(Promise.resolve(2)); old();
    expect(await page.take()).toBe(2); clear();
    page.offer(Promise.resolve(3))();
    expect(page.take()).toBeUndefined();
    page.offer(Promise.reject(new Error('failed')));
    await Promise.resolve(); expect(page.take()).toBeUndefined();
    page.offer(Promise.resolve(4)); vi.advanceTimersByTime(5000);
    expect(page.take()).toBeUndefined();
  });
});
