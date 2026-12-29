import { afterEach, expect, it, vi } from 'vitest';
import { configureImageCacheGovernance, ImageCacheGovernance } from '../../src/services/image-cache-governance.js';
import { inspectDeploymentArtifacts } from '../../src/services/artifact-admission.js';
import { ArtifactVerificationAttempt } from '../../src/services/artifact-verification-probe.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { BuildProfile } from '../../src/types.js';

const target = 'a'.repeat(40), rev = 'b'.repeat(40), id = 'sha256:' + 'c'.repeat(64);
const repo = 'ghcr.io/owner/app/api', primary = repo + ':sha-' + target, alias = repo + ':branch-work', backup = repo + ':branch-main';
afterEach(() => configureImageCacheGovernance(undefined));

function fixture({ diagnostic = 'manifest unknown\n', output = '', exitCode = 1, offline = false, persist = true } = {}) {
  const events: any[] = [], seen: string[] = [];
  const shell = new MockShellExecutor();
  shell.addResponsePattern(/docker info/, () => ({ exitCode: 0, stderr: '', stdout: JSON.stringify({ Architecture: 'x86_64', OSType: 'linux' }) }));
  shell.addResponsePattern(/docker manifest inspect --verbose/, command => {
    seen.push(command.input!); return { exitCode, stderr: diagnostic, stdout: output };
  });
  const measurement = new ArtifactVerificationAttempt();
  const cache = new ImageCacheGovernance({
    shell, catalog: '/not-used', instanceId: 'local', budgetBytes: 1, protectedReferences: () => [],
    audit: offline ? undefined : { record: () => { }, recordImmediate: async row => { events.push(row); }, findRecent: async () => persist ? events : [] }
  });
  configureImageCacheGovernance(cache);
  const prepare = vi.spyOn(cache, 'prepare').mockImplementation(async key => ({ token: key }));
  const execute = vi.spyOn(cache, 'executePull').mockImplementation(async (_token, ref) => ({ outcome: ref === backup ? 'success' : 'missing', recorded: true }));
  vi.spyOn(cache, 'settlePulls').mockImplementation(async ref => ref !== backup ? [] : [{
    outcome: 'success', identity: 'pull:fixture', source: 'caller', reservedBytesEstimate: 0,
    freshImage: { Id: id, RepoDigests: [repo + '@' + id], Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': rev } } }
  }]);
  const proof = vi.fn(async () => true);
  const profile: BuildProfile = {
    id: 'api', name: 'api', dockerImage: primary, containerPort: 3000, command: '', workDir: '.', prebuiltImage: true,
    fallbackImage: [alias, backup], buildScope: ['src/**']
  };
  const options = { measurement, projectId: 'project', previousArtifacts: [], isComponentUnchangedSince: proof, remainingMs: () => 60000 };
  const inspect = (cfg: Partial<BuildProfile> = {}, more: Partial<typeof options> & { retry?: { profileId: string } } = {}, current = () => { }) =>
    inspectDeploymentArtifacts(shell, [{ ...profile, ...cfg }], target, current, { ...options, ...more });
  const many = (rows: Partial<BuildProfile>[], extra = {}) => inspectDeploymentArtifacts(
    shell, rows.map((cfg, i) => ({ ...profile, id: 'role-' + i, ...cfg })), target, () => { }, { ...options, ...extra },
  );
  return { events, seen, prepare, execute, proof, measurement, inspect, many };
}

it('GHCR 主标签拉取缺失后，明确不存在的中间别名不预留、不拉取，最终镜像仍按摘要和构建范围核验', async () => {
  const t = fixture();
  const result = await t.inspect();
  expect(result).toMatchObject({ state: 'ready', artifacts: [{ requestedImage: primary, selectedImage: backup, revision: rev, image: repo + '@' + id, proof: { kind: 'component-unchanged' } }] });
  expect(t.proof).toHaveBeenCalledOnce();
  expect(t.prepare.mock.calls.map(c => c[0])).toEqual([primary, backup]);
  expect(t.execute.mock.calls.map(c => c[1])).toEqual([primary, backup]);
  expect(t.seen).toHaveLength(1); expect(t.seen[0]).toContain(alias);
  expect(t.events).toMatchObject([{ projectId: 'project', source: 'image-cache-registry-audit', details: { parseState: 'native-manifest-unknown', httpStatus: null } }]);
});
it.each([
  { diagnostic: 'manifest unknown\ndenied' }, { diagnostic: 'unauthorized: access denied' }, { diagnostic: 'context deadline exceeded' },
  { diagnostic: 'manifest unknown', exitCode: 124 }, { diagnostic: 'manifest unknown', output: 'unexpected' },
  { diagnostic: '', output: '{}', exitCode: 0 }, { diagnostic: 'manifest unknown: untrusted' }, { diagnostic: 'failed to inspect' },
  { diagnostic: 'no such manifest: ' + repo + ':branch-unrelated' }, { diagnostic: '403 not found' }, { diagnostic: 'manifest unknown', persist: false },
])('未知、拒绝、未落盘或成功查询不能代替真实拉取 %#', async cfg => {
  const t = fixture(cfg);
  expect((await t.inspect()).state).toBe('ready');
  expect(t.seen).toHaveLength(1);
  expect(t.execute.mock.calls.map(c => c[1])).toEqual([primary, alias, backup]);
});
it('清单缺失不构成放行的依据，下一张镜像范围不符时不启动', async () => {
  const t = fixture();
  t.proof.mockResolvedValue(false);
  expect(await t.inspect()).toMatchObject({ state: 'waiting', reason: 'revision-mismatch' });
  expect(t.prepare.mock.calls.map(c => c[0])).toEqual([primary, backup]);
});
it('主镜像无权限时不碰任何替代镜像', async () => {
  const t = fixture();
  t.execute.mockResolvedValueOnce({ outcome: 'access-denied', recorded: true });
  expect(await t.inspect()).toMatchObject({ state: 'waiting', reason: 'access-denied' });
  expect(t.seen).toHaveLength(0); expect(t.prepare).toHaveBeenCalledOnce();
});
it.each(['last', 'digest', 'other-repo', 'no-scope', 'retry', 'deadline', 'no-project', 'no-store', 'not-sha', 'other-tag'] as const)(
  '不在安全范围、不足预算或历史回执重试不额外查询 %s', async kind => {
    const t = fixture({ offline: kind === 'no-store' });
    const cfg: Partial<BuildProfile> = {};
    if (kind === 'last') cfg.fallbackImage = alias;
    if (kind === 'digest') cfg.fallbackImage = [repo + '@' + id, backup];
    if (kind === 'other-repo') cfg.fallbackImage = ['ghcr.io/another/worker:branch-work', backup];
    if (kind === 'no-scope') cfg.buildScope = [];
    if (kind === 'not-sha') cfg.dockerImage = repo + ':latest';
    if (kind === 'other-tag') cfg.fallbackImage = [repo + ':untrusted', backup];
    await t.inspect(cfg, { ...(kind === 'retry' ? { retry: { profileId: 'api' } } : {}), ...(kind === 'deadline' ? { remainingMs: () => 1700 } : {}), ...(kind === 'no-project' ? { projectId: '' } : {}) });
    expect(t.seen).toHaveLength(0);
  });
it('已取消时，不会因清单不存在继续拉取', async () => {
  const t = fixture();
  await expect(t.inspect({}, {}, () => { if (t.seen.length) throw Error('superseded'); })).rejects.toThrow('superseded');
  expect(t.execute.mock.calls.map(row => row[1])).toEqual([primary]);
});
it('一个服务的可选别名恰好是另一个服务的最后候选时，缺失提示不能跨角色生效', async () => {
  const t = fixture();
  expect(await t.many([{}, { fallbackImage: alias }])).toMatchObject({ state: 'waiting', reason: 'missing' });
  expect(t.seen).toHaveLength(1);
  expect(t.execute.mock.calls.map(c => c[1])).toEqual([primary, backup, alias]);
});
it('同一轮多个服务复用同一可选缺失提示，下一轮重新查证', async () => {
  const t = fixture();
  expect((await t.many([{}, {}, {}])).state).toBe('ready');
  expect(t.seen).toHaveLength(1);
  expect(t.execute.mock.calls.map(c => c[1])).toEqual([primary, backup]);
  expect((await t.inspect()).state).toBe('ready');
  expect(t.seen).toHaveLength(2);
  expect(t.execute.mock.calls.map(c => c[1])).toEqual([primary, backup, primary, backup]);
});
it.each([
  ['形似缺失但包含授权拒绝', 'manifest unknown\naccess denied', true, 1],
  ['回读不到持久审计', 'manifest unknown', false, 1],
  ['全部明确缺失时也不超过六次', 'manifest unknown', true, 6],
] as const)('跨服务遇到不明状态立刻停止附加查询，严格限制次数 %s', async (_, diagnostic, persist, n) => {
  const t = fixture({ diagnostic, persist });
  const rows = Array.from({ length: 8 }, (_, i) => ({ fallbackImage: [alias + i, backup] }));
  expect((await t.many(rows)).state).toBe('ready');
  expect(t.seen).toHaveLength(n);
  const expected = rows.slice(n === 6 ? 6 : 0).map(r => r.fallbackImage[0]);
  expect(t.execute.mock.calls.map(c => c[1]).filter(v => v.startsWith(alias))).toEqual(expected);
});
it('冲突重查、重放和没有构建比较能力的上下文都坚持直接核验', async () => {
  for (const ctx of [{ conflictProfileId: 'role-0' }, { replayImages: new Set([backup]) },
  { isComponentUnchangedSince: undefined }, { remainingMs: undefined }]) {
    const t = fixture();
    await t.many([{}], ctx);
    expect(t.seen).toHaveLength(0);
    expect(t.prepare).toHaveBeenCalledWith(alias, expect.anything(), false, true, true, undefined, true);
  }
});
it('不同仓库中的同名标签、CNB 及非 GHCR 全部保持原流程', async () => {
  for (const other of ['docker.cnb.cool/org/app', 'ghcr.io.other/app/api', 'ghcr.io/team/image;unsafe', 'registry.example.com/app']) {
    const t = fixture();
    await t.inspect({ dockerImage: other + ':sha-' + target, fallbackImage: [other + ':branch-work', other + ':branch-main'] });
    expect(t.seen).toHaveLength(0);
  }
});
