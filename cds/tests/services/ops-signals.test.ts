import { describe, expect, it, vi } from 'vitest';
import { beginOffsiteBackup, ControlTraffic, intervalSignals, memorySignals, netCounters, pressure, SignalSampler } from '../../src/services/ops-signals.js';
import { OpsHistory, summarizePoints } from '../../src/services/ops-history.js';

describe('控制面资源与流量',()=>{
  it('区分 CPU 竞争、内存和 I/O 等待，无交换区或内核不支持不填零',()=>{
    expect(pressure('some avg10=2.07 avg60=1.00 total=8\nfull avg10=0.02 ')).toBe(2.07);
    for(const invalid of ['full avg10=1.0 ', 'some avg10=109.0 ', 'Unavailable', undefined]) expect(pressure(invalid)).toBeUndefined();
    expect(memorySignals('MemAvailable:   7168 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB')).toEqual({freeRam:7});
    expect(memorySignals('SwapTotal: 100 kB\nSwapFree: 12 kB')).toEqual({swapUsed:88});
    expect(memorySignals('')).toEqual({});
  });
  it('仅取默认路由接口，接口切换、计数回退、冷启动或样本过旧不生成速率',()=>{
    const route='If Dest Gateway Flags Ref Use Metric Mask\neth0 00000000 0 0003 0 0 10 00000000\neth1 00000000 0 0003 0 0 2 00000000';
    const dev=' lo: 999 0 0 0 0 0 0 0 999\n eth1: 500 0 0 0 0 0 0 0 100\n veth: 500 0 0 0 0 0 0 0 500';
    const net=netCounters(route,dev);
    expect(net).toEqual({name:'eth1',rx:500,tx:100});
    expect(netCounters('',dev)).toBeUndefined();
    const a={at:1000,net,cpu:100,reads:10,writes:100,done:100,errors:0,aborts:3};
    const b={at:31000,net:{name:'eth1',rx:3500,tx:90},cpu:45_000_100,reads:3010,writes:1600,done:160,errors:1,aborts:5};
    expect(intervalSignals(a,b)).toMatchObject({processCpu:150,rxRate:100,txRate:null,readRate:100,writeRate:50,requestRate:2,serverErrors:2,aborts:4});
    expect(intervalSignals(a,{...b,net:{...b.net,name:'eth2'}}).rxRate).toBeUndefined();
    expect(intervalSignals(undefined,b)).toEqual({});
    expect(intervalSignals(a,{...b,at:100000})).toEqual({});
    expect(intervalSignals(a,a)).toEqual({});
  });
  it('周期备份单独计数，结束和失败只归还一次，缓冲区与进程用量来自同一次采样', async () => {
    const sampler = new SignalSampler('/never-a-cds-volume', new ControlTraffic());
    const memory = vi.spyOn(process, 'memoryUsage').mockReturnValue({
      rss: 1024 ** 3, heapUsed: 512 * 1024 ** 2, heapTotal: 600 * 1024 ** 2,
      arrayBuffers: 29 * 1024 ** 2, external: 36 * 1024 ** 2,
    });
    const first = beginOffsiteBackup();
    const second = beginOffsiteBackup();
    try {
      expect(await sampler.sample()).toMatchObject({ backupTransfers: 2, buffers: 29, rss: 1024, heap: 512 });
      first(); first();
      expect(await sampler.sample()).toMatchObject({ backupTransfers: 1, requests: 0 });
      second();
      expect((await sampler.sample()).backupTransfers).toBe(0);
    } finally {
      first(); second(); memory.mockRestore();
    }
  });
  it('事件流不计入 HTTP 完成与中断，请求不存路径或标识',async()=>{
    const traffic=new ControlTraffic();
    traffic.open(true);traffic.open(false);traffic.open(false);
    traffic.close(false,504);traffic.close(false);traffic.open(false);
    expect(traffic).toMatchObject({streams:1,requests:1,done:1,errors:1,aborts:1});
    const sampler=new SignalSampler('/never-a-cds-volume',traffic);
    const snapshot=await sampler.sample();
    expect(snapshot).toMatchObject({streams:1,requests:1});
    expect(snapshot.diskFree).toBeUndefined();
    expect(snapshot.rss).toBeGreaterThan(0);
    traffic.close(true);
    expect(traffic).toMatchObject({streams:0,aborts:1});
  });
  it('滚动窗口保留最差样本，旧档案有缺测时不插值，采样失败不影响负载',async()=>{
    const row={at:1,load:37,cpu:null,memory:20,lag:null,queued:0,running:1};
    const points=summarizePoints([row,{...row,at:500,diskFree:5,heap:56,streams:1,buffers:8,backupTransfers:1},
      {...row,at:900,diskFree:3,heap:24,streams:0,buffers:1,backupTransfers:0},{...row,at:120001}],60000);
    expect(points[0]).toMatchObject({diskFree:3,heap:56,streams:1,buffers:8,backupTransfers:1});
    expect(points[1].buffers).toBeUndefined();
    expect(points[1].backupTransfers).toBeUndefined();
    expect(points[1].streams).toBeUndefined();
    vi.useFakeTimers();
    const store=new OpsHistory(()=>({}) as never,undefined,undefined,false,{sample:async()=>{throw new Error('offline');}});
    try {
      store.start();await vi.advanceTimersByTimeAsync(31000);
      const trend=await store.trend('1h');
      expect(trend.latest?.load).toBeGreaterThanOrEqual(0);
      expect(trend.latest?.rss).toBeUndefined();
    } finally { await store.close();vi.useRealTimers(); }
  });
});
