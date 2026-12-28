import { MongoClient, type Db } from 'mongodb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CdsState } from '../../src/types.js';
import { OpsHistory, operationEvents, summarizePoints, utilization, visitSummary } from '../../src/services/ops-history.js';
import { acceptance } from '../fixtures/ops-acceptance.js';
import { comparison, percentile, speed, visitPair, type OpsEvent, type OpsVisit } from '../../web/src/components/monitoring/ops.js';
import { markers } from '../../web/src/components/monitoring/OpsPlot.js';

const now=1_800_000_000_000;
const iso=(delta:number)=>new Date(now+delta).toISOString();
const before='a'.repeat(40), after='b'.repeat(40);
const update={ts:iso(-10000),startedAt:iso(-15000),readyAt:iso(-8000),durationMs:5000,handoffMs:2000,totalElapsedMs:7000,
  status:'success',fromSha:before.slice(0,8),toSha:after.slice(0,8),timingVersion:2};
const deployment={id:'dr_1',projectId:'p',commitSha:after,startedAt:iso(-5000),finishedAt:iso(-1000),status:'running',
  events:[{at:iso(-4000),phase:'build',message:'private SQL',detail:{password:'private'}},{at:iso(-3500),phase:'build'}]};
const state={selfUpdateHistory:[update],deploymentRuns:{one:deployment},
  releaseRuns:{r:{releaseId:'r',projectId:'p',status:'rollback_success',startedAt:iso(-8000),finishedAt:iso(-6000)}}} as unknown as CdsState;
const rows=operationEvents(state,now);
const active=rows.find(r=>r.kind==='update')!;
const visit={at:now-7000,sha:after,ms:200,phase:'ready',origin:'route',route:'branches'} as OpsVisit;

describe('运营时间轴的证据边界',()=>{
  afterEach(()=>vi.useRealTimers());
  it('按容器负载之外的系统计数求 CPU 比例，不把缺测和重置计为 0',()=>{
    expect(utilization(undefined,{total:1,idle:1})).toBeNull();
    expect(utilization({total:5,idle:4},{total:4,idle:3})).toBeNull();
    expect(utilization({total:10,idle:5},{total:110,idle:35})).toBe(70);
  });
  it('分钟聚合保留峰值、缺口和空读数，队列取最大值',()=>{
    const first={at:1,load:37,cpu:null,memory:20,lag:null,queued:0,running:1};
    const points=summarizePoints([first,{...first,at:30001,load:125,cpu:45,lag:230,queued:3},{...first,at:120001}],60000);
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({at:0,count:2,load:81,peak:125,lag:230,cpu:45,queued:3});
    expect(points[1]).toMatchObject({at:120000,cpu:null,lag:null});
  });
  it('主机负载峰值与归因同帧，平峰取后一次，历史缺失不补用邻近记录',()=>{
    const current={load:100,cpu:60,memory:50,lag:null,queued:0,running:1};
    const sample=(at:number,load:number)=>({...current,at,load,context:{at,spanMs:1000,actions:[]}});
    const items=[sample(1000,50),sample(2000,98),sample(3000,98),sample(4000,77)];
    expect(summarizePoints(items,60000)[0].context?.at).toBe(3000);
    expect(summarizePoints([...items,{...current,at:5000}],60000)[0].context).toBeUndefined();
  });
  it('独立保留回滚、去重的构建阶段及部署，过滤明细和敏感内容',()=>{
    expect(rows.map(r=>r.kind)).toEqual(['deploy','build','release','update']);
    expect(rows[0]).toMatchObject({status:'ok',project:'p'});
    expect(rows[1].end).toBeUndefined();
    expect(rows[2].status).toBe('rollback');
    expect(JSON.stringify(rows)).not.toMatch(/private|password|SQL/);
    expect(active.effective).toBe(now-8000);
  });
  it('更新失败、摘要未变化、缺少交接证据时不计算优化倍数',()=>{
    for(const patch of [{status:'failed'},{toSha:update.fromSha},{readyAt:undefined},{durationMs:6}]) {
      const events=operationEvents({selfUpdateHistory:[{...update,...patch}]} as unknown as CdsState,now);
      expect(events[0].effective).toBeUndefined();
    }
  });
  it('限制存档输入，过滤版本漂移、时间异常、未知路径和身份信息',()=>{
    const good={...visit,clientTime:visit.at,received:after,identity:'private'};
    const result=visitSummary([good,{...good,clientTime:0},{...good,received:before},{...good,at:now+1},
      {...good,route:'unknown' as 'branches'}],now-60000,now);
    expect(result.excluded).toBe(4);expect(result.rows).toEqual([visit]);
  });
  it('相邻上线间隔取两侧较短的一边，丢弃跨发布和同前缀冲突',()=>{
    const next={...active,effective:now-5000};
    const frame=comparison([active,next],active,now-100000,now);
    expect(frame.span).toBe(3000);
    const old={...visit,at:now-9500,sha:before};
    const inputs=[old,visit,{...visit,ms:2500},{...old,at:now-13000},{...visit,at:now-4000}];
    expect(visitPair(inputs,active,frame)).toEqual([[old],[visit]]);
    expect(visitPair([...inputs,{...visit,sha:after.slice(0,39)+'f'}],active,frame)[1]).toEqual([]);
  });
  it('窄屏按实际时间合并标记，不丢操作或把范围外的记录挤到边缘',()=>{
    const events=[100,101,104,330,890,1200].map(at=>({at,id:String(at)} as OpsEvent));
    const result=markers(events,100,1000,300);
    expect(result.map(r=>r.items.length)).toEqual([3,1,1]);
  });
  it('确认旧验收逐次样本可重算，保留超时，不以 0 填补或掩盖变慢',()=>{
    const values=(side:string)=>acceptance.runs.filter(r=>r.protocol==='HTTP/1.1' && r.side===side).flatMap(r=>r.elapsed);
    expect(acceptance.runs.filter(r=>!r.elapsed.length)).toHaveLength(1);
    expect(percentile(values('before'),.5)).toBe(8137);
    expect(percentile(values('after'),.5)).toBe(431);
    expect(percentile([1,3,4,5],.5)).toBe(3.5);
    expect(speed(100,125)).toBe('变慢 25.0%');
    expect(speed(null,1)).toBe('—');
  });
  it('连接或初始化失败释放客户端，并发读共享一次重试，关停等待在途连接', async () => {
    const close = vi.spyOn(MongoClient.prototype, 'close').mockResolvedValue(undefined);
    const connect = vi.spyOn(MongoClient.prototype, 'connect')
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(async function(this: MongoClient) { return this; });
    const index = vi.fn().mockRejectedValueOnce(new Error('index')).mockResolvedValue('at');
    const db = vi.spyOn(MongoClient.prototype, 'db').mockReturnValue({
      collection: () => ({createIndex:index, aggregate: () => ({toArray: async () => []})}),
    } as unknown as Db);
    try {
      const store = new OpsHistory(()=>state, 'mongodb://localhost:27017');
      expect((await store.trend('1h')).persistence).toBe('unavailable');
      expect((await store.trend('24h')).persistence).toBe('unavailable');
      expect(close).toHaveBeenCalledTimes(2);
      const reads = [store.trend('7d'),store.trend('30d')];
      const shutdown = store.close();
      expect((await Promise.all(reads)).map(x=>x.persistence)).toEqual(['stored','stored']);
      await shutdown;
      expect(connect).toHaveBeenCalledTimes(3);
      expect(close).toHaveBeenCalledTimes(3);
      expect(new Set(close.mock.contexts).size).toBe(3);
    } finally { db.mockRestore(); connect.mockRestore(); close.mockRestore(); }
  });
  it('没有外部数据库仍可读取真实进程快照，关闭停止采样，档案不可用不返伪零',async()=>{
    vi.useFakeTimers();vi.setSystemTime(now);
    const store=new OpsHistory(()=>state);
    store.start();await vi.advanceTimersByTimeAsync(31000);
    expect((await store.trend('1h')).points.reduce((n,p)=>n+p.count,0)).toBe(2);
    expect((await store.events('1h')).events).toHaveLength(4);
    await expect(store.visits('1h','browser')).rejects.toThrow();
    await store.close();await vi.advanceTimersByTimeAsync(61000);
    expect((await store.trend('1h')).points.reduce((n,p)=>n+p.count,0)).toBe(2);
  });
});

describe('运维历史的常设探针', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  function fixture() {
    const clock = vi.spyOn(Date,'now').mockReturnValue(now);
    const record = vi.fn(), findRecent = vi.fn().mockResolvedValue([]);
    const ops = new OpsHistory(()=>state,'mock',undefined,false,undefined,{record,findRecent});
    const trend = vi.fn().mockResolvedValue([]);
    const events = vi.fn().mockResolvedValue([]);
    const aggregate = vi.fn(()=>({toArray:trend}));
    const find = vi.fn(()=>({sort:()=>({limit:()=>({toArray:events})})}));
    vi.spyOn(ops as any,'connection').mockResolvedValue({collection:()=>({aggregate,find})});
    return {clock, record, findRecent, ops, trend, events, aggregate, find};
  }

  it('无需打开页面即可发现降级，并发探针共用有界读取，瞬时故障不能被紧随的恢复吞掉', async () => {
    const { ops, record, clock, trend } = fixture();
    trend.mockRejectedValueOnce(new Error('driver-secret'));
    expect(await Promise.all([ops.opsHistoryDegraded(now-1),ops.opsHistoryDegraded(now-1)])).toEqual([true,true]);
    expect(trend).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',details:{lane:'trend:1h'}}));
    expect(JSON.stringify(record.mock.calls)).not.toContain('driver-secret');
    clock.mockReturnValue(now+61_000);
    expect(await ops.opsHistoryDegraded(now-1)).toBe(true);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({action:'recovered',details:{lane:'trend:1h'}}));
    clock.mockReturnValue(now+661_000);
    expect(await ops.opsHistoryDegraded(now+61_000)).toBe(false);
    expect(record).toHaveBeenCalledTimes(2);
  });
  it('按读失败的原路径轮流复测，另一时段正常不提前恢复，保留原事件查询', async () => {
    const { ops, record, clock, trend, events, find } = fixture();
    trend.mockRejectedValue(new Error('unavailable'));
    events.mockRejectedValueOnce(new Error('unavailable'));
    expect((await ops.trend('7d')).persistence).toBe('unavailable');
    expect((await ops.events('24h')).persisted).toBe(false);
    expect((await ops.events('1h')).persisted).toBe(true);
    expect(record).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(now+61_000);
    expect(await ops.opsHistoryDegraded(now-1)).toBe(true);
    expect(record).toHaveBeenCalledTimes(2);
    clock.mockReturnValue(now+122_000);
    expect(await ops.opsHistoryDegraded(now-1)).toBe(true);
    expect(find).toHaveBeenLastCalledWith({at:{$gte:now+122_000-86400_000,$lte:now+122_000}},expect.anything());
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({action:'recovered',details:{lane:'events:24h'}}));
    trend.mockResolvedValue([]);
    clock.mockReturnValue(now+183_000);
    expect(await ops.opsHistoryDegraded(now-1)).toBe(true);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({action:'recovered',details:{lane:'trend:7d'}}));
  });
  it('重启后承接短窗口内的故障，日志组件异常也保留本进程告警', async () => {
    const { ops, record, clock, findRecent, trend } = fixture();
    findRecent.mockResolvedValueOnce([{}]);
    expect(await ops.opsHistoryDegraded(now-600_000)).toBe(true);
    expect(findRecent).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',limit:1}));
    clock.mockReturnValue(now+700_000);
    record.mockImplementation(()=>{throw Error('sink');});
    trend.mockRejectedValue(new Error('driver'));
    expect(await ops.opsHistoryDegraded(now+100_000)).toBe(true);
  });
  it('只有实际完成写回才能解除写入异常，未配置数据库不产生故障事件', async () => {
    const {ops,record,clock} = fixture();
    vi.spyOn(ops as any,'flush').mockRejectedValueOnce(new Error('offline'))
      .mockImplementationOnce(async () => { (ops as any).pending=[]; });
    await (ops as any).capture(); await (ops as any).writing;
    expect(await ops.opsHistoryDegraded(now-1)).toBe(true);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',details:{lane:'write'}}));
    clock.mockReturnValue(now+62_000);
    await (ops as any).capture(); await (ops as any).writing;
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({action:'recovered',details:{lane:'write'}}));
    const local=new OpsHistory(()=>state,undefined,undefined,false,undefined,{record});
    await local.trend('24h');await local.events('24h');
    expect(record).toHaveBeenCalledTimes(2);
  });
});
