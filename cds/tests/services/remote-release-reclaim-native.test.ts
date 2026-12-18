import {it,afterEach,afterAll,expect} from 'vitest';
import fs from 'node:fs';import path from 'node:path';import os from 'node:os';import {execFileSync} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {buildReleaseInventoryCommand,parseRemoteReleaseInventory,buildReleaseReclaimCommand,parseRemoteReclaimOutcome,releaseArtifactCommitProof} from '../../src/services/release-artifact-retention.js';
import type {ReleaseTarget,ReleaseStrategy,ReleaseRun} from '../../src/types.js';
const roots:string[]=[],containers:string[]=[];
const execute=(command:string)=>execFileSync('bash',['-e','-c',command],{encoding:'utf8',stdio:['pipe','pipe','pipe']});
const docker=(...args:string[])=>execFileSync('docker',args,{encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
// These fixtures only need stopped containers and real mounts. Use a local,
// uniquely labelled empty rootfs so Docker never needs to pull a runtime.
let fixtureImage: string | undefined;
function stoppedImage(): string {
  if (!fixtureImage) {
    const input = execFileSync('tar', ['-c', '--files-from', '/dev/null']);
    const id = execFileSync('docker', [
      'image', 'import', '--change', 'LABEL cds.test=' + randomUUID(), '-',
    ], { input, encoding: 'utf8', timeout: 15_000 }).trim();
    expect(id).toMatch(/^sha256:[a-f0-9]{64}$/);
    fixtureImage = id;
  }
  return fixtureImage;
}
afterAll(() => { if (fixtureImage) docker('image', 'rm', fixtureImage); });
afterEach(()=>{for(const id of containers.splice(0))docker('rm','-f',id);for(const root of roots.splice(0))fs.rmSync(root,{recursive:true,force:true});});
function fixture(){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'owned-remote-reclaim-'));roots.push(root);const repo=path.join(root,'repo');fs.mkdirSync(repo);
 const git=(...a:string[])=>execFileSync('git',['-C',repo,...a],{encoding:'utf8',stdio:['pipe','pipe','pipe']}).trim();
 git('init');git('config','user.name','Owned fixture');git('config','user.email','owned@invalid');fs.writeFileSync(path.join(repo,'file'),'generated');git('add','.');git('commit','-m','fixture');const sha=git('rev-parse','HEAD');
 const ids=['rel_0000000000000001','rel_0000000000000002','rel_0000000000000003'];const wt=path.join(root,'.cds-releases/target/worktrees');fs.mkdirSync(wt,{recursive:true});
 for(const id of ids)git('worktree','add','--detach',path.join(wt,id),sha);
 fs.symlinkSync(path.join(wt,ids[0]),path.join(wt,'../current'));fs.symlinkSync(path.join(wt,ids[1]),path.join(wt,'../previous'));
 const target={id:'target',ssh:{appPath:repo}} as ReleaseTarget,strategy={mode:'generated-compose'} as ReleaseStrategy;
 const inventory=parseRemoteReleaseInventory(execute(buildReleaseInventoryCommand(target,strategy)!));
 const proof={identities:inventory.worktreeIdentities,commits:{[ids[2]]:sha}};
 const run=(dryRun=false)=>parseRemoteReclaimOutcome(execute(buildReleaseReclaimCommand(target,strategy,{removeWorktrees:[ids[2]],removeVersions:[]},{...proof,dryRun})!));
 return{root,repo,git,wt,ids,sha,target,strategy,proof,run,old:path.join(wt,ids[2])};
}
it('real inventory identities and native Git removal agree; readonly preview leaves bytes intact',()=>{
 const f=fixture();const before=fs.statSync(f.old);expect(f.proof.identities?.[f.ids[2]]).toBe(`${before.dev}:${before.ino}`);
 expect(f.run(true).removedWorktrees).toEqual([f.ids[2]]);expect(fs.existsSync(f.old)).toBe(true);
 expect(f.run().removedWorktrees).toEqual([f.ids[2]]);expect(fs.existsSync(f.old)).toBe(false);
});
it('data without a container mount stays protected, including ignored files',()=>{
 const f=fixture();fs.writeFileSync(path.join(f.old,'.gitignore'),'unclassified/');fs.mkdirSync(path.join(f.old,'unclassified'));fs.writeFileSync(path.join(f.old,'unclassified/data'),'keep synthetic persistent data');
 expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('modified-or-unknown-files');expect(fs.readFileSync(path.join(f.old,'unclassified/data'),'utf8')).toBe('keep synthetic persistent data');
});
it('a replaced directory and a newly selected current version are retained',()=>{
 const f=fixture();fs.renameSync(f.old,f.old+'-original');fs.mkdirSync(f.old);fs.writeFileSync(path.join(f.old,'unknown'),'keep');
 expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('identity-changed-or-unconfirmed');
 fs.rmSync(f.old,{recursive:true,force:true});fs.renameSync(f.old+'-original',f.old);fs.unlinkSync(path.join(f.wt,'../current'));fs.symlinkSync(f.old,path.join(f.wt,'../current'));
 expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('current-or-previous');expect(fs.existsSync(f.old)).toBe(true);
});
it('native stopped-container references protect the source until that exact fixture container is removed',()=>{
 const f=fixture();const id=docker('create','--pull=never','--name','owned-remote-'+randomUUID(),'--mount',`type=bind,src=${f.old},dst=/source,readonly`,stoppedImage(),'/unused');containers.push(id);
 expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('running-or-stopped-container');docker('rm',id);containers.splice(containers.indexOf(id),1);
 expect(f.run().removedWorktrees).toEqual([f.ids[2]]);
});
it('query failures report unknown and preserve every requested object',()=>{
 const f=fixture(),bin=path.join(f.root,'bin');fs.mkdirSync(bin);fs.writeFileSync(path.join(bin,'docker'),'#!/bin/sh\nexit 91\n');fs.chmodSync(path.join(bin,'docker'),0o755);
 const command=buildReleaseReclaimCommand(f.target,f.strategy,{removeWorktrees:[f.ids[2]],removeVersions:[]},f.proof)!;
 const out=execFileSync('bash',['-e','-c',command],{encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH}});const r=parseRemoteReclaimOutcome(out);
 expect(r.queryError).toBeTruthy();expect(r.removedWorktrees).toEqual([]);expect(fs.existsSync(f.old)).toBe(true);
});
// 宿主上的容器随时在增删。桩只改写清单或在两次查询之间动手，其余命令原样交给真实 Docker。
function runWithDockerShim(f:ReturnType<typeof fixture>,body:string){
 const bin=path.join(f.root,'bin');fs.mkdirSync(bin,{recursive:true});const real=execute('command -v docker').trim();
 fs.writeFileSync(path.join(bin,'docker'),`#!/bin/bash\nreal=${real}\ncalls=${path.join(f.root,'docker-calls')}\necho "$1" >> "$calls"\nnth=$(grep -cx "$1" "$calls")\n${body}\nexec "$real" "$@"\n`);fs.chmodSync(path.join(bin,'docker'),0o755);
 const command=buildReleaseReclaimCommand(f.target,f.strategy,{removeWorktrees:[f.ids[2]],removeVersions:[]},f.proof)!;
 return parseRemoteReclaimOutcome(execFileSync('bash',['-e','-c',command],{encoding:'utf8',env:{...process.env,PATH:bin+':'+process.env.PATH}}));
}
it('an unrelated container that exits between listing and inspection does not block reclamation',()=>{
 const f=fixture(),gone='f'.repeat(64);
 const result=runWithDockerShim(f,`if [ "$1" = ps ] && [ "$nth" = 1 ]; then "$real" "$@"; echo ${gone}; exit 0; fi`);
 expect(result.queryError).toBeUndefined();expect(result.removedWorktrees).toEqual([f.ids[2]]);
});
it('a container that stays listed but cannot be inspected keeps every requested object',()=>{
 const f=fixture(),unreadable='f'.repeat(64);
 const result=runWithDockerShim(f,`if [ "$1" = ps ]; then "$real" "$@"; echo ${unreadable}; exit 0; fi`);
 expect(result.queryError).toBe('container-query-incomplete');expect(result.removedWorktrees).toEqual([]);expect(fs.existsSync(f.old)).toBe(true);
});
it('a container created while the first listing is inspected still protects its source',()=>{
 const f=fixture(),name='owned-remote-'+randomUUID(),gone='f'.repeat(64);containers.push(name);
 const result=runWithDockerShim(f,`if [ "$1" = ps ] && [ "$nth" = 1 ]; then "$real" "$@"; echo ${gone}; exit 0; fi
if [ "$1" = inspect ] && [ "$nth" = 1 ]; then "$real" create --pull=never --name ${name} --mount type=bind,src=${f.old},dst=/source,readonly ${stoppedImage()} /unused >/dev/null; fi`);
 expect(result.heldReasons?.['worktree:'+f.ids[2]]).toBe('running-or-stopped-container');expect(fs.existsSync(f.old)).toBe(true);
});
it('a host that keeps starting short-lived containers does not starve reclamation',()=>{
 const f=fixture();
 const result=runWithDockerShim(f,`if [ "$1" = ps ]; then "$real" "$@"; printf '%064x\n' "$nth"; exit 0; fi`);
 expect(result.queryError).toBeUndefined();expect(result.removedWorktrees).toEqual([f.ids[2]]);
});
it('a container whose bind source is gone only protects the tree that source belonged to',()=>{
 const f=fixture(),elsewhere=path.join(f.root,'elsewhere'),inside=path.join(f.old,'.mounted');
 for(const source of [elsewhere,inside]){fs.mkdirSync(source);const id=docker('create','--pull=never','--name','owned-remote-'+randomUUID(),'--mount',`type=bind,src=${source},dst=/source,readonly`,stoppedImage(),'/unused');containers.push(id);fs.rmdirSync(source);}
 expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('running-or-stopped-container');
 docker('rm',containers.pop()!);expect(f.run().removedWorktrees).toEqual([f.ids[2]]);
});
it('an unrelated named volume does not block reclamation',()=>{
 const f=fixture(),volume='owned-remote-'+randomUUID();const id=docker('create','--pull=never','--name',volume,'--mount',`type=volume,src=${volume},dst=/data`,stoppedImage(),'/unused');containers.push(id);
 try{const result=f.run();expect(result.queryError).toBeUndefined();expect(result.removedWorktrees).toEqual([f.ids[2]]);}
 finally{docker('rm','-f',containers.pop()!);docker('volume','rm',volume);}
});
it('a named volume that aliases the release tree protects it',()=>{
 const f=fixture(),volume='owned-remote-'+randomUUID();docker('volume','create','--driver','local','--opt','type=none','--opt','o=bind','--opt','device='+f.old,volume);
 try{
  const id=docker('create','--pull=never','--name',volume,'--mount',`type=volume,src=${volume},dst=/data,volume-nocopy`,stoppedImage(),'/unused');containers.push(id);
  expect(f.run().heldReasons?.['worktree:'+f.ids[2]]).toBe('running-or-stopped-container');expect(fs.existsSync(f.old)).toBe(true);
 }finally{for(const id of containers.splice(0))docker('rm','-f',id);docker('volume','rm',volume);}
});
it('an active native release lock prevents reclamation until the physical holder finishes',()=>{
 const f=fixture();const command=buildReleaseReclaimCommand(f.target,f.strategy,{removeWorktrees:[f.ids[2]],removeVersions:[]},f.proof)!;
 const output=execFileSync('flock',['-x',path.join(f.wt,'../.retention.lock'),'bash','-e','-c',command],{encoding:'utf8'});
 const result=parseRemoteReclaimOutcome(output);
 expect(result.queryError).toBe('release-or-reclaim-in-progress');expect(fs.existsSync(f.old)).toBe(true);
 expect(f.run().removedWorktrees).toEqual([f.ids[2]]);
});
it('structured restore attempts prove the previous commit; missing or cross-target evidence preserves the real restore tree',()=>{
 const f=fixture(),name=f.ids[2]+'-auto-restore',restore=f.old+'-auto-restore';f.git('worktree','add','--detach',restore,f.sha);
 const previous={releaseId:f.ids[1],targetId:'target',projectId:'owned',commitSha:f.sha} as ReleaseRun;
 const failed={releaseId:f.ids[2],targetId:'target',projectId:'owned',commitSha:'f'.repeat(40),previousReleaseId:previous.releaseId} as ReleaseRun;
 const identities=parseRemoteReleaseInventory(execute(buildReleaseInventoryCommand(f.target,f.strategy)!)).worktreeIdentities;
 const reclaim=(runs:ReleaseRun[])=>parseRemoteReclaimOutcome(execute(buildReleaseReclaimCommand(f.target,f.strategy,{removeWorktrees:[name],removeVersions:[]},{identities,commits:releaseArtifactCommitProof(runs)})!));
 expect(reclaim([previous,failed]).heldReasons?.['worktree:'+name]).toBe('ledger-owner-unconfirmed');expect(fs.existsSync(restore)).toBe(true);
 const attempt={...failed,autoRestoreStartedAt:new Date().toISOString()};
 expect(reclaim([{...previous,targetId:'other'},attempt]).heldReasons?.['worktree:'+name]).toBe('ledger-owner-unconfirmed');
 expect(reclaim([previous,attempt]).removedWorktrees).toEqual([name]);expect(fs.existsSync(restore)).toBe(false);
});
