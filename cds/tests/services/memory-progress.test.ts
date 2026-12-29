import { OpsHistory } from '../../src/services/ops-history.js';
import { BSON } from 'mongodb';
import policy from '../lint/storage/policy.json';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { __setLatestResourceUsageForTests } from '../../src/services/resource-usage-sampler.js';
import type { BranchEntry } from '../../src/types.js';
import { collectMemoryStarts, memoryTimeline, readMemoryProgress, type MemoryHistory } from '../../src/services/memory-progress.js';
import { deploymentPhaseBudget } from '../../src/services/deployment-phase-budget.js';
import { hasMemorySnapshot, validSleepEstimate, hasMemoryHistory, type MemoryReport } from '../../src/shared/memory-progress.js';

it('旧版本、空响应和损坏的历史不伪装成零排队，负预算和未知内存均是合法读数', () => {
  const report: MemoryReport = {now:100, projects:1, current:{
    waiting:0, unknown:0, longestMs:0, measured:0, running:null, sampledAt:null, serviceMiB:null,
    budget:{ scope:'host', headroomMiB:-3, limitMiB:200 } },
    timeline:{ from:10,to:100,bucketMs:10,persistence:'stored',truncated:false, limited:false, lastCooling:null,
      points:[{at:10,samples:0,waitingSamples:0,cooled:0,peak:null,freeMin:null,rssPeak:null}] } };
  expect(hasMemorySnapshot(report)).toBe(true);
  expect(hasMemoryHistory(report.timeline)).toBe(true);
  for (const v of [{},undefined,null,{current:{}},{...report,current:{...report.current,waiting:'0'}}])
    expect(hasMemorySnapshot(v as MemoryReport)).toBe(false);
  for (const t of [null,{}, {points:'none'}, {...report.timeline,points:[null]},
    {...report.timeline,lastCooling:{at:10,before:{waiting:{}},after:null}}, {...report.timeline,to:10}]) {
    expect(hasMemoryHistory(t as MemoryReport['timeline'])).toBe(false);
  }
});
import type { QueuedPhase } from '../../src/services/deployment-admission.js';

const at=Date.parse('2026-12-28T09:00:00Z');
const waiting:QueuedPhase={projectId:'one',reason:'memory-headroom',enqueuedAt:at,
  memory:{availableMB:1000,requiredMB:1536,requestedMB:512,reservedMB:0,headroomMB:1024,deficitMB:536}};
const other={...waiting,projectId:'secret'};
const start=collectMemoryStarts([waiting,other,{...waiting,memory:undefined},{...waiting,reason:'pid-headroom'}]);
const history:MemoryHistory={from:at,to:at+120000,persistence:'stored',truncated:false,frames:[
  {at,freeRam:256,rss:411},{at:at+30000,freeRam:286,rss:422},
  {at:at+60000,memoryStarts:start,freeRam:297,rss:420},
  {at:at+60000,memoryStarts:start},{at:at+90000,memoryStarts:[]},{at:at+120000,memoryStarts:start},
]};
const receipt={cause:'startup',result:'cooled',at:new Date(at+13000).toISOString(),operationId:'test-private',reason:'private'};
const branches=[{id:'first',projectId:'one',previewReclaims:[receipt,receipt,{...receipt,result:'pending'}]},
  {id:'secret-branch',projectId:'secret',previewReclaims:[receipt]}] as unknown as BranchEntry[];

afterEach(()=>{vi.restoreAllMocks();__setLatestResourceUsageForTests(null);});
describe('持续优化中的内存证据',()=>{
  it('按 BSON 上界限制采样，项目过多或标识过长必须报告缺测',()=>{
    const queue=Array.from({length:24},(_,i)=>({...waiting, projectId:'中'.repeat(31)+String(i).padStart(3,'0')}));
    const groups=collectMemoryStarts(queue);
    expect(groups).toHaveLength(24);
    const memoryStarts=groups!.map(row=>({...row,services:Number.MAX_SAFE_INTEGER,unknown:Number.MAX_SAFE_INTEGER}));
    const max=policy['Mongo.src/services/ops-history.ts#memoryFrames.1'].maxBytes;
    expect(BSON.calculateObjectSize({memoryStarts})-BSON.calculateObjectSize({})).toBeLessThanOrEqual(max);
    expect(collectMemoryStarts([...queue,queue[0]])?.[0].services).toBe(2);
    expect(collectMemoryStarts([...queue,waiting])).toBeNull();
    expect(collectMemoryStarts([{...waiting,projectId:'中'.repeat(33)}])).toBeNull();
    const data=memoryTimeline({...history,frames:[{at,memoryStarts:null}]},'1h',new Set(['one']),true,false,[]);
    expect(data.truncated).toBe(true);
    expect(data.points[0]).toMatchObject({samples:0,peak:null});
  });
  it('只记内存等待，区分指标未知和已确认的缺口，不将历史空白当成零',()=>{
    expect(start).toEqual([{project:'one',services:2,unknown:1},{project:'secret',services:1,unknown:0}]);
    const data=memoryTimeline(history,'1h',new Set(['one']),true,false,branches);
    expect(data.points).toHaveLength(2);
    expect(data.points[0]).toMatchObject({peak:null,samples:0,cooled:1,freeMin:256,rssPeak:422});
    expect(data.points[1]).toMatchObject({peak:2,samples:2,waitingSamples:1,cooled:0});
  });
  it('只统计获授权的项目，不泄露其他项目、主机、任务内容和分支标识',()=>{
    const data=memoryTimeline(history,'1h',new Set(['one']),false,false,branches);
    expect(data.points[0]).toMatchObject({cooled:1,freeMin:null,rssPeak:null});
    expect(JSON.stringify(data)).not.toMatch(/secret|private|first|411|422/);
    expect(data.points[1].peak).toBe(2);
  });
  it('休眠前后取各自最近的真实读数，缺读数和超过两分钟的记录不补零',()=>{
    const input={...history,frames: [...history.frames].reverse()};
    const data=memoryTimeline(input,'1h',new Set(['one']),true,false,branches);
    expect(data.lastCooling).toMatchObject({at:at+13000,before:{freeMiB:256,waiting:null},after:{freeMiB:286,waiting:null}});
    const missed=memoryTimeline({...history,to:at+400000,frames:[{at:at+201000,memoryStarts:[]}]},'1h',new Set(['one']),true,false,branches);
    expect(missed.lastCooling).toMatchObject({before:null,after:null});
    const project=memoryTimeline(history,'1h',new Set(['one']),false,false,branches);
    expect(project.lastCooling).toEqual({at:at+13000,before:null,after:{at:at+60000,waiting:2,freeMiB:null}});
  });
  it('统计读数覆盖数，只有缺测时合计为未知，容器外内存不落入项目',async()=>{
    const read = (measured:number,used:number,age=0)=>{
      __setLatestResourceUsageForTests({sampledAt:Date.now()-age,intervalMs:30000,
        projects:[{projectId:'one',memUsedMB:used,runningContainers:4,measuredMemoryContainers:measured},
          {projectId:'other',memUsedMB:7999,runningContainers:1,measuredMemoryContainers:1}]} as any);
      return readMemoryProgress(['one'],false,false,()=>[],'now');
    };
    expect((await read(0,0)).current).toMatchObject({serviceMiB:null,measured:0,running:4});
    expect((await read(2,130)).current).toMatchObject({serviceMiB:130,measured:2,running:4});
    expect((await read(2,130,61000)).current).toMatchObject({serviceMiB:null,sampledAt:null});
  });
  it('休眠估算仅在系统授权者展开后按可见项目执行，坏的估算不影响实时队列和历史',async()=>{
    const summary = {status:'enabled',tickSeconds:60,
      tiers:[{waitSeconds:0,idleSeconds:3600,candidates:1,measured:1,observedMiB:1400}]} as const;
    const sleepEstimate = vi.fn(()=>structuredClone(summary));
    const read=(owner:boolean,period:'now'|'24h')=>readMemoryProgress(['one'],owner,false,()=>branches,
      period,{memoryFrames:async()=>history},{sleepEstimate} as never);
    expect((await read(true,'now')).current).not.toHaveProperty('sleep');
    expect((await read(false,'24h')).current).not.toHaveProperty('sleep');
    expect(sleepEstimate).not.toHaveBeenCalled();
    const result = await read(true,'24h');
    expect(sleepEstimate).toHaveBeenCalledWith(new Set(['one']), expect.any(Function));
    expect(result.current.sleep).toEqual(summary);
    expect(validSleepEstimate(result.current.sleep)).toBe(true);
    sleepEstimate.mockImplementationOnce(()=>{ throw new Error('bad inventory'); });
    const partial = await read(true,'24h');
    expect(partial.current.sleep).toBeNull();
    expect(hasMemorySnapshot(partial)).toBe(true);
    expect(partial.timeline).toEqual(result.timeline);
    for(const broken of [
      {...summary,tiers:[]}, {...summary,status:'unknown'},
      {...summary,tiers:[{...summary.tiers[0],measured:0}]},
      {...summary,tiers:[{...summary.tiers[0],observedMiB:-1}]},
      {...summary,tiers:[summary.tiers[0],summary.tiers[0]]},
    ]) {
      expect(validSleepEstimate(broken as never)).toBe(false);
      expect(hasMemorySnapshot({...result,current:{...result.current,sleep:broken}} as never)).toBe(true);
    }
  });

  it('首屏不查历史，权限过滤后显示采集异常，切换时段才拉对应样本',async()=>{
    const memoryFrames=vi.fn(async()=>history);
    vi.spyOn(deploymentPhaseBudget,'startQueueSnapshot').mockReturnValue([waiting,{...waiting,memory:undefined},other]);
    const info=await readMemoryProgress(['one'],false,false,()=>branches,'now',{memoryFrames});
    expect(memoryFrames).not.toHaveBeenCalled();
    expect(info.timeline).toBeNull();
    expect(info.current).toMatchObject({waiting:2,unknown:1,serviceMiB:null});
    expect(info.current).not.toHaveProperty('budget');
    const details=await readMemoryProgress(['one'],true,false,()=>branches,'24h',{memoryFrames});
    expect(memoryFrames).toHaveBeenCalledWith('24h');
    expect(details.current).toMatchObject({minDeficitMiB:536,waiting:2});
  });
});

describe('内存历史读写健康', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('降级只写固定信号，无人打开页面也复查失败时段，其他时段的成功不能清除故障', async () => {
    const clock = vi.spyOn(Date,'now').mockReturnValue(at);
    const record = vi.fn();
    const ops = new OpsHistory(()=>({} as never),'mock',undefined,false,undefined,{record});
    const toArray = vi.fn().mockRejectedValue(new Error('driver-secret'));
    const find = vi.fn(()=>({sort:()=>({limit:()=>({toArray})})}));
    vi.spyOn(ops as any,'connection').mockResolvedValue({collection:()=>({find,aggregate:()=>({toArray:async()=>[]})})});
    expect((await ops.memoryFrames('7d')).persistence).toBe('unavailable');
    clock.mockReturnValue(at+20_000);
    expect(await ops.opsHistoryDegraded(at-600_000)).toBe(true);
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',details:{lane:'memory:7d'}}));
    expect(JSON.stringify(record.mock.calls)).not.toContain('driver-secret');
    toArray.mockResolvedValue([]);
    await ops.memoryFrames('1h');
    expect(record).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(at+90_000);
    expect(await ops.opsHistoryDegraded(at-600_000)).toBe(true);
    expect(record).toHaveBeenLastCalledWith(expect.objectContaining({action:'recovered',details:{lane:'memory:7d'}}));
    expect(find).toHaveBeenLastCalledWith({_id:{$gte:at+90_000-7*86400_000,$lt:at+90_000}},expect.anything());
    clock.mockReturnValue(at+800_000);
    expect(await ops.opsHistoryDegraded(at+100_000)).toBe(false);
    expect(record).toHaveBeenCalledTimes(2);
  });
  it('重启读最近事件，短暂写入中不误报，逾期缓冲显式降级', async () => {
    const record = vi.fn(),findRecent = vi.fn().mockResolvedValue([{}]);
    vi.spyOn(Date,'now').mockReturnValue(at);
    const ops = new OpsHistory(()=>({} as never),'mock',undefined,false,undefined,{ record,findRecent });
    vi.spyOn(ops as any,'connection').mockResolvedValue({
      collection:()=>({aggregate:()=>({toArray:async()=>[]}),find:()=>({sort:()=>({limit:()=>({toArray:async()=>[]})})})})});
    expect(await ops.opsHistoryDegraded(at-600_000)).toBe(true);
    expect(findRecent).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',limit:1}));
    (ops as any).pending=[{at:at-30}];
    expect((await ops.memoryFrames('24h')).persistence).toBe('buffering');
    expect(record).not.toHaveBeenCalled();
    (ops as any).pending=[{at:at-90_000}];
    expect((await ops.memoryFrames('7d')).persistence).toBe('unavailable');
    expect(record).toHaveBeenCalledWith(expect.objectContaining({action:'degraded',details:{lane:'write'}}));
  });
});

describe('持续优化仅在有回执时标记实际休眠来源', () => {
  const iso = (sec: number) => new Date(at + sec * 1000).toISOString();
  const request = { ...receipt, at: iso(34), operationId: 'private-api', cause: 'api' };
  const automatic = { ...receipt, at: iso(61), operationId: 'auto-id' };
  const event = (cause: string, sec: number) => ({ ...receipt, cause, operationId: 'private-' + cause, at: iso(sec) });
  const branch = (rows: unknown[], projectId = 'one', id = 'private-branch', mirror = false) =>
    ({ projectId, id, previewReclaims: rows, ...(mirror ? { mirror: {} } : {}) }) as unknown as BranchEntry;
  const view = (branches: BranchEntry[], host = true) =>
    memoryTimeline(history, '1h', new Set(['one']), host, false, branches);

  it('同一笔操作重复回执只计一次。保留原来的内存统计和时间对，分开显示手动与接口请求', () => {
    const t = view([branch([request, request, automatic, event('manual', 71), event('idle', 80),
      event('disk', 81), event('capacity', 82)])]);
    expect(t.points[0]).toMatchObject({ cooled: 0, otherCooling: { api: 1 } });
    expect(t.points[1]).toMatchObject({ cooled: 1, otherCooling: { manual: 1, idle: 1, disk: 1, capacity: 1 } });
    expect(t.lastCooling?.at).toBe(at + 61_000);
    expect(t.lastOtherCooling).toEqual({
      at: at + 82_000, cause: 'capacity',
      before: { at: at + 60_000, freeMiB: 297, waiting: 2 },
      after: { at: at + 90_000, freeMiB: null, waiting: 0 },
    });
    expect(hasMemoryHistory(t)).toBe(true);
    expect(JSON.stringify(t)).not.toContain('private');
  });
  it('按实际分支去重，原有自动口径优先，未确认、镜像、无权及边界外记录不计入', () => {
    const t = view([
      branch([request, { ...request, result: 'cancelled' }, { ...automatic, cause: 'api' }, automatic, event('manual', 120),
        event('idle', -1), event('untrusted', 95), { ...event('capacity', 20), result: 'pending' }]),
      branch([request], 'one', 'private-2'),
      branch([event('idle', 69)], 'other', 'secret'),
      branch([event('disk', 50)], 'one', 'private-mirror', true),
    ], false);
    expect(t.points[0]).toMatchObject({ cooled: 0, otherCooling: { api: 2 } });
    expect(t.points[1].otherCooling).toBeUndefined();
    expect(t.points[1].cooled).toBe(1);
    expect(t.lastOtherCooling).toMatchObject({ at: at + 34_000, cause: 'api', before: null, after: { freeMiB: null, waiting: 2 } });
    expect(JSON.stringify(t)).not.toMatch(/private|untrusted|secret|297|286/);
  });
  it('只有接口休眠、无主机帧时也保留事件，两边均为缺测，不能记作自动回收', () => {
    const t = memoryTimeline({ ...history, frames: [] }, '1h', new Set(['one']), true, true, [branch([request])]);
    expect(t.points).toHaveLength(1);
    expect(t.points[0]).toMatchObject({ samples: 0, cooled: 0, peak: null, otherCooling: { api: 1 } });
    expect(t.lastCooling).toBeNull();
    expect(t.lastOtherCooling).toEqual({ at: at + 34_000, cause: 'api', before: null, after: null });
  });
  it('旧控制面无需提供新字段，坏计数或未知原因不能被渲染为有效测量', () => {
    const t = view([branch([automatic])]);
    expect(hasMemoryHistory(t)).toBe(true);
    for (const invalid of [[], { manual: -1 }, { requests: 1 }, { api: 1.5 }, { capacity: null }]) {
      expect(hasMemoryHistory({ ...t, points: [{ ...t.points[0], otherCooling: invalid }] } as any)).toBe(false);
    }
    expect(hasMemoryHistory({ ...t, lastOtherCooling: { ...t.lastCooling, cause: 'bad' } } as any)).toBe(false);
  });
});
