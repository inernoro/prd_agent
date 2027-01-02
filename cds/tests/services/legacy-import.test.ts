import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { createCacheRouter } from '../../src/routes/cache.js';
import { computeCdsInstanceId } from '../../src/services/orphan-container-reaper.js';
import { checkConsumers, importLegacyData, scanData } from '../../src/services/legacy-import.js';
import { activeImports, legacySource, migratedProfile, type ImportOwner } from '../../src/services/legacy-data.js';
import { inspectStoragePlan, profileStoragePlan, renderStoragePlan } from '../../src/services/deployment-storage-plan.js';
import { assertProfileStorageBoundary } from '../../src/services/deployment-storage-boundary.js';

const docker = vi.hoisted(()=>vi.fn());
vi.mock('node:child_process',async original=>({...await original<any>(),execFileSync:docker}));
let root: string, repo: string, source: string, labels: Record<string,string>, volume: any;
const owner = {instanceId:'unit',projectId:'alpha',serviceId:'media'};
const target='/data/assets';
let status:string;
const consumer = () => ({id:'a'.repeat(64),status,labels,
  mounts:[{Type:'bind',Source:source,Destination:target,RW:true}]});
const run = (action:string,token?:string,o:ImportOwner=owner) => importLegacyData(action,o,repo,source,target,token);
const plan = (branch:string,projectId='alpha') => {
  const entry = {id:branch,projectId,worktreePath:repo};
  const p = migratedProfile({id:'media',projectId,prebuiltImage:true,
    cacheMounts:[{kind:'volume',containerPath:target,hostPath:'payload'}]} as any,entry,'unit');
  assertProfileStorageBoundary(p,repo);
  return profileStoragePlan(entry,p,{storageInstanceId:'unit'});
};

beforeEach(()=>{
  root=fs.mkdtempSync(path.join(fs.realpathSync(process.cwd()),'.import-test-'));
  repo=path.join(root,'Demo_Host');
  source=path.join(repo,'.cds-cache','demo-host','payload');
  fs.mkdirSync(source,{recursive:true});
  fs.writeFileSync(path.join(source,'item'),Buffer.from([1,0,7]));
  const instance=computeCdsInstanceId(repo);
  labels={'cds.type':'app','cds.managed':'true','cds.project.id':'alpha','cds.instance':instance,
    'cds.profile.id':'media','cds.branch.id':'one'};
  status='running';
  volume=undefined;
  // Redirect all host I/O into a fresh synthetic tree. No Docker, root, or listeners.
  vi.spyOn(process,'getuid').mockReturnValue(0);
  vi.stubGlobal('process',new Proxy(process,{get:(obj,k)=>k==='platform'?'linux':Reflect.get(obj,k)}));
  const map=(f:string)=>typeof f==='string' && (f==='/var'||f.startsWith('/var/')) ? root+f : f;
  for (const key of ['mkdirSync','rmdirSync','writeFileSync','readdirSync','renameSync','readFileSync','realpathSync','lstatSync'] as const) {
    const original=fs[key] as Function;
    vi.spyOn(fs,key).mockImplementation(((f:string,...args:any[])=>{
      if (f==='/proc/self/mountinfo') return '';
      if (key==='renameSync') args[0]=map(args[0]);
      const value=original(map(f),...args);
      if (map(f)!==f && key==='lstatSync') value.uid=0;
      return map(f)!==f && key==='realpathSync' ? f : value;
    }) as any);
  }
  docker.mockImplementation((_cmd,args)=>{
    const [kind,sub]=args.slice(2);
    if(kind==='info') return JSON.stringify(['daemon',root]);
    if(kind==='ps') return consumer().id;
    if(kind==='container') return JSON.stringify(Object.values(consumer()));
    if(kind==='volume' && sub==='ls') return volume?.Name || '';
    if(kind==='volume' && sub==='create') {
      const Name=args.at(-1);
      volume={Name,Driver:'local',Options:null,CreatedAt:new Date().toISOString(),Mountpoint:path.join(root,'volumes',Name,'_data'),
        Labels:Object.fromEntries(args.filter((s:string)=>s.startsWith('cds.')).map((s:string)=>s.split('=')))};
      fs.mkdirSync(volume.Mountpoint,{recursive:true});
      return Name;
    }
    if (kind==='volume' && sub==='inspect') return JSON.stringify([volume]);
    throw Error('unexpected command');
  });
});
afterEach(()=>{
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  fs.rmSync(root,{recursive:true,force:true});
});

describe('管理员离线导入旧目录',()=>{
  it('运行根只控制实例标签，缓存目录仍由原始仓库根确定',()=>{
    const runtime=path.join(root,'runtime');
    expect(fs.existsSync(runtime)).toBe(false);
    labels['cds.instance']=computeCdsInstanceId(runtime);
    expect(()=>run('plan')).toThrow();
    expect(importLegacyData('plan',owner,repo,source,target,undefined,runtime)).toMatchObject({files:1,active:false});
  });
  it('分支独有服务与覆盖声明阻止缓存清理、导出和导入，无需监听端口',async()=>{
    const stateService={getBuildProfiles:()=>[],getState:()=>({branches:{
      demo:{extraProfiles:[{cacheMounts:[{hostPath:source}]}],profileOverrides:{api:{cacheMounts:[{hostPath:'other'}]}}}
    }})};
    const shell={exec:vi.fn()};
    const router=createCacheRouter({stateService,shell} as any);
    for (const name of ['payload','other']) for (const op of ['purge','export','import']) {
      const handle=router.stack.find(layer=>layer.route?.path==='/cache/'+op)!.route!.stack[0].handle;
      const res={status:vi.fn().mockReturnThis(),json:vi.fn()};
      await handle({query:{name},pause:vi.fn(),resume:vi.fn()} as any,res as any,vi.fn());
      expect(res.status).toHaveBeenCalledWith(409);
    }
    expect(shell.exec).not.toHaveBeenCalled();
  });
  it('先拒绝挂载，停写后复制，两个分支复用一个卷，跨项目拒绝，重复验证并回退',async()=>{
    expect(()=>plan('one')).toThrow();
    const {confirmation}=run('plan');
    expect(()=>run('apply',confirmation)).toThrow(/停止/);
    status='exited';
    expect(run('apply',confirmation)).toMatchObject({active:true,unchanged:true,files:1,bytes:3});
    expect(run('apply',confirmation)).toMatchObject({active:true,unchanged:true});
    expect(run('verify')).toMatchObject({active:true,unchanged:true});
    expect(activeImports('unit').map(r=>r.owner)).toEqual([owner]);
    expect(activeImports('other')).toEqual([]);
    const a=plan('one');
    expect(plan('two').mounts).toEqual(a.mounts);
    expect(()=>plan('one','beta')).toThrow();
    expect(renderStoragePlan(a).join(' ')).toContain('volume-nocopy');
    const shell={exec:async(cmd:string)=>({exitCode:0,stdout:cmd.includes('info')?'daemon':JSON.stringify([volume])})} as any;
    await inspectStoragePlan(shell,a);
    const saved=volume.CreatedAt;
    volume.CreatedAt='2001-01-01T00:00:00Z';
    await expect(inspectStoragePlan(shell,a)).rejects.toThrow();
    volume.CreatedAt=saved;
    expect(run('rollback',confirmation)).toMatchObject({active:false});
    expect(()=>plan('one')).toThrow();
    expect(activeImports('unit')).toEqual([]);
    expect(scanData(source).digest).toBe(scanData(volume.Mountpoint).digest);
  });
  it('独占分支不会放宽其他分支，目标新增内容后禁止回退',()=>{
    status='exited';
    const own={...owner,branchId:'one'};
    const {confirmation}=run('plan',undefined,own);
    run('apply',confirmation,own);
    expect(plan('one').mounts[0].storage?.scope).toBe('branch-private');
    expect(()=>plan('two')).toThrow();
    expect(()=>run('plan')).toThrow(/认领/);
    fs.writeFileSync(path.join(volume.Mountpoint,'new'),'delta');
    expect(run('verify',undefined,own)).toMatchObject({unchanged:false});
    expect(()=>run('rollback',confirmation,own)).toThrow(/增量/);
  });
  it('拒绝错领、重叠消费者、源变化、空目录、链接与覆盖',()=>{
    expect(legacySource(repo,source)).toBe(true);
    expect(legacySource(repo,repo)).toBe(false);
    expect(()=>run('plan',undefined,{...owner,projectId:'beta'})).toThrow();
    expect(()=>checkConsumers([consumer(),{...consumer(),mounts:[{...consumer().mounts[0],Source:repo}]}],
      owner,computeCdsInstanceId(repo),source,target,false)).toThrow();
    const {confirmation}=run('plan');
    status='exited';
    fs.appendFileSync(path.join(source,'item'),'delta');
    expect(()=>run('apply',confirmation)).toThrow();
    expect(volume).toBeUndefined();
    const dir=path.join(root,'copy');
    fs.mkdirSync(dir);
    expect(()=>scanData(dir)).toThrow();
    scanData(source,dir);
    expect(()=>scanData(source,dir)).toThrow();
    fs.symlinkSync(dir,path.join(source,'link'));
    expect(()=>scanData(source)).toThrow();
  });
});
