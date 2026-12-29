import { expect, it, vi } from 'vitest';
import { monitorMemoryReport } from '../../src/services/memory-report-probe.js';
import type { MemoryReport } from '../../src/shared/memory-progress.js';

const report: MemoryReport = { now:55, projects:1, current:{ waiting:1, unknown:1, measured:0, running:null,
  longestMs:2000, sampledAt:null, serviceMiB:null },
  timeline:{from:1,to:50,bucketMs:10,persistence:'stored',limited:false,truncated:false,points:[],lastCooling:null} };
const all = () => ['project-not-in-public-message'];

it('没有用户访问也主动取当前和历史读数，合并并发探针且不预热长周期', async ()=>{
  const read = vi.fn(async () => report);
  const probe = monitorMemoryReport(read,all,true);
  expect(await Promise.all([probe.healthy(),probe.healthy()])).toEqual([true,true]);
  expect(read).toHaveBeenCalledTimes(2);
  expect(read).toHaveBeenCalledWith(all(),true,true,'now');
  expect(read).toHaveBeenCalledWith(all(),true,true,'1h');
});

it('损坏的长周期读数会留下定长事件并触发告警，十分钟后读数正常恢复',async ()=>{
  let t=1;
  const record = vi.fn();
  const probe = monitorMemoryReport(async (_p,_h,_g,period)=>period==='7d'?{} as MemoryReport:report,
    all,true,{record} as never,()=>t);
  expect(await probe.healthy()).toBe(true);
  await probe.memory(all(),false,false,'7d');
  await probe.memory(all(),false,false,'7d');
  expect(await probe.healthy()).toBe(false);
  expect(record).toHaveBeenCalledTimes(1);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'contract-invalid',details:{period:'7d'}}));
  expect(JSON.stringify(record.mock.calls)).not.toContain(all()[0]);
  t+=600_001;
  expect(await probe.healthy()).toBe(true);
});

it('容忍无历史的预览实例，拒绝空对象、序列化缺失或读取失败',async ()=>{
  const read = async () => ({...report,timeline:null});
  expect(await monitorMemoryReport(read,all,false).healthy()).toBe(true);
  expect(await monitorMemoryReport(read,all,true).healthy()).toBe(false);
  for(const r of [{},{...report,toJSON:()=>({})}]) {
    expect(await monitorMemoryReport(async()=>r as MemoryReport,all,true).healthy()).toBe(false);
  }
  expect(await monitorMemoryReport(async()=>{throw Error('refused');},all,true).healthy()).toBe(false);
});

it('休眠估算部分缺测却显示总量时，主动健康检查也要报警', async () => {
  const reading: MemoryReport = { ...report, current:{...report.current, sleep:{
    status:'enabled',tickSeconds:60,tiers:[{waitSeconds:0,idleSeconds:3600,candidates:5,measured:2,observedMiB:500}],
  }} };
  const record=vi.fn();
  const probe=monitorMemoryReport(async (_a,_b,_c,period)=>period==='now'?report:reading, all,true,{record} as never);
  expect(await probe.healthy()).toBe(false);
  expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'contract-invalid',details:{period:'1h'}}));
});
