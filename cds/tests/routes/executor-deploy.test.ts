import {unitBindMountInspector} from '../helpers/storage-bind-fixture.js';
import {stableStorageVolumeName,storageOwnerLabels} from '../../src/services/deployment-storage-plan.js';
import {withStorageImages} from '../helpers/storage-image-mock.js';
import { runningCommitSha } from '../../src/services/running-version.js';
/**
 * Executor route regression tests.
 *
 * Focus: the /exec/deploy worktree-creation path used to hardcode
 * `projectId: 'default'` (and `<base>/default/<branchId>` for the
 * worktree directory). After legacy-cleanup/rename-default flips
 * the legacy project to a real id, that hardcoded path mints
 * orphan branches on the executor — same shape of bug as the
 * subdomain auto-build bug fixed earlier in index.ts.
 *
 * These tests exercise the new behaviour:
 *   1. body.projectId from the master is stamped onto the entry +
 *      drives the worktree directory.
 *   2. When the master omits projectId (older masters), the executor
 *      falls back to resolveProjectForAutoBuild instead of 'default'.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { setBuildGateHostLoadProvider } from '../../src/services/build-gate.js';
import express from 'express';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { StateService } from '../../src/services/state.js';
import { DeploymentVersionService } from '../../src/services/deployment-version.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { DeploymentPhaseTimeout } from '../../src/services/deployment-admission.js';
import { ContainerService } from '../../src/services/container.js';
import { ShellExecutor, MockShellExecutor } from '../../src/services/shell-executor.js';
import { createExecutorRouter } from '../../src/executor/routes.js';
import type { CdsConfig, BranchEntry, ExecOptions } from '../../src/types.js';
import type { ServerEventLogSink, ServerEventRecord } from '../../src/services/server-event-log-store.js';

import { flushAllJsonStateStores } from '../../src/infra/state-store/json-backing-store.js';
// Source contract for the building-status timing fix (Bugbot "Executor deploy skips building status"):
// the worker must set entry.status='building' BEFORE the pre-pull orphan teardown, so heartbeats don't
// sync a stale running/idle onto master during the teardown+pull window. Asserted at source level because
// the intermediate state is not observable through the synchronous test deploy.
describe('Executor /exec/deploy: building status set before pre-pull teardown (source contract)', () => {
  it("sets entry.status='building' before the orphan teardown / pull", () => {
    const src = fs.readFileSync(path.resolve(process.cwd(), 'src/executor/routes.ts'), 'utf8');
    const buildingIdx = src.indexOf("// 进入部署窗口立即把 worker 分支态钉成 building");
    const teardownIdx = src.indexOf('const payloadProfileIds = new Set(profilesData.map');
    const pullIdx = src.indexOf("正在拉取最新代码");
    expect(buildingIdx).toBeGreaterThan(0);
    expect(buildingIdx).toBeLessThan(teardownIdx);
    expect(teardownIdx).toBeLessThan(pullIdx);
  });
});

function makeConfig(tmpDir: string): CdsConfig {
  return {
    repoRoot: tmpDir,
    worktreeBase: path.join(tmpDir, 'worktrees'),
    masterPort: 9900,
    workerPort: 5500,
    dockerNetwork: 'cds-network',
    portStart: 10001,
    sharedEnv: {},
    jwt: { secret: 'test-secret', issuer: 'cds' },
  };
}

async function postSse(
  server: http.Server, urlPath: string, body: unknown,
): Promise<{ status: number; events: Array<{ event: string; data: any }> }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: addr.port, path: urlPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      const events: Array<{ event: string; data: any }> = [];
      let buf = '';
      res.on('data', (chunk: Buffer) => {
        buf += chunk.toString();
        // Parse `event: X\ndata: Y\n\n` SSE blocks.
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const lines = block.split('\n');
          let event = 'message';
          let data: any = null;
          for (const line of lines) {
            if (line.startsWith('event: ')) event = line.slice(7);
            else if (line.startsWith('data: ')) {
              try { data = JSON.parse(line.slice(6)); } catch { data = line.slice(6); }
            }
          }
          events.push({ event, data });
          idx = buf.indexOf('\n\n');
        }
      });
      res.on('end', () => resolve({ status: res.statusCode!, events }));
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

async function postJson(
  server: http.Server, urlPath: string, body: unknown,
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address() as { port: number };
    const data = JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1', port: addr.port, path: urlPath, method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(data),
      },
    }, (res) => {
      let raw = '';
      res.on('data', (chunk: Buffer) => (raw += chunk.toString()));
      res.on('end', () => {
        try { resolve({ status: res.statusCode!, body: JSON.parse(raw) }); }
        catch { resolve({ status: res.statusCode!, body: raw }); }
      });
    });
    req.on('error', reject);
    req.write(data);
    req.end();
  });
}

describe('Executor /exec/deploy', () => {
  let tmpDir: string;
  let stateService: StateService;
  let server: http.Server;
  let mock: MockShellExecutor;
  let config: CdsConfig;
  let containerService: ContainerService;
  let containerEvents: Array<Omit<ServerEventRecord, '_id' | 'ts'> & { ts?: Date | string }>;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-exec-'));
    config = makeConfig(tmpDir);
    fs.mkdirSync(config.worktreeBase, { recursive: true });

    const stateFile = path.join(tmpDir, 'state.json');
    stateService = new StateService(stateFile, tmpDir);
    stateService.load();
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'default',
      slug: 'default',
      name: 'Legacy Default',
      kind: 'git',
      legacyFlag: true,
      createdAt: now,
      updatedAt: now,
    });

    mock = withStorageImages(new MockShellExecutor());
    Object.assign(mock, { execOwnedOperation: (command: string, options: ExecOptions & { beforeStart: () => void }) => {
      options.beforeStart(); return mock.exec(command, options);
    } });
    mock.addResponsePattern(/^docker image inspect .* --format '\[\{\{json .Id/,()=>({stdout:JSON.stringify(['sha256:'+'a'.repeat(64),null]),stderr:'',exitCode:0}));
    mock.addResponsePattern(/git rev-parse --verify '([^']+)\^\{commit\}'/, (match) => ({
      stdout: /^[0-9a-f]{7,40}$/i.test(match[1]) ? match[1].padEnd(40, '0') : 'a'.repeat(40), stderr: '', exitCode: 0,
    }));
    mock.addResponsePattern(/docker network inspect --format .*Labels.* '([^']+)'$/, match => {
      const entry = stateService.getAllBranches().find(branch => branch.replacementNetworks?.includes(match[1]));
      return { stdout: JSON.stringify({ 'cds.type': 'replacement-network', 'cds.project.id': entry?.projectId || '_unknown', 'cds.branch.id': entry?.id }), stderr: '', exitCode: 0 };
    });
    mock.addResponsePattern(/git rev-parse HEAD/, () => ({ stdout: 'a'.repeat(40), stderr: '', exitCode: 0 }));
    mock.addResponsePattern(/docker inspect --format '\{\{.Id\}\}' '[a-f0-9]{64}'$/, () => ({ stdout: '', stderr: 'No such object: removed-owned-id', exitCode: 1 }));
    mock.addResponsePattern(/docker inspect.*"running".* '([^']+)'$/, match => {
      for (const entry of stateService.getAllBranches()) for (const [profileId, service] of Object.entries(entry.services)) {
        if ([service.containerName, service.servingRuntime?.containerName, service.containerId, service.servingRuntime?.containerId].includes(match[1])) return {
          stdout: JSON.stringify({ id: 'a'.repeat(64), running: true, branch: entry.id, project: entry.projectId || '_unknown',
            profile: profileId, networks: { [service.networkName || 'old-network']: { Aliases: [profileId] } } }), stderr: '', exitCode: 0 };
      }
      return { stdout: '', stderr: 'No such container', exitCode: 1 };
    });
    // Make every git/docker/mkdir/etc shell-out succeed silently.
    mock.addResponsePattern(/.*/, () => ({ stdout: '', stderr: '', exitCode: 0 }));

    const worktreeService = new WorktreeService(mock, config.repoRoot);
    containerEvents = [];
    const eventSink: ServerEventLogSink = {
      record(record) {
        containerEvents.push({ ...record });
      },
    };
    containerService = new ContainerService(mock, config, undefined, eventSink, undefined, undefined, unitBindMountInspector);
    (containerService as any).waitForContainerAlive = async () => undefined;
    // 保留公共就绪方法的预约结算，仅替换实际网络探测。
    (containerService as any).waitForReadinessUnbudgeted = async () => true;

    const app = express();
    app.use(express.json());
    app.use('/exec', createExecutorRouter({
      stateService, worktreeService, containerService, shell: mock, config,
    }));

    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', resolve);
    });
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await flushAllJsonStateStores();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    if (fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });

  async function artifactPost(body: unknown, token?: string) {
    const data = JSON.stringify(body); const port = (server.address() as { port: number }).port;
    return new Promise<{ status: number; body: any }>((resolve, reject) => {
      const req = http.request({ hostname: '127.0.0.1', port, path: '/exec/artifact-preflight', method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data), Connection: 'close',
          ...(token ? { 'X-Executor-Token': token } : {}) } }, response => {
        let output = ''; response.on('data', chunk => { output += chunk; });
        response.on('end', () => resolve({ status: response.statusCode || 0, body: JSON.parse(output) }));
      }); req.on('error', reject); req.end(data);
    });
  }

  it('远端代次控制沿用原执行器认证，未认证请求不触发Docker或新增分支', async () => {
    config.executorToken = 'owned-executor-token';
    const result = await postJson(server, '/exec/deployment-owner', { action: 'claim', projectId: 'default', branchId: 'owned', executorId: 'exec-a',
      deploymentRunId: 'run-owned', operationId: 'op-owned', operationGeneration: 1 });
    expect(result.status).toBe(401); expect(mock.commands).toEqual([]); expect(stateService.getAllBranches()).toEqual([]);
  });

  it('没有本执行器原生准入回执的迟到远端部署必须在工作树和容器操作前拒绝', async () => {
    const result = await postSse(server, '/exec/deploy', { branchId: 'owned', branchName: 'feature/owned', projectId: 'default', profiles: [],
      operationId: 'op-owned', operationGeneration: 1, executorId: 'exec-a', deploymentRunId: 'run-owned', admissionId: 'old-process-receipt' });
    expect(result.status).toBe(409); expect(mock.commands).toEqual([]); expect(stateService.getAllBranches()).toEqual([]);
  });

  it('原远端代次撤销不依赖下一帧，旧清理回执不能覆盖同提交的新代次', async () => {
    const id = 'remote-original-generation';
    const entry: BranchEntry = { id, projectId: 'default', branch: 'feature/remote-owner', worktreePath: tmpDir,
      createdAt: new Date().toISOString(), status: 'running', services: {
        old: { profileId: 'old', containerName: 'cds-old-owned', hostPort: 10001, status: 'running' },
      } };
    stateService.addBranch(entry);
    let returned!: () => void, entered!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const receipt = new Promise<void>(resolve => { returned = resolve; });
    const remove = vi.spyOn(containerService, 'removeRuntimeGroup').mockImplementationOnce(async () => { entered(); await receipt; })
      .mockResolvedValue(undefined);
    const owner = { branchId: id, projectId: 'default', executorId: 'exec-owned', deploymentRunId: 'run-old',
      operationId: 'operation-old', operationGeneration: 1 };
    const body = { ...owner, branchName: entry.branch, profiles: [], commitSha: 'a'.repeat(40) };
    const admission = await postJson(server, '/exec/deployment-owner', { ...owner, action: 'claim' });
    const first = postSse(server, '/exec/deploy', { ...body, admissionId: admission.body.admissionId });
    await started;
    let revoked: { status: number; body: any }, late: Awaited<ReturnType<typeof postSse>>;
    try {
      revoked = await postJson(server, '/exec/deployment-owner', { ...owner, action: 'revoke' });
      const next = { ...body, operationId: 'operation-new', operationGeneration: 2, deploymentRunId: 'run-new' };
      const nextAdmission = await postJson(server, '/exec/deployment-owner', { ...next, action: 'claim' });
      await postSse(server, '/exec/deploy', { ...next, admissionId: nextAdmission.body.admissionId });
      entry.services = { current: { profileId: 'current', containerName: 'cds-current-owned', hostPort: 10002, status: 'running' } };
      entry.status = 'running';
      const expected = JSON.stringify(entry);
      returned(); late = await first;
      expect(revoked.status).toBe(200);
      expect(JSON.stringify(entry)).toBe(expected);
      expect(late.events.some(event => event.event === 'error')).toBe(true);
    } finally { returned(); await first; remove.mockRestore(); }
  });

  it('远端产物预检继承执行器认证，拒绝请求不调用Docker或创建分支', async () => {
    config.executorToken = 'artifact-test-token';
    const result = await artifactPost({ profiles: [], commitSha: 'a'.repeat(40) });
    expect(result.status).toBe(401); expect(mock.commands).toEqual([]); expect(stateService.getAllBranches()).toEqual([]);
  });

  it('远端产物预检使用本机daemon平台和OCI提交，共用镜像只核验一次且不创建运行实例', async () => {
    const target = 'b'.repeat(40); const image = `ghcr.io/owned/worker:sha-${target}`; const content = `sha256:${'c'.repeat(64)}`;
    config.executorToken = 'artifact-test-token';
    mock.addResponsePatternFirst(/docker info/, () => ({ stdout: JSON.stringify({ OSType: 'linux', Architecture: 'x86_64' }), stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: content, RepoDigests: [`ghcr.io/owned/worker@${content}`],
      Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
    const profiles = ['generation', 'code-return', 'product-batch', 'common'].map(id => ({ id, name: id, dockerImage: image, prebuiltImage: true, command: '', workDir: '.', containerPort: 8080 }));
    const result = await artifactPost({ profiles, commitSha: target }, 'artifact-test-token');
    expect(result.status).toBe(200); expect(result.body).toMatchObject({ state: 'ready', targetCommitSha: target,
      artifacts: [{ profileIds: profiles.map(profile => profile.id), image: `ghcr.io/owned/worker@${content}`, platform: 'linux/amd64', revision: target }] });
    expect(mock.commands.filter(command => command.startsWith('docker pull'))).toHaveLength(1);
    expect(mock.commands.some(command => /docker (run|rm)|git fetch|network create/.test(command))).toBe(false);
    expect(stateService.getAllBranches()).toEqual([]);
  });

  it('远端产物预检对无效输入返回明确拒绝，对未发布镜像保留缺失原因', async () => {
    expect((await artifactPost({ profiles: [], commitSha: 'abc1234' })).status).toBe(400);
    expect(mock.commands).toEqual([]);
    mock.addResponsePatternFirst(/docker info/, () => ({ stdout: JSON.stringify({ OSType: 'linux', Architecture: 'amd64' }), stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker pull/, () => ({ stdout: '', stderr: 'manifest unknown', exitCode: 1 }));
    const result = await artifactPost({ commitSha: 'b'.repeat(40), profiles: [{ id: 'api', dockerImage: 'ghcr.io/owned/api:sha-' + 'b'.repeat(40), prebuiltImage: true }] });
    expect(result.status).toBe(200); expect(result.body).toMatchObject({ state: 'waiting', reason: 'missing', profileIds: ['api'] });
    expect(mock.commands.some(command => /docker (run|rm)/.test(command))).toBe(false);
  });

  function artifactFixture() {
    const target = 'b'.repeat(40), imageId = `sha256:${'c'.repeat(64)}`;
    const profiles = ['api', 'web'].map(id => ({ id, name: id, dockerImage: `ghcr.io/owned/${id}:sha-${target}`,
      prebuiltImage: true, command: '', workDir: '.', containerPort: 3000 }));
    const entry: BranchEntry = { id: 'protected', projectId: 'default', branch: 'owned', worktreePath: tmpDir,
      status: 'running', createdAt: new Date().toISOString(), services: {
        api: { profileId: 'api', containerName: 'old-api', hostPort: 10011, status: 'running' },
        legacy: { profileId: 'legacy', containerName: 'old-legacy', hostPort: 10012, status: 'running' },
      } };
    stateService.addBranch(entry);
    mock.addResponsePatternFirst(/git rev-parse HEAD/, () => ({ stdout: target, stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker info/, () => ({ stdout: JSON.stringify({ OSType: 'linux', Architecture: 'amd64' }), stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: imageId,
      RepoDigests: [`ghcr.io/owned/api@${imageId}`, `ghcr.io/owned/web@${imageId}`], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
    return { target, imageId, profiles, entry, payload: { branchId: entry.id, branchName: entry.branch, projectId: 'default', commitSha: target, profiles } };
  }

  it.each([
    ['bind', 'storage-bind-pin-required', 'config.storage.bind_pin_required'],
    ['volume', 'storage-contract-required', 'config.storage.contract_required'],
  ])('执行器的预检和部署都在拉取第一张镜像前拒绝不安全的 %s 声明', async (kind, reason, code) => {
    const f = artifactFixture();
    const before = structuredClone(f.entry);
    const source = kind === 'bind' ? '/private/legacy-store' : 'private-documents';
    const profiles = [f.profiles[0], { ...f.profiles[1], prebuiltImage: false,
      cacheMounts: [{ kind, hostPath: source, containerPath: '/private-target', readOnly: true }] }];
    const inspect = vi.spyOn(containerService, 'inspectDeploymentArtifacts');
    const expected = { accepted: false, retryable: false, code, reason,
      failure: { code, owner: 'config', serviceId: 'web', phase: 'storage-preflight', retryable: false } };
    const owner = { branchId: f.entry.id, branchName: f.entry.branch, projectId: 'default' };
    const preflight = await artifactPost({ profiles, commitSha: f.target, owner, remainingMs: 120_000 });
    expect(preflight.status).toBe(409);
    expect(preflight.body).toMatchObject(expected);
    const deploy = await postSse(server, '/exec/deploy', { ...f.payload, profiles });
    expect(deploy.status).toBe(200);
    expect(deploy.events).toMatchObject([{ event: 'error', data: expected }]);
    for (const response of [preflight.body, deploy.events[0].data]) {
      expect(response.message).toContain(response.failure.suggestedAction);
      expect(JSON.stringify(response)).not.toContain(source);
      expect(JSON.stringify(response)).not.toContain('/private-target');
    }
    expect(inspect).not.toHaveBeenCalled();
    expect(mock.commands).toEqual([]);
    expect(stateService.getBranch(f.entry.id)).toEqual(before);
  });

  it('未提供归属的旧执行器预检也拒绝遗留宿主机绑定，不回显非法服务标识', async () => {
    const profile = { id: 'unsafe/id', dockerImage: 'ghcr.io/owned/api:latest', prebuiltImage: true,
      cacheMounts: [{ hostPath: '/private/cds-self-pnpm-store', containerPath: '/pnpm/store' }] };
    const result = await artifactPost({ profiles: [profile], commitSha: 'b'.repeat(40) });
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ code: 'config.storage.bind_pin_required', retryable: false });
    expect(JSON.stringify(result.body)).not.toMatch(/unsafe\/id|private|pnpm/);
    expect(mock.commands).toEqual([]);
    expect(stateService.getAllBranches()).toEqual([]);
  });

  it.each(['volume', 'bind'])('executor artifact source classification respects %s host dependencies', async kind => {
    const f=artifactFixture();f.profiles.splice(1);
    config.storageInstanceId='fixture-instance';
    const binding={version:1 as const,instanceId:config.storageInstanceId,projectId:'default',scope:'branch-private' as const,branchId:f.entry.id,serviceId:'api',mountKey:'config',purpose:'cache' as const};
    const name=stableStorageVolumeName(binding);
    mock.addResponsePatternFirst(/^docker volume inspect /,()=>({exitCode:0,stderr:'',stdout:JSON.stringify([{Name:name,Driver:'local',Options:null,Mountpoint:'/var/lib/docker/volumes/'+name+'/_data',Labels:storageOwnerLabels(binding)}])}));
    Object.assign(f.profiles[0], {cacheMounts:[{kind,hostPath:kind==='volume'?name:'./config',containerPath:'/config',...(kind==='volume'?{storage:binding}:{readOnly:true})}]});
    const sourcePath=path.join(tmpDir,'owned-source');fs.mkdirSync(sourcePath);
    const prepare=vi.spyOn(WorktreeService.prototype,'prepareDeploymentSource').mockResolvedValue({
      head:f.target,before:f.target,after:f.target.slice(0,7),afterFull:f.target,updated:false,sourcePath});
    try {
      const result=await postSse(server,'/exec/deploy',f.payload);
      if(kind==='volume') {
        expect(result.events.some(event=>event.event==='complete')).toBe(true);expect(prepare).not.toHaveBeenCalled();
      } else {
        expect(result.events.some(event=>event.event==='error' && JSON.stringify(event).includes('storage-bind-pin-required'))).toBe(true);
        expect(mock.commands.some(command=>/^docker (create|run|stop|rm) /.test(command))).toBe(false);
      }
    } finally {prepare.mockRestore();}
  });

  function unfetchedCommitFixture() {
    const git = (args: string[], cwd: string) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const seed = path.join(tmpDir, 'input-seed'), origin = path.join(tmpDir, 'input-origin.git'), repo = path.join(tmpDir, 'input-clone');
    fs.mkdirSync(seed); git(['init', '--initial-branch=main'], seed);
    git(['config', 'user.name', 'artifact-input'], seed); git(['config', 'user.email', 'artifact-input@example.invalid'], seed);
    fs.writeFileSync(path.join(seed, 'component.txt'), 'A'); git(['add', '.'], seed); git(['commit', '-m', '版本A'], seed);
    git(['clone', '--bare', seed, origin], tmpDir); git(['clone', origin, repo], tmpDir);
    const A = git(['rev-parse', 'HEAD'], repo);
    fs.writeFileSync(path.join(seed, 'other.txt'), 'B'); git(['add', '.'], seed); git(['commit', '-m', '其他组件B'], seed);
    const B = git(['rev-parse', 'HEAD'], seed); git(['push', origin, 'HEAD:refs/heads/later-object'], seed);
    expect(() => git(['cat-file', '-e', `${B}^{commit}`], repo)).toThrow();
    const native = new ShellExecutor(), original = mock.exec.bind(mock);
    mock.exec = async (command, options) => {
      if (/^'git'.*'diff'/.test(command) || options?.cwd === repo && /^git (rev-parse --verify|fetch origin [0-9a-f]{40}$)/.test(command)) {
        mock.commands.push(command); mock.cwds.push(options?.cwd); mock.stdins.push(options?.stdin);
        return native.exec(command, { ...options, env: { ...options?.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
      }
      return original(command, options);
    };
    Object.assign(mock, { execBackgroundObservation: mock.exec.bind(mock), execOwnedOperation: (command: string, options: ExecOptions & { beforeStart: () => void }) => {
      options.beforeStart(); return mock.exec(command, options);
    } });
    config.repoRoot = repo; stateService.getProject('default')!.repoPath = repo;
    return { A, B, repo, origin, git };
  }

  it.each(['preflight', 'deploy'])('上游已发布但clone缺目标B时，真实executor %s取回再比较且保留目标B/实际A', async mode => {
    const f = artifactFixture(), { A, B, repo, origin, git } = unfetchedCommitFixture();
    const fallback = 'ghcr.io/owned/api:branch-main', scope = ['component.txt'];
    const profile = { ...f.profiles[0], dockerImage: `ghcr.io/owned/api:sha-${B}`, fallbackImage: [fallback], buildScope: scope };
    mock.addResponsePatternFirst(/docker pull (.+)/, match => ({ stdout: '', stderr: match[1].includes(`sha-${B}`) ? 'manifest unknown' : '',
      exitCode: match[1].includes(`sha-${B}`) ? 1 : 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId, RepoDigests: [`ghcr.io/owned/api@${f.imageId}`],
      Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': A } } }]), stderr: '', exitCode: 0 }));
    if (mode === 'preflight') {
      const result = await artifactPost({ profiles: [profile], commitSha: B, remainingMs: 120_000,
        owner: { branchId: f.entry.id, branchName: f.entry.branch, projectId: 'default' } });
      expect(result.status).toBe(200); expect(result.body).toMatchObject({ state: 'ready', targetCommitSha: B, artifacts: [{ revision: A }] });
      expect(mock.commands.some(command => /^docker (run|create|stop|rm)|git worktree/.test(command))).toBe(false);
    } else {
      const result = await postSse(server, '/exec/deploy', { ...f.payload, profiles: [profile], commitSha: B, artifactCommitSha: B });
      expect(result.events.filter(event => event.event === 'error' || event.data?.status === 'error')).toEqual([]);
      expect(result.events.some(event => event.event === 'complete')).toBe(true);
      expect(stateService.getBranch(f.entry.id)?.services.api.deployedImage).toBe(`ghcr.io/owned/api:sha-${A}@${f.imageId}`);
      expect(result.events.find(event => event.data?.step === 'artifact-target')?.data.artifactCommitSha).toBe(B);
    }
    const fetched = mock.commands.indexOf(`git fetch origin ${B}`), compared = mock.commands.findIndex(command => /^'git'.*'diff'/.test(command));
    expect(fetched).toBeGreaterThanOrEqual(0); expect(fetched).toBeLessThan(compared);
    expect(git(['rev-parse', '--verify', `${B}^{commit}`], repo)).toBe(B);
    expect(git(['rev-parse', 'HEAD'], repo)).toBe(A); expect(git(['remote', 'get-url', 'origin'], repo)).toBe(origin);
  });

  it.each(['missing', 'local-unverified', 'unknown-target'])('旧Master直调%s在全部副作用前拒绝，保留旧服务/孤儿和分支运行态', async (failure) => {
    const f = artifactFixture(); const before = structuredClone(f.entry);
    if (failure === 'missing') mock.addResponsePatternFirst(/docker pull .*web/, () => ({ stdout: '', stderr: 'manifest unknown', exitCode: 1 }));
    if (failure === 'local-unverified') {
      Object.assign(f.profiles[0], { localArtifact: true });
      mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId, Os: 'linux', Architecture: 'amd64', Config: { Labels: {} } }]), stderr: '', exitCode: 0 }));
    }
    const result = await postSse(server, '/exec/deploy', { ...f.payload, commitSha: failure === 'unknown-target' ? undefined : f.target });
    expect(stateService.getBranch(f.entry.id)).toEqual(before);
    const error = result.events.find(e => e.event === 'error'); expect(error?.data.accepted).toBe(false);
    expect(result.events.some(e => e.event === 'complete')).toBe(false);
    expect(mock.commands.some(cmd => /docker (run|create|rm|stop|network create)|git |mkdir /.test(cmd))).toBe(false);
  });

  it.each(['0', '1'])('镜像仓库明确拒绝在两种执行器回执中均绑定目标，监控=%s', async monitor => {
    vi.stubEnv('CDS_ARTIFACT_VERIFICATION_MONITOR', monitor);
    const f = artifactFixture();
    mock.addResponsePatternFirst(/docker pull /, () => ({ stdout: '', stderr: 'no basic auth credentials', exitCode: 1 }));
    const { branchId, branchName, projectId } = f.payload;
    const preflight = await artifactPost({ profiles: f.profiles, commitSha: f.target, remainingMs: 120_000,
      measure: true, owner: { branchId, branchName, projectId } });
    expect(preflight.body).toMatchObject({ state: 'waiting', targetCommitSha: f.target,
      reason: 'access-denied', registryDenialConfirmed: true });
    if (monitor === '0') expect(preflight.body.probe).toBeUndefined();
    else expect(preflight.body.probe?.signals).toContain('registry-no-credentials');
    const owner = { branchId, projectId, executorId: 'exec-a', deploymentRunId: 'run-a', operationId: 'op-a', operationGeneration: 1 };
    const claim = await postJson(server, '/exec/deployment-owner', { ...owner, action: 'claim' });
    const deployment = await postSse(server, '/exec/deploy', { ...f.payload, ...owner, admissionId: claim.body.admissionId });
    expect(deployment.events.find(e => e.event === 'error')?.data).toMatchObject({ ...owner, code: 'artifact_not_ready',
      accepted: false, targetCommitSha: f.target, reason: 'access-denied', registryDenialConfirmed: true });
    expect(mock.commands.some(cmd => /docker (run|create|rm|stop)/.test(cmd))).toBe(false);
    expect(stateService.getBranch(branchId)?.services.api.containerName).toBe('old-api');
  });

  it.each(['preflight', 'deploy'])('executor %s保留未复制Master项目的exact-primary只读合同', async mode => {
    const branchId = 'remote-only-project', projectId = 'master-real-project', target = 'b'.repeat(40), imageId = `sha256:${'c'.repeat(64)}`;
    const profiles = ['api', 'web'].map(id => ({ id, name: id, dockerImage: `ghcr.io/owned/${id}:sha-${target}`,
      prebuiltImage: true, command: '', workDir: '.', containerPort: 3000 }));
    expect(stateService.getProjects().map(project => project.id)).toEqual(['default']);
    expect(stateService.getBranch(branchId)).toBeUndefined();
    mock.addResponsePatternFirst(/docker info/, () => ({ stdout: JSON.stringify({ OSType: 'linux', Architecture: 'amd64' }), stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: imageId,
      RepoDigests: profiles.map(profile => `ghcr.io/owned/${profile.id}@${imageId}`), Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': target } } }]), stderr: '', exitCode: 0 }));
    const ensure = vi.spyOn(WorktreeService.prototype, 'ensureCommitAvailable');
    // 过载时启动并发只有一个，已就绪角色必须真实归还启动预约才能启动下一个。
    setBuildGateHostLoadProvider(() => ({ cores: 1, load1: 2 }));
    try {
      if (mode === 'preflight') {
        vi.stubEnv('CDS_ARTIFACT_VERIFICATION_MONITOR', '1');
        const result = await artifactPost({ profiles, commitSha: target, remainingMs: 120_000, measure: true,
          owner: { branchId, branchName: 'main', projectId } });
        expect(result.status).toBe(200); expect(result.body).toMatchObject({ state: 'ready', targetCommitSha: target,
          probe: { pullRequests: 2, pullsSucceeded: 2, reusedImages: 0, lastStep: 'compare' },
        });
        expect(result.body.artifacts.flatMap((artifact: { profileIds: string[] }) => artifact.profileIds)).toEqual(['api', 'web']);
        expect(stateService.getBranch(branchId)).toBeUndefined();
      } else {
        const result = await postSse(server, '/exec/deploy', { branchId, branchName: 'main', projectId, profiles, commitSha: target, artifactCommitSha: target });
        expect(result.events.filter(event => event.event === 'error' || event.data?.status === 'error')).toEqual([]);
        expect(result.events.some(event => event.event === 'complete')).toBe(true);
        expect(stateService.getBranch(branchId)).toMatchObject({ projectId, status: 'running' });
        expect(Object.keys(stateService.getBranch(branchId)!.services)).toEqual(['api', 'web']);
      }
      expect(ensure).not.toHaveBeenCalled();
      expect(mock.commands.some(command => /^git |^'git'/.test(command))).toBe(false);
    } finally { ensure.mockRestore(); setBuildGateHostLoadProvider(null); }
  });

  it.each(['preflight', 'deploy'])('executor %s跨项目归属在Docker及Git前拒绝，不能借默认项目仓库', async mode => {
    const f = artifactFixture(), now = new Date().toISOString(), before = structuredClone(f.entry);
    stateService.addProject({ id: 'foreign', slug: 'foreign', name: 'Other', kind: 'git', repoPath: path.join(tmpDir, 'foreign'), createdAt: now, updatedAt: now });
    if (mode === 'preflight') {
      expect((await artifactPost({ profiles: f.profiles, commitSha: f.target, remainingMs: 120_000,
        owner: { branchId: f.entry.id, branchName: f.entry.branch, projectId: 'foreign' } })).status).toBe(503);
    } else {
      const result = await postSse(server, '/exec/deploy', { ...f.payload, projectId: 'foreign' });
      expect(result.events.some(event => event.event === 'complete')).toBe(false);
    }
    expect(mock.commands).toEqual([]); expect(stateService.getBranch(f.entry.id)).toEqual(before);
  });

  it('原origin没有目标对象时真实HTTP保持等待，单次精确fetch失败不能借HEAD放行', async () => {
    const f = artifactFixture(), { A, repo, git } = unfetchedCommitFixture(), missing = 'f'.repeat(40);
    const profile = { ...f.profiles[0], dockerImage: `ghcr.io/owned/api:sha-${missing}`, fallbackImage: ['ghcr.io/owned/api:branch-main'], buildScope: ['component.txt'] };
    mock.addResponsePatternFirst(/docker pull (.+)/, match => ({ stdout: '', stderr: match[1].includes(missing) ? 'manifest unknown' : '', exitCode: match[1].includes(missing) ? 1 : 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId, RepoDigests: [`ghcr.io/owned/api@${f.imageId}`],
      Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': A } } }]), stderr: '', exitCode: 0 }));
    const result = await artifactPost({ profiles: [profile], commitSha: missing, remainingMs: 120_000,
      owner: { branchId: f.entry.id, branchName: f.entry.branch, projectId: 'default' } });
    expect(result.body).toMatchObject({ state: 'waiting', artifacts: [] });
    expect(mock.commands.filter(command => command.startsWith('git fetch'))).toEqual([`git fetch origin ${missing}`]);
    expect(git(['rev-parse', 'HEAD'], repo)).toBe(A); expect(mock.commands.some(command => /reset|checkout|git worktree|docker (run|create)/.test(command))).toBe(false);
  });

  it('旧Master全部角色准入后运行固定digest，清除隐式fallback并标记实际镜像目标', async () => {
    const f = artifactFixture(); Object.assign(f.profiles[0], { fallbackImage: 'old:tag', sourceFallbackProfile: { ...f.profiles[0], prebuiltImage: false, command: 'compile-unexpected' } });
    const result = await postSse(server, '/exec/deploy', f.payload);
    expect(result.events.filter(e => e.event === 'error' || e.data?.status === 'error')).toEqual([]);
    expect(result.events.some(e => e.event === 'complete')).toBe(true);
    const pullIndices = mock.commands.map((cmd, i) => cmd.startsWith('docker pull ') ? i : -1).filter(i => i >= 0);
    const firstMutation = mock.commands.findIndex(cmd => /^docker (stop|rm)|^git /.test(cmd));
    expect(pullIndices).toHaveLength(2); expect(Math.max(...pullIndices)).toBeLessThan(firstMutation);
    const runs = mock.commands.filter(cmd => /^docker (run|create) /.test(cmd));
    expect(runs).toHaveLength(2); expect(runs.every(cmd => cmd.includes(f.imageId))).toBe(true);
    for (const role of ['api', 'web']) expect(stateService.getBranch(f.entry.id)?.services[role].deployedImage).toBe(`ghcr.io/owned/${role}:sha-${f.target}@${f.imageId}`);
    expect(result.events.find(e => e.data?.step === 'artifact-target')?.data.artifactCommitSha).toBe(f.target);
    expect(mock.commands.some(cmd => /^git |^mkdir /.test(cmd))).toBe(false);
    expect(mock.commands.some(cmd => cmd.includes('compile-unexpected') || cmd.includes('old:tag'))).toBe(false);
  });

  it.each([false, true])('增量镜像从HTTP预检到实际部署及本地产物二次复核都证明A等价B，Master已固定=%s', async fixed => {
    const f = artifactFixture(); const A = 'a'.repeat(40), fallback = 'ghcr.io/owned/api:branch-main';
    const profile = { ...f.profiles[0], fallbackImage: [fallback], buildScope: ['prd-api/**', '.github/workflows/branch-image.yml'],
      env: { PRIVATE_FIXTURE_VALUE: 'not-for-artifact-receipt' } };
    Object.assign(mock, { execBackgroundObservation: mock.exec.bind(mock) });
    mock.addResponsePatternFirst(/^'git'.*'diff'/, () => ({ stdout: '', stderr: '', exitCode: 0 }));
    mock.addResponsePatternFirst(/docker pull (.+)/, match => ({ stdout: '', stderr: match[1].includes(`sha-${f.target}`) ? 'manifest unknown' : '',
      exitCode: match[1].includes(`sha-${f.target}`) ? 1 : 0 }));
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId,
      RepoDigests: [`ghcr.io/owned/api@${f.imageId}`], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': A } } }]), stderr: '', exitCode: 0 }));
    const environments: Array<Record<string, string>> = [];
    const original = (ContainerService.prototype as any).writeEnvFile;
    const envFile = vi.spyOn(ContainerService.prototype as any, 'writeEnvFile').mockImplementation(function (this: ContainerService, env: Record<string, string>) {
      environments.push({ ...env }); return original.call(this, env);
    });
    try {
      const preflight = await artifactPost({ profiles: [profile], commitSha: f.target });
      expect(preflight.status).toBe(200);
      expect(preflight.body).toMatchObject({ state: 'ready', targetCommitSha: f.target, artifacts: [{ revision: A,
        selectedImage: fallback, proof: { kind: 'component-unchanged', buildScope: profile.buildScope } }] });
      expect(JSON.stringify(preflight.body)).not.toContain('not-for-artifact-receipt');
      const runtimeProfile = fixed ? { ...profile, dockerImage: `ghcr.io/owned/api:sha-${A}@${f.imageId}`,
        localArtifact: true, fallbackImage: undefined } : profile;
      const result = await postSse(server, '/exec/deploy', { ...f.payload, profiles: [runtimeProfile], artifactCommitSha: f.target });
      expect(result.events.filter(e => e.event === 'error' || e.data?.status === 'error')).toEqual([]);
      expect(result.events.some(e => e.event === 'complete')).toBe(true);
      expect(stateService.getBranch(f.entry.id)?.services.api.deployedImage).toBe(`ghcr.io/owned/api:sha-${A}@${f.imageId}`);
      expect(result.events.find(e => e.data?.step === 'artifact-target')?.data.artifactCommitSha).toBe(f.target);
      expect(environments).toHaveLength(1);
      expect(environments[0].CDS_COMMIT_SHA).toBe(A);
      const reads = mock.commands.filter(command => /^'git'.*'diff'/.test(command));
      expect(reads).toHaveLength(3); // HTTP预检、真正deploy准入、runService本地产物重验。
      expect(reads.every(command => command.includes(`'-C' '${config.repoRoot}'`) && command.includes(`'${A}' '${f.target}'`))).toBe(true);
      expect(mock.commands.some(command => /git fetch|git worktree|compile-unexpected/.test(command))).toBe(false);
    } finally { envFile.mockRestore(); }
  });

  it('新Master已固定仓库digest仍核验OCI，远端运行及版本台账保留可移植引用而不拉取', async () => {
    const f = artifactFixture(); const repositoryDigest = `ghcr.io/owned/api@sha256:${'d'.repeat(64)}`;
    const profile = { ...f.profiles[0], dockerImage: repositoryDigest, localArtifact: true };
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId,
      RepoDigests: [repositoryDigest], Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': f.target } } }]), stderr: '', exitCode: 0 }));
    const result = await postSse(server, '/exec/deploy', { ...f.payload, profiles: [profile], artifactCommitSha: f.target });
    expect(result.events.filter(e => e.event === 'error' || e.data?.status === 'error')).toEqual([]);
    expect(mock.commands.filter(cmd => cmd.startsWith('docker pull '))).toEqual([]);
    const runtimeImage = repositoryDigest.replace('@', `:sha-${f.target}@`);
    expect(mock.commands.filter(cmd => /^docker (run|create) /.test(cmd))[0]).toContain(f.imageId);
    expect(stateService.getBranch(f.entry.id)?.services.api.deployedImage).toBe(runtimeImage);
    const versions = new DeploymentVersionService(stateService);
    const version = versions.create({ projectId: 'default', branchId: f.entry.id, commitSha: f.target, configHash: 'c'.repeat(64),
      profiles: [profile], branch: stateService.getBranch(f.entry.id)!, createdByRunId: 'owned-portable-reference' });
    expect(version.profiles[0]).toMatchObject({ artifactKind: 'prebuilt-image', artifactImage: runtimeImage, reusable: true });
    expect(versions.materializeProfiles(version, [profile], f.entry)[0].dockerImage).toBe(runtimeImage);
    expect(runningCommitSha(stateService.getBranch(f.entry.id)!)).toBe(f.target);
  });

  it('Master固定旧内容也不能让执行器跳过本机Git证明，未知历史在拆旧服务前拒绝', async () => {
    const f = artifactFixture(), A = 'a'.repeat(40), before = structuredClone(f.entry);
    const profile = { ...f.profiles[0], dockerImage: `ghcr.io/owned/api:sha-${A}@${f.imageId}`, localArtifact: true,
      buildScope: ['prd-api/**', '.github/workflows/branch-image.yml'] };
    mock.addResponsePatternFirst(/docker image inspect/, () => ({ stdout: JSON.stringify([{ Id: f.imageId,
      RepoDigests: [`ghcr.io/owned/api@${f.imageId}`], Os: 'linux', Architecture: 'amd64',
      Config: { Labels: { 'org.opencontainers.image.revision': A } } }]), stderr: '', exitCode: 0 }));
    // 本fixture没有独立Git读取能力；不得因为Master传了localArtifact就跳过它。
    const { branchId, branchName, projectId } = f.payload;
    // The initial preflight inspects registry profiles. Deploy rechecks the
    // same pinned identity with the master's localArtifact marker applied.
    const preflight = await artifactPost({ profiles: [{ ...profile, localArtifact: false }], commitSha: f.target, remainingMs: 120_000,
      owner: { branchId, branchName, projectId } });
    expect(preflight.body).toMatchObject({ state: 'waiting', reason: 'verification-unavailable',
      conflict: { kind: 'comparison-unavailable', revision: A } });
    const result = await postSse(server, '/exec/deploy', { ...f.payload, profiles: [profile], artifactCommitSha: f.target });
    expect(result.events.find(e => e.event === 'error')?.data).toMatchObject({ accepted: false, reason: 'verification-unavailable' });
    expect(stateService.getBranch(f.entry.id)).toEqual(before);
    expect(mock.commands.some(command => /docker (run|create|stop|rm)|git fetch|git worktree/.test(command))).toBe(false);
  });

  it.each(['stop', 'delete', 'new-target', 'owner', 'root', 'project', 'mapping'])('执行器预检等待中%s后，旧请求不得迟到拆服务或写旧状态', async (change) => {
    const f = artifactFixture(); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const original = mock.exec.bind(mock); let pulls = 0;
    mock.exec = async (command, options) => {
      if (command.startsWith('docker pull ') && pulls++ === 0) { entered(); await gate; }
      return original(command, options);
    };
    const pending = postSse(server, '/exec/deploy', f.payload); await started;
    try {
      if (change === 'stop' || change === 'delete') await postJson(server, `/exec/${change}`, { branchId: f.entry.id });
      else if (change === 'owner') f.entry.projectId = 'other-owner';
      else if (change === 'root') config.repoRoot = path.join(tmpDir, 'changed-root');
      else if (change === 'project') stateService.getProject('default')!.repoPath = path.join(tmpDir, 'changed-project-root');
      else if (change === 'mapping') {
        stateService.getProject('default')!.legacyFlag = false; const now = new Date().toISOString();
        stateService.addProject({ id: 'new-owner', slug: 'new-owner', name: '新映射项目', kind: 'git', repoPath: config.repoRoot, createdAt: now, updatedAt: now });
      }
      else {
        const next = await postSse(server, '/exec/deploy', { ...f.payload, commitSha: 'd'.repeat(40) });
        expect(next.events.find(e => e.event === 'error')?.data.reason).toBe('revision-mismatch');
      }
      const afterNewer = structuredClone(stateService.getBranch(f.entry.id)), commands = mock.commands.length;
      release(); const result = await pending;
      expect(result.events.find(e => e.event === 'error')?.data.code).toBe('target_request_superseded');
      expect(result.events.some(e => e.event === 'complete')).toBe(false);
      expect(stateService.getBranch(f.entry.id)).toEqual(afterNewer);
      expect(mock.commands.slice(commands).some(cmd => /docker (run|create|rm|stop)|git |mkdir /.test(cmd))).toBe(false);
    } finally { release(); await pending; }
  });

  it.each([undefined, 'bbbbbbb'])('未确认目标%s的拒绝不取消已经有效的产物核验', async (invalidTarget) => {
    const f = artifactFixture(); let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const original = mock.exec.bind(mock); let pulls = 0;
    mock.exec = async (command, options) => {
      if (command.startsWith('docker pull ') && pulls++ === 0) { entered(); await gate; }
      return original(command, options);
    };
    const pending = postSse(server, '/exec/deploy', f.payload); await started;
    try {
      const rejected = await postSse(server, '/exec/deploy', { ...f.payload, commitSha: invalidTarget });
      expect(rejected.events.find(e => e.event === 'error')?.data).toMatchObject({ code: 'artifact_target_unresolved', accepted: false });
      expect(stateService.getBranch(f.entry.id)?.status).toBe('running');
      release(); const accepted = await pending;
      expect(accepted.events.filter(e => e.event === 'error' || e.data?.status === 'error')).toEqual([]);
      expect(accepted.events.some(e => e.event === 'complete')).toBe(true);
      expect(mock.commands.filter(cmd => /^docker (run|create) /.test(cmd))).toHaveLength(2);
    } finally { release(); await pending; }
  });

  it.each(['stop', 'delete'])('尚未创建分支时%s返回404也撤销原预检，不能迟到创建分支', async (action) => {
    const f = artifactFixture(); const newId = 'not-created-yet'; let release!: () => void, entered!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; }), started = new Promise<void>(resolve => { entered = resolve; });
    const original = mock.exec.bind(mock); let pulls = 0;
    mock.exec = async (command, options) => {
      if (command.startsWith('docker pull ') && pulls++ === 0) { entered(); await gate; }
      return original(command, options);
    };
    const pending = postSse(server, '/exec/deploy', { ...f.payload, branchId: newId }); await started;
    try {
      const cancelled = await postJson(server, `/exec/${action}`, { branchId: newId });
      expect(cancelled.status).toBe(404);
      release(); const result = await pending;
      expect(result.events.find(e => e.event === 'error')?.data.code).toBe('target_request_superseded');
      expect(stateService.getBranch(newId)).toBeUndefined();
      expect(mock.commands.some(cmd => /docker (run|create|rm|stop)|git |mkdir /.test(cmd))).toBe(false);
    } finally { release(); await pending; }
  });

  it('远端执行器点名A时实际挂载A且不改原目录B', async () => {
    const git = (args: string[], cwd: string) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const repo = path.join(tmpDir, 'remote-source-repo'); fs.mkdirSync(repo);
    git(['init', '--initial-branch=main'], repo); git(['config', 'user.name', 'source-test'], repo);
    git(['config', 'user.email', 'source-test@example.invalid'], repo);
    fs.writeFileSync(path.join(repo, 'version.txt'), 'A'); git(['add', '.'], repo); git(['commit', '-m', '版本A'], repo);
    const shaA = git(['rev-parse', 'HEAD'], repo);
    fs.writeFileSync(path.join(repo, 'version.txt'), 'B'); git(['commit', '-am', '版本B'], repo);
    const shaB = git(['rev-parse', 'HEAD'], repo);
    const current = path.join(tmpDir, 'remote-source-current'); git(['clone', repo, current], tmpDir);
    stateService.addBranch({ id: 'remote-source', projectId: 'default', branch: 'main', worktreePath: current,
      status: 'idle', createdAt: new Date().toISOString(), services: {} });
    const shell = new ShellExecutor(); const original = mock.exec.bind(mock);
    const mounts: Array<{ path: string; version: string }> = [];
    mock.exec = async (command, options) => {
      if (command.startsWith('git ') && (options?.cwd === current || options?.cwd?.includes('.deployment-sources'))) {
        return shell.exec(command, { ...options, env: { ...options?.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
      }
      if (/^docker (run|create) /.test(command)) {
        const mount = command.match(/--mount 'type=bind,src=([^,]+),dst=\/.__cds_source_ro,readonly'/) ?? command.match(/-v '([^']+)':'\/app'/);
        if (mount) mounts.push({ path: mount[1], version: fs.readFileSync(path.join(mount[1], 'version.txt'), 'utf8') });
      }
      return original(command, options);
    };
    const result = await postSse(server, '/exec/deploy', { branchId: 'remote-source', branchName: 'main', projectId: 'default', commitSha: shaA,
      profiles: [{ id: 'api', name: 'API', dockerImage: 'node', workDir: '.', command: 'node server.js', containerPort: 5000 }] });
    expect(result.events.some((event) => event.event === 'error' || event.data?.status === 'error')).toBe(false);
    expect(mounts).toHaveLength(1); expect(mounts[0].version).toBe('A'); expect(mounts[0].path).not.toBe(current);
    expect(git(['rev-parse', 'HEAD'], current)).toBe(shaB);
    expect(stateService.getBranch('remote-source')?.services.api.sourceCommitSha).toBe(shaA);
  });

  it.each(['managed-missing', 'managed-missing-git', 'managed-corrupt-git', 'external-missing', 'external-warm'] as const)(
    '真实执行器入口仅恢复获准的托管缺失目录并保留原对象：%s', async scenario => {
      const root = fs.realpathSync(tmpDir);
      const git = (args: string[], cwd: string) => execFileSync('/usr/bin/git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      const remote = path.join(root, 'cold-remote.git'); fs.mkdirSync(remote); git(['init', '--bare'], remote);
      const repo = path.join(root, 'cold-repo'); git(['clone', remote, repo], root); git(['switch', '-c', 'main'], repo);
      git(['config', 'user.name', 'source-test'], repo); git(['config', 'user.email', 'source-test@example.invalid'], repo);
      fs.writeFileSync(path.join(repo, 'version.txt'), 'A'); git(['add', '.'], repo); git(['commit', '-m', '版本A'], repo);
      const shaA = git(['rev-parse', 'HEAD'], repo);
      fs.writeFileSync(path.join(repo, 'version.txt'), 'B'); git(['commit', '-am', '版本B'], repo); git(['push', '-u', 'origin', 'main'], repo);
      const shaB = git(['rev-parse', 'HEAD'], repo), branchId = 'cold-owned';
      config.repoRoot = repo;
      config.worktreeBase = scenario === 'managed-missing-git' ? path.join(repo, '.cds-worktrees') : path.join(root, 'worktrees');
      const current = scenario.startsWith('managed-') ? WorktreeService.worktreePathFor(config.worktreeBase, 'default', branchId)
        : path.join(root, 'external', branchId);
      git(['worktree', 'add', '--detach', current, shaB], repo);
      const marker = path.join(current, 'marker.txt'); fs.writeFileSync(marker, '必须保留的原目录');
      if (scenario.endsWith('missing')) fs.rmSync(current, { recursive: true, force: true });
      else if (scenario !== 'external-warm') {
        fs.unlinkSync(path.join(current, '.git'));
        if (scenario === 'managed-corrupt-git') fs.writeFileSync(path.join(current, '.git'), '损坏的登记文件');
      }
      stateService.addBranch({ id: branchId, projectId: 'default', branch: 'main', worktreePath: current,
        status: 'idle', createdAt: new Date().toISOString(), services: {} });
      const shell = new ShellExecutor(), original = mock.exec.bind(mock), actualCommands: string[] = [], mounts: string[] = [];
      mock.exec = async (command, options) => {
        if (/^(git |test -d |rm -rf |mkdir -p )/.test(command)) {
          actualCommands.push(command);
          return shell.exec(command, { ...options, env: { ...options?.env, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' } });
        }
        if (/^docker (run|create) /.test(command)) {
          const source = command.match(/--mount 'type=bind,src=([^,]+),dst=\/.__cds_source_ro,readonly'/)?.[1] ?? command.match(/-v '([^']+)':'\/app'/)?.[1];
          if (source) mounts.push(fs.readFileSync(path.join(source, 'version.txt'), 'utf8'));
        }
        return original(command, options);
      };
      const result = await postSse(server, '/exec/deploy', { branchId, branchName: 'main', projectId: 'default', commitSha: shaA,
        profiles: [{ id: 'api', name: 'API', dockerImage: 'node', workDir: '.', command: 'node server.js', containerPort: 5000 }] });
      const sourceOnly = scenario === 'external-missing';
      const succeeds = scenario === 'managed-missing' || scenario === 'external-warm' || sourceOnly;
      if (!scenario.endsWith('missing')) {
        expect(fs.readFileSync(marker, 'utf8')).toBe('必须保留的原目录');
        expect(fs.readFileSync(path.join(current, 'version.txt'), 'utf8')).toBe('B');
      }
      if (sourceOnly) {
        expect(fs.existsSync(current)).toBe(false);
        const source = stateService.getBranch(branchId)?.services.api.sourceCheckoutPath;
        expect(source && path.dirname(source)).toBe(WorktreeService.deploymentSourceRootFor(current));
        expect(actualCommands.some(command => /git worktree (add|prune)/.test(command) && command.includes(`'${current}'`))).toBe(false);
      }
      expect(result.events.some(event => event.event === 'error' || event.data?.status === 'error'), JSON.stringify({ events: result.events, actualCommands, mounts })).toBe(!succeeds);
      expect(mounts).toEqual(succeeds ? ['A'] : []);
      if (succeeds) expect(stateService.getBranch(branchId)?.services.api.sourceCommitSha).toBe(shaA);
      else expect(actualCommands.some(command => /^(rm -rf|git worktree (add|prune))/.test(command))).toBe(false);
    },
  );

  it('stamps the master-supplied projectId on the new entry + scopes worktree dir by it', async () => {
    // Pre-create the project locally so resolveProjectForAutoBuild has
    // something to match if needed (but the explicit body.projectId
    // should win).
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'realproj',
      slug: 'realproj',
      name: 'Real',
      kind: 'git',
      createdAt: now,
      updatedAt: now,
    });

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'realproj-feature-x',
      branchName: 'feature/x',
      projectId: 'realproj',
      profiles: [],
      env: {},
    });

    expect(result.status).toBe(200);
    expect(result.events.some(e => e.event === 'complete')).toBe(true);

    const entry = stateService.getBranch('realproj-feature-x');
    expect(entry).toBeDefined();
    expect(entry!.projectId).toBe('realproj');
    expect(entry!.worktreePath).toContain('/worktrees/realproj/realproj-feature-x');
    // Critical regression: must NOT be 'default'.
    expect(entry!.worktreePath).not.toContain('/worktrees/default/');
  });

  it('远端执行器按项目后缀追溯准入超时，独立服务继续启动', async () => {
    const now = new Date().toISOString();
    stateService.addProject({ id: 'sample', slug: 'sample', name: 'Sample', kind: 'git', createdAt: now, updatedAt: now });
    const launch = vi.spyOn(containerService, 'runService').mockImplementation(async (_, profile) => {
      if (profile.id === 'api-sample') throw new DeploymentPhaseTimeout('start',
        { enqueuedAt: 0, profileId: profile.id, reason: 'pid-headroom' }, 1200001);
    });
    try {
      const result = await postSse(server, '/exec/deploy', {
        branchId: 'sample-test', branchName: 'feature/test', projectId: 'sample', env: {},
        profiles: ['web', 'api', 'other'].map(role => ({ id: role + '-sample', name: role, dockerImage: 'node:22',
          workDir: '.', command: 'node index.js', containerPort: 3000, dependsOn: role === 'web' ? ['api'] : [] })),
      });
      expect(result.status).toBe(200);
      expect(launch.mock.calls.map(call => call[1].id).sort()).toEqual(['api-sample', 'other-sample']);
      expect(result.events.some(e => e.data?.status === 'error' && e.data?.step === 'build-web-sample'
        && String(e.data.log).includes('api-sample'))).toBe(true);
      expect(stateService.getBranch('sample-test')?.status).toBe('error');
    } finally { launch.mockRestore(); }
  });

  it('honors dependency layers even when the remote payload is out of order', async () => {
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'gateway-project',
      slug: 'gateway-project',
      name: 'Gateway Project',
      kind: 'git',
      createdAt: now,
      updatedAt: now,
    });

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'gateway-project-feature',
      branchName: 'feature/gateway',
      projectId: 'gateway-project',
      profiles: [
        {
          id: 'web-gateway-project', name: 'Web', dockerImage: 'node:20-slim', workDir: '.',
          command: 'node web.js', containerPort: 3002, dependsOn: ['console', 'serving'],
        },
        {
          id: 'serving-gateway-project', name: 'Serving', dockerImage: 'node:20-slim', workDir: '.',
          command: 'node serving.js', containerPort: 3001,
        },
        {
          id: 'console-gateway-project', name: 'Console', dockerImage: 'node:20-slim', workDir: '.',
          command: 'node console.js', containerPort: 3000,
        },
      ],
      env: {},
    });

    expect(result.status).toBe(200);
    const startupPlan = result.events.find((event) => event.event === 'step' && event.data?.step === 'startup-plan');
    expect(startupPlan?.data?.layers).toEqual([
      { layer: 0, services: ['serving-gateway-project', 'console-gateway-project'] },
      { layer: 1, services: ['web-gateway-project'] },
    ]);
    const runningSteps = result.events
      .filter((event) => event.event === 'step' && event.data?.status === 'running' && String(event.data?.step).startsWith('build-'))
      .map((event) => event.data?.step);
    expect(runningSteps.indexOf('build-console-gateway-project')).toBeLessThan(runningSteps.indexOf('build-web-gateway-project'));
    expect(runningSteps.indexOf('build-serving-gateway-project')).toBeLessThan(runningSteps.indexOf('build-web-gateway-project'));
  });

  it('falls back to resolveProjectForAutoBuild when master omits projectId (older master)', async () => {
    // Simulate post-rename: legacy project flipped to 'prd-agent'.
    const legacy = stateService.getLegacyProject()!;
    legacy.id = 'prd-agent';
    legacy.legacyFlag = false;
    stateService.save();

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'prd-agent-some-branch',
      branchName: 'some-branch',
      // projectId intentionally omitted
      profiles: [],
      env: {},
    });

    expect(result.status).toBe(200);
    const entry = stateService.getBranch('prd-agent-some-branch');
    expect(entry).toBeDefined();
    // The bug was: this used to be 'default', creating an orphan.
    expect(entry!.projectId).toBe('prd-agent');
    expect(entry!.worktreePath).toContain('/worktrees/prd-agent/');
  });

  it('emits an error event and refuses to create when projectId is ambiguous', async () => {
    // Multi-project setup with no clear owner for autoRepoRoot.
    const legacy = stateService.getLegacyProject()!;
    legacy.id = 'a';
    legacy.legacyFlag = false;
    legacy.repoPath = '/repos/a';
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'b', slug: 'b', name: 'b', kind: 'git', repoPath: '/repos/b', createdAt: now, updatedAt: now,
    });
    stateService.save();

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'orphan-branch',
      branchName: 'orphan-branch',
      // No projectId, and resolver returns undefined → must refuse.
      profiles: [],
      env: {},
    });

    expect(result.events.some(e => e.event === 'error')).toBe(true);
    // The pre-fix bug would have created an entry with projectId='default'.
    expect(stateService.getBranch('orphan-branch')).toBeUndefined();
  });

  it('scopes customEnv by resolved projectId — does not pull other projects vars when overrides absent', async () => {
    // Two projects with conflicting env vars in their own scopes.
    const now = new Date().toISOString();
    stateService.addProject({
      id: 'a', slug: 'a', name: 'A', kind: 'git', createdAt: now, updatedAt: now,
    });
    stateService.addProject({
      id: 'b', slug: 'b', name: 'B', kind: 'git', createdAt: now, updatedAt: now,
    });
    stateService.setCustomEnvVar('SECRET', 'secret-from-a', 'a');
    stateService.setCustomEnvVar('SECRET', 'secret-from-b', 'b');
    stateService.setCustomEnvVar('SHARED', 'shared-global', '_global');

    // Pre-create the branch so we exercise the merge-env path without
    // also exercising worktree/profile build (which is what the
    // earlier tests validate). On second deploy the executor reuses
    // the entry; getMergedEnv(resolvedProjectId) is what we're after.
    stateService.addBranch({
      id: 'a-feature', projectId: 'a', branch: 'feature',
      worktreePath: path.join(tmpDir, 'worktrees', 'a', 'a-feature'),
      services: {}, status: 'idle', createdAt: now,
    });

    // No envOverrides in payload → executor's getMergedEnv must pick
    // up project A's scope (not project B, not _global only).
    // We can't directly observe the env handed to runService from this
    // test (it'd need a containerService spy), but we *can* assert the
    // request completes successfully — coverage of the executor branch.
    // Behavioural correctness is locked by the unit test on
    // StateService.getCustomEnv elsewhere; this test pins the
    // integration: deploy with projectId='a' must not crash + must use
    // the new scoped getMergedEnv signature.
    const result = await postSse(server, '/exec/deploy', {
      branchId: 'a-feature',
      branchName: 'feature',
      projectId: 'a',
      profiles: [],
      env: {},
    });
    expect(result.status).toBe(200);
    // No error event from getMergedEnv() invocation with new signature.
    expect(result.events.some(e => e.event === 'error')).toBe(false);
  });

  it('emits error with the preserved original services when source preparation fails before graph admission', async () => {
    // The master must receive the original snapshot: unconfirmed source cannot authorize teardown.
    const now = new Date().toISOString();
    stateService.addProject({ id: 'realproj', slug: 'realproj', name: 'Real', kind: 'git', createdAt: now, updatedAt: now });
    stateService.addBranch({
      id: 'realproj-pullfail',
      projectId: 'realproj',
      branch: 'feature/pullfail',
      worktreePath: path.join(tmpDir, 'worktrees', 'realproj', 'realproj-pullfail'),
      services: {
        'old-extra': { profileId: 'old-extra', containerName: 'cds-realproj-pullfail-old-extra', hostPort: 10008, status: 'running' },
      },
      status: 'running',
      createdAt: now,
    });
    // Force the git reset (inside WorktreeService.pull) to fail — exact responses win over the catch-all.
    mock.addResponse("git rev-parse --verify 'origin/feature/pullfail^{commit}'", { stdout: '', stderr: 'fatal: couldn\'t find remote ref', exitCode: 1 });

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'realproj-pullfail',
      branchName: 'feature/pullfail',
      projectId: 'realproj',
      // A real desired profile so the deploy does NOT short-circuit on empty payload → it reaches pull.
      profiles: [{ id: 'api', name: 'API', dockerImage: 'node:20', workDir: 'api', command: 'node server.js', containerPort: 8080 }],
      env: {},
    });

    expect(result.status).toBe(200);
    const errorEvent = result.events.find(e => e.event === 'error');
    expect(errorEvent).toBeDefined();
    // The error payload carries a services snapshot (object) so the master can reconcile on failure.
    expect(errorEvent!.data?.services).toBeDefined();
    expect(typeof errorEvent!.data.services).toBe('object');
    expect(stateService.getBranch('realproj-pullfail')!.services['old-extra']?.containerName).toBe('cds-realproj-pullfail-old-extra');
    expect(errorEvent!.data.services['old-extra']?.containerName).toBe('cds-realproj-pullfail-old-extra');
    expect(mock.commands.some(c=>/^docker (rm|stop|create|run) /.test(c))).toBe(false);
    // worker 自身分支态落 error（Bugbot「Failed remote deploy reverts to building」）：否则下一次心跳会把
    // master 已 finalize 的 error 覆盖回 building。
    expect(stateService.getBranch('realproj-pullfail')!.status).toBe('error');
    expect(stateService.getBranch('realproj-pullfail')!.errorMessage).toBeTruthy();
  });

  it('does not stamp projectId on a branch the executor already knows about', async () => {
    // Existing entry on the executor (e.g., re-deploy after restart).
    // The deploy path must be a no-op for entry creation; the
    // pre-existing projectId is the source of truth.
    const now = new Date().toISOString();
    const seeded: BranchEntry = {
      id: 'realproj-existing',
      projectId: 'whatever-was-there-before',
      branch: 'existing',
      worktreePath: path.join(tmpDir, 'worktrees', 'whatever', 'realproj-existing'),
      services: {},
      status: 'idle',
      createdAt: now,
    };
    stateService.addBranch(seeded);

    await postSse(server, '/exec/deploy', {
      branchId: 'realproj-existing',
      branchName: 'existing',
      projectId: 'realproj',
      profiles: [],
      env: {},
    });

    const entry = stateService.getBranch('realproj-existing');
    // Should not have been overwritten — the master-supplied value
    // only applies to newly-created entries.
    expect(entry!.projectId).toBe('whatever-was-there-before');
  });

  it('empty payload tears down orphan services BEFORE/WITHOUT pulling (Codex P2 cleanup-before-pull)', async () => {
    // A branch whose only service was a branch-local extra; the master cleared it and sent profiles: [].
    // The cleanup must NOT be gated behind git pull — otherwise a transient git failure / upstream-deleted
    // branch would error out leaving the worker container running while master saved the empty list.
    const now = new Date().toISOString();
    stateService.addBranch({
      id: 'realproj-empty-clear',
      projectId: 'realproj',
      branch: 'feature/empty-clear',
      worktreePath: path.join(tmpDir, 'worktrees', 'realproj', 'realproj-empty-clear'),
      services: {
        'extra-api': { profileId: 'extra-api', containerName: 'cds-realproj-empty-clear-extra-api', hostPort: 10007, status: 'running' },
      },
      status: 'running',
      createdAt: now,
    });
    stateService.addProject({ id: 'realproj', slug: 'realproj', name: 'Real', kind: 'git', createdAt: now, updatedAt: now });
    mock.commands.length = 0;

    const result = await postSse(server, '/exec/deploy', {
      branchId: 'realproj-empty-clear',
      branchName: 'feature/empty-clear',
      projectId: 'realproj',
      profiles: [],
      env: {},
    });

    expect(result.status).toBe(200);
    // The orphan service container was removed + entry cleared, status idle.
    expect(result.events.some(e => e.event === 'complete' && e.data?.message === '已清空所有服务')).toBe(true);
    const entry = stateService.getBranch('realproj-empty-clear');
    expect(entry!.services['extra-api']).toBeUndefined();
    expect(entry!.status).toBe('idle');
    // pull was skipped (nothing to build) — no `git ... pull` was issued and no 'pull' step emitted.
    expect(result.events.some(e => e.event === 'step' && e.data?.step === 'pull')).toBe(false);
    expect(mock.commands.some(c => /\bpull\b/.test(c))).toBe(false);
    // the orphan container WAS removed.
    expect(mock.commands.some(c => /docker rm/.test(c) && c.includes('cds-realproj-empty-clear-extra-api'))).toBe(true);
  });

  it('treats an OMITTED profiles field as an empty teardown, not an opaque error (Bugbot Low: missing profiles guard)', async () => {
    // Older masters / manual calls may omit `profiles` entirely. profilesData.map / .length must not throw —
    // it should normalize to [] and run the same empty-teardown path as profiles: [].
    const now = new Date().toISOString();
    stateService.addBranch({
      id: 'realproj-omit-profiles',
      projectId: 'realproj',
      branch: 'feature/omit-profiles',
      worktreePath: path.join(tmpDir, 'worktrees', 'realproj', 'realproj-omit-profiles'),
      services: {
        'extra-api': { profileId: 'extra-api', containerName: 'cds-realproj-omit-profiles-extra-api', hostPort: 10008, status: 'running' },
      },
      status: 'running',
      createdAt: now,
    });
    stateService.addProject({ id: 'realproj', slug: 'realproj', name: 'Real', kind: 'git', createdAt: now, updatedAt: now });
    mock.commands.length = 0;

    // NOTE: no `profiles` field in the body at all.
    const result = await postSse(server, '/exec/deploy', {
      branchId: 'realproj-omit-profiles',
      branchName: 'feature/omit-profiles',
      projectId: 'realproj',
      env: {},
    });

    expect(result.status).toBe(200);
    expect(result.events.some(e => e.event === 'error')).toBe(false);
    expect(result.events.some(e => e.event === 'complete' && e.data?.message === '已清空所有服务')).toBe(true);
    const entry = stateService.getBranch('realproj-omit-profiles');
    expect(entry!.services['extra-api']).toBeUndefined();
    expect(entry!.status).toBe('idle');
  });

  it('rejects stale plans and deploys only the surviving services while preserving stopped retirement identities', async () => {
    const now = new Date().toISOString();
    const projectId = 'realproj', branchId = 'realproj-retired', branchName = 'feature/retired';
    stateService.addProject({ id: projectId, slug: projectId, name: 'Real', kind: 'git', createdAt: now, updatedAt: now });
    const api = { id: 'api', name: 'API', projectId, dockerImage: 'node', workDir: '.', command: 'node server.js', containerPort: 3000 };
    const extra = { ...api, id: 'old-slot' };
    const held = { profileId:extra.id,containerName:'cds-realproj-retired-old-slot',containerId:'7'.repeat(64),hostPort:12000,status:'stopped' as const };
    stateService.addBuildProfile(api);
    const b: BranchEntry = { id:branchId,projectId,branch:branchName,worktreePath:path.join(tmpDir,'worktrees',projectId,branchId),
      status:'idle',services:{[extra.id]:structuredClone(held)},extraProfiles:[extra],createdAt:now };
    stateService.addBranch(b);
    stateService.setBranchServiceIsolation(branchId,{expectedRevision:stateService.getBranchServiceIsolationRevision(b),
      excludedProjectProfileIds:[],retireExtraProfileIds:[extra.id]});
    mock.commands.length=0;
    const send=(profiles:typeof api[])=>postSse(server,'/exec/deploy',{branchId,branchName,projectId,profiles,env:{}});
    for (const payload of [[api,extra],[]]) {
      const old=await send(payload);
      expect(old.events.find(e=>e.event==='error')?.data?.accepted).toBe(false);
      expect(b.retirementNeedsDeploy).toBe(true);
    }
    const fresh=await send([api]);
    expect(fresh.events.find(e=>e.event==='error')?.data?.message).toBeUndefined();
    expect(fresh.events.some(e=>e.event==='complete')).toBe(true);
    expect(b.services.api?.status).toBe('running');
    expect(b.retirementNeedsDeploy).toBeUndefined();
    expect(b.services[extra.id]).toEqual(held);
    expect(mock.commands.some(x=>x.includes(held.containerName)||x.includes(held.containerId))).toBe(false);
  });

  it('threads operationId/requestId from master into executor docker run events', async () => {
    const result = await postSse(server, '/exec/deploy', {
      branchId: 'realproj-op-trace',
      branchName: 'feature/op-trace',
      projectId: 'default',
      requestId: 'req-exec-deploy',
      operationId: 'op-exec-deploy',
      actor: 'user:42',
      trigger: 'manual',
      profiles: [{
        id: 'api',
        name: 'API',
        dockerImage: 'node',
        workDir: '.',
        command: 'node server.js',
        containerPort: 3000,
      }],
      env: {},
    });

    expect(result.status).toBe(200);
    expect(containerEvents.find((event) => event.action === 'app.pre-run-rm')?.operationId).toBe('op-exec-deploy');
    expect(containerEvents.find((event) => event.action === 'app.run.started')?.requestId).toBe('req-exec-deploy');
    expect(containerEvents.find((event) => event.action === 'app.pre-run-rm')?.details?.actor).toBe('user:42');
  });

  it.each([{ readiness: false, audit: false }, { readiness: false, audit: true },
    { readiness: true, audit: false }, { readiness: true, audit: true },
    { readiness: false, audit: false, issued: true }, { readiness: false, audit: true, issued: true }])('远端失败候选在共享收尾前归档自己的诊断，readiness=$readiness audit=$audit issued=$issued', async ({ readiness, audit, issued }) => {
    const id = 'remote-failure-archive', oldCid = 'a'.repeat(64), candidateCid = 'b'.repeat(64);
    stateService.addBranch({ id, projectId: 'default', branch: 'feature/remote-failure-archive',
      worktreePath: path.join(tmpDir, 'worktrees', id), status: 'running', createdAt: new Date().toISOString(),
      services: { api: { profileId: 'api', containerName: 'old-api', containerId: oldCid,
        hostPort: 10001, networkName: 'old-network', status: 'running' } } });
    if (!audit) Object.assign(containerService, { serverEventLogStore: undefined });
    vi.spyOn(containerService, 'inspectOwnedRuntime').mockImplementation(async (_entry, _id, runtime) => ({ ...runtime }));
    let candidate = '';
    vi.spyOn(containerService, 'runService').mockImplementation(async (_entry, _profile, runtime, _output, _env, context) => {
      candidate = runtime.containerName; runtime.creationIssued = true;
      if (issued) throw new Error('remote docker run failed before CID');
      runtime.containerId = candidateCid;
      await context?.onRuntimeCreated?.(runtime);
      if (!readiness) throw new Error('remote candidate startup failed');
      return runtime.hostPort;
    });
    vi.spyOn(containerService, 'waitForReadiness').mockResolvedValue(false);
    vi.spyOn(containerService, 'getLogs').mockImplementation(async name => name === candidate
      ? 'remote failed candidate evidence' : 'unrelated old container logs');
    mock.addResponsePatternFirst(/^docker logs --timestamps --tail 300 'b{64}'$/, () => ({
      stdout: 'remote failed candidate evidence', stderr: '', exitCode: 0,
    }));
    const result = await postSse(server, '/exec/deploy', { branchId: id, branchName: 'feature/remote-failure-archive',
      projectId: 'default', operationId: 'op-remote-failure', requestId: 'req-remote-failure', env: {},
      profiles: [{ id: 'api', name: 'API', dockerImage: 'node', workDir: '.', command: 'node server.js', containerPort: 3000 }] });
    expect(result.status).toBe(200); expect(candidate).not.toBe('old-api');
    expect(stateService.getBranch(id)!.services.api).toMatchObject({ containerName: 'old-api', containerId: oldCid, status: 'error' });
    const archive = containerEvents.find(event => event.action === 'container.remove.requested'
      && event.details?.operation === 'failed-unpublished-runtime');
    if (issued) {
      expect(archive).toBeUndefined();
      expect(JSON.stringify(result.events)).toContain('remote docker run failed before CID');
      expect(JSON.stringify(result.events)).not.toContain('迟到创建身份未确认');
      expect(stateService.getContainerLogArchives(id)).toContainEqual(expect.objectContaining({ containerName: candidate, logs: '', message: expect.stringContaining('身份') }));
      expect(mock.commands.some(command => command.includes(`docker stop ${candidate}`) || command.includes(`docker rm ${candidate}`))).toBe(false);
      return;
    }
    if (audit) expect(archive).toMatchObject({ branchId: id, profileId: 'api', operationId: 'op-remote-failure',
      containerName: candidateCid, logs: { text: 'remote failed candidate evidence', lineCount: 1 } });
    else expect(archive).toBeUndefined();
    expect(stateService.getContainerLogArchives(id)).toContainEqual(expect.objectContaining({
      containerName: candidate, source: 'deploy-error', masked: true, logs: 'remote failed candidate evidence' }));
    const logRead = mock.commands.findIndex(command => command.startsWith('docker logs ') && command.includes(candidateCid));
    const removed = mock.commands.findIndex(command => command.includes(`docker rm ${candidateCid}`));
    expect(logRead).toBeGreaterThanOrEqual(0); expect(removed).toBeGreaterThan(logRead);
    expect(mock.commands.some(command => command.includes(`docker stop ${oldCid}`) || command.includes(`docker rm ${oldCid}`))).toBe(false);
  });

  it('threads operationId into executor stop and delete container events', async () => {
    const now = new Date().toISOString();
    stateService.addBranch({
      id: 'exec-owned',
      projectId: 'default',
      branch: 'feature/exec-owned',
      worktreePath: path.join(tmpDir, 'worktrees', 'default', 'exec-owned'),
      services: {
        api: {
          profileId: 'api',
          containerName: 'cds-exec-owned-api',
          hostPort: 10001,
          status: 'running',
        },
      },
      status: 'running',
      createdAt: now,
    });

    const stop = await postJson(server, '/exec/stop', {
      branchId: 'exec-owned',
      requestId: 'req-exec-stop',
      operationId: 'op-exec-stop',
      actor: 'scheduler',
      trigger: 'auto-lifecycle',
    });
    expect(stop.status).toBe(200);
    expect(containerEvents.find((event) => event.action === 'container.stop.requested')?.operationId).toBe('op-exec-stop');

    const branch = stateService.getBranch('exec-owned')!;
    branch.status = 'running';
    branch.services.api.status = 'running';
    stateService.save();
    const deletes = vi.spyOn(stateService, 'save');
    const del = await postJson(server, '/exec/delete', {
      branchId: 'exec-owned',
      requestId: 'req-exec-delete',
      operationId: 'op-exec-delete',
      actor: 'user:42',
      trigger: 'manual',
    });
    expect(del.status).toBe(200);
    expect(containerEvents.find((event) => event.action === 'container.remove.requested')?.operationId).toBe('op-exec-delete');
    expect(stateService.getBranch('exec-owned')).toBeUndefined();
    expect(deletes.mock.calls.every(([hints]) => hints?.length)).toBe(true);
    expect(deletes).toHaveBeenCalledWith(expect.arrayContaining([{ kind: 'branches', id: 'exec-owned' }]));
    deletes.mockRestore();
  });
});
