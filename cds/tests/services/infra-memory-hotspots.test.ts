import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StateService } from '../../src/services/state.js';
import { __setLatestResourceUsageForTests, countReservedContainers, forgetConfirmedStoppedContainers,
  requestHostMemoryInventory, getInfrastructureMemory, getLatestResourceUsage, ResourceUsageSampler } from '../../src/services/resource-usage-sampler.js';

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
afterEach(()=>{vi.restoreAllMocks();__setLatestResourceUsageForTests(null);vi.useRealTimers();vi.unstubAllEnvs();});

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
    expect(getInfrastructureMemory('other')).toMatchObject({ rows:[], degraded:true });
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
    const warn = vi.spyOn(console,'warn').mockImplementation(()=>{});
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
    expect(getInfrastructureMemory('app')).toMatchObject({ rows:[], degraded:true });
    expect(getInfrastructureMemory('other')).toBeNull();
    const first = getLatestResourceUsage()?.lastIncompleteAt;
    expect(first).toBeGreaterThan(0);
    await sampler.sampleOnce();
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('infrastructure_sample_incomplete');
    expect(warn.mock.calls[0][0]).not.toMatch(/private|sample unavailable|cds-infra/);
    const degradedAt=getLatestResourceUsage()?.lastIncompleteAt;
    provider.getServiceStats.mockResolvedValue(new Map([[mysql.containerName,stat(99)],['web',stat(100)]]));
    expect((await sampler.sampleOnce())?.lastIncompleteAt).toBe(degradedAt);
    expect(getInfrastructureMemory('app')).toMatchObject({ degraded:false, rows:[{memMiB:99}] });
  });
  it('init 的固定状态库需要启动配置和运行清单双重确认，不能冒用其它项目或重复记旧名', async()=>{
    const name = 'cds-state-mongo';
    const { sampler, stats, names, provider }=setup([]);
    names.add(name);stats.set(name,stat(512));
    for(const invalid of ['', 'unrelated', 'cds-state-mongo-old']) {
      vi.stubEnv('CDS_MONGO_CONTAINER',invalid);
      await sampler.sampleOnce();
      expect(getInfrastructureMemory('app')).toBeNull();
    }
    vi.stubEnv('CDS_MONGO_CONTAINER',name);
    await sampler.sampleOnce();
    expect(provider.getServiceStats).toHaveBeenLastCalledWith(['web',name]);
    expect(getInfrastructureMemory('app')?.rows).toEqual([{system:true,label:'CDS 状态库',memMiB:512,cpuPercent:12.5}]);
    names.delete(name);await sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    const conflicting = setup([{...mysql,containerName:name},state]);
    await conflicting.sampler.sampleOnce();
    expect(getInfrastructureMemory('app')).toBeNull();
    const branch = setup([],name);
    await branch.sampler.sampleOnce();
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

describe('本机内存盘点',()=>{
  it('所有者按需扩大同一帧，保留未匹配量，不暴露名字或混入项目额度',async()=>{
    const {sampler,stats,provider}=setup();
    stats.set('unrelated',stat(750));
    expect(requestHostMemoryInventory()).toBeNull();
    expect(provider.getServiceStats).not.toHaveBeenCalled();
    const snapshot=await sampler.sampleOnce();
    expect(provider.getServiceStats).toHaveBeenCalledTimes(1);
    expect(provider.getServiceStats.mock.calls[0][0]).toContain('unrelated');
    expect(snapshot?.totals).toMatchObject({runningContainers:1,memUsedMB:200});
    const report=requestHostMemoryInventory();
    expect(report).toMatchObject({running:5,measured:5,memMiB:2153,groups:{
      branch:{running:1,memMiB:200},infrastructure:{running:2,memMiB:802},system:{running:1,memMiB:401},
      unmatched:{running:1,measured:1,memMiB:750},ambiguous:{running:0},
    }});
    expect(JSON.stringify(report)).not.toMatch(/private|unrelated|012345|mysql|mongo|web/);
    expect(requestHostMemoryInventory(report!.sampledAt + 60001)).toBeNull();
    forgetConfirmedStoppedContainers(['unrelated']);
    expect(requestHostMemoryInventory()).toBeNull();
  });

  it('限制附加目标，读数缺失时不推算容器外占用',async()=>{
    const {sampler,names,provider,stats}=setup();
    for(let i=0;i<80;i++) names.add('worker-'+i);
    stats.set('unrelated',stat(NaN));
    requestHostMemoryInventory();
    await sampler.sampleOnce();
    expect(getLatestResourceUsage()?.lastIncompleteAt).toBeGreaterThan(0);
    expect(provider.getServiceStats.mock.calls[0][0]).toHaveLength(4+64);
    expect(requestHostMemoryInventory()).toMatchObject({running:85,measured:4,differenceMiB:null,
      groups:{unmatched:{running:81,measured:0}}});
  });

  it('容器登记冲突或在取数时变动，只计一次并单列归属待核实',async()=>{
    const {sampler,provider,resources,stats}=setup([{...mysql}, {...other}],mysql.containerName);
    provider.getServiceStats.mockImplementationOnce(async()=>{resources.pop();return stats;});
    requestHostMemoryInventory();
    await sampler.sampleOnce();
    expect(requestHostMemoryInventory()?.groups.ambiguous).toMatchObject({running:2,measured:2});
  });

  it('额外目标消失时重取原分支采样并标出缺失部分',async()=>{
    const {sampler,provider}=setup([]);
    provider.getServiceStats.mockRejectedValueOnce(new Error('gone'));
    requestHostMemoryInventory();
    expect((await sampler.sampleOnce())?.totals.memUsedMB).toBe(200);
    expect(provider.getServiceStats).toHaveBeenCalledTimes(2);
    expect(requestHostMemoryInventory()).toMatchObject({running:2,measured:1,differenceMiB:null});
  });
  it('外部目标中途退出时保留原有基础设施和分支，不写入外部历史',async()=>{
    const warn = vi.spyOn(console,'warn').mockImplementation(()=>{});
    const {sampler,provider,stats}=setup([mysql]);
    provider.getServiceStats.mockRejectedValueOnce(new Error('gone'));
    requestHostMemoryInventory();
    await sampler.sampleOnce();
    expect(provider.getServiceStats.mock.calls[1][0].sort()).toEqual([mysql.containerName,'web'].sort());
    expect(getInfrastructureMemory('app')?.rows[0].memMiB).toBe(400);
    expect(requestHostMemoryInventory()).toMatchObject({running:3,measured:2,differenceMiB:null});
    expect(getLatestResourceUsage()?.lastIncompleteAt).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledOnce();
    expect(warn.mock.calls[0][0]).toContain('"baselineFallback":true');
    expect(warn.mock.calls[0][0]).not.toMatch(/gone|mysql|web|unrelated/);
    await sampler.sampleOnce();
    expect(warn).toHaveBeenCalledOnce();
    const at = getLatestResourceUsage()?.lastIncompleteAt;
    stats.set('unrelated',stat(12));
    expect((await sampler.sampleOnce())?.lastIncompleteAt).toBe(at);
    provider.getServiceStats.mockResolvedValueOnce(new Map());
    expect((await sampler.sampleOnce())?.lastIncompleteAt).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledTimes(2);
  });

});
