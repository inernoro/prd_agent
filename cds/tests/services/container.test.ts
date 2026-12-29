import { beginRuntimeScan, healPreviewService, inspectOwnedRuntime, previewRuntime } from '../../src/services/preview-healing.js';
import { saveBranchStop } from '../../src/services/docker-lifecycle-state.js';
import { isRemoteExecutorOwned } from '../../src/services/executor-ownership.js';
import { mergeBranchProfiles } from '../../src/services/branch-extra-services.js';
import {unitBindMountInspector} from '../helpers/storage-bind-fixture.js';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import ts from 'typescript';
import { clearContainerLifecycleIntentsForTest, findRecentContainerLifecycleIntent } from '../../src/services/container-diagnostics.js';
import { computeCdsInstanceId } from '../../src/services/orphan-container-reaper.js';
import { ContainerService, applyProfileOverride, resolveEffectiveProfile } from '../../src/services/container.js';
import { MockShellExecutor } from '../../src/services/shell-executor.js';
import type { CdsConfig, BranchEntry, BuildProfile, BuildProfileOverride, ServiceState } from '../../src/types.js';
import { deploymentPhaseBudget, setDeploymentPhaseMemoryProvider, restoreDeploymentMemoryReservations } from '../../src/services/deployment-phase-budget.js';
import { buildGateStatus, setBuildGateHostLoadProvider } from '../../src/services/build-gate.js';

// Parse generated argv through the actual host shell without invoking Docker or a workload.
function dockerArgv(command: string): string[] {
  return execFileSync('/bin/sh', ['-c', `docker() { printf '%s\\0' "$@"; }; ${command}`], {encoding: 'utf8'}).split('\0').filter(Boolean);
}

const makeConfig = (): CdsConfig => ({
  repoRoot: '/repo',
  worktreeBase: '/wt',
  masterPort: 9900,
  workerPort: 5500,
  dockerNetwork: 'cds-network',
  portStart: 10001,
  sharedEnv: {
    MONGODB_HOST: 'db:27017',
    REDIS_HOST: 'redis:6379',
  },
  jwt: { secret: 'test-secret', issuer: 'prdagent' },
});

const makeEntry = (): BranchEntry => ({
  id: 'feature-a',
  branch: 'feature/a',
  worktreePath: '/wt/feature-a',
  services: {},
  status: 'idle',
  createdAt: '2026-02-12T00:00:00Z',
});

const makeProfile = (overrides?: Partial<BuildProfile>): BuildProfile => ({
  id: 'api',
  name: 'API',
  dockerImage: 'mcr.microsoft.com/dotnet/sdk:8.0',
  workDir: 'prd-api',
  command: 'dotnet restore && dotnet watch run',
  containerPort: 8080,
  ...overrides,
});

const makeService = (): ServiceState => ({
  profileId: 'api',
  containerName: 'cds-feature-a-api',
  hostPort: 10001,
  status: 'building',
});

describe('ContainerService', () => {
  let mock: MockShellExecutor;
  let service: ContainerService;
  let prevIsolation: string | undefined;

  beforeEach(() => {
    mock = new MockShellExecutor();
    mock.addResponsePattern(/docker image inspect.*json .Id/, () => ({stdout:JSON.stringify(['sha256:'+'a'.repeat(64),null]),stderr:'',exitCode:0}));
    service = new ContainerService(mock, makeConfig(), undefined, undefined, undefined, undefined, unitBindMountInspector);
    // 本文件断言的是旧的「共享网」run 命令形态（--network cds-network、资源标志等）。分支级网络
    // 隔离（默认开）会改主网为分支网并追加 network connect，那有独立套件覆盖。这里关掉全局逃生开关，
    // 保持本套件验证旧契约不变。
    prevIsolation = process.env.CDS_BRANCH_NETWORK_ISOLATION;
    process.env.CDS_BRANCH_NETWORK_ISOLATION = '0';
  });
  afterEach(() => {
    if (prevIsolation === undefined) delete process.env.CDS_BRANCH_NETWORK_ISOLATION;
    else process.env.CDS_BRANCH_NETWORK_ISOLATION = prevIsolation;
  });

  function stubManagedIdentity() {
    const target = '1234567890abcdef1234567890abcdef12345678', fixedId = `sha256:${'c'.repeat(64)}`;
    let built = false, contractHash = '';
    mock.addResponsePatternFirst(/git rev-parse HEAD/, () => ({ stdout: target, stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker info/, () => ({ stdout: JSON.stringify({ OSType: 'linux', Architecture: 'amd64' }), stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker commit (.*)/, (match) => { built = true; contractHash = match[1].match(/LABEL cds\.managed\.contract=([a-f0-9]{64})/)?.[1] || ''; return { stdout: fixedId, stderr: '', exitCode: 0 }; });
    mock.addResponsePatternFirst(/docker image inspect(.*)/, (match) => {
      if (!built) return { stdout: '', stderr: 'No such image', exitCode: 1 };
      const labels = { 'org.opencontainers.image.revision': target, 'cds.managed.contract': contractHash };
      return { stdout: JSON.stringify(match[1].includes('--format') ? labels : [{ Id: fixedId, Os: 'linux', Architecture: 'amd64', Config: { Labels: labels } }]), stderr: '', exitCode: 0 };
    });
    const builderId='b'.repeat(64), baseId='sha256:'+'a'.repeat(64); let builderName='';
    mock.addResponsePatternFirst(/^docker create (.*)$/, match=>{
      builderName=/--name '([^']+)'/.exec(match[0])![1];
      return {stdout:builderId,stderr:'',exitCode:0};
    });
    mock.addResponsePatternFirst(/docker inspect.*json .Mounts/,()=>({stdout:JSON.stringify([builderId,'/'+builderName,baseId,0,'created',[],null]),stderr:'',exitCode:0}));
    mock.addResponsePatternFirst(/docker image inspect.*json .Id/,()=>({stdout:JSON.stringify([built?fixedId:baseId,null]),stderr:'',exitCode:0}));
    return fixedId;
  }

  describe('runService', () => {
    it('启动容量等待期间不申请源码编译槽，容量恢复后才创建运行容器', async () => {
      setBuildGateHostLoadProvider(() => ({ load1: 0, cores: 18 }));
      const warming = ['owned-warm-a', 'owned-warm-b', 'owned-warm-c'];
      for (const key of warming) { const release = await deploymentPhaseBudget.acquire('start', {}, { reservationKey: key }); release(); }
      const runtime = makeService(), entry = makeEntry(), profile = makeProfile();
      const owner = { projectId: entry.projectId, branchId: entry.id, profileId: profile.id };
      const pending = deploymentPhaseBudget.acquireSourceStart(owner, runtime.containerName, { holder: owner });
      mock.addResponsePattern(/docker network inspect|docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'c'.repeat(64), stderr: '', exitCode: 0 }));
      const running = pending.then(admission => service.runService(entry, profile, runtime, undefined, undefined, { sourceStartAdmission: admission }));
      const settled = running.catch(error => error);
      try {
        expect(deploymentPhaseBudget.snapshot().start.queued[0].reason).toBe('cpu-startup-capacity');
        expect(buildGateStatus().holders.some(item => item.branchId === entry.id)).toBe(false);
        expect(mock.commands.some(command => command.startsWith('docker run'))).toBe(false);
        deploymentPhaseBudget.releaseMemory(warming[0]); await running;
        expect(mock.commands.some(command => command.startsWith('docker run'))).toBe(true);
        expect((await pending).consumed).toBe(true);
      } finally {
        for (const key of warming) deploymentPhaseBudget.releaseMemory(key);
        (await pending).dispose(); await settled; deploymentPhaseBudget.releaseMemory(runtime.containerName); setBuildGateHostLoadProvider(null);
      }
    });

    it('历史未知预约不冒充就绪，饱和负载下新run必须等前个真实readiness才启动', async () => {
      const historical = makeEntry(), profile = makeProfile();
      historical.services = Object.fromEntries([0, 1, 2].map(index => [`old-${index}`,
        { ...makeService(), profileId: `old-${index}`, containerName: `old-${index}`, status: 'error', creationIssued: true }]));
      await restoreDeploymentMemoryReservations([historical], () => []);
      const restored = deploymentPhaseBudget.memorySnapshot();
      setBuildGateHostLoadProvider(() => ({ load1: 18, cores: 18 }));
      mock.addResponsePattern(/docker network inspect|docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'c'.repeat(64), stderr: '', exitCode: 0 }));
      const entry = makeEntry(), first = { ...makeService(), containerName: 'current-first' }, second = { ...makeService(), containerName: 'current-second' };
      const owner = { projectId: entry.projectId, branchId: entry.id, profileId: profile.id };
      let entered!: () => void, finish!: () => void;
      const probing = new Promise<void>(resolve => { entered = resolve; }), response = new Promise<void>(resolve => { finish = resolve; });
      const probe = vi.spyOn(service as any, 'waitForReadinessUnbudgeted').mockImplementationOnce(async () => { entered(); await response; return true; }).mockResolvedValue(true);
      const firstAdmission = await deploymentPhaseBudget.acquireSourceStart(owner, first.containerName, { holder: owner });
      let secondAdmission: typeof firstAdmission | undefined;
      let next: Promise<void> | undefined, ready: Promise<boolean> | undefined;
      try {
        await service.runService(entry, profile, first, undefined, undefined, { sourceStartAdmission: firstAdmission });
        next = deploymentPhaseBudget.acquireSourceStart(owner, second.containerName, { holder: owner }).then(async admission => {
          secondAdmission = admission; await service.runService(entry, profile, second, undefined, undefined, { sourceStartAdmission: admission });
        });
        expect(deploymentPhaseBudget.snapshot().start.queued[0].reason).toBe('cpu-startup-capacity');
        expect(buildGateStatus().active).toBe(1);
        ready = service.waitForReadiness(first.hostPort, undefined, undefined, undefined, first.containerName); await probing;
        expect(secondAdmission).toBeUndefined(); expect(deploymentPhaseBudget.memorySnapshot()).toHaveLength(4);
        finish(); expect(await ready).toBe(true); await next;
        expect(secondAdmission?.consumed).toBe(true);
        expect(deploymentPhaseBudget.memorySnapshot().filter(item => item.key.startsWith('old-'))).toEqual(restored);
        expect(Object.values(historical.services).every(item => item.status === 'error')).toBe(true);
        expect(await service.waitForReadiness(second.hostPort, undefined, undefined, undefined, second.containerName)).toBe(true);
        expect(deploymentPhaseBudget.memorySnapshot()).toEqual(restored);
      } finally {
        finish(); firstAdmission.dispose(); for (const key of ['current-first', 'current-second', 'old-0', 'old-1', 'old-2']) deploymentPhaseBudget.releaseMemory(key);
        await ready?.catch(() => undefined); await next?.catch(() => undefined); secondAdmission?.dispose(); probe.mockRestore(); setBuildGateHostLoadProvider(null);
      }
    });
    // Liveness uses real intervals; tests for the sequence run separately with a controlled clock.
    let aliveStub: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      aliveStub = vi.spyOn(service as any, 'waitForContainerAlive').mockResolvedValue(undefined);
    });
    afterEach(() => { aliveStub?.mockRestore(); });

    it.each([
      { intervalSeconds: 1, http: true, follows: true, acknowledged: true, expectedMs: 1000 },
      { intervalSeconds: undefined, http: true, follows: true, acknowledged: true, expectedMs: 2000 },
      { intervalSeconds: 3, http: true, follows: true, acknowledged: true, expectedMs: 2000 },
      { intervalSeconds: 1, http: false, follows: true, acknowledged: true, expectedMs: undefined },
      { intervalSeconds: 1, http: true, follows: false, acknowledged: true, expectedMs: undefined },
      { intervalSeconds: 1, http: true, follows: true, acknowledged: false, expectedMs: undefined },
    ])('按实际 Docker 回执与就绪策略选择存活采样节奏：%o', async sample => {
      const id = 'a'.repeat(64);
      mock.addResponsePattern(/docker network inspect|docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: sample.acknowledged ? id : 'unconfirmed', stderr: '', exitCode: 0 }));
      const runtime = makeService();
      try {
        await service.runService(makeEntry(), makeProfile({ readinessProbe: { noHttp: !sample.http, intervalSeconds: sample.intervalSeconds } }),
          runtime, undefined, undefined, { readinessFollows: sample.follows });
        expect(aliveStub).toHaveBeenCalledWith(runtime.containerName, undefined, expect.objectContaining({
          pinnedHttp: sample.expectedMs ? { id, intervalMs: sample.expectedMs } : undefined,
        }));
      } finally {
        deploymentPhaseBudget.releaseMemory(runtime.containerName);
      }
    });

    it.each(['run', 'alive'] as const)('原无取消回调启动在%s失败后不再占CPU，未确认内存仍保留', async boundary => {
      mock.addResponsePattern(/docker network inspect|docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'a'.repeat(64), stderr: '', exitCode: 0 }));
      if (boundary === 'run') mock.addResponsePatternFirst(/docker run/, () => ({ stdout: '', stderr: '原启动失败', exitCode: 1 }));
      else aliveStub.mockRejectedValueOnce(new Error('原启动失败'));
      setDeploymentPhaseMemoryProvider(() => 10000); setBuildGateHostLoadProvider(() => ({ load1: 18, cores: 18 }));
      const runtime = makeService(), abort = new AbortController(); let grant: (() => void) | undefined;
      let next: Promise<void> | undefined;
      try {
        await expect(service.runService(makeEntry(), makeProfile(), runtime)).rejects.toThrow('原启动失败');
        if (boundary === 'alive') expect(mock.commands).toContain(`docker logs --timestamps --tail 300 '${'a'.repeat(64)}'`);
        next = deploymentPhaseBudget.acquire('start', { projectId: 'next' }, { reservationKey: 'next-runtime', signal: abort.signal })
          .then(release => { grant = release; }, () => {});
        await Promise.resolve(); expect(grant).toBeTypeOf('function');
        expect(deploymentPhaseBudget.memorySnapshot().some(item => item.key === runtime.containerName)).toBe(true);
      } finally {
        abort.abort(); await next; grant?.(); deploymentPhaseBudget.releaseMemory(runtime.containerName); deploymentPhaseBudget.releaseMemory('next-runtime');
        setDeploymentPhaseMemoryProvider(null); setBuildGateHostLoadProvider(null);
      }
    });

    it.each(['ready', 'timeout', 'error', 'replaced'] as const)('原日志信号%s后HTTP仅保留成功交接的操作资格，失败不残留旧资格', async outcome => {
      mock.addResponsePattern(/docker network inspect|docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'a'.repeat(64), stderr: '', exitCode: 0 }));
      setDeploymentPhaseMemoryProvider(() => 10000);
      setBuildGateHostLoadProvider(() => ({ load1: 0, cores: 18 }));
      const runtime = makeService(); let current = true;
      const signal = vi.spyOn(service as any, 'waitForStartupSignalUnbudgeted').mockResolvedValue(true);
      const probe = vi.spyOn(service as any, 'waitForReadinessUnbudgeted').mockResolvedValue(true);
      try {
        await service.runService(makeEntry(), makeProfile({ startupSignal: 'ready' }), runtime, undefined, undefined,
          { assertCurrent: () => { if (!current) throw new Error('原部署资格失效'); } });
        if (outcome === 'timeout') signal.mockResolvedValue(false);
        if (outcome === 'error') signal.mockRejectedValue(new Error('原日志读取失败'));
        if (outcome === 'replaced') signal.mockImplementation(async () => {
          await service.runService(makeEntry(), makeProfile(), runtime, undefined, undefined,
            { assertCurrent: () => { if (!current) throw new Error('新部署资格失效'); } });
          return false;
        });
        if (outcome === 'error') await expect(service.waitForStartupSignal(runtime.containerName, 'ready')).rejects.toThrow('原日志读取失败');
        else expect(await service.waitForStartupSignal(runtime.containerName, 'ready')).toBe(outcome === 'ready');
        if (outcome !== 'ready') expect(deploymentPhaseBudget.memorySnapshot().some(item => item.key === runtime.containerName)).toBe(true);
        current = false;
        const readiness = service.waitForReadiness(runtime.hostPort, undefined, undefined, undefined, runtime.containerName);
        if (outcome === 'ready' || outcome === 'replaced') { await expect(readiness).rejects.toThrow(outcome === 'ready' ? '原部署资格失效' : '新部署资格失效'); expect(probe).not.toHaveBeenCalled(); }
        else { await expect(readiness).resolves.toBe(true); expect(probe).toHaveBeenCalledOnce(); }
        expect(deploymentPhaseBudget.snapshot().ready.active).toEqual([]);
      } finally {
        signal.mockRestore(); probe.mockRestore(); deploymentPhaseBudget.releaseMemory(runtime.containerName);
        setDeploymentPhaseMemoryProvider(null); setBuildGateHostLoadProvider(null);
      }
    });

    it('should run docker container with correct mounts and env', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid123', stderr: '', exitCode: 0 }));

      // Spy on writeFileSync to capture the env file content
      const writeSpy = vi.spyOn(fs, 'writeFileSync');

      await service.runService({
        ...makeEntry(),
        githubCommitSha: '47c74c1f5aabbccddeeff0011223344556677889',
        lastDeployDispatchAt: '2026-06-20T00:00:00.000Z',
      }, makeProfile(), makeService(), undefined, { JWT_SECRET: 'project-jwt-secret' });

      const runCmd = mock.commands.find(c => c.includes('docker run -d'));
      expect(runCmd).toBeDefined();
      expect(runCmd).toContain('--name cds-feature-a-api');
      expect(runCmd).toContain('--network cds-network');
      expect(runCmd).toContain('-p 127.0.0.1:10001:8080');
      expect(runCmd).toContain("--mount 'type=bind,src=/wt/feature-a/prd-api,dst=/.__cds_source_ro,readonly'");
      expect(runCmd).toContain('--env-file');
      expect(runCmd).toContain('dotnet restore && dotnet watch run');

      // Should have CDS labels
      expect(runCmd).toContain('--label cds.managed=true');
      expect(runCmd).toContain('--label cds.type=app');
      expect(runCmd).toContain('--label cds.branch.id=feature-a');
      expect(runCmd).toContain('--label cds.profile.id=api');

      // Verify env file contents
      const envFileContent = writeSpy.mock.calls[0][1] as string;
      expect(writeSpy.mock.calls[0][2]).toMatchObject({ mode: 0o600, flag: 'wx' });
      expect(envFileContent).toContain('JWT_SECRET=project-jwt-secret');
      expect(envFileContent).toContain('Jwt__Secret=project-jwt-secret');
      expect(envFileContent).toContain('Jwt__Issuer=prdagent');
      expect(envFileContent).toContain('VITE_GIT_BRANCH=feature/a');
      expect(envFileContent).toContain('VITE_BUILD_ID=47c74c1f5aab');
      expect(envFileContent).toContain('GIT_COMMIT=47c74c1f5aabbccddeeff0011223344556677889');
      expect(envFileContent).toContain('COMMIT_SHA=47c74c1f5aabbccddeeff0011223344556677889');
      expect(envFileContent).toContain('GITHUB_SHA=47c74c1f5aabbccddeeff0011223344556677889');
      expect(envFileContent).toContain('SOURCE_VERSION=47c74c1f5aabbccddeeff0011223344556677889');
      expect(envFileContent).toContain('CDS_COMMIT_SHA=47c74c1f5aabbccddeeff0011223344556677889');
      expect(envFileContent).toContain('CDS_BUILD_TIME=2026-06-20T00:00:00.000Z');

      writeSpy.mockRestore();
    });

    it('builds a managed source artifact once and starts the immutable image without a source mount', async () => {
      const tmp = fs.mkdtempSync('/tmp/cds-managed-container-');
      fs.writeFileSync(`${tmp}/package.json`, '{}');
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker image inspect/, () => ({ stdout: '', stderr: 'missing', exitCode: 1 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker create/, () => ({ stdout: 'builder-id', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker cp/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker start/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker exec/, () => ({ stdout: 'build complete', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker commit/, () => ({ stdout: 'artifact-id', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'runtime-id', stderr: '', exitCode: 0 }));
      const runtime = makeService();
      const fixedId = stubManagedIdentity();

      try {
        await service.runService({
          ...makeEntry(),
          projectId: 'p1',
          worktreePath: tmp,
          githubCommitSha: '1234567890abcdef',
        }, makeProfile({
          projectId: 'p1',
          workDir: '.',
          command: 'pnpm install && pnpm build && pnpm start',
          managedBuild: {
            stack: 'node',
            installCommand: 'pnpm install',
            buildCommand: 'pnpm build',
            startCommand: 'pnpm start',
            artifactImage: 'cds-managed/p1-api:sha-1234567890abcdef1234567890abcdef12345678',
          },
        }), runtime);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }

      expect(mock.commands.some((command) => command.includes('docker cp') && command.includes(':/app'))).toBe(true);
      expect(mock.commands.some((command) => command.includes('docker exec') && command.includes('pnpm install && pnpm build'))).toBe(true);
      expect(mock.commands.some((command) => command.includes('docker commit') && command.includes('cds-managed/p1-api:sha-'))).toBe(true);
      expect(mock.commands.some(command => command.startsWith('docker pull'))).toBe(false);
      const runCommand = mock.commands.find((command) => command.includes('docker run -d'));
      expect(runCommand).toContain(fixedId);
      expect(runCommand).toContain("sh -c 'pnpm start'");
      expect(runCommand).not.toContain(`-v '${tmp}':'/app'`);
      expect(runtime.deployedImage).toBe(fixedId);
    });

    it('rejects a pulled floating fallback image when its source revision changed and preserves the current deployment without source build', async () => {
      const targetSha = 'a'.repeat(40);
      const staleSha = 'b'.repeat(40);
      const fallbackImage = 'ghcr.io/acme/api:branch-main';
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker ps/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker pull (.+)/, (match) => ({
        stdout: match[1].includes(`sha-${targetSha}`) ? '' : 'pulled',
        stderr: match[1].includes(`sha-${targetSha}`) ? 'not found' : '',
        exitCode: match[1].includes(`sha-${targetSha}`) ? 1 : 0,
      }));
      mock.addResponsePattern(/docker image inspect --format/, () => ({ stdout: `${staleSha}\n`, stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'source-runtime', stderr: '', exitCode: 0 }));

      const sourceProfile = makeProfile({
        dockerImage: 'node:20-alpine',
        command: 'node server.js',
        activeDeployMode: 'source',
      });
      const runtime = makeService();
      const outputs: string[] = [];

      await expect(service.runService(
        { ...makeEntry(), githubCommitSha: targetSha },
        makeProfile({
          dockerImage: `ghcr.io/acme/api:sha-${targetSha}`,
          command: '',
          prebuiltImage: true,
          fallbackImage,
          buildScope: ['prd-api/**'],
          sourceFallbackProfile: sourceProfile,
        }),
        runtime,
        (chunk) => outputs.push(chunk),
        undefined,
        {
          isComponentUnchangedSince: async () => false,
          onSourceCompileFallback: async () => {},
        },
      )).rejects.toThrow('部署未转为源码编译');

      expect(mock.commands.some((command) => command.includes('org.opencontainers.image.revision'))).toBe(true);
      expect(outputs.join('')).toContain('无法证明与目标提交等价');
      expect(mock.commands.some(command => /^docker (run|create|exec)|^docker rm -f cds-feature-a-api/.test(command))).toBe(false);
    });

    /*
     * 方案甲（2026-10-08 mdimp）：项目关了 push 事件，CDS 记下的提交停在旧值，部署却 pull 到
     * 最新代码。按旧提交找镜像扑空就回退宿主编译——而最新提交的镜像 CI 早就建好了。
     */
    describe('极速版先试刚 pull 到的提交的镜像', () => {
      const recorded = 'a'.repeat(40);
      const latest = 'b'.repeat(40);
      const repo = 'ghcr.io/md-imp/mdimp/mdimp-admin-api';
      const sourceProfile = () => makeProfile({ dockerImage: 'maven:3.9', command: 'mvn package && java -jar app.jar', activeDeployMode: 'dev' });
      const expressProfile = () => makeProfile({
        dockerImage: `${repo}:sha-${recorded}`,
        command: '',
        prebuiltImage: true,
        sourceFallbackProfile: sourceProfile(),
      });
      const stubDocker = (available: (image: string) => boolean) => {
        mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
        mock.addResponsePattern(/docker ps/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
        mock.addResponsePattern(/docker pull '?([^' ]+)'?/, (match) => (available(match[1])
          ? { stdout: 'pulled', stderr: '', exitCode: 0 }
          : { stdout: '', stderr: 'manifest unknown', exitCode: 1 }));
        mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
        mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid', stderr: '', exitCode: 0 }));
      };

      it('迁移配置只写入受限的运行时文件，容器环境回读不显示连接凭据', async () => {
        stubDocker(() => true);
        const write = vi.spyOn(fs, 'writeFileSync');
        try {
          const profile = expressProfile();
          await service.runService({ ...makeEntry(), githubCommitSha: recorded }, profile, makeService(), undefined, undefined, {
            prepareMigration: async runtime => {
              expect(runtime.defaultEntrypoint).toBe(true);
              expect(runtime.imageId).toBe('sha256:' + 'a'.repeat(64));
              runtime.env.DatabaseMigration__ConnectionString = 'sensitive-sql';
              runtime.env.DatabaseMigration__Redis = 'sensitive-redis';
            },
          });
          const file = write.mock.calls.find(([, body]) => String(body).includes('sensitive-sql'));
          expect(file?.[2]).toMatchObject({ mode: 0o600, flag: 'wx' });
          expect(fs.existsSync(String(file?.[0]))).toBe(false);
          expect(JSON.stringify([mock.commands, profile])).not.toContain('sensitive-');
          mock.addResponsePatternFirst(/docker inspect .*\.Config.Env/, () => ({
            stdout: 'DatabaseMigration__ConnectionString=sensitive-sql\nDatabaseMigration__Redis=sensitive-redis\nOTHER=value\n',
            stderr: '', exitCode: 0,
          }));
          expect(await service.getEnv('api')).toBe('DatabaseMigration__ConnectionString=***\nDatabaseMigration__Redis=***\nOTHER=value\n');
        } finally { write.mockRestore(); }
      });

      it('最新提交有 CI 镜像：直接用它，不回退编译，容器里的提交号也是最新的', async () => {
        stubDocker((image) => image.endsWith(`sha-${latest}`));
        const writeSpy = vi.spyOn(fs, 'writeFileSync');
        const runtime = makeService();
        const advanced: string[] = [];
        let fellBack = false;
        await service.runService({ ...makeEntry(), githubCommitSha: recorded }, expressProfile(), runtime, undefined, undefined, {
          latestCommitSha: latest,
          onLatestCommitImage: (sha) => advanced.push(sha),
          onSourceCompileFallback: async () => { fellBack = true; },
        });
        expect(runtime.deployedImage).toBe(`${repo}:sha-${latest}`);
        expect(advanced).toEqual([latest]);
        expect(fellBack).toBe(false);
        expect(mock.commands.some((c) => c.startsWith('docker pull') && c.includes(`sha-${recorded}`))).toBe(false);
        const envFile = writeSpy.mock.calls.map((call) => String(call[1])).find((text) => text.includes('CDS_COMMIT_SHA=')) || '';
        expect(envFile).toContain(`CDS_COMMIT_SHA=${latest}`);
        writeSpy.mockRestore();
      });

      it('最新提交的镜像还没建好：退回 CDS 记录的提交，行为与改动前一致', async () => {
        stubDocker((image) => image.endsWith(`sha-${recorded}`));
        const runtime = makeService();
        const advanced: string[] = [];
        const outputs: string[] = [];
        await service.runService({ ...makeEntry(), githubCommitSha: recorded }, expressProfile(), runtime, (c) => outputs.push(c), undefined, {
          latestCommitSha: latest,
          onLatestCommitImage: (sha) => advanced.push(sha),
        });
        expect(runtime.deployedImage).toBe(`${repo}:sha-${recorded}`);
        expect(advanced).toEqual([]);
        expect(outputs.join('')).toContain('CI 镜像还没就绪，改用 CDS 记录的提交');
      });

      it('两个提交都没有镜像：拒绝隐式源码编译，保留原模式', async () => {
        stubDocker(() => false);
        const runtime = makeService();
        let fellBack = false;
        await expect(service.runService({ ...makeEntry(), githubCommitSha: recorded }, expressProfile(), runtime, undefined, undefined, {
          latestCommitSha: latest,
          onSourceCompileFallback: async () => { fellBack = true; },
        })).rejects.toThrow('部署未转为源码编译');
        expect(fellBack).toBe(false);
        expect(runtime.deployedImage).toBeUndefined();
        expect(mock.commands.some(command => /^docker (run|create|exec)|^docker rm -f cds-feature-a-api/.test(command))).toBe(false);
      });

      it('调用方没传最新提交（显式点名提交 / 不可变版本）：只拉记录的提交', async () => {
        stubDocker(() => true);
        const runtime = makeService();
        await service.runService({ ...makeEntry(), githubCommitSha: recorded }, expressProfile(), runtime);
        expect(runtime.deployedImage).toBe(`${repo}:sha-${recorded}`);
        expect(mock.commands.some((c) => c.startsWith('docker pull') && c.includes(`sha-${latest}`))).toBe(false);
      });
    });

    it('uses platform commit metadata instead of project env overrides', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid-meta', stderr: '', exitCode: 0 }));
      const writeSpy = vi.spyOn(fs, 'writeFileSync');

      await service.runService({
        ...makeEntry(),
        githubCommitSha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      }, makeProfile({
        env: {
          GIT_COMMIT: 'project-stale',
          CDS_COMMIT_SHA: 'project-stale',
          VITE_BUILD_ID: 'project-stale',
        },
      }), makeService());

      const envFileContent = writeSpy.mock.calls[0][1] as string;
      expect(envFileContent).toContain('GIT_COMMIT=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(envFileContent).toContain('CDS_COMMIT_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      expect(envFileContent).toContain('VITE_BUILD_ID=aaaaaaaaaaaa');
      expect(envFileContent).not.toContain('GIT_COMMIT=project-stale');
      expect(envFileContent).not.toContain('CDS_COMMIT_SHA=project-stale');

      writeSpy.mockRestore();
    });

    it('does not inject CDS jwt secret into project containers when project secret is absent', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid789', stderr: '', exitCode: 0 }));
      const writeSpy = vi.spyOn(fs, 'writeFileSync');

      await service.runService(makeEntry(), makeProfile(), makeService());

      const envFileContent = writeSpy.mock.calls[0][1] as string;
      expect(envFileContent).not.toContain('Jwt__Secret=test-secret');
      expect(envFileContent).not.toContain('Jwt__Secret=');
      expect(envFileContent).toContain('Jwt__Issuer=prdagent');

      writeSpy.mockRestore();
    });

    it('project customEnv Jwt__Secret takes precedence over CDS global secret', async () => {
      // 跨项目穿透回归（2026-06-12）：换 CDS_JWT_SECRET 不得再覆盖
      // 显式配置了 Jwt__Secret 的项目容器
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid456', stderr: '', exitCode: 0 }));
      const writeSpy = vi.spyOn(fs, 'writeFileSync');

      await service.runService(
        makeEntry(), makeProfile(), makeService(),
        undefined, { Jwt__Secret: 'project-pinned-secret', OTHER: 'x' });

      const envFileContent = writeSpy.mock.calls[0][1] as string;
      expect(envFileContent).toContain('Jwt__Secret=project-pinned-secret');
      expect(envFileContent).not.toContain('Jwt__Secret=test-secret');
      // 未显式配置 Issuer 仍走全局兜底
      expect(envFileContent).toContain('Jwt__Issuer=prdagent');

      writeSpy.mockRestore();
    });

    it('records operationId on pre-run cleanup and docker run events', async () => {
      const records: Array<{ action: string; operationId?: string | null; details?: Record<string, unknown> }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, {
        record(record) {
          records.push({ action: record.action, operationId: record.operationId, details: record.details });
        },
      }, undefined, undefined, unitBindMountInspector);
      aliveStub?.mockRestore();
      aliveStub = vi.spyOn(service as any, 'waitForContainerAlive').mockResolvedValue(undefined);
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid123', stderr: '', exitCode: 0 }));

      await service.runService({ ...makeEntry(), projectId: 'default' }, makeProfile(), makeService(), undefined, undefined, {
        requestId: 'req-123',
        operationId: 'op-123',
        actor: 'ai',
        trigger: 'manual',
      });

      expect(records.find((record) => record.action === 'app.pre-run-rm')?.operationId).toBe('op-123');
      expect(records.find((record) => record.action === 'app.run.started')?.operationId).toBe('op-123');
      expect(records.find((record) => record.action === 'app.pre-run-rm')?.details?.actor).toBe('ai');
      expect(records.find((record) => record.action === 'app.pre-run-rm')?.details?.trigger).toBe('manual');
    });

    it('should remove stale same branch/profile app containers before attaching service aliases', async () => {
      const records: Array<{
        action: string;
        projectId?: string | null;
        branchId?: string | null;
        profileId?: string | null;
        operationId?: string | null;
        details?: Record<string, unknown>;
      }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, {
        record(record) {
          records.push({
            action: record.action,
            projectId: record.projectId,
            branchId: record.branchId,
            profileId: record.profileId,
            operationId: record.operationId,
            details: record.details,
          });
        },
      }, undefined, undefined, unitBindMountInspector);
      aliveStub?.mockRestore();
      aliveStub = vi.spyOn(service as any, 'waitForContainerAlive').mockResolvedValue(undefined);
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker ps -a --filter "label=cds\.managed=true" --filter "label=cds\.type=app"/, () => ({
        stdout: [
          'cds-feature-a-api',
          'cds-feature-a-api-old',
          'cds-feature-a-api-serving',
          'cds-other-branch-api',
        ].join('\n'),
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format=.*cds-feature-a-api-old/, () => ({
        stdout: 'feature-a|api|["api"]',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format=.*cds-other-branch-api/, () => ({
        stdout: 'feature-b|api|["api"]',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid123', stderr: '', exitCode: 0 }));

      await service.runService({ ...makeEntry(), projectId: 'default' }, makeProfile(), makeService(), undefined, undefined, {
        requestId: 'req-stale',
        operationId: 'op-stale',
        preserveContainerNames: ['cds-feature-a-api-serving'],
        actor: 'system:webhook',
        trigger: 'webhook',
      });

      const staleListCommand = mock.commands.find(c => c.startsWith('docker ps -a --filter "label=cds.managed=true"'));
      expect(staleListCommand).toContain("--filter 'label=cds.branch.id=feature-a'");
      expect(staleListCommand).toContain("--filter 'label=cds.profile.id=api'");
      expect(mock.commands.some(c => c.startsWith('docker inspect') && c.includes('cds-feature-a-api-serving'))).toBe(false);
      const rmCommands = mock.commands.filter(c => c.includes('docker rm -f'));
      expect(rmCommands.some(c => c.includes("'cds-feature-a-api-old'"))).toBe(true);
      expect(rmCommands.some(c => c.includes("'cds-other-branch-api'"))).toBe(false);
      expect(rmCommands.some(c => c.includes('docker rm -f cds-feature-a-api'))).toBe(true);
      const staleRmIndex = mock.commands.findIndex(c => c.includes("docker rm -f 'cds-feature-a-api-old'"));
      const currentRmIndex = mock.commands.findIndex(c => c.includes('docker rm -f cds-feature-a-api'));
      expect(staleRmIndex).toBeGreaterThanOrEqual(0);
      expect(currentRmIndex).toBeGreaterThan(staleRmIndex);
      const staleRecord = records.find((record) => record.action === 'app.stale-alias-rm');
      expect(staleRecord?.projectId).toBe('default');
      expect(staleRecord?.branchId).toBe('feature-a');
      expect(staleRecord?.profileId).toBe('api');
      expect(staleRecord?.operationId).toBe('op-stale');
      expect(staleRecord?.details?.trigger).toBe('webhook');
    });

    it('should remove unlabeled stale network endpoints only for the same service container prefix', async () => {
      mock.addResponsePattern(/docker ps -aq --filter 'network=cds-network'/, () => ({
        stdout: ['stale-id', 'other-branch-id', 'current-id'].join('\n'),
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format=.*stale-id/, () => ({
        stdout: 'stale-id|/cds-feature-a-api-stale|["api","cds-feature-a-api-stale"]',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format=.*other-branch-id/, () => ({
        stdout: 'other-branch-id|/cds-feature-b-api-stale|["api","cds-feature-b-api-stale"]',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format=.*current-id/, () => ({
        stdout: 'current-id|/cds-feature-a-api|["api","cds-feature-a-api"]',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker network inspect --format=.*cds-network/, () => ({
        stdout: JSON.stringify({
          stale: {
            Name: 'cds-feature-a-api-stale',
            Aliases: ['api', 'cds-feature-a-api-stale'],
          },
          otherBranch: {
            Name: 'cds-feature-b-api-stale',
            Aliases: ['api', 'cds-feature-b-api-stale'],
          },
          current: {
            Name: 'cds-feature-a-api',
            Aliases: ['api', 'cds-feature-a-api'],
          },
        }),
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker ps -a --filter "label=cds\.managed=true" --filter "label=cds\.type=app"/, () => ({
        stdout: '',
        stderr: '',
        exitCode: 0,
      }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'cid123', stderr: '', exitCode: 0 }));

      await service.runService(makeEntry(), makeProfile(), makeService());

      expect(mock.commands).toContain("docker ps -aq --filter 'network=cds-network' --filter 'name=^/cds-feature-a-api-'");
      const rmCommands = mock.commands.filter(c => c.includes('docker rm -f'));
      expect(rmCommands.some(c => c.includes("'stale-id'"))).toBe(true);
      expect(rmCommands.some(c => c.includes("'other-branch-id'"))).toBe(false);
      const staleRmIndex = mock.commands.findIndex(c => c.includes("docker rm -f 'stale-id'"));
      const currentRmIndex = mock.commands.findIndex(c => c.includes('docker rm -f cds-feature-a-api'));
      expect(staleRmIndex).toBeGreaterThanOrEqual(0);
      expect(currentRmIndex).toBeGreaterThan(staleRmIndex);
    });

    it('should run a single docker command (no 3-step)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/mkdir/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        command: 'pnpm install && pnpm build && pnpm start',
        cacheMounts: [],
      });

      await service.runService(makeEntry(), profile, makeService());

      // Should have exactly 1 docker run call (persistent container)
      const dockerRuns = mock.commands.filter(c => c.includes('docker run'));
      expect(dockerRuns).toHaveLength(1);
      expect(dockerRuns[0]).toContain('docker run -d');
      // host-shell 安全（Codex P1）：command 经 shellQuote 单引号转义传给宿主机，宿主机原样交给 docker，
      // 由**容器内** sh -c 解释 $()/$NICE（这才是 NICE 探测的本意——nice 在容器里）。
      expect(dockerArgv(dockerRuns[0]).at(-1)).toContain("NICE=$(command -v nice >/dev/null 2>&1 && echo ");
      // build/install 动词被 $NICE 降优先级（默认 10），serve(pnpm start) 保持正常优先级；
      // NICE 前导仅在镜像有 nice 时生效，缺则降级为空(不因缺 nice 让构建失败)。
      expect(dockerRuns[0]).toContain('nice -n 10');
      expect(dockerRuns[0]).toContain('$NICE pnpm install && $NICE pnpm build && pnpm start');
    });

    it('host-shell-quotes image and command so metacharacters cannot inject on the CDS host (Codex P1)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/mkdir/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        dockerImage: 'evil:latest; touch /tmp/pwned',
        command: 'node app.js; printf CDS_COMMAND_INJECTION',
      });
      await service.runService(makeEntry(), profile, makeService());
      const runCmd = mock.commands.find(c => c.includes('docker run'))!;
      // Image + command are single-quoted; the injected suffix is inside the quotes, so the host shell
      // never executes it as a separate command (it's passed literally to docker / the container sh -c).
      // Both the image and the command are single-quoted, so the host shell passes them as literal
      // args to docker (the `; touch ...` suffix lives inside the quotes, never a separate host command).
      expect(mock.commands.find(c => /docker image inspect.*json .Id/.test(c))).toContain("'evil:latest; touch /tmp/pwned'");
      expect(runCmd).toContain("'sha256:"+'a'.repeat(64)+"'");
      const args = dockerArgv(runCmd);
      expect(args.slice(-3,-1)).toEqual(['sh','-c']);
      expect(args.at(-1)).toContain("exec sh -c 'node app.js; printf CDS_COMMAND_INJECTION'");
    });

    it('host-shell-quotes the workDir-derived volume mount and -w so a malicious workDir cannot inject (Codex P1)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/mkdir/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      // 一个能逃出旧双引号写法的 workDir：含双引号 + shell 运算符。path.join(worktreePath, workDir)
      // 后整段进 -v 挂载源。无 / 段，避免 path.join 归一化干扰断言。
      const profile = makeProfile({ workDir: 'svc";id;"' });
      await service.runService(makeEntry(), profile, makeService());
      const runCmd = mock.commands.find(c => c.includes('docker run'))!;
      // 整段挂载源被单引号包住，注入片段留在引号内，宿主机不会把 `;id;` 当独立命令执行。
      expect(runCmd).toContain(`--mount 'type=bind,src=/wt/feature-a/svc";id;",dst=/.__cds_source_ro,readonly'`);
      // 旧的双引号写法（会让 ";id;" 逃出）绝不能再出现。
      expect(runCmd).not.toContain('-v "/wt/feature-a/svc";id;""');
    });

    it('rejects undeclared writable cache bindings before changing the old service', async () => {
      const profile=makeProfile({cacheMounts:[{hostPath:'/cache/nuget',containerPath:'/root/.nuget'}]});
      await expect(service.runService(makeEntry(),profile,makeService())).rejects.toThrow('storage-bind-pin-required');
      expect(mock.commands).toEqual([]);
    });

    // ── Phase 2 cgroup resource limits ──

    // 2026-05-06 用户授权"每个容器都不限制内存,尽情释放" — 不再下发
    // --memory / --memory-swap docker 运行时硬限。memoryMB 字段保留作
    // capacity 调度规划提示(capacityMessage 用),但不进 docker run。
    it('should NOT apply --memory / --memory-swap even when memoryMB is set (no-mem-limit policy)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        resources: { memoryMB: 512 },
      });

      await service.runService(makeEntry(), profile, makeService());

      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--memory');
      expect(runCmd).not.toContain('--memory-swap');
    });

    it('applies hard CPU and memory limits only to the opted-in runtime', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      const resources = { enforceRuntime: true, cpus: 1.5, memoryMB: 6144 };

      await service.runService(makeEntry(), makeProfile({ resources }), makeService());

      const args = dockerArgv(mock.commands.find(command => command.startsWith('docker run -d'))!);
      expect(args.slice(args.indexOf('--cpus'), args.indexOf('--cpus') + 6))
        .toEqual(['--cpus', '1.5', '--memory', '6144m', '--memory-swap', '6144m']);
    });

    it('rejects an incomplete hard limit before starting or replacing a container', async () => {
      const resources = { enforceRuntime: true, cpus: 1.5 };

      await expect(service.runService(makeEntry(), makeProfile({ resources }), makeService()))
        .rejects.toThrow('运行时限额需要');
      expect(mock.commands).toEqual([]);
    });

    // 2026-09-08 宿主过载复盘：不设上限，但托管容器挂低权重 slice（--cgroup-parent）。
    // 决策由 workload-cgroup.ts 探测固化；这里只断言 run 命令「有决策就带、没决策不带」，
    // 且永远不会因此夹带 --cpus / --memory。
    it('appends --cgroup-parent to docker run when the workload cgroup is resolved, never a hard limit', async () => {
      const { __setWorkloadCgroupForTest } = await import('../../src/services/workload-cgroup.js');
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      __setWorkloadCgroupForTest({
        enabled: true, parent: 'system-cdsworkloads.slice', driver: 'systemd', weightManaged: true, reason: 'test',
      });
      try {
        await service.runService(makeEntry(), makeProfile({ resources: { memoryMB: 1024, cpus: 2 } }), makeService());
        const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
        expect(runCmd).toContain("--cgroup-parent 'system-cdsworkloads.slice'");
        expect(runCmd).toContain('--log-driver json-file --log-opt max-size=50m --log-opt max-file=3');
        expect(runCmd).not.toContain('--cpus');
        expect(runCmd).not.toContain('--memory');
      } finally {
        __setWorkloadCgroupForTest(null);
      }
    });

    // Codex 三轮 P2：managed 构建容器（装依赖 + 打包）是本机最吃 CPU 的一段，
    // 之前只有服务容器挂了 slice，构建期间照旧和控制面同权抢 CPU。
    it('attaches the managed build container to the workload slice too', async () => {
      const { __setWorkloadCgroupForTest } = await import('../../src/services/workload-cgroup.js');
      const tmp = fs.mkdtempSync('/tmp/cds-managed-cgroup-');
      fs.writeFileSync(`${tmp}/package.json`, '{}');
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker image inspect/, () => ({ stdout: '', stderr: 'missing', exitCode: 1 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker create/, () => ({ stdout: 'builder-id', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker cp/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker start/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker exec/, () => ({ stdout: 'build complete', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker commit/, () => ({ stdout: 'artifact-id', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'runtime-id', stderr: '', exitCode: 0 }));
      stubManagedIdentity();
      __setWorkloadCgroupForTest({
        enabled: true, parent: 'system-cdsworkloads.slice', driver: 'systemd', weightManaged: true, reason: 'test',
      });
      try {
        await service.runService({
          ...makeEntry(), projectId: 'p1', worktreePath: tmp, githubCommitSha: '1234567890abcdef',
        }, makeProfile({
          projectId: 'p1',
          workDir: '.',
          command: 'pnpm install && pnpm build && pnpm start',
          managedBuild: {
            stack: 'node',
            installCommand: 'pnpm install',
            buildCommand: 'pnpm build',
            startCommand: 'pnpm start',
            artifactImage: 'cds-managed/p1-api:sha-1234567890abcdef1234567890abcdef12345678',
          },
        }), makeService());
        const createCmd = mock.commands.find((c) => c.includes('docker create') && c.includes('-managed-build'))!;
        expect(createCmd).toContain("--cgroup-parent 'system-cdsworkloads.slice'");
        expect(createCmd).toContain('--log-driver json-file --log-opt max-size=50m --log-opt max-file=3');
        expect(createCmd).not.toContain('--cpus');
        expect(createCmd).not.toContain('--memory');
      } finally {
        __setWorkloadCgroupForTest(null);
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('omits --cgroup-parent when the workload cgroup is unresolved', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));
      await service.runService(makeEntry(), makeProfile(), makeService());
      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--cgroup-parent');
    });

    // 2026-05-28 用户授权"关闭所有容器资源限制" — 不再下发 --cpus 也不再下发
    // --memory。cpus / memoryMB 字段保留作 capacity 调度规划提示,不进 docker run。
    it('should NOT apply --cpus even when cpus is set (no-cpu-limit policy)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        resources: { cpus: 1.5 },
      });

      await service.runService(makeEntry(), profile, makeService());

      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--cpus');
    });

    it('should drop both --memory AND --cpus when both are set (no-resource-limit policy)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        resources: { memoryMB: 1024, cpus: 2 },
      });

      await service.runService(makeEntry(), profile, makeService());

      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--memory');
      expect(runCmd).not.toContain('--cpus');
    });

    it('should emit NO resource flags when resources is unset (backward compat)', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

      await service.runService(makeEntry(), makeProfile(), makeService());

      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--memory');
      expect(runCmd).not.toContain('--cpus');
    });

    it('should ignore zero/negative resource values', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: 'ok', stderr: '', exitCode: 0 }));

      const profile = makeProfile({
        resources: { memoryMB: 0, cpus: -1 },
      });

      await service.runService(makeEntry(), profile, makeService());

      const runCmd = mock.commands.find(c => c.includes('docker run -d'))!;
      expect(runCmd).not.toContain('--memory');
      expect(runCmd).not.toContain('--cpus');
    });

    it('should throw if docker run fails', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run/, () => ({ stdout: '', stderr: 'port in use', exitCode: 125 }));

      await expect(service.runService(makeEntry(), makeProfile(), makeService())).rejects.toThrow('启动服务');
    });

    it('should throw if command is missing', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm -f/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      const profile = makeProfile({ command: undefined });
      await expect(service.runService(makeEntry(), profile, makeService())).rejects.toThrow('缺少 command 字段');
    });
  });

  describe('runProfileCommand', () => {
    it('runs a one-off command with the same source mount and resolved env', async () => {
      mock.addResponsePattern(/docker network inspect/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker run --rm/, () => ({ stdout: 'migration ok', stderr: '', exitCode: 0 }));

      const writeSpy = vi.spyOn(fs, 'writeFileSync');
      const profile = makeProfile({
        dockerImage: 'node:20',
        command: 'pnpm dev',
        env: {
          DATABASE_URL: '${CDS_DATABASE_URL}',
        },
      });

      const result = await service.runProfileCommand(
        { ...makeEntry(), projectId: 'default' },
        profile,
        'pnpm exec prisma migrate deploy',
        undefined,
        { CDS_DATABASE_URL: 'postgres://user:pass@postgres:5432/app' },
      );

      expect(result.exitCode).toBe(0);
      const runCmd = mock.commands.find(c => c.includes('docker run --rm'))!;
      expect(runCmd).toBeDefined();
      expect(runCmd).not.toContain('docker run -d');
      expect(runCmd).toContain('--log-driver json-file --log-opt max-size=50m --log-opt max-file=3');
      expect(runCmd).toContain('--network cds-network');
      expect(runCmd).toContain("--mount 'type=bind,src=/wt/feature-a/prd-api,dst=/.__cds_source_ro,readonly'");
      expect(runCmd).not.toContain('node_modules');
      expect(runCmd).not.toContain(' -v ');
      expect(runCmd).toContain('--label cds.type=job');
      expect(runCmd).toContain("'sha256:"+'a'.repeat(64)+"'");
      expect(dockerArgv(runCmd).at(-1)).toContain("exec sh -c 'pnpm exec prisma migrate deploy'");

      const envFileContent = writeSpy.mock.calls[0][1] as string;
      expect(envFileContent).toContain('DATABASE_URL=postgres://user:pass@postgres:5432/app');
      expect(envFileContent).not.toContain('Jwt__Secret=test-secret');
      writeSpy.mockRestore();
    });
  });

  describe('stop (pause — container preserved)', () => {
    it.each([
      { outcome: 'stopped', running: false, exitCode: 0, severity: 'info' },
      { outcome: 'forced-exit', running: false, exitCode: 137, severity: 'warn' },
      { outcome: 'unconfirmed', running: true, exitCode: 0, severity: 'error' },
    ])('原停止账本保留$outcome风险和请求关联，不冒数据完整性', async ({ outcome, running, exitCode, severity }) => {
      const records: Array<{ action: string; severity?: string; details?: Record<string, unknown> }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, { record: event => records.push(event) }, undefined, undefined, unitBindMountInspector);
      mock.addResponsePattern(/docker inspect/, () => ({ stdout: JSON.stringify([{ Id: 'a'.repeat(64),
        State: { Status: running ? 'running' : 'exited', Running: running, ExitCode: exitCode } }]), stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker logs|docker exec|docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      const stopped = vi.fn(), operation = service.stop('cds-feature-a-api', '用户正常停止', { requestId: 'stop-risk-request' }, stopped);
      if (running) await expect(operation).rejects.toThrow('停止结果未确认'); else await operation;
      const result = records.find(event => event.action === (running ? 'container.stop.failed' : 'container.stop.completed'));
      expect(result).toMatchObject({ severity, requestId: 'stop-risk-request', details: { shutdownOutcome: outcome, dataIntegrity: 'unverified' } });
      expect(result?.details?.elapsedMs).toEqual(expect.any(Number));
      expect(Number(result?.details?.elapsedMs)).toBeGreaterThanOrEqual(0);
      expect(stopped).toHaveBeenCalledTimes(running ? 0 : 1);
      expect(mock.commands.some(command => /^docker rm\b/.test(command))).toBe(false);
    });

    it('原普通停止与日志哨兵使用原清理保留通道', async () => {
      const exec = vi.spyOn(mock, 'exec');
      mock.addResponsePattern(/docker exec|docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      await service.stop('cds-feature-a-api');
      const commands = exec.mock.calls.filter(([command]) => /^docker stop\b/.test(command) || command.includes('[CDS-STOP]'));
      expect(commands).toHaveLength(2);
      for (const [, options] of commands) expect(options).toMatchObject({ executionLane: 'operation', executionPurpose: 'temporary-cleanup' });
    });

    it.each(['sentinel', 'stop'])('原清理通道等待%s期间资格失效时，不发出迟到命令或释放后继责任', async boundary => {
      clearContainerLifecycleIntentsForTest();
      let current = true;
      const commands: string[] = [], stopped = vi.fn();
      const guarded = new ContainerService({ exec: async (command, options) => {
        if (boundary === 'sentinel' ? command.includes('[CDS-STOP]') : command.startsWith('docker stop')) current = false;
        options?.beforeStart?.(); commands.push(command);
        return { stdout: '', stderr: '', exitCode: 0 };
      } }, makeConfig(), undefined, undefined, undefined, undefined, unitBindMountInspector);
      vi.spyOn(guarded as any, 'captureContainerDiagnostics').mockResolvedValue({});
      await expect(guarded.stop('cds-feature-a-api', '原停止', { assertCurrent: () => { if (!current) throw new Error('原停止资格失效'); } }, stopped))
        .rejects.toThrow('原停止资格失效');
      const intent = findRecentContainerLifecycleIntent('cds-feature-a-api');
      clearContainerLifecycleIntentsForTest();
      if (boundary === 'sentinel') expect(intent).toBeUndefined();
      expect(commands.some(command => command.startsWith('docker stop') || command.includes('[CDS-STOP]'))).toBe(boundary !== 'sentinel');
      expect(commands.some(command => command.startsWith('docker stop'))).toBe(false);
      expect(stopped).not.toHaveBeenCalled();
    });

    it('writes a [CDS-STOP] sentinel then docker stop, and does NOT docker rm', async () => {
      mock.addResponsePattern(/docker exec/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      await service.stop('cds-feature-a-api', '调度器降温（保留容器，可秒级唤醒）');

      // 哨兵先写,进入 docker logs 末尾 → 与莫名崩溃区分
      const sentinelCommand = mock.commands.find((c) => c.includes('docker exec cds-feature-a-api') && c.includes('[CDS-STOP]')) ?? '';
      expect(sentinelCommand).not.toBe('');
      expect(sentinelCommand).toContain('[CDS-STOP]');
      // Bugbot #640：全角括号/逗号必须保留(U+FF00–FFEF 在白名单内),
      // 否则 docker logs 里 reason 丢失可读结构。
      expect(sentinelCommand).toContain('reason=调度器降温（保留容器，可秒级唤醒）');
      // Bugbot #640：单引号包裹 line(单引号已被白名单排除),不再依赖
      // "过滤双引号/$"来做 shell 转义。命令形如 sh -c "echo '...' > ..."。
      expect(sentinelCommand).toContain(`sh -c "echo '[CDS-STOP]`);
      expect(sentinelCommand).not.toContain(`sh -c 'echo "`);
      expect(mock.commands.some((c) => c === 'docker stop cds-feature-a-api')).toBe(true);
      // 关键不变量:stop 绝不 docker rm,否则 /restart 无法 docker restart
      // 唤醒(Cursor Bugbot 反馈的"正常停止后重启必失败"的根因)。
      expect(mock.commands.some((c) => /docker rm(\s|$)/.test(c))).toBe(false);
    });

    it('still stops when the sentinel exec fails (best-effort, no shell in image)', async () => {
      mock.addResponsePattern(/docker exec/, () => ({ stdout: '', stderr: 'no sh', exitCode: 1 }));
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      await expect(service.stop('cds-feature-a-api')).resolves.toBeUndefined();
      expect(mock.commands.some((c) => c === 'docker stop cds-feature-a-api')).toBe(true);
      expect(mock.commands.some((c) => /docker rm(\s|$)/.test(c))).toBe(false);
    });

    it.each(['command-failed', 'still-running', 'unavailable'])('停止未确认时%s必须失败，不能报告成功', async (mode) => {
      mock.addResponsePattern(/docker exec/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: 'isolated command unavailable', exitCode: mode === 'still-running' ? 0 : 1 }));
      mock.addResponsePattern(/docker inspect/, () => mode === 'unavailable'
        ? ({ stdout: '', stderr: 'isolated daemon unavailable', exitCode: 1 })
        : ({ stdout: JSON.stringify([{ Id: 'a'.repeat(64), State: { Status: 'running', Running: true } }]), stderr: '', exitCode: 0 }));
      await expect(service.stop('cds-feature-a-api')).rejects.toThrow('停止结果未确认');
    });

    it('停止确认连接失败但随后实际读取已停止时允许确认同一结果', async () => {
      mock.addResponsePattern(/docker exec/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: 'acknowledgement unavailable', exitCode: 1 }));
      mock.addResponsePattern(/docker inspect/, () => ({ stdout: JSON.stringify([{ Id: 'a'.repeat(64), State: { Status: 'exited', Running: false } }]), stderr: '', exitCode: 0 }));
      await expect(service.stop('cds-feature-a-api')).resolves.toBeUndefined();
    });

    it('records operationId and branch identity on stop events', async () => {
      const records: Array<{
        action: string;
        projectId?: string | null;
        branchId?: string | null;
        profileId?: string | null;
        operationId?: string | null;
        details?: Record<string, unknown>;
      }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, {
        record(record) {
          records.push({
            action: record.action,
            projectId: record.projectId,
            branchId: record.branchId,
            profileId: record.profileId,
            operationId: record.operationId,
            details: record.details,
          });
        },
      }, undefined, undefined, unitBindMountInspector);
      mock.addResponsePattern(/docker exec/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      await service.stop('cds-feature-a-api', '用户手动停止', {
        projectId: 'default',
        branchId: 'feature-a',
        profileId: 'api',
        requestId: 'req-stop',
        operationId: 'op-stop',
        actor: 'user:1',
        trigger: 'manual',
        operation: 'branch-stop',
        source: 'api.stop-branch',
      });

      expect(records.find((record) => record.action === 'container.stop.requested')?.operationId).toBe('op-stop');
      expect(records.find((record) => record.action === 'container.stop.completed')?.operationId).toBe('op-stop');
      expect(records.find((record) => record.action === 'container.stop.requested')?.branchId).toBe('feature-a');
      expect(records.find((record) => record.action === 'container.stop.requested')?.profileId).toBe('api');
      expect(records.find((record) => record.action === 'container.stop.requested')?.details?.operation).toBe('branch-stop');
    });
  });

  describe('restartServiceInPlace', () => {
    it('only records a restart intent when the command is admitted, with a bounded event window', async () => {
      clearContainerLifecycleIntentsForTest();
      const cid = 'c'.repeat(64);
      const guarded = new ContainerService({ exec: async (command, options) => {
        if (command.startsWith('docker restart')) {
          expect(findRecentContainerLifecycleIntent(cid)).toBeUndefined();
          options?.beforeStart?.();
          expect(findRecentContainerLifecycleIntent(cid)).toMatchObject({ kind: 'cds-restart', operationId: 'recover-1' });
          expect(findRecentContainerLifecycleIntent(cid)?.completedAt).toBeUndefined();
        } else options?.beforeStart?.();
        return { stdout: 'running', stderr: '', exitCode: 0 };
      } }, makeConfig(), undefined, undefined, undefined, undefined, unitBindMountInspector);
      vi.spyOn(guarded as any, 'waitForContainerAlive').mockResolvedValue(undefined);
      vi.spyOn(guarded as any, 'captureContainerDiagnostics').mockResolvedValue({});
      await expect(guarded.restartServiceInPlace(cid, undefined, { operationId: 'recover-1' })).resolves.toBe(true);
      expect(findRecentContainerLifecycleIntent(cid)?.completedAt).toBeTruthy();
      clearContainerLifecycleIntentsForTest();
    });

    it('执行槽等待后租约失效时不发出 docker restart', async () => {
      clearContainerLifecycleIntentsForTest();
      const executed: string[] = []; let current = true;
      const guarded = new ContainerService({ exec: async (command, options) => {
        if (command.startsWith('docker restart')) current = false;
        options?.beforeStart?.(); executed.push(command);
        return { stdout: 'running', stderr: '', exitCode: 0 };
      } }, makeConfig(), undefined, undefined, undefined, undefined, unitBindMountInspector);
      await expect(guarded.restartServiceInPlace('a'.repeat(64), undefined,
        { assertCurrent: () => { if (!current) throw new Error('superseded'); } })).rejects.toThrow('superseded');
      expect(executed.some(command => command.startsWith('docker restart'))).toBe(false);
      expect(findRecentContainerLifecycleIntent('a'.repeat(64))).toBeUndefined();
    });


    it('重启只接受单个 Docker 名称或 ID，自动唤醒核实标签并绑定容器 ID',async()=>{
      const context={projectId:'app',branchId:'app-main',profileId:'api',operation:'branch-auto-wake'};
      const id='b'.repeat(64);
      const row={id,managed:'true',type:'app',project:'app',branch:'app-main',profile:'api',
        instance:computeCdsInstanceId(makeConfig().repoRoot)};
      const before=mock.commands.length;
      for (const input of ['', 'two words', '-option', 'line\nbreak']) {
        expect(await service.restartServiceInPlace(input, undefined, context)).toBe(false);
      }
      expect(mock.commands).toHaveLength(before);
      let result=JSON.stringify({...row,profile:'different'});
      mock.addResponsePattern(/docker inspect --type container/,()=>({stdout:result,exitCode:0,stderr:''}));
      expect(await service.restartServiceInPlace('app-api',undefined,context)).toBe(false);
      expect(mock.commands.some(c=>c.startsWith('docker restart'))).toBe(false);
      result=JSON.stringify(row);
      mock.addResponsePattern(/^docker restart -- /,()=>({stdout:id,exitCode:0,stderr:''}));
      vi.spyOn(service as any,'waitForContainerAlive').mockResolvedValue(undefined);
      vi.spyOn(service as any,'captureContainerDiagnostics').mockResolvedValue({});
      expect(await service.restartServiceInPlace('app-api',undefined,context)).toBe(true);
      expect(mock.commands).toContain(`docker restart -- '${id}'`);
    });

    it('records operationId on docker restart events', async () => {
      const records: Array<{ action: string; operationId?: string | null; branchId?: string | null; details?: Record<string, unknown> }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, {
        record(record) {
          records.push({
            action: record.action,
            operationId: record.operationId,
            branchId: record.branchId,
            details: record.details,
          });
        },
      }, undefined, undefined, unitBindMountInspector);
      vi.spyOn(service as any, 'waitForContainerAlive').mockResolvedValue(undefined);
      mock.addResponse(`docker inspect --format="{{.State.Status}}" 'cds-feature-a-api'`, {
        stdout: 'exited',
        stderr: '',
        exitCode: 0,
      });
      mock.addResponse("docker restart -- 'cds-feature-a-api'", {
        stdout: 'cds-feature-a-api',
        stderr: '',
        exitCode: 0,
      });
      mock.addResponsePattern(/docker inspect cds-feature-a-api/, () => ({ stdout: '{}', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker logs/, () => ({ stdout: 'ready', stderr: '', exitCode: 0 }));

      await expect(service.restartServiceInPlace('cds-feature-a-api', undefined, {
        projectId: 'prd-agent',
        branchId: 'prd-agent-main',
        profileId: 'api',
        requestId: 'req-restart',
        operationId: 'op-restart',
        actor: 'user:1',
        trigger: 'manual',
        operation: 'branch-restart',
        source: 'api.restart-branch',
        reason: 'manual restart',
      })).resolves.toBe(true);

      const completed = records.find((record) => record.action === 'container.restart.completed');
      expect(completed?.operationId).toBe('op-restart');
      expect(completed?.branchId).toBe('prd-agent-main');
      expect(completed?.details).toMatchObject({
        operation: 'branch-restart',
        source: 'api.restart-branch',
        actor: 'user:1',
        trigger: 'manual',
      });
    });
  });

  describe('remove (destroy — container deleted)', () => {
    describe('清理已停止的损坏容器', () => {
      const id = '1'.repeat(64);
      const name = 'cds-feature-a-api';
      const context = () => ({ assertCurrent: vi.fn(), projectId: 'default', branchId: 'feature-a', profileId: 'api', stoppedApp: { containerId: id } });
      const stopped = { id, name: '/' + name, status: 'exited', running: false, restarting: false,
        managed: 'true', type: 'app', instance: computeCdsInstanceId(makeConfig().repoRoot),
        project: 'default', branch: 'feature-a', profile: 'api' };
      const missing = (target: string) => ({ stdout: '', stderr: 'Error: No such object: ' + target, exitCode: 1 });
      const ok = (value: object) => ({ stdout: JSON.stringify(value), stderr: '', exitCode: 0 });
      const mutations = () => mock.commands.filter(c => /docker (stop|rm|kill|restart) /.test(c));

      it('只按已确认停止的容器 ID 删除，不发 stop 或强制删除，删除后再次确认', async () => {
        let deleted = false;
        mock.addResponsePatternFirst(/docker inspect/, cmd => deleted ? missing(cmd.input?.includes(id) ? id : name) : ok(stopped));
        mock.addResponsePatternFirst(/docker rm/, () => { deleted = true; return { stdout: id, stderr: '', exitCode: 0 }; });
        await service.remove(name, context());
        expect(mutations()).toEqual(['docker rm ' + id]);
        expect(mock.commands.filter(c => c.includes('docker inspect')).length).toBeGreaterThanOrEqual(3);
      });

      it.each([{ running: true }, { status: 'created' }, { restarting: true }, { project: 'other' },
        { id: '2'.repeat(64) }, { name: '/another' }, { instance: 'other' }, { profile: 'new' }, { type: 'infra' }])(
        '不动未确认停止或身份不符的对象 %j', async patch => {
          mock.addResponsePatternFirst(/docker inspect/, () => ok({ ...stopped, ...patch }));
          await expect(service.remove(name, context())).rejects.toThrow();
          expect(mutations()).toEqual([]);
        });

      it('清单返回后已启动时保留服务，Docker 拒绝删除不能算成功', async () => {
        mock.addResponsePatternFirst(/docker inspect/, () => ok(stopped));
        mock.addResponsePatternFirst(/docker rm/, () => ({ stdout: '', stderr: 'running', exitCode: 1 }));
        await expect(service.remove(name, context())).rejects.toThrow();
        expect(mutations()).toEqual(['docker rm ' + id]);
      });

      it('命令成功但仍可查询原容器时保持未确认', async () => {
        mock.addResponsePatternFirst(/docker inspect/, () => ok(stopped));
        mock.addResponsePatternFirst(/docker rm/, () => ({ stdout: id, stderr: '', exitCode: 0 }));
        await expect(service.remove(name, context())).rejects.toThrow();
        expect(mutations()).toEqual(['docker rm ' + id]);
      });

      it('只有名称与 ID 都准确报告不存在才按已清理处理', async () => {
        mock.addResponsePatternFirst(/docker inspect/, cmd => missing(cmd.input?.includes(id) ? id : name));
        await expect(service.remove(name, context())).resolves.toBeUndefined();
        expect(mutations()).toEqual([]);
      });

      it('旧 ID 仍存在但名称已被修改，不能把名称消失当成安全清理', async () => {
        mock.addResponsePatternFirst(/docker inspect/, cmd => cmd.input?.includes(id) ? ok({ ...stopped, name: '/renamed' }) : missing(name));
        await expect(service.remove(name, context())).rejects.toMatchObject({ reason: 'identity_unconfirmed' });
        expect(mutations()).toEqual([]);
      });

      it('检查命令返回残缺内容时不按不存在处理', async () => {
        mock.addResponsePatternFirst(/docker inspect/, () => ({ stdout: 'partial', stderr: '', exitCode: 0 }));
        await expect(service.remove(name, context())).rejects.toMatchObject({ reason: 'inspect_unavailable' });
        expect(mutations()).toEqual([]);
      });

      it('其他容器的不存在回执、超时或接口异常均不算成功', async () => {
        mock.addResponsePatternFirst(/docker inspect/, () => missing('other'));
        await expect(service.remove(name, context())).rejects.toThrow();
        expect(mutations()).toEqual([]);
      });

      it('保护已重新监听的静态服务', async () => {
        const stop = vi.fn();
        (service as any).staticSites = { has: () => true, inspect: () => undefined, stop };
        await expect(service.remove(name, context())).rejects.toThrow();
        expect(stop).not.toHaveBeenCalled();
        expect(mock.commands).toEqual([]);
      });
    });

    it('docker stop then docker rm', async () => {
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
      mock.addResponsePattern(/docker rm/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      await service.remove('cds-feature-a-api');
      const stopIndex = mock.commands.findIndex((c) => c === 'docker stop cds-feature-a-api');
      const removeIndex = mock.commands.findIndex((c) => c === 'docker rm cds-feature-a-api');
      expect(stopIndex).toBeGreaterThanOrEqual(0);
      expect(removeIndex).toBeGreaterThan(stopIndex);
    });

    it('is idempotent for already-stopped containers: docker stop non-zero must NOT skip docker rm (Codex P1 @ ade2a21)', async () => {
      // 容器已是 exited:模拟 docker stop 返回非零(Codex 担心的场景)。
      // remove() 是两条相互独立的 await shell.exec —— shell.exec 在非零退出
      // 时 resolve(不 reject),所以第二条 docker rm 必达,不会被第一条短路。
      // (实际 docker 里 `docker stop <已停容器>` 也是 exit 0 幂等;此处用非零
      // 是更严苛的反例,证明即便非零 rm 仍执行。)
      mock.addResponsePattern(/docker stop/, () => ({ stdout: '', stderr: 'already stopped', exitCode: 1 }));
      mock.addResponsePattern(/docker rm/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      await expect(service.remove('cds-feature-a-api')).resolves.toBeUndefined();
      expect(mock.commands.some((c) => c === 'docker stop cds-feature-a-api')).toBe(true);
      expect(mock.commands.some((c) => c === 'docker rm cds-feature-a-api')).toBe(true);
    });

    it('records already-absent containers as a warning instead of an error', async () => {
      const records: Array<{ action: string; severity?: string; details?: Record<string, unknown> }> = [];
      service = new ContainerService(mock, makeConfig(), undefined, {
        record(record) {
          records.push({ action: record.action, severity: record.severity, details: record.details });
        },
      }, undefined, undefined, unitBindMountInspector);
      mock.addResponsePattern(/docker inspect/, () => ({
        stdout: '',
        stderr: 'Error response from daemon: No such container: cds-feature-a-api',
        exitCode: 1,
      }));
      mock.addResponsePattern(/docker logs/, () => ({
        stdout: '',
        stderr: 'Error response from daemon: No such container: cds-feature-a-api',
        exitCode: 1,
      }));
      mock.addResponsePattern(/docker stop/, () => ({
        stdout: '',
        stderr: 'Error response from daemon: No such container: cds-feature-a-api',
        exitCode: 1,
      }));
      mock.addResponsePattern(/docker rm/, () => ({
        stdout: '',
        stderr: 'Error response from daemon: No such container: cds-feature-a-api',
        exitCode: 1,
      }));

      await service.remove('cds-feature-a-api');

      const completed = records.find((record) => record.action === 'container.remove.completed');
      expect(completed?.severity).toBe('warn');
      expect(completed?.details?.removeStatus).toBe('already-absent');
    });
  });

  describe('isRunning', () => {
    it('should return true if container is running', async () => {
      mock.addResponsePattern(/docker inspect/, () => ({ stdout: 'true', stderr: '', exitCode: 0 }));
      expect(await service.isRunning('c')).toBe(true);
    });

    it('should return false if container is not running', async () => {
      mock.addResponsePattern(/docker inspect/, () => ({ stdout: 'false', stderr: '', exitCode: 0 }));
      expect(await service.isRunning('c')).toBe(false);
    });

    it('should return false if container does not exist', async () => {
      mock.addResponsePattern(/docker inspect/, () => ({ stdout: '', stderr: 'No such object', exitCode: 1 }));
      expect(await service.isRunning('c')).toBe(false);
    });
  });

  describe('discoverAppContainersWithStatus', () => {
    function createTick(deps: Record<string, unknown>): () => Promise<void> {
      const source = fs.readFileSync(new URL('../../src/index.ts', import.meta.url), 'utf8');
      const body = source.slice(source.indexOf('  let autoInventoryBusy'), source.indexOf('  // 孤儿容器收割器的 timer'));
      const script = ts.transpileModule(body, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
      return new Function(...Object.keys(deps), `${script};return runAutoRestartTick;`)(...Object.values(deps));
    }

    it('慢恢复跨越两分钟时继续刷新其他分支，但不并发开启第二轮恢复', async () => {
      const branches = ['slow', 'healthy'].map(id => ({ id, projectId: 'p', status: 'running',
        services: { api: { containerId: id, containerName: id, profileId: 'api', status: 'running' } } } as BranchEntry));
      const containers = new Map(branches.map(({ id }) => [id + '/api', { containerId: id, containerName: id, running: id === 'healthy' }]));
      let release!: () => void;
      const held = new Promise<void>(resolve => { release = resolve; });
      const heal = vi.fn(() => held);
      const tick = createTick({
        config: { mode: 'scheduler' }, shutdownInProgress: false, isSelfUpdateDraining: () => false, isRemoteExecutorOwned,
        computeCdsInstanceId: () => 'instance', beginRuntimeScan, healPreviewService: heal, resolveEffectiveProfile,
        stateService: { getAllBranches: () => branches, getBranch: (id: string) => branches.find(b => b.id === id),
          getProject: () => ({}), getEffectiveProfilesForBranch: () => [{ id: 'api' }], getInfraServices: () => [] },
        branchOperationCoordinator: { getActiveOperations: () => [] }, completeBackgroundBranchOperation() {},
        containerService: { discoverAppContainersWithStatus: async () => ({ ok: true, containers }), discoverInfraContainers: async () => new Map() },
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      const first = tick();
      try {
        await vi.waitFor(() => expect(heal).toHaveBeenCalledOnce());
        clock.mockReturnValue(122000);
        expect(previewRuntime(branches[1], false)).toBe('unknown');
        await tick();
        expect(previewRuntime(branches[1], false)).toBeUndefined();
        expect(heal).toHaveBeenCalledOnce();
      } finally { release(); clock.mockRestore(); await first; }
    });

    it('候选启动排队期间继续核对原容器，不能启动恢复或拿替代容器报正常', async () => {
      const svc = { profileId: 'api', containerId: 'original', containerName: 'api', status: 'running' };
      const branch = { id: 'b', projectId: 'p', status: 'building', services: { api: svc } } as BranchEntry;
      const current = { containerId: svc.containerId, containerName: svc.containerName, running: true };
      const heal = vi.fn();
      const tick = createTick({
        config: { mode: 'scheduler' }, shutdownInProgress: false, isSelfUpdateDraining: () => false, isRemoteExecutorOwned,
        computeCdsInstanceId: () => 'instance', beginRuntimeScan, healPreviewService: heal, resolveEffectiveProfile,
        stateService: { getAllBranches: () => [branch], getBranch: () => branch, getProject: () => ({}),
          getEffectiveProfilesForBranch: () => [{ id: 'api' }], getInfraServices: () => [] },
        branchOperationCoordinator: { getActiveOperations: () => [] }, completeBackgroundBranchOperation() {},
        containerService: { discoverAppContainersWithStatus: async () => ({ ok: true, containers: new Map([['b/api', current]]) }),
          discoverInfraContainers: async () => new Map() },
      });
      const clock = vi.spyOn(Date, 'now').mockReturnValue(1000);
      try {
        await tick();
        branch.services.api.pendingRuntime = { ...branch.services.api, containerName: 'candidate' };
        clock.mockReturnValue(122000);
        expect(previewRuntime(branch, false)).toBe('unknown');
        await tick();
        expect(previewRuntime(branch, false)).toBeUndefined();
        current.running = false;
        await tick();
        expect(previewRuntime(branch, false)).toBe('down');
        current.containerId = 'other';
        current.running = true;
        await tick();
        expect(previewRuntime(branch, false)).toBe('unknown');
        expect(heal).not.toHaveBeenCalled();
      } finally { clock.mockRestore(); }
    });

    it('巡检按不可变 ID 恢复分支额外服务，重置替换容器预算并应用分支探针', async () => {
      let cid = 'a'.repeat(64), now = 1_000_000;
      const svc = { profileId: 'api', containerId: cid, containerName: 'same-name', hostPort: 8166, status: 'running' };
      const branch = { id: 'b', projectId: 'p', branch: 'b', status: 'running', executorId: undefined as string | undefined, services: { api: svc },
        extraProfiles: [{ id: 'api', startupSignal: 'base' } as BuildProfile],
        profileOverrides: { api: { startupSignal: 'branch-ready', readinessProbe: { path: '/branch-health' } } } };
      let running = false;
      const finishedAt = new Date(100).toISOString();
      const start = vi.fn(async (_command: string) => ({ exitCode: 1, stdout: '', stderr: 'failed' }));
      const exec = (command: string) => command.startsWith('docker inspect ')
        ? Promise.resolve({ exitCode: 0, stdout: [cid,'/same-name',running ? 'running' : 'exited',1,false,finishedAt,true,'app','instance','p','b','api'].join('|') })
        : start(command);
      const save = vi.fn();
      const deps = {
        config: { mode: 'scheduler' }, isRemoteExecutorOwned, saveBranchStop, healPreviewService, beginRuntimeScan, inspectOwnedRuntime, resolveEffectiveProfile,
        computeCdsInstanceId: () => 'instance', nowIso: () => new Date(now).toISOString(), shutdownInProgress: false, isSelfUpdateDraining: () => false,
        branchEvents: { emitEvent: vi.fn() }, branchOperationCoordinator: { getActiveOperations: () => [] },
        reconcileBranchStatusFromServices: vi.fn(), restartAttempts: new Map(), lastSuccessfulStartMs: new Map(), SOFT_FAIL_WINDOW_MS: 60_000,
        stateService: { getAllBranches: () => [branch], getBranch: () => branch, getProject: () => ({}),
          getEffectiveProfilesForBranch: (entry: BranchEntry) => mergeBranchProfiles([], entry),
          getInfraServices: () => [], flush: async () => {}, save, incrementBranchStat() {}, appendActivityLog() {} },
        containerService: { discoverAppContainersWithStatus: async () => ({ok: true, containers: new Map([['b/api',
          { containerName: 'same-name', containerId: cid, running: false, exitCode: 1, oomKilled: false, finishedAt }]])}),
          discoverInfraContainers: async () => new Map(), waitForStartupSignal: vi.fn(async () => true), waitForReadiness: vi.fn(async () => true) },
        shell: { exec, execOwnedOperation: exec }, activeServerEventLogStore: undefined, archiveBranchContainerLogs: async () => {},
        beginBackgroundBranchOperation: () => ({ operationId: 'op', assertCurrent() {}, request: {} }),
        completeBackgroundBranchOperation() {},
      };
      const tick = createTick(deps);
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      try {
        for (let i = 0; i < 3; i++) { await tick(); now += 1_000_000; }
        expect(start).toHaveBeenCalledTimes(3);
        cid = 'b'.repeat(64); await tick();
        expect(start).toHaveBeenCalledTimes(3); // discovery alone cannot grant ownership
        svc.containerId = cid; svc.status = 'running'; await tick();
        expect(start).toHaveBeenCalledTimes(4);
        expect(start.mock.calls[3][0]).toBe(`docker start ${cid}`);
        expect(save).toHaveBeenCalledWith([
          { kind: 'branches', id: 'b' }, { kind: 'projects', id: 'p' }, { kind: 'activityLogs' }, { kind: 'global' },
        ]);
        expect(save.mock.calls.every(([hints]) => hints?.length)).toBe(true);
        branch.executorId = 'worker-17';
        cid = 'c'.repeat(64); svc.containerId = cid; svc.status = 'running';
        await tick();
        expect(start).toHaveBeenCalledTimes(4);
        expect(svc.status).toBe('running');
        branch.executorId = undefined;
        start.mockImplementationOnce(async () => { running = true; return { exitCode: 0, stdout: '', stderr: '' }; });
        await tick();
        expect(start).toHaveBeenCalledTimes(5);
        expect(deps.containerService.waitForStartupSignal).toHaveBeenCalledWith('same-name', 'branch-ready', undefined, 20);
        expect(deps.containerService.waitForReadiness).toHaveBeenCalledWith(8166, expect.objectContaining({ path: '/branch-health' }), undefined, undefined, 'same-name');
        expect(svc.status).toBe('running');
      } finally { clock.mockRestore(); }
    });

    it('盘点同名容器的不可变ID随实际运行对象变化', async () => {
      let cid = 'a'.repeat(64);
      mock.addResponsePattern(/docker ps/, () => ({ stdout: `same-name|running|cds.branch.id=b,cds.profile.id=api|${cid}`, stderr: '', exitCode: 0 }));
      expect((await service.discoverAppContainers()).get('b/api')?.containerId).toBe(cid);
      cid = 'b'.repeat(64);
      expect((await service.discoverAppContainers()).get('b/api')?.containerId).toBe(cid);
      expect(mock.commands[0]).toContain('--no-trunc');
    });


    it.each([false, true])('巡检只认当前容器，历史失败容器的排列顺序不影响结果（reverse=%s）', async reverse => {
      const managed = new ContainerService(mock, makeConfig(), {
        getDockerNetwork: () => undefined,
        getAppContainerName: () => 'current-api',
      }, undefined, undefined, undefined, unitBindMountInspector);
      const lines = ['current-api|running|cds.branch.id=b,cds.profile.id=api',
        'retained-api|exited|cds.branch.id=b,cds.profile.id=api'];
      mock.addResponsePattern(/docker ps/, () => ({ stdout: (reverse ? lines.reverse() : lines).join('\n'), stderr: '', exitCode: 0 }));
      const result = await managed.discoverAppContainersWithStatus();
      expect(result.containers.get('b/api')).toMatchObject({ containerName: 'current-api', running: true });
      expect(mock.commands).toHaveLength(1);
    });

    it('没有发布身份时，同标签多容器不按 docker 排序猜测，也不把旧容器当成缺失的新容器', async () => {
      mock.addResponsePattern(/docker ps/, () => ({ stdout: 'one|running|cds.branch.id=b,cds.profile.id=api\ntwo|exited|cds.branch.id=b,cds.profile.id=api', stderr: '', exitCode: 0 }));
      expect((await service.discoverAppContainersWithStatus()).containers.has('b/api')).toBe(false);
      const managed = new ContainerService(mock, makeConfig(), { getDockerNetwork: () => undefined, getAppContainerName: () => 'missing-api' }, undefined, undefined, undefined, unitBindMountInspector);
      expect((await managed.discoverAppContainersWithStatus()).containers.has('b/api')).toBe(false);
    });
    it('collects exit evidence without reading Docker environment variables', async () => {
      mock.addResponsePattern(/docker ps/, () => ({
        stdout: 'c-api|exited|cds.branch.id=b,cds.profile.id=api\nc-web|running|cds.branch.id=b,cds.profile.id=web',
        stderr: '', exitCode: 0,
      }));
      mock.addResponsePattern(/docker inspect --format/, () => ({
        stdout: '/c-api|255|false|2026-10-01T00:45:59Z', stderr: '', exitCode: 0,
      }));
      const result = await service.discoverAppContainersWithStatus();
      expect(result.containers.get('b/api')).toMatchObject({ exitCode: 255, oomKilled: false, finishedAt: '2026-10-01T00:45:59Z' });
      expect(result.containers.get('b/web')?.exitCode).toBeUndefined();
      expect(mock.commands[1]).not.toContain('Config.Env');
      expect(mock.commands[1]).not.toContain('c-web');
    });

    it('keeps exit evidence unknown when inspection fails', async () => {
      mock.addResponsePattern(/docker ps/, () => ({
        stdout: 'c-api|exited|cds.branch.id=b,cds.profile.id=api', stderr: '', exitCode: 0,
      }));
      const result = await service.discoverAppContainersWithStatus();
      expect(result.ok).toBe(true);
      expect(result.containers.get('b/api')?.exitCode).toBeUndefined();
    });

    it('reports ok=false when docker ps fails so startup prune can fail closed', async () => {
      mock.addResponsePattern(/docker ps/, () => ({
        stdout: '',
        stderr: 'cannot connect to docker daemon',
        exitCode: 1,
      }));

      const result = await service.discoverAppContainersWithStatus();

      expect(result.ok).toBe(false);
      expect(result.containers.size).toBe(0);
    });

    it('reports ok=true with an empty map when docker ps succeeds with no app containers', async () => {
      mock.addResponsePattern(/docker ps/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

      const result = await service.discoverAppContainersWithStatus();

      expect(result.ok).toBe(true);
      expect(result.containers.size).toBe(0);
    });
  });

  describe('getLogs', () => {
    it('should return container logs', async () => {
      mock.addResponsePattern(/docker logs/, () => ({ stdout: 'log output', stderr: '', exitCode: 0 }));
      const logs = await service.getLogs('c');
      expect(logs).toContain('log output');
    });
  });
});

describe('Branch profile overrides — inheritance merge', () => {
  const baseline: BuildProfile = {
    id: 'api',
    name: 'API',
    dockerImage: 'mcr.microsoft.com/dotnet/sdk:8.0',
    workDir: 'prd-api',
    command: 'dotnet run',
    containerPort: 8080,
    env: { BASE_A: '1', BASE_B: '2' },
    resources: { memoryMB: 1024 },
    deployModes: {
      dev: { label: '开发', command: 'dotnet watch run' },
      static: { label: '静态', command: 'nginx' },
    },
  };

  const branchWithOverride = (override: BuildProfileOverride): BranchEntry => ({
    id: 'feature-x',
    branch: 'feature/x',
    worktreePath: '/wt/feature-x',
    services: {},
    status: 'idle',
    createdAt: '2026-02-12T00:00:00Z',
    profileOverrides: { api: override },
  });

  it('applyProfileOverride returns baseline unchanged when override is undefined', () => {
    const merged = applyProfileOverride(baseline, undefined);
    expect(merged).toEqual(baseline);
    // Fast path: no override → same reference (no allocation)
    expect(merged).toBe(baseline);
  });

  it('applyProfileOverride does NOT mutate the baseline', () => {
    const snapshot = JSON.parse(JSON.stringify(baseline));
    applyProfileOverride(baseline, {
      dockerImage: 'node:20',
      env: { BASE_A: '99', NEW_KEY: 'x' },
    });
    expect(baseline).toEqual(snapshot);
  });

  it('override replaces scalar fields when set', () => {
    const merged = applyProfileOverride(baseline, {
      dockerImage: 'node:20-alpine',
      command: 'pnpm dev',
      containerPort: 3000,
    });
    expect(merged.dockerImage).toBe('node:20-alpine');
    expect(merged.command).toBe('pnpm dev');
    expect(merged.containerPort).toBe(3000);
    // Unset fields inherit
    expect(merged.workDir).toBe('prd-api');
  });

  it('env merges key-wise with override winning per key', () => {
    const merged = applyProfileOverride(baseline, {
      env: { BASE_A: 'overridden', NEW_KEY: 'fresh' },
    });
    expect(merged.env).toEqual({
      BASE_A: 'overridden', // override wins
      BASE_B: '2',          // inherited
      NEW_KEY: 'fresh',     // added
    });
  });

  it('empty env in override leaves baseline env intact', () => {
    const merged = applyProfileOverride(baseline, { dockerImage: 'node:20' });
    expect(merged.env).toEqual(baseline.env);
  });

  it('resources replaces whole object when set', () => {
    const merged = applyProfileOverride(baseline, {
      resources: { memoryMB: 2048, cpus: 2 },
    });
    expect(merged.resources).toEqual({ memoryMB: 2048, cpus: 2 });
  });

  it('resolveEffectiveProfile: baseline → override → deployMode order', () => {
    // Branch overrides command AND activates a deploy mode that also changes command.
    // Deploy mode runs LAST so its command wins.
    const branch = branchWithOverride({
      command: 'branch-cmd',
      activeDeployMode: 'dev', // dev.command = 'dotnet watch run'
    });
    const effective = resolveEffectiveProfile(baseline, branch);
    expect(effective.command).toBe('dotnet watch run'); // deploy mode wins
    expect(effective.activeDeployMode).toBe('dev');
  });

  it('resolveEffectiveProfile: branch override takes effect when no deploy mode is active', () => {
    const branch = branchWithOverride({
      dockerImage: 'custom:latest',
      env: { BASE_A: 'customized' },
    });
    const effective = resolveEffectiveProfile(baseline, branch);
    expect(effective.dockerImage).toBe('custom:latest');
    expect(effective.env).toEqual({ BASE_A: 'customized', BASE_B: '2' });
  });

  it('resolveEffectiveProfile: undefined branch returns plain profile', () => {
    const effective = resolveEffectiveProfile(baseline, undefined);
    expect(effective).toEqual(baseline);
  });

  it('resolveEffectiveProfile: empty profileOverrides map = pure inheritance', () => {
    const branch: BranchEntry = {
      id: 'feature-y',
      branch: 'feature/y',
      worktreePath: '/wt/feature-y',
      services: {},
      status: 'idle',
      createdAt: '2026-02-12T00:00:00Z',
      profileOverrides: {},
    };
    const effective = resolveEffectiveProfile(baseline, branch);
    expect(effective).toEqual(baseline);
  });

  it('resolveEffectiveProfile: override can switch active deploy mode', () => {
    // Baseline has no active mode; branch activates 'static'.
    const branch = branchWithOverride({ activeDeployMode: 'static' });
    const effective = resolveEffectiveProfile(baseline, branch);
    expect(effective.command).toBe('nginx');
  });
});
