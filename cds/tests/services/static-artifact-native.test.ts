import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import {
  buildReleaseInventoryCommand, buildReleaseReclaimCommand, parseRemoteReleaseInventory,
  parseRemoteReclaimOutcome, computeReleaseArtifactRetentionPlan,
} from '../../src/services/release-artifact-retention.js';
import type { ReleaseStrategy, ReleaseTarget } from '../../src/types.js';
import { ReleaseService } from '../../src/services/release-service.js';
import { StateService } from '../../src/services/state.js';

const roots: string[] = [];
const helper = fileURLToPath(new URL('../../src/services/static-artifact-proof.py', import.meta.url));
const id = (n: number) => 'rel_' + n.toString(16).padStart(16, '0');
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
afterEach(async () => { for (const root of roots.splice(0)) await fs.rm(root, {recursive:true,force:true}); });

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'static-proof-'))); roots.push(root);
  const repo = path.join(root, 'repo'), publicRoot = path.join(root, 'public');
  const releaseRoot = path.join(root, '.cds-releases', 'fixture');
  await fs.mkdir(repo); await fs.mkdir(path.join(releaseRoot, 'worktrees'), {recursive:true});
  await fs.mkdir(path.join(publicRoot, '.releases'), {recursive:true});
  const git = (...args: string[]) => execFileSync('git', ['-C',repo,...args], {encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
  git('init','-b','main'); git('config','user.email','fixture@example.invalid'); git('config','user.name','Capacity fixture');
  await fs.writeFile(path.join(repo,'source.txt'),'historical source');git('add','.');git('commit','-m','隔离静态成品');
  const commit = git('rev-parse','HEAD');
  const target = {id:'fixture',ssh:{appPath:repo}} as ReleaseTarget;
  const strategy = {mode:'generated-static',publicDirectory:publicRoot} as ReleaseStrategy;
  const bin = path.join(root,'bin');await fs.mkdir(bin);
  // Explicit empty inventory; separate real Docker mount cases must opt in.
  await fs.writeFile(path.join(bin,'docker'),'#!/bin/sh\n[ "$1" = ps ] && exit 0\nexit 1\n',{mode:0o755});
  const env = {...process.env,PATH:bin+path.delimiter+process.env.PATH};
  const version = (n:number) => path.join(publicRoot,'.releases',id(n));
  const make = async (n:number, seal=true) => {
    await fs.mkdir(version(n));await fs.writeFile(path.join(version(n),'index.html'),Buffer.alloc(64*1024,n));
    if(seal)execFileSync('python3',[helper,'seal',version(n),releaseRoot,'fixture',id(n),commit]);
  };
  await make(1);await make(2);await fs.symlink(version(1),path.join(publicRoot,'current'));await fs.symlink(version(2),path.join(publicRoot,'previous'));
  const inventory = () => parseRemoteReleaseInventory(execFileSync('/bin/sh',['-c',buildReleaseInventoryCommand(target,strategy)!],{encoding:'utf8',env}));
  const command = (names:number[], dryRun=false) => {
    const inv=inventory();const proof = {commits:Object.fromEntries(names.map(n=>[id(n),commit])),identities:inv.worktreeIdentities,
      versionIdentities:{...Object.fromEntries(Object.entries(inv.pendingStaticRemovals||{}).map(([name,p])=>[name,p.identity])),...inv.versionIdentities},dryRun};
    return buildReleaseReclaimCommand(target,strategy,{removeWorktrees:[],removeVersions:names.map(id)},proof)!;
  };
  const reclaim = (names:number[], dryRun=false) => parseRemoteReclaimOutcome(execFileSync('/bin/sh',['-c',command(names,dryRun)],{encoding:'utf8',env}));
  const protectedHash = digest(await fs.readFile(path.join(version(1),'index.html')));
  return {root,repo,releaseRoot,publicRoot,target,strategy,commit,env,make,version,inventory,command,reclaim,protectedHash};
}

describe('proved static artifact native reclamation',()=>{
  it('reclaims only a sealed unreferenced version and preserves current/previous bytes and links',async()=>{
    const f=await fixture();await f.make(3);
    const refs=await Promise.all(['current','previous'].map(n=>fs.readlink(path.join(f.publicRoot,n))));
    const out=f.reclaim([3]);
    expect(out.queryError).toBeUndefined();
    expect(out.removedVersions).toEqual([id(3)]);
    await expect(fs.stat(f.version(3))).rejects.toMatchObject({code:'ENOENT'});
    expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
    expect(await Promise.all(['current','previous'].map(n=>fs.readlink(path.join(f.publicRoot,n))))).toEqual(refs);
    expect(await fs.readdir(path.join(f.releaseRoot,'static-proofs'))).toEqual([id(1)+'.json',id(2)+'.json']);
  });

  it.each(['legacy','changed','added','data','symlink','hardlink','replaced','wrong-commit','wrong-target','corrupt-proof','public-proof'] as const)(
    'holds %s content without changing bytes or claiming removal',async(kind)=>{
      const f=await fixture();await f.make(3,kind!=='legacy');
      const file=path.join(f.version(3),'index.html'), proof=path.join(f.releaseRoot,'static-proofs',id(3)+'.json');
      if(kind==='changed')await fs.writeFile(file,Buffer.alloc(64*1024,99));
      if(kind==='added')await fs.writeFile(path.join(f.version(3),'unknown.db'),'unknown business bytes');
      if(kind==='data')await fs.mkdir(path.join(f.version(3),'.cds-run-data'));
      if(kind==='symlink')await fs.symlink(f.repo,path.join(f.version(3),'unknown-link'));
      if(kind==='hardlink')await fs.link(file,path.join(f.root,'retained-hardlink'));
      if(kind==='replaced'){await fs.rename(f.version(3),f.version(3)+'-retained');await fs.mkdir(f.version(3));await fs.writeFile(file,Buffer.alloc(64*1024,3));}
      if(kind==='corrupt-proof')await fs.writeFile(proof,'{');
      if(kind==='public-proof')await fs.chmod(proof,0o644);
      if(kind==='wrong-commit'||kind==='wrong-target'){
        const value=JSON.parse(await fs.readFile(proof,'utf8'));value[kind==='wrong-commit'?'commit':'target']='wrong';await fs.writeFile(proof,JSON.stringify(value));
      }
      const before=digest(await fs.readFile(file));const out=f.reclaim([3]);
      expect(out.removedVersions).toEqual([]);expect(out.heldReasons?.['version:'+id(3)]).toBeTruthy();
      expect(digest(await fs.readFile(file))).toBe(before);
      expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
    });

  it('rechecks current/previous even when a caller supplies them as candidates and previews without deletion',async()=>{
    const f=await fixture();await f.make(3);
    const forced=f.reclaim([1,2]);expect(forced.removedVersions).toEqual([]);
    expect(forced.heldReasons).toMatchObject({['version:'+id(1)]:'static-current-or-previous',['version:'+id(2)]:'static-current-or-previous'});
    const preview=f.reclaim([3],true);expect(preview.removedVersions).toEqual([id(3)]);
    expect(await fs.readFile(path.join(f.version(3),'index.html'))).toHaveLength(64*1024);
    expect(await fs.readdir(path.join(f.releaseRoot,'static-proofs'))).not.toContain(id(3)+'.deleting');
  });

  it('fails closed on a running/stopped Docker mount and an in-flight target lock',async()=>{
    const f=await fixture();await f.make(3);const container='a'.repeat(64);
    await fs.writeFile(path.join(f.root,'bin','docker'),`#!/bin/sh\nif [ "$1" = ps ]; then echo ${container}; exit 0; fi\nif [ "$1" = inspect ]; then printf '%s\\n' '${JSON.stringify({id:container,value:[{Type:'bind',Source:f.version(3)}]})}'; exit 0; fi\nexit 1\n`,{mode:0o755});
    const mounted=f.reclaim([3]);expect(mounted.removedVersions).toEqual([]);
    expect(mounted.heldReasons?.['version:'+id(3)]).toBe('static-running-or-stopped-container');
    const locker=spawn('flock',['-x',path.join(f.releaseRoot,'.retention.lock'),'sh','-c','echo locked; cat'],{stdio:['pipe','pipe','pipe']});
    try{await once(locker.stdout,'data');const locked=f.reclaim([3]);expect(locked.queryError).toBe('release-or-reclaim-in-progress');expect(locked.removedVersions).toEqual([]);}
    finally{locker.stdin.end();await once(locker,'close');}
    expect(await fs.readFile(path.join(f.version(3),'index.html'))).toHaveLength(64*1024);
  });

  it('resumes a real SIGKILL after unlink without adopting later additions or clearing unknown terminal state',async()=>{
    const f=await fixture();await f.make(3,false);
    for(let i=0;i<5000;i++)await fs.writeFile(path.join(f.version(3),'part-'+i),Buffer.alloc(4096,i%256));
    execFileSync('python3',[helper,'seal',f.version(3),f.releaseRoot,'fixture',id(3),f.commit]);
    const child=spawn('/bin/sh',['-c',f.command([3])],{env:f.env,stdio:['ignore','pipe','pipe']});
    let output='',killedPid=0;child.stdout.on('data',bytes=>{output+=String(bytes);const m=output.match(/CDS_RELEASE_STATIC_RECLAIM_STARTED=\S+\t(\d+)/);if(m&&!killedPid){killedPid=Number(m[1]);process.kill(killedPid,'SIGKILL');}});
    const [code]=await once(child,'close');expect(code).not.toBe(0);expect(killedPid).toBeGreaterThan(0);
    const remaining=(await fs.readdir(f.version(3))).length;expect(remaining).toBeGreaterThan(0);expect(remaining).toBeLessThan(5001);
    expect(await fs.readFile(path.join(f.releaseRoot,'static-proofs',id(3)+'.deleting'),'utf8')).toContain('manifestSha256');
    const unknown=path.join(f.version(3),'business.db');await fs.writeFile(unknown,'late unknown bytes');
    const held=f.reclaim([3]);expect(held.removedVersions).toEqual([]);expect(held.failedVersions).toEqual([id(3)]);
    expect(await fs.readFile(unknown,'utf8')).toBe('late unknown bytes');
    await fs.unlink(unknown);const retried=f.reclaim([3]);expect(retried.failedVersions).toEqual([]);expect(retried.removedVersions).toEqual([id(3)]);
    expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
  },30000);

  it('retains a real unlink permission failure and succeeds only after that filesystem fault is repaired',async()=>{
    const f=await fixture();await f.make(3);await fs.chmod(f.version(3),0o555);
    try{
      const failed=f.reclaim([3]);expect(failed.removedVersions).toEqual([]);expect(failed.failedVersions).toEqual([id(3)]);
      expect(await fs.readFile(path.join(f.version(3),'index.html'))).toHaveLength(64*1024);
    }finally{await fs.chmod(f.version(3),0o755);}
    expect(f.reclaim([3]).removedVersions).toEqual([id(3)]);
  });

  it('reserves deletion journal capacity when publication proofs have reached their byte budget',async()=>{
    const f=await fixture();await f.make(3);const store=path.join(f.releaseRoot,'static-proofs');
    const padding=path.join(store,id(999)+'.json');await fs.writeFile(padding,'', {mode:0o600});await fs.truncate(padding,64*1024*1024);
    await expect(f.make(4)).rejects.toThrow('static-proof-storage-budget-exceeded');
    expect(f.reclaim([3]).removedVersions).toEqual([id(3)]);
    expect(await fs.stat(padding)).toMatchObject({size:64*1024*1024});
  });

  it('retries after a real SIGKILL before the deletion journal write without adopting partial content',async()=>{
    const f=await fixture();await f.make(3);const journal=path.join(f.releaseRoot,'static-proofs',id(3)+'.deleting');
    const before=digest(await fs.readFile(path.join(f.version(3),'index.html')));
    const c=path.join(f.root,'pause-open.c'),lib=path.join(f.root,'pause-open.so');
    await fs.writeFile(c,`#define _GNU_SOURCE\n#include <dlfcn.h>\n#include <stdlib.h>\n#include <string.h>\n#include <signal.h>\n#include <fcntl.h>\n#include <stdarg.h>\n#include <stdio.h>\n#include <unistd.h>\nint open64(const char *p,int flags,...){mode_t m=0;if(flags&O_CREAT){va_list a;va_start(a,flags);m=va_arg(a,int);va_end(a);}int fd=((int(*)(const char*,int,...))dlsym(RTLD_NEXT,"open64"))(p,flags,m);const char*t=getenv("CAPACITY_TEST_JOURNAL_OPEN");if(fd>=0 && t && (flags&O_CREAT) && strncmp(p,t,strlen(t))==0){dprintf(1,"CAPACITY_STATIC_TEST_STAGE=%d\\n",getpid());raise(SIGSTOP);}return fd;}\n`);
    execFileSync('cc',['-shared','-fPIC','-o',lib,c,'-ldl']);
    const child=spawn('/bin/sh',['-c',f.command([3])],{env:{...f.env,LD_PRELOAD:lib,CAPACITY_TEST_JOURNAL_OPEN:journal},stdio:['ignore','pipe','pipe']});
    const ended=once(child,'close');let output='',pid=0;
    await new Promise<void>(resolve=>child.stdout.on('data',bytes=>{output+=String(bytes);const m=output.match(/CAPACITY_STATIC_TEST_STAGE=(\d+)/);if(m&&!pid){pid=Number(m[1]);resolve();}}));
    process.kill(pid,'SIGKILL');const [code]=await ended;expect(code).not.toBe(0);expect(pid).toBeGreaterThan(0);
    expect(digest(await fs.readFile(path.join(f.version(3),'index.html')))).toBe(before);
    const interrupted=await fs.readFile(await fs.access(journal).then(()=>journal,()=>journal+'.pending'));expect(interrupted.length).toBe(0);
    const retried=f.reclaim([3]);expect(retried.removedVersions).toEqual([id(3)]);expect(retried.failedVersions).toEqual([]);
    expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
  });

  it('rediscovers a real SIGKILL after rmdir and finishes only the owned metadata, including a missing manifest',async()=>{
    const f=await fixture();await f.make(3);const store=path.join(f.releaseRoot,'static-proofs'),proof=path.join(store,id(3)+'.json');
    // Stop only this native child at its real metadata unlink syscall. Product
    // code has no test pause or alternate removal path; rmdir has already run.
    const c=path.join(f.root,'pause-unlink.c'),lib=path.join(f.root,'pause-unlink.so');
    await fs.writeFile(c,`#define _GNU_SOURCE\n#include <dlfcn.h>\n#include <stdlib.h>\n#include <string.h>\n#include <signal.h>\nint unlink(const char *p){const char *target=getenv("CAPACITY_TEST_UNLINK_BLOCK");if(target && strcmp(p,target)==0)raise(SIGSTOP);return ((int(*)(const char*))dlsym(RTLD_NEXT,"unlink"))(p);}\n`);
    execFileSync('cc',['-shared','-fPIC','-o',lib,c,'-ldl']);
    const child=spawn('/bin/sh',['-c',f.command([3])],{env:{...f.env,LD_PRELOAD:lib,CAPACITY_TEST_UNLINK_BLOCK:proof},stdio:['ignore','pipe','pipe']});
    const ended=once(child,'close');let text='',killedPid=0;
    await new Promise<void>(resolve=>child.stdout.on('data',bytes=>{text+=String(bytes);const m=text.match(/CDS_RELEASE_STATIC_RECLAIM_STARTED=\S+\t(\d+)/);if(m&&!killedPid){killedPid=Number(m[1]);resolve();}}));
    let stopped=false;
    try{for(let i=0;i<100;i++){const status=await fs.readFile('/proc/'+killedPid+'/status','utf8');if(/^State:\s+T/m.test(status)){stopped=true;break;}await new Promise(r=>setTimeout(r,10));}}
    finally{process.kill(killedPid,'SIGKILL');}
    const [code]=await ended;expect(code).not.toBe(0);expect(killedPid).toBeGreaterThan(0);expect(stopped).toBe(true);
    await expect(fs.stat(f.version(3))).rejects.toMatchObject({code:'ENOENT'});
    expect(await fs.readdir(store)).toContain(id(3)+'.deleting');
    const pending=f.inventory();expect(pending.versions).toContain(id(3));expect(pending.pendingStaticRemovals?.[id(3)].commit).toBe(f.commit);
    // Cover interruption between deleting the manifest and deleting the journal.
    await fs.unlink(proof);expect(f.inventory().versions).toContain(id(3));
    const result=f.reclaim([3]);expect(result.removedVersions).toEqual([id(3)]);expect(result.failedVersions).toEqual([]);
    expect(await fs.readdir(store)).toEqual([id(1)+'.json',id(2)+'.json']);
    expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
  });
  it('reclaims proved static versions despite twenty repeatedly held dirty worktrees within the same budget',async()=>{
    const f=await fixture();for(let n=3;n<=8;n++)await f.make(n);
    const ledger=Array.from({length:6},(_,i)=>({releaseId:id(i+3),commitSha:f.commit,status:'success',startedAt:new Date(1700000000000+i).toISOString()}));
    const held:string[]=[];
    for(let n=100;n<125;n++){
      const dir=path.join(f.releaseRoot,'worktrees',id(n));execFileSync('git',['-C',f.repo,'worktree','add','--detach',dir,f.commit],{stdio:'pipe'});
      await fs.writeFile(path.join(dir,'build-output.bin'),Buffer.alloc(65536,n));held.push(dir);
      ledger.push({releaseId:id(n),commitSha:f.commit,status:'failed',startedAt:new Date(1700000000000+n).toISOString()});
    }
    const before=await Promise.all(held.map(async dir=>({dir,hash:digest(await fs.readFile(path.join(dir,'build-output.bin'))),head:execFileSync('git',['-C',dir,'rev-parse','HEAD'],{encoding:'utf8'}).trim()})));
    const refs=await Promise.all(['current','previous'].map(n=>fs.readlink(path.join(f.publicRoot,n))));
    const rounds:unknown[]=[],removed:string[]=[];
    for(let round=0;round<2;round++){
      const inv=f.inventory(),plan=computeReleaseArtifactRetentionPlan({mode:'generated-static',inventory:inv,ledgerRuns:ledger,hasInFlightRun:false,drift:'in-sync',keepRecent:3,maxRemovals:20});
      expect(plan.removeWorktrees.length+plan.removeVersions.length).toBeLessThanOrEqual(20);
      const command=buildReleaseReclaimCommand(f.target,f.strategy,plan,{commits:Object.fromEntries(ledger.map(r=>[r.releaseId,r.commitSha])),identities:inv.worktreeIdentities,versionIdentities:inv.versionIdentities})!;
      const result=parseRemoteReclaimOutcome(execFileSync('/bin/sh',['-c',command],{env:f.env,encoding:'utf8'}));
      expect(result.queryError).toBeUndefined();expect(result.removedWorktrees).toEqual([]);expect(result.failedWorktrees).toEqual([]);expect(result.failedVersions).toEqual([]);
      removed.push(...result.removedVersions);rounds.push({round,plan,result});
    }
    const after=await Promise.all(held.map(async dir=>({dir,hash:digest(await fs.readFile(path.join(dir,'build-output.bin'))),head:execFileSync('git',['-C',dir,'rev-parse','HEAD'],{encoding:'utf8'}).trim()})));
    expect(after).toEqual(before);expect(digest(await fs.readFile(path.join(f.version(1),'index.html')))).toBe(f.protectedHash);
    expect(await Promise.all(['current','previous'].map(n=>fs.readlink(path.join(f.publicRoot,n))))).toEqual(refs);
    if(process.env.CAPACITY_STATIC_STARVATION_EVIDENCE)await fs.writeFile(process.env.CAPACITY_STATIC_STARVATION_EVIDENCE,JSON.stringify({rounds,removed,before,after,refs,isolatedOnly:true},null,2));
    expect(removed.sort()).toEqual([id(3),id(4),id(5)]);expect((await fs.readdir(path.join(f.publicRoot,'.releases'))).length).toBe(5);
  },30000);

  it('rotates real service windows past held legacy versions and dirty sources without deleting protected bytes',async()=>{
    const f=await fixture();for(let n=10;n<35;n++)await f.make(n,false);for(let n=50;n<53;n++)await f.make(n);
    const state=new StateService(path.join(f.root,'cursor-state.json'));state.load();
    state.addProject({id:'project',slug:'project',name:'Private capacity fixture'} as never);
    state.addRemoteHost({id:'fixture-host',host:'127.0.0.1',sshPort:22,sshUser:'fixture',sshPrivateKeyEncrypted:'PLAINTEXT-TEST-KEY',sshPrivateKeyFingerprint:'fixture',tags:[],isEnabled:true,createdAt:new Date().toISOString()} as never);
    const target={...f.target,projectId:'project',type:'ssh',name:'Private capacity fixture',isEnabled:true,createdAt:new Date().toISOString(),strategy:f.strategy,ssh:{...f.target.ssh!,host:'127.0.0.1',port:22,user:'fixture',privateKeyRef:'fixture-host',deployCommand:'',healthcheckUrl:''}} as ReleaseTarget;
    state.upsertReleaseTarget(target);const held:string[]=[];
    for(let n=100;n<125;n++){
      const dir=path.join(f.releaseRoot,'worktrees',id(n));execFileSync('git',['-C',f.repo,'worktree','add','--detach',dir,f.commit],{stdio:'pipe'});
      await fs.writeFile(path.join(dir,'build-output.bin'),Buffer.alloc(4096,n));held.push(dir);
    }
    for(const n of [1,2,...Array.from({length:25},(_,i)=>10+i),50,51,52,...Array.from({length:25},(_,i)=>100+i)]){
      const at=new Date(Date.now()-(n===1?1000:n===2?2000:3600000+n)).toISOString();
      state.addReleaseRun({releaseId:id(n),targetId:'fixture',projectId:'project',branchId:'fixture',planId:'fixture',commitSha:f.commit,status:n<3?'success':'failed',startedAt:at,finishedAt:at,logs:[],seq:0,artifact:{type:'branch-preview',commitSha:f.commit,branchId:'fixture',branchName:'fixture'}} as never);
    }
    const protectedPaths=[...held.map(dir=>path.join(dir,'build-output.bin')),...Array.from({length:25},(_,i)=>path.join(f.version(10+i),'index.html')),path.join(f.version(1),'index.html'),path.join(f.version(2),'index.html')];
    const before=await Promise.all(protectedPaths.map(async file=>({file,hash:digest(await fs.readFile(file))})));
    const commands:string[]=[],service=new ReleaseService(state,{sshExecutor:async req=>{commands.push(req.command);return execFileSync('/bin/sh',['-c',req.command],{env:f.env,encoding:'utf8'});}});
    const removed:string[]=[],rounds:unknown[]=[];
    const commandWindow=()=>{
      const command=commands.at(-1)!;
      const encoded=command.match(/ '([A-Za-z0-9+/=]+)' <<'CDS_SAFE_RECLAIM_PY'/)?.[1];
      expect(encoded).toBeTruthy();
      const spec=JSON.parse(Buffer.from(encoded!,'base64').toString('utf8'));
      return {worktrees:spec.worktrees,versions:spec.versions};
    };
    let previewWindow:ReturnType<typeof commandWindow>|undefined;
    try{
      for(let round=0;round<4;round++){
        const result=await service.reclaimRemoteReleaseArtifacts(target,{maxRemovals:20});
        expect(result.readError).toBeUndefined();expect(result.removedWorktrees).toEqual([]);
        expect((result.nativeCounts?.succeeded||0)+(result.nativeCounts?.held||0)+(result.nativeCounts?.failed||0)+(result.nativeCounts?.pending||0)).toBeLessThanOrEqual(20);
        removed.push(...result.removedVersions);rounds.push(result);
        if(round===1)expect(commandWindow()).toEqual(previewWindow);
        if(round===0){
          const preview=await service.reclaimRemoteReleaseArtifacts(target,{maxRemovals:20,dryRun:true});
          expect(preview.removedVersions).toEqual([]);expect(preview.removedWorktrees).toEqual([]);
          previewWindow=commandWindow();
        }
      }
    }finally{await state.flush();}
    const after=await Promise.all(protectedPaths.map(async file=>({file,hash:digest(await fs.readFile(file))})));expect(after).toEqual(before);
    if(process.env.CAPACITY_STATIC_CURSOR_EVIDENCE)await fs.writeFile(process.env.CAPACITY_STATIC_CURSOR_EVIDENCE,JSON.stringify({rounds,removed,before,after,isolatedOnly:true,realServiceAndNativeFiles:true},null,2));
    expect(removed.sort()).toEqual([id(50),id(51),id(52)]);expect((await fs.readdir(path.join(f.publicRoot,'.releases'))).length).toBe(27);
  },30000);

});
