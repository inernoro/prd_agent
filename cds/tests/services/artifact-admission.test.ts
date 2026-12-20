import { branchVersionFacts } from '../../src/services/running-version.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configureImageCacheGovernance, ImageCacheGovernance, ImageCacheBudgetError } from '../../src/services/image-cache-governance.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import { admittedArtifactProfile, inspectDeploymentArtifacts } from '../../src/services/artifact-admission.js';
import { ArtifactVerificationAttempt, readArtifactVerificationProbe } from '../../src/services/artifact-verification-probe.js';
import type { BuildProfile } from '../../src/types.js';

const target = 'b'.repeat(40);
const image = `ghcr.io/owned/worker:sha-${target}`;
const id = `sha256:${'c'.repeat(64)}`;
const digest = `ghcr.io/owned/worker@${id}`;
const profile = (role: string): BuildProfile => ({ id: role, name: role, dockerImage: image, workDir: '.', command: '',
  containerPort: 3000, prebuiltImage: true });
afterEach(() => configureImageCacheGovernance(undefined));
function fixture() {
  const shell = new MockShellExecutor();
  shell.addResponsePattern(/docker info/, () => ({ stdout: JSON.stringify({ Architecture: 'x86_64', OSType: 'linux' }), stderr: '', exitCode: 0 }));
  shell.addResponsePattern(/docker pull/, () => ({ stdout: 'pulled', stderr: '', exitCode: 0 }));
  shell.addResponsePattern(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'amd64',
    Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
  return shell;
}

function lostResponse() {
  const shell = fixture();
  const measurement = new ArtifactVerificationAttempt();
  const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'replay', budgetBytes: 1, protectedReferences: () => [] });
  configureImageCacheGovernance(cache);
  const prepare = vi.spyOn(cache, 'prepare').mockResolvedValue({ token: 'owned-pin' });
  const execute = vi.spyOn(cache, 'executePull').mockRejectedValue(new Error('lost response'));
  const settle = vi.spyOn(cache, 'settlePulls').mockResolvedValue([]);
  const inspect = () => inspectDeploymentArtifacts(shell, [profile('api')], target, () => {}, { measurement });
  return { shell, measurement, prepare, execute, settle, inspect };
}

describe('完整预构建产物准入', () => {
  it.each(['current', 'old', 'ambiguous', 'other-platform', 'same-digest', 'audit-offline', 'receipt-lost', 'receipt-mismatch'] as const)(
    '目标缺失且未结拉取只读到旧回退镜像时，从同一仓库的当前清单恢复，证据不足不放行（%s）', async scenario => {
      const shell = fixture(), measurement = new ArtifactVerificationAttempt();
      const alias = 'ghcr.io/owned/worker:branch-main';
      const remote = 'sha256:' + 'e'.repeat(64), fixed = 'ghcr.io/owned/worker@' + remote;
      const events: any[] = [];
      const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'match', budgetBytes: 1,
        protectedReferences: () => [], audit: {
          record: () => {}, recordImmediate: async row => { events.push(row); },
          findRecent: async () => scenario === 'audit-offline' ? [] : events,
        } });
      configureImageCacheGovernance(cache);
      const old = 'a'.repeat(40), main = 'f'.repeat(40);
      const metadata = (revision: string, ref: string) => ({ Id: id, RepoDigests: [ref], Os: 'linux', Architecture: 'amd64',
        Config: { Labels: { 'org.opencontainers.image.revision': revision } } });
      const prepare = vi.spyOn(cache, 'prepare').mockResolvedValueOnce({ knownMissing: true })
        .mockResolvedValueOnce({ confirmedImage: metadata(old, digest) }).mockResolvedValue({ token: 'fixed' });
      const descriptor = { Descriptor: { digest: scenario === 'same-digest' ? id : remote,
        platform: { os: 'linux', architecture: scenario === 'other-platform' ? 'arm64' : 'amd64' } } };
      shell.addResponsePatternFirst(/docker manifest inspect --verbose/, () => ({
        stdout: JSON.stringify(scenario === 'ambiguous' ? [descriptor, descriptor] : [descriptor]), stderr: '', exitCode: 0 }));
      const pull = vi.spyOn(cache, 'executePull').mockResolvedValue({ outcome: 'success', recorded: true });
      vi.spyOn(cache, 'settlePulls').mockResolvedValue(scenario === 'receipt-lost' ? [] : [{ outcome: 'success', identity: 'pull:fixture',
        source: 'caller', reservedBytesEstimate: 0, freshImage: metadata(scenario === 'old' ? old : main,
          scenario === 'receipt-mismatch' ? digest : fixed) }]);
      const compare = vi.fn(async (revision: string) => revision === main);
      const result = await inspectDeploymentArtifacts(shell, [{ ...profile('design'), fallbackImage: alias, buildScope: ['design/**'] }],
        target, () => {}, { measurement, previousArtifacts: [], projectId: 'owned', isComponentUnchangedSince: compare });
      expect(events).toHaveLength(1);
      expect(measurement.hasSignal('pending-fallback-rejected')).toBe(true);
      const resolved = ['current', 'old', 'receipt-lost', 'receipt-mismatch'].includes(scenario);
      expect(prepare.mock.calls.map(row => row[0])).toEqual(resolved ? [image, alias, fixed] : [image, alias]);
      expect(pull.mock.calls.map(row => row[1])).toEqual(resolved ? [fixed] : []);
      if (scenario === 'current') {
        expect(result).toMatchObject({ state: 'ready', artifacts: [{ selectedImage: alias, requestedImage: image, image: fixed,
          revision: main, proof: { kind: 'component-unchanged', buildScope: ['design/**'] } }] });
        expect(compare.mock.calls.map(row => row[0])).toEqual([old, main]);
      } else {
        expect(result).toMatchObject({ state: 'waiting', artifacts: [],
          reason: scenario.startsWith('receipt-') ? 'verification-unavailable' : 'revision-mismatch' });
      }
    });

  it('六个服务卡在最后一个时只开启阻塞项，收到新产物时仍复核五份旧摘要', async () => {
    const shell = fixture();
    const services = Array.from({ length: 6 }, (_, i) => ({ ...profile('s' + i), dockerImage: image.replace('/worker:', '/s' + i + ':') }));
    const previousArtifacts = services.slice(0, 5).map(p => ({ profileIds: [p.id], requestedImage: p.dockerImage,
      selectedImage: p.dockerImage, image: digest.replace('worker', p.id), revision: target, platform: 'linux/amd64' }));
    let pass = false;
    const seen: string[] = [];
    shell.addResponsePatternFirst(/docker image inspect .*\/(s[0-5])[:@]/, ([, service]) => {
      seen.push(service);
      return { exitCode: 0, stderr: '', stdout: JSON.stringify([{ Id: id, RepoDigests: [digest.replace('worker', service)], Os: 'linux',
        Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': service === 's5' && !pass ? 'a'.repeat(40) : target } } }]) };
    });
    const check = () => inspectDeploymentArtifacts(shell, services, target, undefined, { conflictProfileId: 's5', previousArtifacts });
    expect(await check()).toMatchObject({ state: 'waiting', reason: 'revision-mismatch', artifacts: previousArtifacts,
      conflict: { kind: 'revision-different', candidate: 'primary' } });
    expect(seen).toEqual(['s5']);
    pass = true; seen.length = 0;
    expect((await check()).state).toBe('ready');
    expect(seen).toEqual(['s5', 's0', 's1', 's2', 's3', 's4']);
  });
  it('已存在同一引用的预留时标明等待，不误报本轮首次拉取结果丢失', async () => {
    const { prepare, execute, settle, inspect, measurement } = lostResponse();
    prepare.mockResolvedValue({ awaitingPullResult: true });
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'verification-unavailable' });
    expect(measurement.snapshot()).toMatchObject({ signals: ['pull-reservation-pending'], lastStep: 'reserve', pullRequests: 0 });
    expect(execute).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
  });
  it.each(['unchanged', 'changed', 'no-scope', 'wrong-platform', 'wrong-repository', 'still-pending'] as const)(
    '仅在已配置回退镜像的固定内容和构建输入都核验通过时复用（%s）', async scenario => {
      const { shell, prepare, execute, settle, measurement } = lostResponse();
      const fallback = 'ghcr.io/owned/worker:branch-main';
      const otherRepo = 'ghcr.io/other/worker:branch-main';
      const revision = 'a'.repeat(40);
      const buildScope = scenario === 'no-scope' ? undefined : ['llmgw/console-api/**', '.github/workflows/branch-image.yml'];
      const isComponentUnchangedSince = vi.fn(async () => scenario !== 'changed');
      prepare.mockResolvedValueOnce({ knownMissing: true }).mockResolvedValueOnce({
        awaitingPullResult: scenario === 'still-pending',
        confirmedImage: {
          Id: id, RepoDigests: [scenario === 'wrong-repository' ? digest.replace('/owned/', '/other/') : digest],
          Os: 'linux', Architecture: scenario === 'wrong-platform' ? 'arm64' : 'amd64',
          Config: { Labels: { 'org.opencontainers.image.revision': revision } },
        },
      });
      const result = await inspectDeploymentArtifacts(shell,
        [{ ...profile('llmgw'), fallbackImage: [otherRepo, fallback], buildScope }], target, () => {},
        { retry: { profileId: 'llmgw' }, measurement, isComponentUnchangedSince });
      expect(prepare.mock.calls.map(args => [args[0], args[6]])).toEqual([[image, undefined], [fallback, true]]);
      expect(execute).not.toHaveBeenCalled();
      expect(settle).not.toHaveBeenCalled();
      expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toHaveLength(0);
      if (scenario === 'unchanged' || scenario === 'changed') {
        expect(isComponentUnchangedSince).toHaveBeenCalledWith(revision, target, buildScope);
      } else expect(isComponentUnchangedSince).not.toHaveBeenCalled();
      if (scenario === 'unchanged') {
        expect(result).toMatchObject({ state: 'ready', artifacts: [{ selectedImage: fallback, requestedImage: image, image: digest,
          revision, proof: { kind: 'component-unchanged', buildScope } }] });
        expect(measurement.snapshot()).toMatchObject({ pullRequests: 0, reusedImages: 1 });
      } else expect(result).toMatchObject({ state: 'waiting', artifacts: [] });
    });
  it.each([false, true])('可选回退缺凭据时保留主镜像等待，获证候选仍可用（有后续候选=%s）', async hasLaterFallback => {
    const shell = fixture();
    const denied = 'ghcr.io/owned/worker:branch-private', later = 'ghcr.io/owned/worker:branch-main';
    const api = { ...profile('api'), fallbackImage: hasLaterFallback ? [denied, later] : [denied] };
    let primaryReady = false;
    const pulls: string[] = [];
    shell.addResponsePatternFirst(/docker pull '([^']+)'/, ([, reference]) => {
      pulls.push(reference);
      if (reference === image && !primaryReady) return { stdout: '', stderr: 'manifest unknown', exitCode: 1 };
      if (reference === denied) return { stdout: '', stderr: 'authorization failed: no basic auth credentials', exitCode: 1 };
      return { stdout: 'pulled', stderr: '', exitCode: 0 };
    });
    const first = new ArtifactVerificationAttempt();
    const seen = await inspectDeploymentArtifacts(shell, [api], target, () => {}, { measurement: first });
    if (hasLaterFallback) {
      expect(seen).toMatchObject({ state: 'ready', artifacts: [{ requestedImage: image, selectedImage: later, image: digest, revision: target }] });
    } else {
      expect(seen).toMatchObject({ state: 'waiting', reason: 'missing', profileIds: ['api'], artifacts: [] });
    }
    expect(pulls).toEqual(hasLaterFallback ? [image, denied, later] : [image, denied]);
    expect(first.hasSignal('registry-no-credentials')).toBe(false);
    primaryReady = true;
    const retry = new ArtifactVerificationAttempt(true);
    expect(await inspectDeploymentArtifacts(shell, [api], target, () => {}, { measurement: retry, retry: { profileId: 'api' } }))
      .toMatchObject({ state: 'ready', artifacts: [{ requestedImage: image, selectedImage: image, image: digest, revision: target }] });
    expect(pulls.at(-1)).toBe(image);
    expect(retry.hasSignal('registry-no-credentials')).toBe(false);
  });
  it('回退镜像的原生拒绝回执不污染后续必需服务的普通拒绝凭据诊断', async () => {
    const { shell, execute, settle, measurement } = lostResponse();
    const denied = 'ghcr.io/owned/worker:branch-private', later = 'ghcr.io/owned/worker:branch-main';
    const web = { ...profile('web'), dockerImage: `ghcr.io/owned/web:sha-${target}` };
    execute.mockResolvedValueOnce({ outcome: 'missing', recorded: true })
      .mockRejectedValueOnce(new Error('lost response'))
      .mockResolvedValueOnce({ outcome: 'success', recorded: true })
      .mockResolvedValueOnce({ outcome: 'access-denied', recorded: true });
    const receipt = { identity: 'pull:owned', source: 'caller' as const, reservedBytesEstimate: 1024 };
    settle.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...receipt, outcome: 'access-denied', diagnostic: { signals: [{ code: 'registry-no-credentials' }] } }])
      .mockResolvedValueOnce([{ ...receipt, outcome: 'success' }]);
    const result = await inspectDeploymentArtifacts(shell, [{ ...profile('api'), fallbackImage: [denied, later] }, web],
      target, () => {}, { measurement });
    expect(result).toMatchObject({ state: 'waiting', reason: 'access-denied', profileIds: ['web'] });
    expect(execute.mock.calls.map(([, ref]) => ref)).toEqual([image, denied, later, web.dockerImage]);
    expect(measurement.hasSignal('registry-no-credentials')).toBe(false);
  });
  it('本轮拉取响应与回执均未收到时继续等待', async () => {
    const { inspect, measurement, settle } = lostResponse();
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'verification-unavailable' });
    expect(measurement.snapshot()).toMatchObject({ signals: ['pull-result-unknown'], lastStep: 'receipt', pullRequests: 1 });
    expect(settle).toHaveBeenCalledWith('owned-pin', true);
  });
  it.each(['missing', 'access-denied'] as const)('本轮响应丢失时使用同一预留的明确收据 %s', async outcome => {
    const { inspect, settle, measurement } = lostResponse();
    settle.mockResolvedValue([{ identity: 'pull:owned', outcome, source: 'scheduled', reservedBytesEstimate: 1024 }]);
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: outcome });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith('owned-pin', true);
    expect(measurement.snapshot().signals).toBeUndefined();
  });
  it.each(['immediate', 'replayed'] as const)('保留原生凭据缺失信号（%s）', async path => {
    const { execute, settle, inspect, measurement } = lostResponse();
    if (path === 'immediate') {
      execute.mockResolvedValue({ outcome: 'access-denied', recorded: true, signal: 'registry-no-credentials' });
    } else {
      settle.mockResolvedValue([{ identity: 'pull:owned', outcome: 'access-denied', source: 'scheduled', reservedBytesEstimate: 1024,
        diagnostic: { signals: [{ code: 'registry-no-credentials' }] } }]);
    }
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'access-denied', artifacts: [] });
    expect(measurement.hasSignal('registry-no-credentials')).toBe(true);
  });
  it('远端执行器的认证子原因经过探针白名单后可用于首轮判定', () => {
    const measurement = new ArtifactVerificationAttempt();
    measurement.useRemoteProbe({ pullRequests: 1, pullsSucceeded: 0, reusedImages: 0, stepsMs: {}, signals: ['registry-no-credentials'] });
    expect(measurement.hasSignal('registry-no-credentials')).toBe(true);
  });
  it('本轮响应丢失但后台已有成功回执时重新核验本地镜像', async () => {
    const { shell, inspect, settle, measurement } = lostResponse();
    settle.mockResolvedValue([{ identity: 'pull:owned', outcome: 'success', source: 'scheduled', reservedBytesEstimate: 1024 }]);
    expect(await inspect()).toMatchObject({ state: 'ready', artifacts: [{ image: digest, revision: target, platform: 'linux/amd64' }] });
    expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toHaveLength(1);
    expect(settle).toHaveBeenCalledTimes(1);
    expect(measurement.snapshot()).toMatchObject({ pullRequests: 1, pullsSucceeded: 1 });
    expect(measurement.snapshot().signals).toBeUndefined();
  });
  it('本轮响应丢失且结清回执附带的镜像平台不符时拒绝准入', async () => {
    const { inspect, settle, execute } = lostResponse();
    execute.mockResolvedValue({ outcome: 'verification-unavailable', recorded: false });
    settle.mockResolvedValue([{ identity: 'pull:owned', outcome: 'success', source: 'caller', reservedBytesEstimate: 1024,
      freshImage: { Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'arm64',
        Config: { Labels: { 'org.opencontainers.image.revision': target } } } }]);
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'platform-mismatch', artifacts: [] });
  });
  it('没有原生完成回执时只请求结清有安全证据的预留', async () => {
    const shell=fixture();const cache=new ImageCacheGovernance({shell,catalog:'/unused',instanceId:'pull-failure',budgetBytes:1,protectedReferences:()=>[]});
    vi.spyOn(cache,'prepare').mockResolvedValue({token:'owned-pin'});
    vi.spyOn(cache,'executePull').mockResolvedValue({outcome:'verification-unavailable',recorded:false});
    const settle=vi.spyOn(cache,'settlePulls').mockResolvedValue([]);configureImageCacheGovernance(cache);
    expect(await inspectDeploymentArtifacts(shell,[profile('api')],target)).toMatchObject({state:'waiting'});
    expect(settle).toHaveBeenCalledWith('owned-pin', true);
  });
  it('只有匹配本轮原生完成回执的失败才结清拉取预留', async () => {
    const shell=fixture();const cache=new ImageCacheGovernance({shell,catalog:'/unused',instanceId:'pull-failure',budgetBytes:1,protectedReferences:()=>[]});
    vi.spyOn(cache,'prepare').mockResolvedValue({token:'owned-pin'});
    vi.spyOn(cache,'executePull').mockResolvedValue({outcome:'missing',recorded:true});
    const settle=vi.spyOn(cache,'settlePulls').mockResolvedValue([]);configureImageCacheGovernance(cache);
    expect(await inspectDeploymentArtifacts(shell,[profile('api')],target)).toMatchObject({state:'waiting'});
    expect(settle).toHaveBeenCalledWith('owned-pin');
  });
  it.each([target, 'a'.repeat(40)])('拉取结清已现场观察的内容仍须核对目标，不重复调用 Docker（%s）', async revision => {
    const shell = fixture();
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'current', budgetBytes: 1, protectedReferences: () => [] });
    configureImageCacheGovernance(cache);
    vi.spyOn(cache, 'prepare').mockResolvedValue({ token: 'owned-pin' });
    vi.spyOn(cache, 'executePull').mockResolvedValue({ outcome: 'success', recorded: true });
    vi.spyOn(cache, 'settlePulls').mockResolvedValue([{ identity: 'pull:fixture', outcome: 'success', source: 'caller', reservedBytesEstimate: 0,
      freshImage: { Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': revision } } } }]);
    const result = await inspectDeploymentArtifacts(shell, [profile('api')], target);
    expect(result).toMatchObject(revision === target ? { state: 'ready', artifacts: [{ image: digest, revision }] }
      : { state: 'waiting', reason: 'revision-mismatch' });
    expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toHaveLength(0);
  });
  it.each([0, 1])('原生拉取已完成时，即使全轮校验到期也结清预留（退出码 %i）', async exitCode => {
    const shell = fixture();
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'pull-deadline', budgetBytes: 1, protectedReferences: () => [] });
    vi.spyOn(cache, 'prepare').mockResolvedValue({ token: 'owned-pin' });
    const outcome = exitCode === 0 ? 'success' : 'missing';
    const settle = vi.spyOn(cache, 'settlePulls').mockResolvedValue([{ identity: 'pull:fixture', outcome, source: 'caller', reservedBytesEstimate: 0 }]);
    configureImageCacheGovernance(cache);
    let expired = false;
    vi.spyOn(cache, 'executePull').mockImplementation(async () => {
      expired = true;
      return { outcome, recorded: true };
    });
    const options = { remainingMs: () => {
      if (expired) throw new Error('inspection deadline');
      return 1_000;
    } };
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], target, () => {}, options))
      .toMatchObject({ state: 'waiting', reason: 'verification-unavailable', artifacts: [] });
    expect(settle).toHaveBeenCalledTimes(1);
    expect(settle).toHaveBeenCalledWith('owned-pin');
    expect(shell.commands.some(command => command.startsWith('docker image inspect'))).toBe(false);
  });
  it('本地已有可变标签仍在拉取前预留新内容，预算不足时不执行pull', async () => {
    const shell = fixture();const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'tag-budget', budgetBytes: 1, protectedReferences: () => [] });
    const prepare = vi.spyOn(cache, 'prepare').mockImplementation(async (_image, _current, _present, forceNew) => {
      if (forceNew) throw new ImageCacheBudgetError('new content would exceed budget');return { token: 'cached-tag-pin' };
    });
    vi.spyOn(cache, 'confirm').mockResolvedValue({});configureImageCacheGovernance(cache);
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], target)).toMatchObject({ state: 'waiting', reason: 'cache-budget' });
    expect(prepare).toHaveBeenCalledWith(image, expect.any(Function), false, true, true, undefined);
    expect(shell.commands.filter(command => command.startsWith('docker pull '))).toEqual([]);
  });
  it('已缓存固定digest和纯本地产物保持原有复用，不预留不存在的新内容', async () => {
    const shell = fixture();const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'immutable-budget', budgetBytes: 1, protectedReferences: () => [] });
    const prepare = vi.spyOn(cache, 'prepare').mockResolvedValue({ token: 'immutable-pin' });
    vi.spyOn(cache, 'confirm').mockResolvedValue({});
    vi.spyOn(cache, 'executePull').mockResolvedValue({outcome:'success',recorded:true});
    vi.spyOn(cache, 'settlePulls').mockResolvedValue([{identity:'pull:fixture',outcome:'success',source:'caller',reservedBytesEstimate:0}]);
    configureImageCacheGovernance(cache);
    expect((await inspectDeploymentArtifacts(shell, [{ ...profile('api'), dockerImage: digest }], target)).state).toBe('ready');
    expect(prepare).toHaveBeenLastCalledWith(digest, expect.any(Function), false, false, true, undefined);
    expect((await inspectDeploymentArtifacts(shell, [{ ...profile('api'), localArtifact: true }], target, () => {}, { inspectLocalArtifacts: true })).state).toBe('ready');
    expect(prepare).toHaveBeenLastCalledWith(image, expect.any(Function), true, false, false, undefined);
  });

  it('上一轮耗尽时优先核验卡住的服务，已结清的同提交镜像不再拉取，全部通过后才准入', async () => {
    const shell = fixture();
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'retry', budgetBytes: 1, protectedReferences: () => [] });
    const web = { ...profile('web'), dockerImage: `ghcr.io/owned/web:sha-${target}` };
    const webDigest = digest.replace('/worker@', '/web@');
    const webId = `sha256:${'d'.repeat(64)}`;
    const metadata = (Id: string, repoDigest: string) => ({
      Id, RepoDigests: [repoDigest], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': target } },
    });
    shell.addResponsePatternFirst(/docker image inspect .*\/web:/, () => ({
      stdout: JSON.stringify([metadata(webId, webDigest)]), stderr: '', exitCode: 0,
    }));
    let expired = false;
    let firstRound = true;
    const prepare = vi.spyOn(cache, 'prepare').mockImplementation(async (ref, _check, _present, _force, _native, reuseRevision) => {
      if (ref === web.dockerImage && firstRound) expired = true;
      if (ref === image && reuseRevision === target) return { confirmedImage: metadata(id, digest) };
      return { token: ref };
    });
    const remainingMs = () => {
      if (expired) throw new Error('inspection deadline');
      return 1_000;
    };
    const execute = vi.spyOn(cache, 'executePull').mockImplementation(async (_token, _image, _check, left) => {
      left?.();
      return { outcome: 'success', recorded: true };
    });
    const settle = vi.spyOn(cache, 'settlePulls').mockImplementation(async (_token, release) => [{
      identity: 'pull:fixture', outcome: release ? 'never-started' : 'success', source: 'caller', reservedBytesEstimate: 0,
    }]);
    configureImageCacheGovernance(cache);

    const first = await inspectDeploymentArtifacts(shell, [profile('api'), web], target, () => {}, { remainingMs });
    expect(first).toMatchObject({ state: 'waiting', reason: 'verification-unavailable', profileIds: ['web'], artifacts: [] });
    expect(settle).toHaveBeenCalledWith(web.dockerImage, true);

    firstRound = false;
    expired = false;
    prepare.mockClear();
    execute.mockClear();
    const measurement = new ArtifactVerificationAttempt(true);
    const retried = await inspectDeploymentArtifacts(shell, [profile('api'), web], target, () => {}, {
      remainingMs, retry: { profileId: first.profileIds?.[0] }, measurement,
    });
    expect(prepare.mock.calls.map(([ref]) => ref)).toEqual([web.dockerImage, image]);
    expect(execute.mock.calls.map(([, ref]) => ref)).toEqual([web.dockerImage]);
    expect(measurement.snapshot()).toMatchObject({ pullRequests: 1, pullsSucceeded: 1, reusedImages: 1, lastStep: 'compare' });
    expect(retried).toMatchObject({ state: 'ready', artifacts: [
      { profileIds: ['web'], image: webDigest, revision: target }, { profileIds: ['api'], image: digest, revision: target },
    ] });
  });

  it.each([true, false])('从已固定的等价后端镜像续验，复核失败时重新拉取（本地摘要存在 %s）', async present => {
    const shell = fixture();
    const revision = 'a'.repeat(40);
    const fallback = 'ghcr.io/owned/worker:branch-main';
    const web = { ...profile('web'), dockerImage: `ghcr.io/owned/web:sha-${target}` };
    const api = { ...profile('api'), fallbackImage: fallback, buildScope: ['api'] };
    const webDigest = digest.replace('/worker@', '/web@');
    const metadata = (reference: string, sha: string) => ({ Id: id, RepoDigests: [reference], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': sha } } });
    shell.addResponsePatternFirst(/docker image inspect .*/, ([command]) => ({ stdout: JSON.stringify([command.includes('/web:')
      ? metadata(webDigest, target) : metadata(digest, revision)]), stderr: '', exitCode: 0 }));
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'checkpoint', budgetBytes: 1, protectedReferences: () => [] });
    let expired = false;
    let firstRound = true;
    const prepare = vi.spyOn(cache, 'prepare').mockImplementation(async (reference, _current, requirePresent) => {
      if (reference === web.dockerImage && firstRound) expired = true;
      if (requirePresent && !present) return { absent: true };
      return { token: reference };
    });
    const pull = vi.spyOn(cache, 'executePull').mockImplementation(async (_token, reference, _current, remaining) => {
      remaining?.();
      return { outcome: reference === image ? 'missing' : 'success', recorded: true };
    });
    vi.spyOn(cache, 'settlePulls').mockResolvedValue([{ identity: 'pull:fixture', outcome: 'success', source: 'caller', reservedBytesEstimate: 0 }]);
    vi.spyOn(cache, 'confirm').mockResolvedValue({});
    configureImageCacheGovernance(cache);
    const compare = vi.fn().mockResolvedValue(true);
    const remainingMs = () => { if (expired) throw new Error('inspection deadline'); return 1_000; };
    const first = await inspectDeploymentArtifacts(shell, [api, web], target, undefined,
      { previousArtifacts: [], remainingMs, isComponentUnchangedSince: compare });
    expect(first).toMatchObject({ state: 'waiting', profileIds: ['web'], artifacts: [
      { profileIds: ['api'], requestedImage: image, selectedImage: fallback, image: digest, revision,
        proof: { kind: 'component-unchanged', buildScope: ['api'] } },
    ] });
    expect(() => admittedArtifactProfile(api, first)).toThrow();

    firstRound = false;
    expired = false;
    prepare.mockClear();
    pull.mockClear();
    compare.mockClear();
    const second = await inspectDeploymentArtifacts(shell, [api, web], target, undefined,
      { previousArtifacts: first.artifacts, retry: { profileId: 'web' }, remainingMs, isComponentUnchangedSince: compare });
    expect(prepare.mock.calls.map(([reference, , readOnly]) => [reference, readOnly])).toEqual([
      [digest, true], ...(present ? [] : [[image, false], [fallback, false]]), [web.dockerImage, false],
    ]);
    expect(pull.mock.calls.map(([, reference]) => reference)).toEqual(present ? [web.dockerImage] : [image, fallback, web.dockerImage]);
    expect(compare).toHaveBeenCalledWith(revision, target, ['api']);
    expect(second).toMatchObject({ state: 'ready', artifacts: [{ image: digest }, { image: webDigest }] });
    if (present) {
      const changed = await inspectDeploymentArtifacts(shell, [{ ...api, buildScope: ['api', 'shared'] }, web], target, undefined,
        { previousArtifacts: first.artifacts, remainingMs, isComponentUnchangedSince: async () => false });
      expect(changed).toMatchObject({ state: 'waiting', reason: 'revision-mismatch', artifacts: [] });
    }
  });

  it('只接收远端探针的有界数值与已识别阶段和原因', () => {
    expect(readArtifactVerificationProbe({
      pullRequests: 2, pullsSucceeded: 1, reusedImages: 1,
      lastStep: 'receipt', signals: ['private diagnostic', 'receipt-unconfirmed', 'receipt-unconfirmed'],
      stepsMs: { pull: 120, receipt: -1, daemon: 4_000_000, command: 'private output' },
      token: 'private token',
    })).toEqual({
      pullRequests: 2, pullsSucceeded: 1, reusedImages: 1, stepsMs: { pull: 120 },
      lastStep: 'receipt', signals: ['receipt-unconfirmed'],
    });
    expect(readArtifactVerificationProbe({ pullRequests: 1, pullsSucceeded: 2, reusedImages: 0, stepsMs: {} })).toBeUndefined();
  });

  it('全量部署已预检的固定镜像使用只读通道复核内容，不会在并发启动时再抢账本', async () => {
    const shell = fixture();
    const exec = vi.spyOn(shell, 'exec');
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'prepared-runtime',
      budgetBytes: 1, protectedReferences: () => [] });
    const prepare = vi.spyOn(cache, 'prepare').mockRejectedValue(new Error('catalog-busy'));
    configureImageCacheGovernance(cache);
    const local = { ...profile('api'), dockerImage: digest, localArtifact: true };
    expect(await inspectDeploymentArtifacts(shell, [local], target, () => {}, { inspectLocalArtifacts: true, localStorageImageId: id }))
      .toMatchObject({ state: 'ready', artifacts: [{ image: digest, revision: target, platform: 'linux/amd64' }] });
    expect(prepare).not.toHaveBeenCalled();
    expect(exec.mock.calls.map(([, options]) => options?.executionLane)).toEqual(['observation', 'observation']);
    expect(await inspectDeploymentArtifacts(shell, [local], target, () => {}, {
      inspectLocalArtifacts: true, localStorageImageId: `sha256:${'d'.repeat(64)}`,
    })).toMatchObject({ state: 'waiting', reason: 'verification-unavailable', artifacts: [] });
    expect(prepare).not.toHaveBeenCalled();
  });

  it('共用镜像的四个逻辑角色只核验一次，并以固定内容启动而不保留源码回退', async () => {
    const shell = fixture(); const roles = ['generation', 'code-return', 'product-batch', 'common'];
    const result = await inspectDeploymentArtifacts(shell, roles.map(profile), target);
    expect(result.state).toBe('ready'); expect(result.artifacts[0].profileIds).toEqual(roles);
    expect(shell.commands.filter(command => command.startsWith('docker pull'))).toHaveLength(1);
    expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toHaveLength(1);
    const original = { ...profile('common'), fallbackImage: 'old:tag', sourceFallbackProfile: { ...profile('source'), command: 'build', prebuiltImage: false } };
    expect(admittedArtifactProfile(original, result)).toMatchObject({ dockerImage: digest.replace('@', `:sha-${target}@`), localArtifact: true, fallbackImage: undefined, sourceFallbackProfile: undefined });
    expect(original.dockerImage).toBe(image); expect(original.fallbackImage).toBe('old:tag');
  });


  it('固定摘要运行保留已核验提交，目标推进仍只展示当前产物身份', async () => {
    const admission = await inspectDeploymentArtifacts(fixture(), [profile('api')], target);
    const runtime = admittedArtifactProfile(profile('api'), admission);
    const branch = { services: { api: { profileId: 'api', status: 'running', deployedImage: runtime.dockerImage } },
      githubCommitSha: 'a'.repeat(40), ciTargetSha: 'a'.repeat(40) } as any;
    expect(runtime.dockerImage?.split('@')[1]).toBe(digest.split('@')[1]);
    expect(branchVersionFacts(branch)).toEqual({ runningCommitSha: target, targetCommitSha: 'a'.repeat(40) });
    const version = { ...profile('api'), dockerImage: runtime.dockerImage };
    const repeated = await inspectDeploymentArtifacts(fixture(), [version], target);
    expect(admittedArtifactProfile(version, repeated).dockerImage).toBe(runtime.dockerImage);
  });

  it('带 registry 端口的固定摘要也保留原仓库与核验身份', async () => {
    const admission = await inspectDeploymentArtifacts(fixture(), [profile('api')], target);
    admission.artifacts[0].image = `127.0.0.1:5000/owned/api@sha256:${'d'.repeat(64)}`;
    expect(admittedArtifactProfile(profile('api'), admission).dockerImage)
      .toBe(`127.0.0.1:5000/owned/api:sha-${target}@sha256:${'d'.repeat(64)}`);
  });
  it('最后一个必需镜像不存在时，整轮保持等待而不发布部分准入', async () => {
    const shell = fixture();
    shell.addResponsePatternFirst(/docker pull .*web/, () => ({ stdout: '', stderr: 'manifest unknown', exitCode: 1 }));
    const result = await inspectDeploymentArtifacts(shell, [profile('api'), { ...profile('web'), dockerImage: `ghcr.io/owned/web:sha-${target}` }], target);
    expect(result).toMatchObject({ state: 'waiting', reason: 'missing', profileIds: ['web'], artifacts: [] });
    expect(shell.commands.some(command => /docker (run|rm)|database|network create/.test(command))).toBe(false);
  });

  it.each([
    ['unauthorized: authentication required', 'access-denied'],
    ['denied: requested access to the resource is denied', 'access-denied'],
    ['Error response from daemon: unexpected status from HEAD request: 401 Unauthorized', 'access-denied'],
    ['Error response from daemon: unauthorized-proxy/api:latest: manifest unknown', 'missing'],
    ['permission denied: /var/run/docker.sock', 'verification-unavailable'],
    ['failed to resolve reference "registry.example/unauthorized:latest": TLS handshake timeout', 'verification-unavailable'],
    [`Error response from daemon: failed to resolve reference "${image}": pull access denied, repository does not exist or may require authorization: authorization failed: no basic auth credentials`, 'access-denied'],
    ['Error response from daemon: failed to resolve reference: no basic auth credentials helper: connection refused', 'verification-unavailable'],
    ['manifest unknown', 'missing'],
    ['TLS handshake timeout', 'verification-unavailable'],
  ])('拉取失败%s与其他原因区分', async (stderr, reason) => {
    const shell = fixture(); shell.addResponsePatternFirst(/docker pull/, () => ({ stdout: '', stderr, exitCode: 1 }));
    const measurement = new ArtifactVerificationAttempt();
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], target, () => {}, { measurement })).toMatchObject({ state: 'waiting', reason });
    expect(measurement.hasSignal('registry-no-credentials')).toBe(stderr.endsWith('authorization failed: no basic auth credentials'));
  });

  it('Docker29确认目标引用不存在时明确等待镜像，保留完整准入而不回退源码', async () => {
    const realTarget = 'eab37570f6dc6dcc02902c4bddacb460c1744a27';
    const requested = `127.0.0.1:55125/owned/mdimp-admin-api:sha-${realTarget}`;
    const shell = fixture();
    shell.addResponsePatternFirst(/docker pull/, () => ({ stdout: '',
      stderr: `Error response from daemon: failed to resolve reference "${requested}": ${requested}: not found\n`, exitCode: 1 }));
    expect(await inspectDeploymentArtifacts(shell, [{ ...profile('api'), dockerImage: requested }], realTarget))
      .toMatchObject({ state: 'waiting', reason: 'missing', profileIds: ['api'], artifacts: [] });
    expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toEqual([]);
  });

  it('Docker29错误中的不同引用不被猜成当前目标镜像缺失', async () => {
    const other = `ghcr.io/owned/other:sha-${target}`;
    const shell = fixture();
    shell.addResponsePatternFirst(/docker pull/, () => ({ stdout: '',
      stderr: `Error response from daemon: failed to resolve reference "${other}": ${other}: not found\n`, exitCode: 1 }));
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], target))
      .toMatchObject({ state: 'waiting', reason: 'verification-unavailable', artifacts: [] });
  });

  it.each([
    [{ Id: id, Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': 'a'.repeat(40) } } }, 'revision-mismatch'],
    [{ Id: id, Os: 'linux', Architecture: 'arm64', Config: { Labels: { 'org.opencontainers.image.revision': target } } }, 'platform-mismatch'],
    [{ Id: 'mutable-reference', Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': target } } }, 'verification-unavailable'],
  ])('镜像标签可拉取仍不能代替实际revision/平台/固定内容核验', async (metadata, reason) => {
    const shell = fixture(); shell.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([metadata]), stderr: '', exitCode: 0 }));
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], target)).toMatchObject({ state: 'waiting', reason });
  });

  it('执行器本地产物策略也核验提交、平台和内容ID，不依赖RepoDigest或local标记猜版本', async () => {
    const shell = fixture(); shell.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: id, Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
    const result = await inspectDeploymentArtifacts(shell, [{ ...profile('api'), localArtifact: true }], target, () => {}, { inspectLocalArtifacts: true });
    expect(result).toMatchObject({ state: 'ready', artifacts: [{ image: id, revision: target, platform: 'linux/amd64' }] });
    expect(shell.commands.filter(cmd => cmd.startsWith('docker pull '))).toEqual([]);
  });

  it('已固定仓库digest在本地准入后保持仓库引用，不能改为不同的本机配置ID', async () => {
    const shell = fixture(); const repositoryDigest = `ghcr.io/owned/worker@sha256:${'d'.repeat(64)}`;
    shell.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: id, RepoDigests: [repositoryDigest], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
    const result = await inspectDeploymentArtifacts(shell, [{ ...profile('api'), dockerImage: repositoryDigest, localArtifact: true }], target, () => {}, { inspectLocalArtifacts: true });
    expect(result).toMatchObject({ state: 'ready', artifacts: [{ requestedImage: repositoryDigest, image: repositoryDigest, revision: target, platform: 'linux/amd64' }] });
    expect(shell.commands.filter(command => command.startsWith('docker pull '))).toEqual([]);
  });

  it('短提交或未展开镜像保持未知，不去拉旧目标镜像', async () => {
    const shell = fixture();
    expect(await inspectDeploymentArtifacts(shell, [profile('api')], 'abc1234')).toMatchObject({ state: 'waiting', reason: 'target-unresolved' });
    expect(await inspectDeploymentArtifacts(shell, [{ ...profile('api'), dockerImage: 'ghcr.io/owned/api:sha-${CDS_COMMIT_SHA}' }], target))
      .toMatchObject({ state: 'waiting', reason: 'image-unresolved' });
    expect(shell.commands).toEqual([]);
  });

  it('命令结束后资格已失效，不能返回ready或猜成普通等待', async () => {
    const shell = fixture(); let current = true;
    shell.addResponsePatternFirst(/docker pull/, () => { current = false; return { stdout: '', stderr: '', exitCode: 0 }; });
    await expect(inspectDeploymentArtifacts(shell, [profile('api')], target, () => { if (!current) throw new Error('superseded'); })).rejects.toThrow('superseded');
    expect(shell.commands.filter(command => command.startsWith('docker image inspect'))).toHaveLength(0);
  });
});
describe('同轮本机精确镜像复核', () => {
  const profiles = Array.from({ length: 6 }, (_, i) => ({
    ...profile('service-' + i), dockerImage: image.replace('worker:', 'worker-' + i + ':'),
  }));
  const evidence = (ref: string) => ({
    Id: id, RepoDigests: [ref.split(':')[0] + '@' + id], Os: 'linux', Architecture: 'amd64',
    Config: { Labels: { 'org.opencontainers.image.revision': target } },
  });
  function setup() {
    const shell = fixture();
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'round', budgetBytes: 1, protectedReferences: () => [] });
    configureImageCacheGovernance(cache);
    const reuse = vi.spyOn(cache, 'reuseBatch').mockImplementation(async hints =>
      Object.fromEntries(Object.keys(hints).map(name => [name, evidence(name)])));
    const prepare = vi.spyOn(cache, 'prepare').mockImplementation(async ref => ({ token: ref }));
    const execute = vi.spyOn(cache, 'executePull').mockResolvedValue({ recorded: true, outcome: 'success' });
    vi.spyOn(cache, 'settlePulls').mockImplementation(async token => [{
      identity: 'pull:fixture', outcome: 'success', reservedBytesEstimate: 0, source: 'caller', freshImage: evidence(token!),
    }]);
    const roundPulls = new Map<string, string>();
    const inspect = (measurement?: ArtifactVerificationAttempt, list = profiles, check = () => {}) =>
      inspectDeploymentArtifacts(shell, list, target, check, { roundPulls, measurement });
    return { reuse, prepare, execute, inspect, roundPulls };
  }

  it('首个分支实际拉取六次，第二分支一次宿主批量重验，仍逐项准入并保留固定摘要', async () => {
    const { inspect, execute, prepare, reuse } = setup();
    const first = await inspect();
    expect(first.state).toBe('ready');
    expect(execute).toHaveBeenCalledTimes(6);
    expect(reuse).not.toHaveBeenCalled();
    const measure = new ArtifactVerificationAttempt();
    const second = await inspect(measure);
    expect(second.state).toBe('ready');
    expect(second.artifacts).toEqual(first.artifacts);
    expect(prepare).toHaveBeenCalledTimes(6);
    expect(execute).toHaveBeenCalledTimes(6);
    expect(reuse).toHaveBeenCalledTimes(1);
    expect(reuse.mock.calls[0][0]).toEqual(Object.fromEntries(profiles.map(p => [p.dockerImage, evidence(p.dockerImage).RepoDigests[0]])));
    expect(measure.snapshot()).toMatchObject({ pullRequests: 0, reusedImages: 6 });
  });

  it('批量响应缺项、错仓、摘要有歧义或宿主超时时，逐项回原始预留和拉取', async () => {
    const { inspect, execute, reuse } = setup();
    await inspect();
    const [one, two, three] = profiles.map(p => p.dockerImage);
    reuse.mockResolvedValueOnce({ [one]: evidence(one), [two]: evidence(one),
      [three]: { ...evidence(three), RepoDigests: [evidence(three).RepoDigests[0], digest] } });
    execute.mockClear();
    expect((await inspect()).state).toBe('ready');
    expect(execute.mock.calls.map(call => call[1])).toEqual(profiles.slice(1).map(p => p.dockerImage));
    reuse.mockRejectedValueOnce(new Error('catalog timed out'));
    execute.mockClear();
    expect((await inspect()).state).toBe('ready');
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it('整批仍重新核验当前平台、提交和部署资格', async () => {
    const { inspect, reuse, execute } = setup();
    const ref = profiles[0].dockerImage;
    await inspect();
    reuse.mockResolvedValueOnce({ [ref]: { ...evidence(ref), Architecture: 'arm64' } });
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'platform-mismatch' });
    reuse.mockResolvedValueOnce({ [ref]: { ...evidence(ref), Config: { Labels: {} } } });
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'revision-mismatch' });
    let current = true;
    reuse.mockImplementationOnce(async () => { current = false; return {}; });
    await expect(inspect(undefined, profiles, () => { if (!current) throw new Error('superseded'); })).rejects.toThrow('superseded');
    expect(execute).toHaveBeenCalledTimes(6);
  });

  it('非精确提交、旧回执复用及明确缺失不能成为下一分支的批量提示', async () => {
    const { inspect, prepare, reuse, roundPulls } = setup();
    const list = [{ ...profiles[0], dockerImage: 'ghcr.io/owned/worker:branch-main' }];
    expect((await inspect(undefined, list)).state).toBe('ready');
    prepare.mockResolvedValueOnce({ confirmedImage: evidence(profiles[0].dockerImage) }).mockResolvedValueOnce({ knownMissing: true });
    expect(await inspect()).toMatchObject({ state: 'waiting', reason: 'missing' });
    expect(roundPulls.size).toBe(0);
    expect(reuse).not.toHaveBeenCalled();
  });
});

describe('当前版本整组重放', () => {
  const fixed = image + '@' + id;
  const labels = (revision: string) => ({ Labels: { 'org.opencontainers.image.revision': revision } });
  const metadata = { Id: id, RepoDigests: [digest], Os: 'linux', Architecture: 'amd64', Config: labels(target) };
  const roles = ['api', 'worker'].map(role => ({ ...profile(role), dockerImage: fixed, buildScope: ['api'] }));
  function replay() {
    const shell = fixture();
    const measurement = new ArtifactVerificationAttempt();
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'same', budgetBytes: 1, protectedReferences: () => [] });
    configureImageCacheGovernance(cache);
    const batch = vi.fn(async () => ({ [digest]: metadata }));
    Object.assign(cache, { reuseDeploymentDigests: batch });
    const prepare = vi.spyOn(cache, 'prepare').mockResolvedValue({ token: 'new-pin' });
    const pull = vi.spyOn(cache, 'executePull').mockResolvedValue({ recorded: true, outcome: 'access-denied' });
    vi.spyOn(cache, 'settlePulls').mockResolvedValue([]);
    return { shell, measurement, batch, prepare, pull, options: { measurement, replayImages: new Set([fixed]) } };
  }

  it('逐个服务重算证明，共享镜像只查一次，命中不再申请拉取', async () => {
    const { shell, options, batch, prepare, measurement } = replay();
    const result = await inspectDeploymentArtifacts(shell, roles, target, undefined, options);
    expect(result).toMatchObject({ state: 'ready', artifacts: [{ profileIds: ['api', 'worker'], image: digest, revision: target }] });
    expect(batch).toHaveBeenCalledTimes(1);
    expect(batch).toHaveBeenCalledWith([digest], expect.any(Function), undefined);
    expect(prepare).not.toHaveBeenCalled();
    expect(measurement.snapshot()).toMatchObject({ pullRequests: 0, reusedImages: 1 });
  });

  it('重放仍校验执行器平台和每项历史组件范围', async () => {
    const { shell, batch, options } = replay();
    batch.mockResolvedValueOnce({ [digest]: { ...metadata, Architecture: 'arm64' } });
    expect(await inspectDeploymentArtifacts(shell, roles, target, undefined, options)).toMatchObject({ reason: 'platform-mismatch' });
    batch.mockResolvedValueOnce({ [digest]: { ...metadata, Config: labels('a'.repeat(40)) } });
    const compare = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    expect(await inspectDeploymentArtifacts(shell, [roles[0], { ...roles[1], buildScope: ['worker'] }], target,
      undefined, { ...options, isComponentUnchangedSince: compare })).toMatchObject({ reason: 'revision-mismatch', profileIds: ['worker'] });
    expect(compare).toHaveBeenCalledTimes(2);
  });

  it.each(['mismatch', 'unavailable', 'untrusted', 'tag', 'cnb'])('%s 继续按原路径拉取，拒绝时不能启动', async scenario => {
    const { shell, batch, pull, options } = replay();
    if (scenario === 'mismatch') batch.mockResolvedValueOnce({ [digest]: { ...metadata, RepoDigests: [digest.replace('worker', 'other')] } });
    if (scenario === 'unavailable') batch.mockRejectedValueOnce(new Error('busy'));
    const dockerImage = scenario === 'tag' ? image : scenario === 'cnb' ? fixed.replace('ghcr.io', 'docker.cnb.cool') : fixed;
    const replayImages = scenario === 'untrusted' ? undefined : new Set([dockerImage]);
    const response = await inspectDeploymentArtifacts(shell, [{ ...roles[0], dockerImage }], target, undefined, { ...options, replayImages });
    expect(response).toMatchObject({ state: 'waiting', reason: 'access-denied' });
    expect(batch).toHaveBeenCalledTimes(['mismatch', 'unavailable'].includes(scenario) ? 1 : 0);
    expect(pull).toHaveBeenCalledTimes(1);
  });

  it('宿主批量核验中资格失效时终止且不重新拉取', async () => {
    const { shell, batch, options, prepare } = replay();
    let valid = true;
    batch.mockImplementationOnce(async () => { valid = false; return { [digest]: metadata }; });
    await expect(inspectDeploymentArtifacts(shell, roles, target, () => { if (!valid) throw new Error('superseded'); }, options))
      .rejects.toThrow('superseded');
    expect(prepare).not.toHaveBeenCalled();
  });
});
