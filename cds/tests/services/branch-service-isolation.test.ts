import { BSON } from 'mongodb';
import policy from '../lint/storage/policy.json';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StateService } from '../../src/services/state.js';
import { isAutoWakeEligible } from '../../src/services/branch-wake-eligibility.js';
import { maskBranchExtraProfilesEnv } from '../../src/services/secret-masker.js';
import { activeBranchServices, activeExtraProfiles, confirmRetirementDeployment, mergeBranchProfiles } from '../../src/services/branch-extra-services.js';
import { resolveEffectiveProfile } from '../../src/services/container.js';
import type { BranchEntry, BuildProfile } from '../../src/types.js';

let root: string, state: StateService;
const profile = (id: string, extra: Partial<BuildProfile> = {}): BuildProfile => ({
  id, projectId: 'p', name: id, dockerImage: 'node:22-alpine', workDir: '.', command: 'run', containerPort: 8080, ...extra,
});
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-service-isolation-'));
  state = new StateService(path.join(root, 'state.json'), root); state.load();
  state.addProject({ id: 'p', slug: 'p', name: 'test', kind: 'git', createdAt: '2026-01-01', updatedAt: '2026-01-01' });
  for (const p of [profile('legacy', { cacheMounts: [{ hostPath: 'retained-documents', containerPath: '/documents', kind: 'volume' }] }),
    profile('knowledge', { dependsOn: ['legacy'] }), profile('help'), profile('open'), profile('foundation')]) state.addBuildProfile(p);
  for (const id of ['target', 'sibling']) state.addBranch({ id, projectId: 'p', branch: id, worktreePath: path.join(root, id),
    services: {}, status: 'idle', createdAt: '2026-01-01' });
  state.setBranchExtraProfiles('target', [profile('synthetic')]);
});
afterEach(async () => { await state.flush(); fs.rmSync(root, { recursive: true, force: true }); });
const target = () => state.getBranch('target')!;
const input = () => ({ expectedRevision: state.getBranchServiceIsolationRevision(target()),
  excludedProjectProfileIds: ['legacy'], dependsOnOverrides: { knowledge: ['synthetic'] } });
const isolate = () => state.setBranchServiceIsolation('target', input());

describe('branch service isolation', () => {
  it('six becomes exactly five with no legacy mount, preserving baseline and sibling byte for byte', () => {
    const baseline = JSON.stringify(state.getBuildProfilesForProject('p')), sibling = JSON.stringify(state.getBranch('sibling'));
    expect(state.getEffectiveProfilesForBranch(target())).toHaveLength(6);
    isolate();
    const rows = state.getEffectiveProfilesForBranch(target());
    expect(rows.map(p => p.id)).toEqual(['knowledge', 'help', 'open', 'foundation', 'synthetic']);
    expect(rows.flatMap(p => p.cacheMounts || [])).toEqual([]);
    expect(resolveEffectiveProfile(rows[0], target()).dependsOn).toEqual(['synthetic']);
    expect(JSON.stringify(state.getBuildProfilesForProject('p'))).toBe(baseline);
    expect(JSON.stringify(state.getBranch('sibling'))).toBe(sibling);
    expect(state.getEffectiveProfilesForBranch(state.getBranch('sibling')!)).toHaveLength(5);
  });
  it('survives cold reload and can atomically restore inheritance and the original dependency', async () => {
    isolate(); await state.flush();
    const cold = new StateService(path.join(root, 'state.json'), root); cold.load();
    const b = cold.getBranch('target')!;
    expect(cold.getEffectiveProfilesForBranch(b).map(p => p.id)).not.toContain('legacy');
    cold.setBranchServiceIsolation(b.id, { expectedRevision: cold.getBranchServiceIsolationRevision(b),
      excludedProjectProfileIds: [], dependsOnOverrides: { knowledge: null } });
    expect(cold.getEffectiveProfilesForBranch(b)).toHaveLength(6);
    expect(b.profileOverrides?.knowledge?.dependsOn).toBeUndefined(); await cold.flush();
  });
  it.each([['missing'], ['synthetic'], ['legacy', 'legacy'], [42], 'legacy'])('rejects invalid exclusions %j without writes', ids => {
    const before = JSON.stringify(target());
    expect(() => state.setBranchServiceIsolation('target', { ...input(), excludedProjectProfileIds: ids as string[] })).toThrow();
    expect(JSON.stringify(target())).toBe(before);
  });
  it('rejects stale compare-and-set without mutating dependencies', () => {
    const request = input(); state.setBranchProfileOverride('target', 'help', { containerPort: 8081 });
    expect(() => state.setBranchServiceIsolation('target', request)).toThrow('配置已变化');
    expect(target().excludedProjectProfileIds).toBeUndefined();
  });
  it('rejects a dependency still pointing to the excluded baseline', () => {
    expect(() => state.setBranchServiceIsolation('target', { ...input(), dependsOnOverrides: {} })).toThrow('仍引用');
    expect(target().profileOverrides).toBeUndefined();
  });
  it('rejects new unknown targets and dependency cycles', () => {
    expect(() => state.setBranchServiceIsolation('target', { ...input(), dependsOnOverrides: { knowledge: ['typo'] } })).toThrow('不存在');
    expect(() => state.setBranchServiceIsolation('target', { ...input(), dependsOnOverrides: { knowledge: ['synthetic'], synthetic: ['knowledge'] } })).toThrow('循环');
  });
  it.each(['running', 'starting', 'error'])('rejects unreconciled branch %s', status => {
    target().status = status as BranchEntry['status']; expect(isolate).toThrow('停止并对账');
  });
  it('rejects excluded services with retained stopped container records', () => {
    target().services.legacy = { profileId: 'legacy', containerName: 'old', hostPort: 9000, status: 'stopped' };
    expect(isolate).toThrow('容器或复制集');
  });
  it('keeps subsequent override, baseline and extra changes from reintroducing excluded dependencies', () => {
    isolate();
    expect(() => state.setBranchProfileOverride('target', 'knowledge', { dependsOn: ['legacy'] })).toThrow('仍引用');
    expect(() => state.clearBranchProfileOverride('target', 'knowledge')).toThrow('仍引用');
    expect(() => state.updateBuildProfile('help', { calls: ['legacy'] })).toThrow('仍引用');
    expect(() => state.setBranchExtraProfiles('target', [])).toThrow('不存在');
    expect(() => state.removeBuildProfile('legacy')).toThrow('排除清单');
    expect(target().profileOverrides?.knowledge.dependsOn).toEqual(['synthetic']);
  });
  it('does not allow an extra profile to reuse an excluded baseline id', () => {
    const b = { extraProfiles: [profile('legacy', { command: 'changed' })], excludedProjectProfileIds: ['legacy'] };
    expect(mergeBranchProfiles([profile('legacy'), profile('help')], b).map(p => p.id)).toEqual(['help']);
  });
  it('snapshots capture exclusions and cannot silently restore an old service set', () => {
    const old = state.createConfigSnapshot({ trigger: 'manual', label: 'old', projectId: 'p' }); isolate();
    const current = state.createConfigSnapshot({ trigger: 'manual', label: 'current', projectId: 'p' });
    expect(current.payload.branchConfigs?.target.excludedProjectProfileIds).toEqual(['legacy']);
    expect(() => state.rollbackToConfigSnapshot(old.id)).toThrow('隔离入口');
    expect(() => state.rollbackToConfigSnapshot(current.id)).not.toThrow();
  });
});

// Physical runtime observation is independent from the state ledger above.
import { ContainerService } from '../../src/services/container.js';
import type { IShellExecutor } from '../../src/types.js';
import { vi } from 'vitest';
it.each([
  ['', 0, true], ['exited|synthetic\n', 0, true], ['running|synthetic', 0, false],
  ['exited|legacy', 0, false], ['created|synthetic', 0, false], ['unparseable', 0, false], ['', 1, false],
])('checks actual branch containers with no data or mutation access: %s', async (stdout, exitCode, accepted) => {
  const commands: string[] = [];
  const shell: IShellExecutor = { exec: vi.fn(async (command: string) => { commands.push(command); return { stdout, stderr: '', exitCode }; }) };
  const runtime = new ContainerService(shell, { repoRoot: root, worktreeBase: root, masterPort: 9900, workerPort: 5500,
    dockerNetwork: 'test', portStart: 18000, sharedEnv: {}, jwt: { secret: 'test-only', issuer: 'test' } });
  const result = runtime.assertBranchStoppedForIsolation(target(), ['legacy']);
  if (accepted) await expect(result).resolves.toBeUndefined(); else await expect(result).rejects.toThrow();
  expect(commands).toHaveLength(1); expect(commands[0]).toContain('docker ps -a');
  expect(commands[0]).toContain('cds.branch.id=target'); expect(commands[0]).not.toMatch(/docker (start|run|exec|inspect|volume)/);
});

describe('permanent extra-service retirement', () => {
  const retire = (ids = ['synthetic']) => state.setBranchServiceIsolation('target', {
    expectedRevision: state.getBranchServiceIsolationRevision(target()), excludedProjectProfileIds: [],
    retireExtraProfileIds: ids,
  });
  it.each(['_global', 'p', 'target'])('rejects effective references from %s including template expansion', scope => {
    if (scope === '_global') state.getProject('p')!.inheritGlobalEnv = true;
    state.setCustomEnv({ END:'thetic', UPSTREAM:'http://syn${END}:8080' }, scope);
    const before=structuredClone(target());
    expect(() => retire()).toThrow('退役');
    expect(target()).toEqual(before);
  });
  it('ignores unrelated scopes and shadowed variables but checks mode results', () => {
    state.setCustomEnv({ UPSTREAM:'http://synthetic' }, '_global');
    state.setCustomEnv({ API_URL:'http://synthetic' }, 'sibling');
    state.setCustomEnv({ SERVER:'http://synthetic' }, 'p');
    state.setCustomEnv({ SERVER:'http://other' }, 'target');
    state.updateBuildProfile('help', { env: { HOST:'http://synthetic' }, activeDeployMode:'express',
      deployModes:{express:{ env:{HOST:'http://other'} }} as BuildProfile['deployModes'] });
    expect(() => retire()).not.toThrow();
  });
  it('rejects mode-only references, unresolved templates and credential leaks', () => {
    state.updateBuildProfile('help', { activeDeployMode:'express',
      deployModes:{express:{env:{HOST:'http://synthetic'}}} as BuildProfile['deployModes'] });
    expect(() => retire()).toThrow('退役');
    state.updateBuildProfile('help', {deployModes:undefined});
    state.setCustomEnv({ API:'http://${UNRESOLVED_PRIVATE_KEY}/x' }, 'target');
    expect(() => retire()).toThrow('无法核对');
    expect(() => retire()).not.toThrow('UNRESOLVED_PRIVATE_KEY');
  });
  it('protects membership through partial changes and detects damaged tail records', () => {
    state.setBranchExtraProfiles('target',[profile('synthetic'), profile('a'), profile('b')]);
    retire(['a']);
    expect(activeExtraProfiles(target()).map(p=>p.id)).toEqual(['synthetic','b']);
    retire(['synthetic']);
    expect(activeExtraProfiles(target()).map(p=>p.id)).toEqual(['b']);
    const copy=structuredClone(target());
    copy.extraProfiles!.reverse();
    expect(()=>state.assertProfileStorageDeclarationsPreserved([copy])).toThrow('退役');
    expect(()=>retire(['synthetic'])).toThrow('退役');
  });
  it('keeps stopped identities and raw declarations, excludes them from plans and starts after a cold boot', async () => {
    const branch = target();
    branch.services.synthetic = { profileId: 'synthetic', status: 'stopped', containerName: 'unused', containerId: 'a'.repeat(64), hostPort: 12345 };
    branch.services.help = { profileId: 'help', status: 'stopped', containerName: 'help', hostPort: 12346 };
    branch.lastStopSource = 'scheduler';
    state.setBranchProfileOverride(branch.id, 'synthetic', { env: { PRIVATE: 'not-for-output' } });
    const before = structuredClone(branch);
    const snap = state.createConfigSnapshot({ projectId: 'p', trigger: 'pre-destructive', label: 'before' });
    retire();
    expect(branch.services).toEqual(before.services);
    expect(activeBranchServices(branch)).toEqual({help:branch.services.help});
    expect(branch.extraProfiles).toEqual(before.extraProfiles);
    expect(branch.profileOverrides).toEqual(before.profileOverrides);
    expect(activeExtraProfiles(branch)).toHaveLength(0);
    expect(maskBranchExtraProfilesEnv(branch).profileOverrides).not.toHaveProperty('synthetic');
    expect(maskBranchExtraProfilesEnv(branch).extraProfiles).toEqual([]);
    expect(isAutoWakeEligible(branch)).toBe(false);
    expect(() => state.rollbackToConfigSnapshot(snap.id)).toThrow('退役');
    await state.flush();
    const cold = new StateService(path.join(root,'state.json'),root); cold.load();
    const restored = cold.getBranch('target')!;
    expect(restored.retirementNeedsDeploy).toBe(true);
    expect(restored.services.synthetic.containerId).toBe(before.services.synthetic.containerId);
    const plan = cold.getEffectiveProfilesForBranch(restored);
    expect(plan).toEqual(cold.getBuildProfilesForProject('p'));
    confirmRetirementDeployment(restored, plan);
    expect(restored.retirementNeedsDeploy).toBe(true);
    for (const p of plan) restored.services[p.id] = {profileId:p.id, status:'running', containerName:p.id,hostPort:12346};
    confirmRetirementDeployment(restored, plan);
    expect(restored.retirementNeedsDeploy).toBeUndefined();
    expect(Object.keys(activeBranchServices(restored))).toEqual(expect.arrayContaining(plan.map(p=>p.id)));
    expect(activeBranchServices(restored)).not.toHaveProperty('synthetic');
    expect(restored.services.synthetic).toEqual(before.services.synthetic);
    await cold.flush();
  });
  it('rejects reuse, clearing and hidden override writes while allowing ordinary service edits', () => {
    retire();
    expect(() => state.setBranchExtraProfiles('target', [profile('synthetic')])).toThrow('退役');
    expect(() => state.addBuildProfile(profile('synthetic'))).toThrow('退役');
    expect(() => state.setBranchProfileOverride('target','synthetic',{})).toThrow('退役');
    state.setBranchExtraProfiles('target',[profile('new')]);
    expect(activeExtraProfiles(target()).map(p=>p.id)).toEqual(['new']);
    state.setBranchExtraProfiles('target',[]);
    expect(target().extraProfiles?.map(p=>p.id)).toEqual(['synthetic']);
    expect(() => state.setBranchProfileOverride('target','help',{dependsOn:['synthetic']})).toThrow('退役');
  });
  it.each([[],['synthetic','synthetic'],['help'],['fake'],[''],['__proto__']].map(ids=>({ids})))('rejects invalid retirement %j without mutation', ({ids})=>{
    const before=structuredClone(target());
    expect(()=>retire(ids)).toThrow();
    expect(target()).toEqual(before);
  });
  it.each([{dependsOn:['synthetic']},{env:{ADDR:'http://synthetic:8080'}}])('blocks a live reference %j', override=>{
    state.setBranchProfileOverride('target','help',override);
    expect(()=>retire()).toThrow('退役');
    expect(target().retiredExtraCount).toBeUndefined();
  });
  it.each([{pinnedByUser:true},{isFavorite:true},{branch:'main'},{executorId:'remote'},{isColorMarked:true},{replicaSets:{synthetic:{}}}])('preserves protected or remote branch %j', patch=>{
    Object.assign(target(),patch);
    expect(()=>retire()).toThrow();
    expect(target().retiredExtraCount).toBeUndefined();
  });
});

it('retirements can be staged without rotating away the original recovery backup',()=>{
  const b=target();
  state.setBranchExtraProfiles(b.id,[profile('synthetic'),profile('another'),profile('third')]);
  const take=()=>state.createConfigSnapshot({projectId:'p',trigger:'manual',label:'fixture'});
  const first=take();
  const retire=(id:string,snapshot:string)=>state.setBranchServiceIsolation(b.id,{
    expectedRevision:state.getBranchServiceIsolationRevision(b),excludedProjectProfileIds:[],
    retireExtraProfileIds:[id],retirementSnapshotId:snapshot,
  });
  retire('synthetic',first.id);
  retire('another',first.id);
  state.setBranchExtraProfiles(b.id,[profile('third',{containerPort:9998})]);
  expect(()=>retire('third',first.id)).toThrow('快照');
  const fresh=take();
  retire('third',fresh.id);
  expect(activeExtraProfiles(b)).toEqual([]);
  expect(state.isRetirementSnapshot(first.id)).toBe(true);
  expect(state.deleteConfigSnapshot(first.id)).toBe(false);
  expect(b.extraProfiles?.find(p=>p.id==='third')?.containerPort).toBe(9998);
});

it('retains the exact archived backup under bounded rotation, keeps the archive, and rejects cross-project or changed snapshots',async()=>{
  const b=target();
  const archive={archivedAt:'2026-01-05',retireAt:'2026-02-05',reason:'stale',actor:'fixture'};
  b.archive={...archive};
  const take=(projectId='p')=>state.createConfigSnapshot({projectId,trigger:'manual',label:'fixture'});
  const retire=(retirementSnapshotId?:string)=>state.setBranchServiceIsolation(b.id,{
    expectedRevision:state.getBranchServiceIsolationRevision(b),excludedProjectProfileIds:[],
    retireExtraProfileIds:['synthetic'],retirementSnapshotId,
  });
  expect(()=>retire()).toThrow('快照');
  expect(()=>retire(take('other').id)).toThrow('快照');
  const stale=take();
  state.setBranchExtraProfiles('target',[profile('synthetic',{containerPort:9080})]);
  expect(()=>retire(stale.id)).toThrow('快照');
  const current=take();
  retire(current.id);
  expect(b.archive).toEqual(archive);
  expect(state.deleteConfigSnapshot(current.id)).toBe(false);
  for(let i=0;i<StateService.CONFIG_SNAPSHOT_LIMIT+2;i++)take();
  expect(state.getConfigSnapshot(stale.id)).toBeUndefined();
  expect(state.getConfigSnapshots()).toHaveLength(StateService.CONFIG_SNAPSHOT_LIMIT);
  await state.flush();
  const cold=new StateService(path.join(root,'state.json'),root);cold.load();
  expect(cold.getConfigSnapshot(current.id)?.payload).toEqual(current.payload);
  expect(cold.isRetirementSnapshot(current.id)).toBe(true);
  expect(cold.getBranch('target')?.archive).toEqual(archive);
  await cold.flush();
});

it('退役记录仅占五个有界当前值，不在分支或快照反复追加服务清单', () => {
  const bounds = {
    retiredExtraCount: Number.MAX_SAFE_INTEGER, retiredExtraDigest: 'a'.repeat(64),
    retiredExtraProfilesAt: new Date(8640000000000000).toISOString(),
    retirementNeedsDeploy: true, retirementSnapshotDigest: 'b'.repeat(64),
  };
  const size = (v: object) => BSON.calculateObjectSize(v) - BSON.calculateObjectSize({});
  for (const [key,value] of Object.entries(bounds)) {
    const k = ('BranchEntry.' + key) as keyof typeof policy;
    expect(size({ [key]: value })).toBeLessThanOrEqual((policy[k] as {maxBytes: number}).maxBytes);
  }
  expect(size(bounds)).toBeLessThanOrEqual(320);
});
