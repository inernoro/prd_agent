import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StateService } from '../../src/services/state.js';
import { __setLatestResourceUsageForTests, countReservedContainers, forgetConfirmedStoppedContainers,
  getInfrastructureMemory, ResourceUsageSampler } from '../../src/services/resource-usage-sampler.js';

const mysql = { projectId:'app', id:'mysql', scope:'project', dockerImage:'mysql:8', status:'running',
  containerName:'cds-infra-app-mysql', name:'private-display', env:{ PASSWORD:'private-env' } };
const state = { ...mysql, id:'cds-state-mongo', projectId:'__system__', scope:'system',
  containerName:'cds-infra-cds-state-mongo', dockerImage:'mongo' };
const other = { ...mysql, id:'other-mysql', projectId:'other', containerName:'cds-infra-other-mysql' };
const stat = (n:number) => ({ id:'0123456789ab', cpuPercent:12.45, memUsedBytes:n * 1048576 });
function setup(resources=[mysql, state, other], branchName='web') {
  const branches=[{ id:'b',projectId:'app',branch:'main',services:{web:{profileId:'web', status:'running',containerName:branchName}} }];
  const svc={getAllBranches:()=>branches,getInfraServices:()=>resources};
  const names=new Set([...resources.map(s=>s.containerName),branchName,'unrelated']);
  const stats = new Map([[branchName,stat(200)], ...resources.map((s,i)=>[s.containerName,stat(400+i)] as const)]);
  const provider={getRunningContainerNamesSnapshot:vi.fn(async()=>new Set(names)),getServiceStats:vi.fn(async(_names:string[])=>stats)};
  return { resources, stats, names, provider, sampler:new ResourceUsageSampler(svc as unknown as StateService, provider, 30_000) };
}
afterEach(()=>{__setLatestResourceUsageForTests(null);vi.useRealTimers();vi.unstubAllEnvs();});

describe('所有者资源热点中的基础设施内存',()=>{
  it('只取本项目和固定状态库，复用同一轮 Docker 采样，不改变分支记账',async()=>{
    const {sampler,provider}=setup();
    const snapshot=await sampler.sampleOnce();
    expect(provider.getServiceStats).toHaveBeenCalledOnce();
    expect(provider.getServiceStats.mock.calls[0][0].sort()).toEqual(['web',mysql.containerName,state.containerName,other.containerName].sort());
    expect(snapshot?.totals).toMatchObject({runningContainers:1,memUsedMB:200});
    expect(countReservedContainers([])).toBe(1);
    expect(JSON.stringify(snapshot)).not.toContain('mysql');
    const out=getInfrastructureMemory('app');
    expect(out?.rows).toEqual([
      {label:'CDS 状态库',system:true,memMiB:401,cpuPercent:12.5},
      {label:'mysql',system:false,memMiB:400,cpuPercent:12.5},
    ]);
    expect(out?.hostMiB).toBeGreaterThan(0);
    expect(JSON.stringify(out)).not.toMatch(/012345|private|other|cds-infra|__system__/);
    expect(getInfrastructureMemory('') ?? null).toBeNull();
    expect(getInfrastructureMemory('__system__')).toBeNull();
    expect(getInfrastructureMemory('other')?.rows.some(x=>x.memMiB===400)).toBe(false);
    expect(provider.getServiceStats).toHaveBeenCalledOnce();
  });
  it('缺测、归属冲突和非法状态库不能借名进入统计',async()=>{
    const {sampler,stats}=setup([mysql,{...mysql,projectId:'other'}, {...state,scope:'project'},other]);
    stats.set(other.containerName,stat(NaN));
    await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    expect(getInfrastructureMemory('other')).toBeNull();
    const collision=setup([mysql],mysql.containerName);
    await collision.sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
  });
  it('停止、在途改归属、未知及过期快照均不可当成实时读数',async()=>{
    vi.useFakeTimers();
    const {sampler,provider,resources,stats,names}=setup([mysql]);
    provider.getServiceStats.mockImplementationOnce(async()=>{resources[0]=other;return stats;});
    await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    resources[0]=mysql;
    provider.getServiceStats.mockImplementationOnce(async()=>{forgetConfirmedStoppedContainers([mysql.containerName]);return stats;});
    await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')?.rows).toHaveLength(1);
    forgetConfirmedStoppedContainers([mysql.containerName]);
    expect(getInfrastructureMemory('app')).toBeNull();
    names.delete(mysql.containerName);
    await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    names.add(mysql.containerName);
    await sampler.sampleOnce();
    vi.advanceTimersByTime(60_000);
    expect(getInfrastructureMemory('app')).toBeNull();
  });
  it.each(['empty','rejection'])('基础设施采样失败 %s 不能拖空原有分支数据', async mode=>{
    const { sampler, provider }=setup([mysql]);
    provider.getServiceStats.mockImplementation(async names=>{
      if (names.includes(mysql.containerName)) {
        if (mode === 'rejection') throw new Error('sample unavailable');
        return new Map();
      }
      return new Map([['web',stat(99)]]);
    });
    expect((await sampler.sampleOnce())?.totals.memUsedMB).toBe(99);
    expect(provider.getServiceStats).toHaveBeenCalledTimes(2);
    expect(provider.getServiceStats).toHaveBeenLastCalledWith(['web']);
    expect(getInfrastructureMemory('app')).toBeNull();
  });
  it('整机预算保留原盘点，未知 daemon 总量不套用主控主机分母',async()=>{
    vi.stubEnv('CDS_HOST_MEMORY_BUDGET_MB','4096');
    const {sampler,provider,names}=setup();
    await sampler.sampleOnce();
    expect(provider.getServiceStats).toHaveBeenCalledOnce();expect(provider.getServiceStats).toHaveBeenCalledWith([...names]);
    expect(getInfrastructureMemory('app')?.hostMiB).toBeNull();
  });
});
