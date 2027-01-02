import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { ContainerService, resolveEffectiveProfile } from '../../src/services/container.js';
import * as healing from '../../src/services/preview-healing.js';
import * as main from '../../src/services/main-recovery.js';
import { servingRuntime } from '../../src/services/service-runtime.js';
import { isRemoteExecutorOwned } from '../../src/services/executor-ownership.js';
import { reconcileHostRebootBranch, shouldPruneDeletedBranchStartupResidue } from '../../src/services/startup-reconcile.js';

// Exercise production startup + periodic worker, including Docker parsers, across loss of process memory.
const source = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
const derive = source.slice(source.indexOf('function reconcileBranchStatusFromServices('), source.indexOf('// ── State ──'));
const start = source.indexOf('// ── Discover and reconcile infrastructure containers');
const startup = source.slice(source.indexOf('  try {', start), source.indexOf('  // Start warm-pool scheduler', start));
const tick = source.slice(source.indexOf('  let autoInventoryBusy'), source.indexOf('  // 孤儿容器收割器的 timer'));
const script = ts.transpileModule(derive + tick + '\nreturn {tick:runAutoRestartTick,boot:async()=>{\n' + startup + '\n}};', {
  compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None},
}).outputText;

function fixture(repoRoot='/controller') {
  const starts: string[] = [], native: any[] = [];
  const sha = 'f'.repeat(40);
  const boot = Date.now() + 300_000;
  const finished = new Date(boot + 11_000).toISOString();
  const projects = ['alpha','beta'].map(id => ({id,dockerNetwork:'net-' + id, paused:false}));
  const profiles = ['web','api','worker'].map((id,i) => ({id,prebuiltImage:true,containerPort:8000+i,
    dependsOn:[['api'],['db'],['web']][i],dockerImage:'demo:sha-' + sha}));
  const infra: any[] = [];
  let branches = projects.map(({id:projectId,dockerNetwork},i) => {
    const id = projectId + '-main';
    const services: any = {};
    for (const p of [...profiles,{id:'db',containerPort:9000}]) {
      const containerName = 'cds-' + id + '-' + p.id, hostPort = 17000 + native.length;
      const db = p.id === 'db', Id = (native.length+1).toString(16).repeat(64);
      native.push({Id, Name:'/'+containerName, ref:profiles[0].dockerImage, Image:'sha256:'+Id, Mounts:[],
        status:'running',started:new Date(Date.now()-60_000).toISOString(),health:'healthy',ports:{[p.containerPort+'/tcp']:[{HostPort:String(hostPort)}]},
        labels:{'cds.type':db?'infra':'app','cds.managed':'true','cds.instance':'host','cds.project.id':projectId,'cds.network':dockerNetwork,
          ...(db?{'cds.service.id':'db'}:{'cds.profile.id':p.id,'cds.branch.id':id})}});
      if (db) infra.push({...p,status:'running',containerName,hostPort,projectId});
      else services[p.id] = {profileId:p.id,status:'running',containerName,hostPort,deployedImage:profiles[0].dockerImage,deployedMode:'custom'};
    }
    return {projectId,id,branch:'main',status:'running',services,worktreePath:'/checkout',
      ...(i ? {lastStopSource:'cds',lastStoppedAt:new Date(Date.now()-120_000).toISOString()}
        : {ciImageStatus:'failed',ciTargetSha:sha})};
  });
  let exit = 255;
  const apps = native.filter(n=>n.labels['cds.type']==='app');
  let durable = '', busy = false, dbReady = true;
  const ok = (stdout:string) => ({exitCode:0,stdout,stderr:''});
  const shell = {
    async exec(cmd:string) {
      if (cmd.startsWith('docker ps')) {
        const app = cmd.includes('cds.type=app');
        return ok(native.filter(n=>n.labels['cds.type']===(app?'app':'infra')).map(n=>
          [n.Name.slice(1),n.status,Object.entries(n.labels).map(k=>k.join('=')).join(','),n.Id].join('|')).join('\n'));
      }
      if (cmd.includes('.Name}}|{{.State.ExitCode')) return ok(apps.filter(n=>n.status==='exited').map(n=>n.Name+'|'+exit+'|false|'+finished).join('\n'));
      const n = native.find(n=>cmd.endsWith(' '+n.Id) || cmd.endsWith(' '+n.Name.slice(1)));
      if (!n) throw Error(cmd);
      if (cmd.startsWith('docker container inspect')) return ok(JSON.stringify(n));
      return ok([n.Id,n.Name,n.status,exit,false,finished,...['managed','type','instance','project.id','branch.id','profile.id'].map(k=>n.labels['cds.'+k])].join('|'));
    },
    async execOwnedOperation(cmd:string,{beforeStart}:any) {
      beforeStart();
      const n = apps.find(n=>cmd==='docker start '+n.Id);
      if (!n || n.status==='running') throw Error('unexpected command');
      starts.push(n.Name); n.status='running';
      return ok(n.Id);
    },
  };
  const stateService = {
    getCacheRepoRoot:()=>repoRoot,getAllBranches:()=>branches, getBranch:(id:string)=>branches.find(b=>b.id===id),
    getProject:(id:string)=>projects.find(p=>p.id===id),getProjects:()=>projects,
    getInfraServices:()=>infra,getInfraServicesForProject:(id:string)=>infra.filter(d=>d.projectId===id),
    getEffectiveProfilesForBranch:(b:any)=>profiles.map(p=>({...p,projectId:b.projectId})),
    resolvePublishedProfileStorage:(_:any,p:any)=>p,storageBirthRequirements:()=>({}),
    getDeploymentRuns:()=>busy?[{status:'running'}]:[],getReleaseRuns:()=>[],
    incrementBranchStat:vi.fn(),save:vi.fn(),flush:async()=>{durable=JSON.stringify(branches);},appendActivityLog:vi.fn(),
  };
  const deps = {
    ...main,...healing,shell,stateService,resolveEffectiveProfile,servingRuntime,isRemoteExecutorOwned,
    reconcileHostRebootBranch,shouldPruneDeletedBranchStartupResidue,os:{uptime:()=>Math.max(0,(Date.now()-boot)/1000)},
    containerService:Object.assign(Object.create(ContainerService.prototype),{shell,
      waitForReadiness:async(port:number)=>dbReady || !infra.some(d=>d.hostPort===port)}),
    config:{mode:'scheduler',repoRoot:'/runtime-override'},shutdownInProgress:false,isSelfUpdateDraining:()=>false,
    isPreviewInstance:()=>false,migratedProfile:(p:any)=>p,computeCdsInstanceId:()=>'host',DEPLOYMENT_RUN_TERMINAL_STATUSES:new Set(),
    branchOperationCoordinator:{getActiveOperations:()=>[]},beginBackgroundBranchOperation:()=>({assertCurrent:vi.fn()}),
    completeBackgroundBranchOperation:vi.fn(),activeServerEventLogStore:{record:vi.fn()},branchEvents:{emitEvent:vi.fn()},
    archiveBranchContainerLogs:vi.fn(),saveBranchStop:vi.fn(),nowIso:()=>new Date().toISOString(),logStartupStage:vi.fn(),reconcileStaleDeployDispatches:()=>[],
    dispatchRecoveredWebhookDeploys:vi.fn(),lastSuccessfulStartMs:new Map(),console:{log:vi.fn(),error:vi.fn(),warn:vi.fn()},
  };
  const worker = () => new Function(...Object.keys(deps),script)(...Object.values(deps));
  function legacy() {
    const db=native.find(n=>n.Name==='/cds-alpha-main-db');
    delete db.labels['cds.instance'];
    db.networks={'net-alpha':{NetworkID:'b'.repeat(64)}};
    db.Mounts=[{Type:'volume',Name:'test-data',Destination:'/data',Source:'/volumes/test-data/_data',RW:true}];
    return db;
  }
  return {apps,starts,projects,legacy,infra,get branches(){return branches;},boot,worker,
    busy:(value:boolean)=>busy=value,db:(value:boolean)=>dbReady=value,
    exitCode:(code:number)=>exit=code,
    async reboot(crashOnly=false) {
      await worker().tick();
      await worker().tick();
      branches=JSON.parse(durable);
      if (crashOnly) { exit=1; apps[1].status='exited'; }
      else for (const n of apps) n.status='exited';
      vi.spyOn(Date,'now').mockReturnValue(boot+45_000);
      await worker().boot();
    }};
}

describe('持久化运行证据与主机重启恢复',()=>{
  it('缺实例标签的旧基础设施只读核验，登记后原容器就绪可恢复应用',async()=>{
    const t=fixture(),db=t.legacy(), snapshot=structuredClone(db);
    try {
      await t.reboot();
      await t.worker().tick();
      expect(t.starts).toHaveLength(6);
      expect(db).toEqual(snapshot);
      expect(t.infra.some(d=>d.containerId)).toBe(false);
    } finally {vi.restoreAllMocks();}
  });
  it.each(['冲突实例','空实例','替换容器','网络变化','挂载变化','未就绪','无响应'])('旧基础设施登记后%s，隔离该项目',async problem=>{
    const t=fixture(),db=t.legacy();
    try {
      await t.reboot();
      if (problem==='冲突实例') db.labels['cds.instance']='other';
      if (problem==='空实例') db.labels['cds.instance']='';
      if (problem==='替换容器') db.Id='d'.repeat(64);
      if (problem==='网络变化') db.networks['net-alpha'].NetworkID='a'.repeat(64);
      if (problem==='挂载变化') db.Mounts[0].Name='changed';
      if (problem==='未就绪') db.health='starting';
      if (problem==='无响应') t.db(false);
      await t.worker().tick();
      expect(t.starts.filter(n=>n.includes('alpha'))).toEqual([]);
      expect(t.branches[0].services.api.previewRecovery.phase).toBe('backoff');
      if (problem!=='无响应') expect(t.starts).toHaveLength(3);
    } finally {vi.restoreAllMocks();}
  });
  it('拒绝登记冲突基础设施、缺实例标签的应用和缺实际网络的依赖',async()=>{
    const t=fixture(),db=t.legacy();
    db.labels['cds.instance']='other';
    delete t.apps[0].labels['cds.instance'];
    await t.worker().tick();
    expect(t.branches[0].services.api.containerId).toBeUndefined();
    expect(t.branches[0].services.web.containerId).toBeUndefined();
    delete db.labels['cds.instance']; db.networks={};
    await t.worker().tick();
    expect(t.branches[0].services.api.containerId).toBeUndefined();
  });
  it('两个项目六个无 ID 既有应用，先恢复依赖，重复盘点不重复启动',async()=>{
    const t=fixture();
    try {
      await t.reboot();
      for (const b of t.branches) {
        expect(b.status).toBe('error');
        for (const s of Object.values<any>(b.services)) expect(main.proofFor(b as any,s)?.id).toMatch(/^[a-f0-9]{64}$/);
      }
      await t.worker().tick();
      await t.worker().tick();
      expect(t.starts).toEqual(['alpha','beta'].flatMap(id=>['api','web','worker'].map(p=>'/cds-'+id+'-main-'+p)));
      expect(t.branches.map(b=>b.status)).toEqual(['running','running']);
    } finally {vi.restoreAllMocks();}
  });
  it('已登记服务普通崩溃后重启控制面，保留原崩溃归因与自动恢复',async()=>{
    const t=fixture();
    try {
      await t.reboot(true);
      expect(t.branches[0].lastStopSource).toBe('crash');
      await t.worker().tick();
      await t.worker().tick();
      expect(t.starts).toEqual(['/cds-alpha-main-api']);
      expect(t.branches[0].services.api.previewRecovery.phase).toBe('observing');
      expect(t.branches[0].status).toBe('running');
    } finally {vi.restoreAllMocks();}
  });
  it('兄弟服务崩溃改写停止时间后，未重新登记也能跨主机重启恢复',async()=>{
    const t=fixture();
    try {
      await t.reboot(true);
      expect(t.branches[0].lastStopSource).toBe('crash');
      t.exitCode(255);
      for (const n of t.apps.slice(0,3)) n.status='exited';
      await t.worker().boot();
      await t.worker().tick();
      expect(t.starts).toEqual(['api','web','worker'].map(p=>'/cds-alpha-main-'+p));
    } finally {vi.restoreAllMocks();}
  });
  it('主机恢复后应用再次崩溃，依赖不可用时禁止重启，恢复后才可重试',async()=>{
    const t=fixture();
    try {
      await t.reboot();
      await t.worker().tick();
      expect(t.starts).toHaveLength(6);
      t.exitCode(1); t.apps[1].status='exited'; t.db(false);
      await t.worker().tick();
      expect(t.starts).toHaveLength(6);
      expect(t.branches[0].services.api.previewRecovery.phase).toBe('backoff');
      t.db(true);
      vi.spyOn(Date,'now').mockReturnValue(t.boot+150_000);
      await t.worker().tick();
      expect(t.starts.slice(6)).toEqual(['/cds-alpha-main-api']);
    } finally {vi.restoreAllMocks();}
  });
  it('运行仓库根覆盖不改变缓存根，旧目录只允许精确目录表或原业务声明，部分替换后的在役兄弟服务也可登记',async()=>{
    const root=fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()),'.boot-test-'));
    try {
      const repo=path.join(root,'Demo_Host'),base=path.join(repo,'.cds-cache','demo-host');
      const t=fixture(repo);
      for (const [index,n] of t.apps.slice(3).entries()) {
        const kind=index===1?'pip':'pnpm';
        fs.mkdirSync(path.join(base,kind),{recursive:true});
        n.Mounts=[{Type:'bind',Source:path.join(base,kind),Destination:kind==='pip'?'/root/.cache/pip':'/pnpm/store',RW:true}];
        n.started=new Date(Date.parse(t.branches[1].lastStoppedAt!)+(index===1?-70000:1000)).toISOString();
      }
      t.apps[1].Mounts=[{...t.apps[3].Mounts[0],Destination:'/unexpected'}];
      await t.reboot();
      expect(t.branches[0].services.api.containerId).toBeUndefined();
      await t.worker().tick();
      expect(t.starts).toEqual(['api','web','worker'].map(p=>'/cds-beta-main-'+p));
    } finally {vi.restoreAllMocks();fs.rmSync(root,{recursive:true,force:true});}
  });
  it('非主干、归档、用户停机、旧 CI 与运行版本不一致或无明确重启证据时不恢复',async()=>{
    const t=fixture();
    const b=t.branches[0],s=b.services.web;
    for (const patch of [{branch:'topic'},{archive:{}},{lastStopSource:'user'},{ciTargetSha:'a'.repeat(40)}]) {
      expect(main.mainCandidate({...b,...patch} as any,s)).toBe(false);
    }
    for (const patch of [{exitCode:0},{exitCode:137},{oomKilled:true},{finishedAt:new Date(t.boot-130000).toISOString()}]) {
      expect(main.bootExit({containerName:'demo',running:false,exitCode:255,oomKilled:false,
        finishedAt:new Date(t.boot).toISOString(),...patch},t.boot,t.boot-400000)).toBe(false);
    }
  });
  it('依赖未就绪、发布在途、用户停用及项目暂停不拉起，失败预算跨进程保留',async()=>{
    const t=fixture();
    try {
      await t.reboot();
      t.busy(true);
      await t.worker().tick();
      t.busy(false);
      t.projects[1].paused=true;
      t.db(false);
      for (const elapsed of [60,100,180,300]) {
        vi.spyOn(Date,'now').mockReturnValue(t.boot+elapsed*1000);
        await t.worker().tick();
      }
      expect(t.branches[0].services.api.previewRecovery).toMatchObject({attempts:3,phase:'failed'});
      t.projects[1].paused=false;
      Object.assign(t.branches[1],{lastStopSource:'user',lastStoppedAt:new Date(t.boot).toISOString()});
      t.db(true);
      await t.worker().tick();
      expect(t.starts).toEqual([]);
    } finally {vi.restoreAllMocks();}
  });
  it('同名异主、端口漂移、挂载变化、远端归属均拒绝启动',async()=>{
    const t=fixture();
    try {
      await t.reboot();
      t.apps[1].labels['cds.project.id']='other';
      t.apps[0].ports={};
      t.apps[2].Mounts.push({Type:'bind',Source:'/other'});
      Object.assign(t.branches[1],{executorId:'remote'});
      await t.worker().tick();
      expect(t.starts).toEqual([]);
    } finally {vi.restoreAllMocks();}
  });
});
