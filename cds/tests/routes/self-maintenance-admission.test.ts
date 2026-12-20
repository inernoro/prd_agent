import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { EventEmitter, once } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { execFileSync, spawnSync, type ChildProcess } from 'node:child_process';
import { Writable } from 'node:stream';
import express from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readWebBuildInputKey, createBranchRouter, WEB_DIST_BUILD_COMMAND } from '../../src/routes/branches.js';
import { StateService } from '../../src/services/state.js';
import { WorktreeService } from '../../src/services/worktree.js';
import { ContainerService } from '../../src/services/container.js';
import { MockShellExecutor, ShellExecutor } from '../../src/services/shell-executor.js';
import { IsolatedShellExecutor, OperationExecutionError } from '../../src/services/isolated-shell-executor.js';
import { SelfMaintenanceRuntime } from '../../src/services/self-maintenance-runtime.js';
import { BranchOperationCoordinator } from '../../src/services/branch-operation-coordinator.js';
import { DeploymentRunService } from '../../src/services/deployment-run.js';
import { captureDeploymentInput } from '../../src/services/deployment-input.js';
import { readDeploymentIntent } from '../../src/services/deployment-intent.js';
import { endSelfUpdateDrain, selfUpdateDrainBlockReason } from '../../src/services/deploy-drain.js';
import { getRestartWait, setRestartWait } from '../../src/services/self-restart-wait.js';
import { selfStatusCache } from '../../src/services/self-status-cache.js';
import { CDS_RESTART_PERMIT_COMMAND } from '../../src/services/self-update-handoff.js';
import { getHttpFixtureTrace, listenLoopbackFixture } from '../helpers/loopback-http-fixture.js';
import type { CdsConfig, ExecAssignment, ExecOptions, ExecResult, IShellExecutor } from '../../src/types.js';

const { restartSpawn } = vi.hoisted(() => ({ restartSpawn: vi.fn<typeof import('node:child_process').spawn>() }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof import('node:child_process')>();
  return { ...actual, spawn: ((...args: Parameters<typeof actual.spawn>) => {
    // 只截许可脚本；真实owned supervisor/actor的ChildProcess及参数原样透传。
    if (args[0] === 'bash' && Array.isArray(args[1]) && args[1][0] === '-p' && args[1][1] === '-c') {
      return restartSpawn(...args);
    }
    return actual.spawn(...args);
  }) as typeof actual.spawn };
});

const endpoints = ['self-update', 'self-force-sync', 'self-restart', 'self-update-dry-run'] as const;
type Endpoint = typeof endpoints[number];
type Reply = { status: number; raw: string };
const ok = (stdout = ''): ExecResult => ({ stdout, stderr: '', exitCode: 0 });
const sha = 'a'.repeat(40);
const DRAIN_POLL_MS = 2_000; // drainInFlightDeploys 的默认轮询间隔；改了那边，用例会停在首个等待上而不是误绿。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

// 每条用例拉起多个真实worker进程，等待都基于事件。这个上限只兜底卡死，不参与任何断言；
// 默认五秒在慢机器满载时小于真实进程的启动耗时。
describe('同实例四入口维护准入与真实请求完成条件', { timeout: 20_000 }, () => {
  let root: string, state: StateService, server: http.Server, shell: MockShellExecutor;
  let maintenance: SelfMaintenanceRuntime, filesPool: IsolatedShellExecutor;
  let coordinator: BranchOperationCoordinator;
  let deploymentRuns: DeploymentRunService;
  let ownedCommands: string[];
  let fullWorkflow: boolean, child: EventEmitter & Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode'>;
  let permitWrites: string[], childExitCode: number | undefined;
  let permitWrite: ((value: string) => Promise<void>) | undefined, pipeClose: (() => Promise<void>) | undefined;
  let authorized: boolean;
  let tearingDown: boolean, pendingDelays: (() => void)[];
  let transport: ((cmd: string, options: ExecOptions | undefined, result: ExecResult) => Promise<ExecResult>) | undefined;
  let requests: Promise<Reply>[], executions: Promise<ExecResult>[], gates: ReturnType<typeof deferred>[];
  let logFds: Set<number>;
  let realArtifactDeletes: boolean, artifactDeletePaths: Set<string>;
  let realNoopGitEnv: Record<string, string> | undefined;
  let ownedDeletes: Array<{ ownerId: string | null; assignment?: ExecAssignment; result: ExecResult;
    removed: string[]; timeout?: number }>;
  function gate() { const value = deferred(); gates.push(value); return value; }

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-maintenance-admission-'));
    for (const dir of ['cds/dist', 'cds/web/dist']) fs.mkdirSync(path.join(root, dir), { recursive: true });
    fs.writeFileSync(path.join(root, 'cds/package.json'), '{}');
    fs.writeFileSync(path.join(root, 'cds/dist/index.js'), 'old backend');
    authorized = true;
    fullWorkflow = false; transport = undefined; requests = []; executions = []; gates = []; logFds = new Set();
    realArtifactDeletes = false; artifactDeletePaths = new Set(); ownedDeletes = [];
    realNoopGitEnv = undefined;
    ownedCommands = [];
    permitWrites = []; childExitCode = undefined; permitWrite = undefined; pipeClose = undefined;
    tearingDown = false; pendingDelays = [];
    vi.stubEnv('CDS_PREVIEW_INSTANCE', '0');
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '0');
    child = new EventEmitter() as typeof child;
    const pipe = new Writable({
      write(chunk, _encoding, callback) {
        const value = String(chunk); permitWrites.push(value);
        Promise.resolve().then(() => permitWrite?.(value)).then(() => callback(), callback);
      },
      final(callback) {
        Promise.resolve().then(() => pipeClose?.()).then(() => {
          Object.assign(child, { exitCode: childExitCode ?? (permitWrites.length ? 0 : 1) });
          child.emit('close', child.exitCode, null); callback();
        }, callback);
      },
    });
    // 仅补齐受控子进程形状；真实pipe/进程退出另由原叶独立用例证明，不把PID当ready。
    Object.assign(child, { pid: process.pid, exitCode: null, signalCode: null,
      stdio: [null, null, null, pipe], unref: vi.fn() });
    restartSpawn.mockReset().mockReturnValue(child as ChildProcess);
    vi.spyOn(process, 'exit').mockImplementation(() => undefined as never);
    const open = fs.openSync.bind(fs);
    vi.spyOn(fs, 'openSync').mockImplementation(((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args);
      if (String(args[0]) === path.join(root, 'cds/.cds/self-update-error.log')) logFds.add(fd);
      return fd;
    }) as typeof fs.openSync);
    const close = fs.closeSync.bind(fs);
    vi.spyOn(fs, 'closeSync').mockImplementation(fd => { logFds.delete(fd); close(fd); });
    shell = new MockShellExecutor();
    shell.addResponsePattern(/.*/, ([cmd]) => {
      if (cmd.startsWith('git fetch') && !fullWorkflow) return { ...ok(), exitCode: 1, stderr: 'fixture fetch stopped' };
      if (cmd === 'git rev-parse --abbrev-ref HEAD') return ok('main');
      if (cmd === 'git rev-parse --short HEAD') return ok(sha.slice(0, 8));
      if (cmd === 'git rev-parse HEAD') return ok(fullWorkflow ? sha : 'invalid');
      if (cmd === "git ls-remote --exit-code --refs origin 'refs/heads/main'") return ok(`${sha}\trefs/heads/main\n`);
      if (cmd.startsWith('git rev-parse origin/') || cmd.includes('--verify --quiet origin/') || cmd.includes('--verify --quiet refs/remotes/origin/')) return ok(sha);
      if (cmd.startsWith('git diff --name-only')) return ok('cds/package.json\0');
      if (cmd === 'node scripts/build-dist-esbuild.mjs') {
        fs.mkdirSync(path.join(root, 'cds/dist.next'), { recursive: true });
        fs.writeFileSync(path.join(root, 'cds/dist.next/index.js'), 'new backend');
      }
      return ok();
    });
    const originalExec = shell.exec.bind(shell);
    vi.spyOn(shell, 'exec').mockImplementation((cmd, options) => {
      const execution = originalExec(cmd, options).then(result => transport ? transport(cmd, options, result) : result);
      executions.push(execution);
      return execution;
    });
    filesPool = new IsolatedShellExecutor(new ShellExecutor(), { isolatedLane: 'operation', concurrency: 1 });
    // 旧Mock命令只作受控控制流/分类，不伪造assignment或物理停止；五目录交给真实owned worker。
    const controlledShell: IShellExecutor = { exec: shell.exec.bind(shell), execOwnedOperation: async (cmd, options) => {
      ownedCommands.push(cmd);
      if (/self-maintenance-files-process\.(ts|js)/.test(cmd)) return filesPool.execOwnedOperation(cmd, options);
      // 仅noOp代表例开启；Git命令原样经真实owned进程执行，不让Mock伪造checkout/reset。
      if (realNoopGitEnv && cmd.startsWith('git ')) {
        return filesPool.execOwnedOperation(cmd, { ...options, env: { ...options.env, ...realNoopGitEnv } });
      }
      // 仅产物I/O代表例启用固定系统rm；Git/build/Docker仍由原Mock控制，绝不执行它们。
      if (realArtifactDeletes && /^(?:\/bin\/)?rm -rf -- /.test(cmd)) {
        // 只接受原shellQuote形状及本fixture有限产物路径，不给真实OS透传任意删除目标。
        const args = cmd.replace(/^(?:\/bin\/)?rm -rf -- /, '');
        const quoted = args.match(/'[^']*'/g) ?? [];
        const artifact = /^(?:dist\.next|dist\.old\.[A-Za-z0-9._-]+|web\/dist\.next|web\/dist\.previous\.old\.[A-Za-z0-9._-]+|\.cds\/prebuilt-self-update-\d+)$/;
        const outside = quoted.some(value => !artifact.test(path.relative(path.join(root, 'cds'), value.slice(1, -1))));
        if (!quoted.length || quoted.join(' ') !== args || outside) {
          throw new Error('夹具拒绝非本票固定产物删除命令');
        }
        const ownerId = maintenance.observe()?.id ?? null;
        const paths = new Set(artifactDeletePaths);
        for (const dir of [path.join(root, 'cds'), path.join(root, 'cds/web')]) {
          for (const name of fs.readdirSync(dir)) {
            if (name.startsWith('dist.old.') || name.startsWith('dist.previous.old.')) paths.add(path.join(dir, name));
          }
        }
        const present = [...paths].filter(value => fs.existsSync(value));
        let assignment: ExecAssignment | undefined;
        const result = await filesPool.execOwnedOperation(cmd, { ...options, onAssigned: value => {
          assignment = { ...value }; options.onAssigned?.(value);
        } });
        ownedDeletes.push({ ownerId, assignment, result, timeout: options.timeout,
          removed: present.filter(value => !fs.existsSync(value)) });
        return result;
      }
      options.beforeStart();
      try {
        const result = await shell.exec(cmd, options);
        if (options.signal?.aborted) throw new OperationExecutionError('cancelled');
        return result;
      } catch (error) {
        if (error instanceof OperationExecutionError) throw error;
        // 仅测试侧明确分类已settle的Mock拒绝，保留原异常消息与原promise收尾，不冒充进程清理。
        const failure = new OperationExecutionError('callback');
        failure.message = error instanceof Error ? error.message : String(error);
        throw failure;
      }
    } };
    maintenance = new SelfMaintenanceRuntime(controlledShell, root, () => {});
    state = new StateService(path.join(root, 'state.json'), root); state.load();
    coordinator = new BranchOperationCoordinator();
    deploymentRuns = new DeploymentRunService(state);
    const config = { repoRoot: root, worktreeBase: path.join(root, 'worktrees'), masterPort: 9900,
      workerPort: 5500, dockerNetwork: 'test', portStart: 10001, sharedEnv: {},
      rootDomains: ['example.test'], jwt: { secret: 'fixture', issuer: 'fixture' },
      mode: 'standalone', executorPort: 9901 } as CdsConfig;
    const app = express(); app.use(express.json());
    app.use('/api', createBranchRouter({ stateService: state, revalidateSelfUpdate: async () => authorized, shell: controlledShell, config, selfMaintenanceRuntime: maintenance, branchOperationCoordinator: coordinator, deploymentRunService: deploymentRuns,
      worktreeService: new WorktreeService(shell, root), containerService: new ContainerService(shell, config) }));
    server = listenLoopbackFixture(app);
    if (!server.listening) await once(server, 'listening');
    const trace = getHttpFixtureTrace(server);
    expect(trace).toBeDefined();
    expect(server.address()).toMatchObject({ address: '127.0.0.1', family: 'IPv4' });
  });

  afterEach(async () => {
    tearingDown = true;
    // 失败清理只解除未触发的delay，不执行exit或15秒回调，也不计作断言证据。
    for (const value of gates) value.resolve();
    for (const resume of pendingDelays) resume();
    await Promise.allSettled(requests);
    await Promise.allSettled(executions);
    await state.flush();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await maintenance.close(); await filesPool.close();
    for (const fd of logFds) fs.closeSync(fd);
    endSelfUpdateDrain(); setRestartWait(null); selfStatusCache._resetForTests();
    vi.restoreAllMocks(); vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function start(endpoint: Endpoint, body: unknown = { branch: 'main', drainTimeoutMs: 0, force: true }) {
    const trace = getHttpFixtureTrace(server);
    if (!trace) throw new Error('缺少自有 HTTP fixture 身份');
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('夹具尚未监听');
    const payload = JSON.stringify(body);
    let req!: http.ClientRequest;
    const done = new Promise<Reply>((resolve, reject) => {
      req = http.request({ hostname: '127.0.0.1', port: address.port, path: `/api/${endpoint}`,
        method: 'POST', agent: false,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, res => {
        let raw = '';
        res.setEncoding('utf8'); res.on('data', chunk => { raw += chunk; });
        res.on('aborted', () => reject(new Error('夹具响应中断'))); res.on('error', reject);
        res.on('end', () => {
          if (!res.complete || res.headers['x-cds-fixture-id'] !== trace.id
            || res.headers['x-cds-fixture-pid'] !== String(trace.pid)) {
            reject(new Error('夹具响应不完整或身份不匹配')); return;
          }
          resolve({ status: res.statusCode || 0, raw });
        });
      });
      req.on('error', reject); req.end(payload);
    });
    requests.push(done); void done.catch(() => {});
    return { req, done };
  }
  const post = (endpoint: Endpoint, body?: unknown) => start(endpoint, body).done;
  function busy(reply: Reply, endpoint: Endpoint) {
    expect.soft(reply.status, endpoint).toBe(endpoint === 'self-update-dry-run' ? 409 : 200);
    expect.soft(reply.raw, endpoint).toMatch(/concurrency|self_update_busy/);
  }
  async function allBusy() {
    const commands = shell.commands.length;
    for (const endpoint of endpoints) busy(await post(endpoint), endpoint);
    expect.soft(shell.commands).toHaveLength(commands);
  }

  function observeMasterRecursiveRemoval() {
    const calls: Array<{ target: string; existed: boolean }> = [];
    const remove = fs.rmSync.bind(fs);
    vi.spyOn(fs, 'rmSync').mockImplementation(((target, options) => {
      const resolved = path.resolve(String(target));
      if (options?.recursive && resolved.startsWith(path.join(root, 'cds') + path.sep)) {
        calls.push({ target: resolved, existed: fs.existsSync(target) });
      }
      return remove(target, options); // 透明记录，不阻止真实删除，也不伪造错误。
    }) as typeof fs.rmSync);
    return calls;
  }

  function assertOwnedDeletes(ownerId: string, requiredPaths: string[]) {
    expect.soft(ownedDeletes.length).toBeGreaterThan(0);
    for (const receipt of ownedDeletes) {
      expect(receipt.ownerId).toBe(ownerId);
      expect(receipt.result.exitCode, receipt.result.stderr).toBe(0);
      expect(receipt.assignment).toMatchObject({ lane: 'operation' });
      expect(Number.isSafeInteger(receipt.assignment?.actorPid) && receipt.assignment!.actorPid! > 1).toBe(true);
      expect(receipt.assignment?.actorPid).not.toBe(process.pid);
      expect(receipt.timeout).toBeGreaterThan(0);
      expect(receipt.timeout).toBeLessThanOrEqual(15 * 60_000);
    }
    for (const target of requiredPaths) {
      expect.soft(ownedDeletes.some(receipt => receipt.removed.includes(target)), target).toBe(true);
    }
  }

  it.each(['self-update', 'self-force-sync'] as const)('%s真实同SHA与dirty源码仍对齐目标，noOp不创建五目录快照或删除任务', async endpoint => {
    const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0',
      GIT_SSH_COMMAND: '/usr/bin/false', GIT_ALLOW_PROTOCOL: 'file' };
    const git = (args: string[]) => execFileSync('/usr/bin/git', ['-C', root, ...args], {
      env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    git(['init', '--quiet', '--initial-branch=before']);
    fs.writeFileSync(path.join(root, '.gitignore'), '/state.json*\n/.cds/\n/cds/\n');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'committed tracked\n');
    git(['add', '--', '.gitignore', 'tracked.txt']);
    git(['-c', 'user.name=本轮Git夹具', '-c', 'user.email=owned-fixture@example.test',
      '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', '无变化更新夹具基线']);
    const head = git(['rev-parse', 'HEAD']);
    git(['branch', 'main', head]);
    git(['remote', 'add', 'origin', root]);
    git(['update-ref', 'refs/remotes/origin/main', head]);
    // origin仅指向本fixture自身；真实fetch走本地file传输，禁止外部网络协议。
    expect(git(['remote', 'get-url', 'origin'])).toBe(root);
    expect(git(['rev-parse', 'main'])).toBe(head);
    expect(git(['rev-parse', 'origin/main'])).toBe(head);
    expect(git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).toBe('before');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'staged dirty\n');
    git(['add', '--', 'tracked.txt']);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'unstaged dirty after staging\n');
    expect(git(['status', '--porcelain=v1', '--untracked-files=all'])).toBe('MM tracked.txt');
    const files = new Map([
      ['dist/index.js', 'original backend\n'], ['dist/.build-sha', head],
      ['web/dist/index.html', '<html>original web</html>\n'], ['web/dist/.build-sha', head],
      ['web/dist.previous/previous.js', 'original previous web\n'],
      ['node_modules/fixture.js', 'original backend dependency\n'],
      ['node_modules/.cds-install-stamp', 'original backend install stamp\n'],
      ['web/node_modules/fixture.js', 'original web dependency\n'],
      ['web/node_modules/.cds-install-stamp', 'original web install stamp\n'],
    ]);
    const cds = path.join(root, 'cds');
    for (const [relative, value] of files) {
      const file = path.join(cds, relative);
      fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, value);
    }
    for (const relative of ['dist', 'web/dist', 'web/dist.previous', 'node_modules', 'web/node_modules']) {
      expect(fs.statSync(path.join(cds, relative)).isDirectory()).toBe(true);
    }
    expect(fs.existsSync(path.join(cds, 'dist/.build-error'))).toBe(false);
    expect(fs.existsSync(path.join(cds, 'web/dist/.build-error'))).toBe(false);
    type Dispatch = { command: string; action?: string; ownerId: string | null;
      assignment?: ExecAssignment; exitCode?: number };
    const gitJobs: Dispatch[] = [], fileJobs: Dispatch[] = [];
    const execute = filesPool.execOwnedOperation.bind(filesPool);
    vi.spyOn(filesPool, 'execOwnedOperation').mockImplementation(async (command, options) => {
      const worker = /self-maintenance-files-process\.(ts|js)/.test(command);
      const input = worker ? JSON.parse(options.stdin || '{}') as { action: string; ownerId: string } : undefined;
      const dispatch: Dispatch = { command, action: input?.action, ownerId: maintenance.observe()?.id ?? null };
      if (input) {
        expect(input.ownerId).toBe(dispatch.ownerId); fileJobs.push(dispatch);
      } else {
        expect(command.startsWith('git ')).toBe(true); gitJobs.push(dispatch);
      }
      const result = await execute(command, { ...options, onAssigned: assignment => {
        dispatch.assignment = { ...assignment }; options.onAssigned?.(assignment);
      } });
      dispatch.exitCode = result.exitCode;
      return result;
    });
    const backupPrefix = path.join(fs.realpathSync(root), 'cds/.cds/restart-rollback-');
    // 真实历史损坏记录也不能让noOp进入retention读取、分配或清理路径。
    const retentionFile = path.join(root, 'cds/.cds/checkpoint-retention.json');
    fs.mkdirSync(path.dirname(retentionFile), { recursive: true });
    fs.writeFileSync(retentionFile, 'unknown historical retention record\n', { mode: 0o600 });
    const backup = vi.spyOn(fs, 'mkdtempSync');
    realNoopGitEnv = env;
    const trace = getHttpFixtureTrace(server)!;
    const arrivalCount = trace.arrivals.length;
    const reply = await post(endpoint, { branch: 'main', force: false, drainTimeoutMs: 0 });
    // HTTP结束不冒充业务finally完成；沿原it预算等同票清理真实终态，不增加时间预算。
    while (maintenance.observe() !== null) await nextTurn();
    expect(reply.status).toBe(200);
    expect(reply.raw).toContain('event: done');
    expect(reply.raw).toMatch(/"step"\s*:\s*"no-op"/);
    expect(reply.raw).toMatch(/"mode"\s*:\s*"noOp"/);
    expect(reply.raw).not.toContain('event: error');
    expect(trace.arrivals.slice(arrivalCount)).toEqual([expect.objectContaining({ method: 'POST',
      url: '/api/' + endpoint, localAddress: '127.0.0.1', status: 200 })]);
    expect(git(['rev-parse', 'HEAD'])).toBe(head);
    expect(git(['symbolic-ref', '--quiet', '--short', 'HEAD'])).toBe('main');
    expect(git(['status', '--porcelain=v1', '--untracked-files=all'])).toBe('');
    expect(git(['show', ':tracked.txt'])).toBe('committed tracked');
    expect(fs.readFileSync(path.join(root, 'tracked.txt'), 'utf8')).toBe('committed tracked\n');
    expect(gitJobs.filter(job => job.command.startsWith('git fetch')).map(job => job.command)).toEqual([
      endpoint === 'self-force-sync' ? 'git fetch --all --prune'
        : 'git fetch --atomic --no-tags --no-prune --refmap= origin +refs/heads/main:refs/remotes/origin/main',
    ]);
    expect(gitJobs.some(job => job.command === 'git checkout -f main')).toBe(true);
    expect(gitJobs.some(job => job.command === 'git reset --hard origin/main')).toBe(endpoint === 'self-force-sync');
    for (const job of [...gitJobs, ...fileJobs]) {
      expect(job.exitCode).toBe(0); expect(job.ownerId).not.toBeNull();
      expect(job.assignment).toMatchObject({ lane: 'operation' });
      expect(Number.isSafeInteger(job.assignment?.actorPid) && job.assignment!.actorPid! > 1).toBe(true);
      expect(job.assignment?.actorPid).not.toBe(process.pid);
    }
    for (const [relative, value] of files) expect(fs.readFileSync(path.join(cds, relative), 'utf8')).toBe(value);
    expect(permitWrites).toEqual([]); expect(restartSpawn).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
    expect(state.getSelfUpdateHistory(1)[0]).toMatchObject({ status: 'success', updateMode: 'noOp', noOp: true });
    // 旧b7应仅在以下工作量断言语义RED：已成功noOp却先snapshot再discard并创建过备份。
    expect.soft(fileJobs.map(job => job.action)).toEqual([]);
    expect.soft(backup.mock.calls.filter(([name]) => String(name).startsWith(backupPrefix))).toEqual([]);
    expect(fs.readFileSync(retentionFile, 'utf8')).toBe('unknown historical retention record\n');
  });

  it.each(['scoped', 'no-main', 'deleted', 'stale', 'diverged'] as const)(
    '指定更新分支，真实本地 Git 核对目标、main 和继承关系 (%s)', async scenario => {
      const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
        GIT_ALLOW_PROTOCOL: 'file', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: '/usr/bin/false' };
      const git = (...args: string[]) => execFileSync('/usr/bin/git', ['-C', root, '-c', 'user.name=Fixture',
        '-c', 'user.email=fixture@example.test', ...args], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
      git('init', '-q', '--initial-branch=before');
      git('commit', '-q', '--allow-empty', '-m', 'base');
      const branch = 'release/check', base = git('rev-parse', 'HEAD');
      const next = git('commit-tree', 'HEAD^{tree}', '-m', 'target', ...(scenario === 'diverged' ? [] : ['-p', base]));
      git('remote', 'add', 'origin', root); // 只允许当前夹具的 file 传输。
      git('update-ref', 'refs/remotes/origin/' + branch, base);
      git('branch', 'unrelated', next);
      if (scenario !== 'deleted') git('branch', branch, next);
      if (!['no-main', 'stale'].includes(scenario)) git('branch', 'main', base);
      if (scenario === 'stale' || scenario === 'deleted') {
        // 全量 fetch 成功但不负责更新或清理目标分支，旧的远端引用仍在。
        git('config', 'remote.origin.fetch', '+refs/heads/before:refs/remotes/origin/before');
      }
      fs.writeFileSync(path.join(root, 'cds/web/dist/.build-sha'), next);
      // 上面的 main 测试覆盖真实维护进程。分支矩阵直接运行本地 Git，避免为每条
      // 只读命令重复启动 Node worker。只允许当前目录、固定的 Git 子命令和 file 协议。
      transport = async (cmd, options, result) => {
        if (!options?.beforeStart) return result; // 终态后的缓存后台刷新独立于本次维护。
        expect(options.cwd).toBe(root);
        expect(cmd).toMatch(/^git (checkout|symbolic-ref|ls-remote|fetch|rev-list|rev-parse|merge-base) /);
        const args = cmd.slice(4).split(' ').map(arg => arg.replace(/^'([^']+)'$/, '$1'));
        const child = spawnSync('/usr/bin/git', ['-C', root, ...args], { env, encoding: 'utf8', timeout: 5000 });
        if (child.error) throw child.error;
        return { stdout: child.stdout, stderr: child.stderr, exitCode: child.status ?? 1 };
      };
      const reply = await post('self-update', { branch, drainTimeoutMs: 0 });
      while (maintenance.observe() !== null) await nextTurn();
      const scoped = 'git fetch --atomic --no-tags --no-prune --refmap= origin ' +
        '+refs/heads/release/check:refs/remotes/origin/release/check +refs/heads/main:refs/remotes/origin/main';
      const fallback = ['no-main', 'stale', 'deleted'].includes(scenario);
      expect(ownedCommands.filter(cmd => cmd.startsWith('git fetch'))).toEqual(
        fallback ? [scoped, 'git fetch --all --prune'] : [scoped]);
      if (scenario === 'scoped' || scenario === 'no-main') {
        expect(reply.raw).toContain('"mode":"noOp"');
        expect(git('rev-parse', 'HEAD')).toBe(next);
        expect(git('rev-parse', 'origin/' + branch)).toBe(next);
        expect(ownedCommands).toContain('git rev-list --count origin/release/check..origin/main');
        if (scenario === 'scoped') {
          expect(git('rev-parse', 'origin/main')).toBe(base);
          expect(git('branch', '-r')).not.toContain('origin/unrelated');
          expect(git('rev-list', '--count', 'origin/' + branch)).toBe('2');
        }
      } else {
        expect(reply.raw).toContain('event: error');
        if (scenario === 'diverged') expect(reply.raw).toContain('non_fast_forward_update_requires_intent');
        if (scenario === 'stale') expect(reply.raw).toContain('self_update_target_changed');
        expect(ownedCommands.some(cmd => /^git (checkout|reset)/.test(cmd))).toBe(false);
        expect(git('rev-parse', 'HEAD')).toBe(base);
      }
      expect(restartSpawn).not.toHaveBeenCalled();
    });

  it('未指定分支保留原全量拉取', async () => {
    await post('self-update', { drainTimeoutMs: 0 });
    expect(ownedCommands.filter(cmd => /^git (fetch|ls-remote)/.test(cmd))).toEqual(['git fetch --all --prune']);
  });

  it('旧版 Git 不支持原子拉取，全量拉取后仍须确认目标存在', async () => {
    fullWorkflow = true;
    transport = async (cmd, _options, result) => cmd.startsWith('git fetch --atomic')
      ? { ...ok(), exitCode: 129 } : cmd.startsWith('git ls-remote') ? { ...ok(), exitCode: 2 } : result;
    const reply = await post('self-update', { branch: 'main', drainTimeoutMs: 0 });
    expect(ownedCommands.filter(cmd => /^git (fetch|ls-remote)/.test(cmd))).toEqual([
      'git fetch --atomic --no-tags --no-prune --refmap= origin +refs/heads/main:refs/remotes/origin/main',
      'git fetch --all --prune', "git ls-remote --exit-code --refs origin 'refs/heads/main'",
    ]);
    expect(reply.raw).toContain('event: error');
    expect(ownedCommands.some(cmd => /^git (checkout|reset)/.test(cmd))).toBe(false);
  });

  it.each([
    ['self-update', 'fetch'], ['self-force-sync', 'fetch'],
    ['self-update', 'invalid-target'], ['self-force-sync', 'invalid-target'],
  ] as const)('%s在%s早拒绝时保留真实Git的HEAD、分支与两层未提交修改，不做备份或回滚', async (endpoint, failure) => {
    const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', TZ: 'UTC', GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: '/usr/bin/false' };
    const git = (args: string[]) => execFileSync('/usr/bin/git', ['-C', root, ...args], {
      env, encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'],
    });
    git(['init', '--quiet', '--initial-branch=main']);
    fs.writeFileSync(path.join(root, '.gitignore'), '/state.json*\n/.cds/\n/cds/\n');
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'committed tracked\n');
    fs.writeFileSync(path.join(root, 'second.txt'), 'committed second\n');
    git(['add', '--', '.gitignore', 'tracked.txt', 'second.txt']);
    git(['-c', 'user.name=本轮Git夹具', '-c', 'user.email=owned-fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', '测试夹具基线']);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'staged bytes\n'); git(['add', '--', 'tracked.txt']);
    fs.writeFileSync(path.join(root, 'tracked.txt'), 'unstaged bytes after staging\n');
    fs.writeFileSync(path.join(root, 'second.txt'), 'second unstaged bytes\n');
    const snapshot = () => ({
      head: git(['rev-parse', 'HEAD']).trim(), branch: git(['symbolic-ref', '--quiet', '--short', 'HEAD']).trim(),
      status: git(['status', '--porcelain=v1', '-z', '--untracked-files=all']), indexEntries: git(['ls-files', '--stage', '-z']),
      staged: git(['show', ':tracked.txt']), stagedDiff: git(['diff', '--cached', '--binary']), worktreeDiff: git(['diff', '--binary']),
      tracked: fs.readFileSync(path.join(root, 'tracked.txt')), second: fs.readFileSync(path.join(root, 'second.txt')),
      index: fs.readFileSync(path.join(root, '.git/index')),
    });
    const before = snapshot(); expect(before.status).toContain('MM tracked.txt');
    expect(before.staged).toBe('staged bytes\n'); expect(before.tracked.toString()).toBe('unstaged bytes after staging\n');
    const reads = new Map<string, string[]>([
      ['git rev-parse --short HEAD', ['rev-parse', '--short', 'HEAD']],
      ['git rev-parse HEAD', ['rev-parse', 'HEAD']],
      ['git symbolic-ref --quiet --short HEAD', ['symbolic-ref', '--quiet', '--short', 'HEAD']],
      ["git for-each-ref --sort=-committerdate --format='%(refname:short)%1f%(committerdate:iso8601-strict)%1f%(objectname:short)%1f%(subject)%1f%(symref)' refs/remotes/origin/",
        ['for-each-ref', '--sort=-committerdate', '--format=%(refname:short)%1f%(committerdate:iso8601-strict)%1f%(objectname:short)%1f%(subject)%1f%(symref)', 'refs/remotes/origin/']],
      [`git checkout -f -B 'main' ${before.head}`, ['checkout', '-f', '-B', 'main', before.head]],
    ]);
    transport = async (cmd, options, result) => {
      expect(options?.cwd).toBe(cmd === './exec_cds.sh nginx-render' ? path.join(root, 'cds') : root);
      if (cmd === 'git fetch --all --prune') return failure === 'fetch'
        ? { ...ok(), exitCode: 1, stderr: 'fixture remote unavailable' } : ok();
      const args = reads.get(cmd);
      if (args) return ok(git(args));
      if (cmd.startsWith('git ')) throw new Error('未声明的夹具Git命令: ' + cmd);
      return result;
    };
    const backup = vi.spyOn(fs, 'mkdtempSync'), copy = vi.spyOn(fs.promises, 'cp');
    const reply = await post(endpoint, { branch: failure === 'fetch' ? 'main' : 'invalid;target', force: true });
    await nextTurn(); await Promise.allSettled(executions);
    expect(reply.raw).toContain('event: error'); expect(reply.raw).not.toContain('event: done');
    expect(reply.raw).toContain(failure === 'fetch' ? 'fixture remote unavailable' : '含不安全字符');
    expect(snapshot()).toEqual(before);
    expect(shell.commands.filter(cmd => /^git (checkout|reset)\b/.test(cmd))).toEqual([]);
    expect(shell.commands.some(cmd => /pnpm|build-dist-esbuild|nginx-render/.test(cmd))).toBe(false);
    expect(backup.mock.calls.filter(([name]) => String(name).startsWith(path.join(root, 'cds/.cds/restart-rollback-')))).toEqual([]);
    expect(copy).not.toHaveBeenCalled(); expect(restartSpawn).not.toHaveBeenCalled(); expect(process.exit).not.toHaveBeenCalled();
  });

  it('dry-run先占用时四入口都拒绝，busy请求不释放原占用，完成后重新受理', async () => {
    const entered = gate(), release = gate(); let blocked = false;
    transport = async (cmd, _options, result) => {
      if (cmd.startsWith('pnpm install') && !blocked) {
        blocked = true; entered.resolve(); await release.promise;
      }
      return result;
    };
    const first = post('self-update-dry-run');
    await entered.promise;
    expect(state.getActiveSelfUpdate()).toBeNull();
    await allBusy();
    busy(await post('self-update-dry-run'), 'self-update-dry-run');
    release.resolve(); expect((await first).status).toBe(200);
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it.each([
    ['self-update', 'git rev-parse --abbrev-ref HEAD', false],
    ['self-update', 'git rev-parse --short HEAD', true],
    ['self-force-sync', 'git rev-parse --short HEAD', true],
    ['self-restart', 'git rev-parse --abbrev-ref HEAD', false],
  ] as const)('%s首个%s await前占用，真实active rename失败也不放入兄弟', async (endpoint, command, activeWrite) => {
    const active = path.join(root, '.cds/active-update.json');
    fs.mkdirSync(active, { recursive: true });
    const entered = gate(), release = gate(); let blocked = false;
    transport = async (cmd, _options, result) => {
      if (cmd === command && !blocked) { blocked = true; entered.resolve(); await release.promise; }
      return result;
    };
    const first = post(endpoint, activeWrite ? { branch: 'main' } : {});
    await entered.promise;
    expect(fs.statSync(active).isDirectory()).toBe(true);
    if (activeWrite) expect(JSON.parse(fs.readFileSync(active + '.tmp', 'utf8')).pid).toBe(process.pid);
    expect(state.getActiveSelfUpdate()).toBeNull();
    await allBusy();
    release.resolve(); expect((await first).raw).toContain('event: error');
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it('仍保留原持久active marker的拒绝语义，dry-run也不能写入', async () => {
    state.markSelfUpdateActive({ startedAt: new Date().toISOString(), trigger: 'manual', branch: 'main' });
    expect(state.getActiveSelfUpdate()?.pid).toBe(process.pid);
    await allBusy();
  });

  it.each(['install', 'tsc'] as const)('%s首reject后等待本轮迟返兄弟，保留原异常且不提前解锁', async round => {
    fs.writeFileSync(path.join(root, 'cds/web/package.json'), '{}');
    const entered = gate(), release = gate();
    const command = round === 'install' ? 'pnpm install --frozen-lockfile --prefer-offline --prod=false' : './node_modules/.bin/tsc --noEmit';
    const marker = path.join(root, 'late-writer-finished');
    transport = async (cmd, options, result) => {
      if (cmd !== command) return result;
      if (options?.cwd === path.join(root, 'cds/web')) {
        entered.resolve(); await release.promise;
        fs.writeFileSync(marker, round); return result;
      }
      await entered.promise; throw new Error(`${round}-original-rejection`);
    };
    let responded = false;
    const first = post('self-update-dry-run').then(reply => { responded = true; return reply; });
    await entered.promise; await nextTurn();
    expect(maintenance.observe()).toMatchObject({ stopRequested: true, activeJobCount: 1 });
    const commands = shell.commands.length;
    busy(await post('self-update'), 'self-update');
    expect.soft(responded).toBe(false);
    expect.soft(shell.commands).toHaveLength(commands);
    expect(fs.existsSync(marker)).toBe(false);
    release.resolve(); const reply = await first;
    expect(reply.status).toBe(500); expect(JSON.parse(reply.raw).error).toBe(`${round}-original-rejection`);
    expect(fs.readFileSync(marker, 'utf8')).toBe(round);
    expect(shell.commands.filter(cmd => cmd === command)).toHaveLength(2);
    transport = undefined;
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it('客户端HTTP close不是安装完成，未完成写者仍持有占用', async () => {
    const entered = gate(), release = gate(), finished = gate(); let blocked = false;
    transport = async (cmd, _options, result) => {
      if (cmd.startsWith('pnpm install') && !blocked) {
        blocked = true; entered.resolve(); await release.promise; finished.resolve();
      }
      return result;
    };
    const first = start('self-update-dry-run');
    await entered.promise;
    const closed = new Promise<void>(resolve => first.req.once('close', () => resolve()));
    first.req.destroy(); await closed;
    await expect(first.done).rejects.toThrow();
    await allBusy();
    release.resolve(); await finished.promise; await nextTurn();
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it.each(['valid', 'web-button', 'layout', 'revoked', 'drift', 'late-release', 'reset-failed'] as const)(
    '并行前端更新保留独立项目构建并在切换前复核 (%s)', async mode => {
      fullWorkflow = true;
      vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '1');
      vi.stubEnv('CDS_SELFUPDATE_PREBUILT_REPO', 'fixture/owned-cds');
      const other = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-concurrent-web-'));
      try {
        const env = { PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: 'file' };
        const remote = path.join(other, 'remote.git');
        const git = (...args: string[]) => execFileSync('/usr/bin/git', [
          '-C', root, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args,
        ], { env, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
        const web = path.join(root, 'cds/web');
        fs.mkdirSync(path.join(web, 'src'));
        const file = path.join(web, 'src/page.tsx');
        fs.writeFileSync(file, 'before');
        git('init', '-q', '-b', 'main');
        git('add', 'cds/web/src');
        git('commit', '-qm', 'base');
        const base = git('rev-parse', 'HEAD');
        fs.writeFileSync(path.join(web, 'dist/.build-sha'), base);
        fs.writeFileSync(path.join(web, 'dist/index.html'), 'previous');
        fs.writeFileSync(file, 'next');
        fs.mkdirSync(path.join(root, 'changelogs'));
        fs.mkdirSync(path.join(root, 'cds/tests/web'), { recursive: true });
        fs.writeFileSync(path.join(root, 'cds/tests/web/page.test.ts'), 'test');
        fs.writeFileSync(path.join(root, 'changelogs/2026-12-16_cds-web.md'), 'changes');
        if (mode === 'layout') {
          fs.mkdirSync(path.join(root, 'cds/scripts/fixtures'), { recursive: true });
          fs.writeFileSync(path.join(root, 'cds/scripts/mobile-layout-smoke.mjs'), 'check');
          fs.writeFileSync(path.join(root, 'cds/scripts/fixtures/mobile-layout-fixtures.mjs'), 'fixture');
          git('add', 'cds/scripts');
        }
        git('add', 'cds/tests/web', 'changelogs');
        git('commit', '-qam', 'web');
        const target = git('rev-parse', 'HEAD');
        git('clone', '--bare', '--quiet', root, remote);
        git('remote', 'add', 'origin', remote);
        git('reset', '--hard', base);
        realNoopGitEnv = env;
        const worktreePath = path.join(other, 'preview');
        fs.mkdirSync(worktreePath);
        state.addProject({ id: 'other', name: '其他项目', slug: 'other', repoPath: remote } as any);
        state.addBranch({ id: 'work', projectId: 'other', branch: 'feature', worktreePath,
          createdAt: new Date().toISOString(), status: 'building', services: {} });
        const request = { branchId: 'work', projectId: 'other', kind: 'deploy' as const, trigger: 'webhook' as const };
        const op = coordinator.begin(request);
        const run = await deploymentRuns.begin({ ...request, operationId: op.operationId,
          operationGeneration: op.generation, operationAdmissionGeneration: op.generation, commitSha: sha });
        state.updateDeploymentRun(run.id, r => { r.status = 'building'; });
        const original = structuredClone(state.getDeploymentRun(run.id));
        let copied = false;
        transport = async (cmd, _opts, result) => {
          cmd = cmd.replace(/^timeout --foreground -k 2s \d+s /, '');
          if (cmd.startsWith('git ls-remote ')) return ok(target + '\trefs/heads/main\n');
          if (cmd.startsWith('docker create ')) return ok('c'.repeat(64));
          const cp = /^docker cp \S+:(\/\S+) (\S+)$/.exec(cmd);
          if (cp?.[1] === '/manifest.json') fs.writeFileSync(cp[2], JSON.stringify({ schema: 1, sha: target }));
          if (cp?.[1] === '/web-dist/.') {
            expect(selfUpdateDrainBlockReason(Date.now())).toBeNull();
            expect(git('rev-parse', 'HEAD')).toBe(base);
            fs.mkdirSync(cp[2], { recursive: true });
            fs.writeFileSync(path.join(cp[2], 'index.html'), '<script src="/app.js"></script>');
            fs.writeFileSync(path.join(cp[2], 'app.js'), 'new bundle');
            fs.writeFileSync(path.join(cp[2], '.build-sha'), target);
            copied = true;
            if (mode === 'revoked') authorized = false;
            if (mode === 'drift') git('--git-dir=' + remote, 'update-ref', 'refs/heads/main', base);
            if (mode === 'late-release') {
              const startedAt = new Date().toISOString();
              state.addReleaseRun({ releaseId: 'late', projectId: 'other', branchId: 'work', targetId: 't',
                planId: 'p', commitSha: sha, artifact: { commitSha: sha } as never, status: 'running',
                startedAt, heartbeatAt: startedAt, logs: [], seq: 0 });
            }
          }
          return result;
        };
        if (mode === 'reset-failed') {
          const exec = maintenance.exec.bind(maintenance);
          vi.spyOn(maintenance, 'exec').mockImplementation(async (...args) => {
            const response = await exec(...args);
            // The working tree really advanced, but no success receipt arrived.
            return args[1].startsWith('git reset --keep ') ? { ...response, exitCode: 1 } : response;
          });
        }
        const success = mode === 'valid' || mode === 'web-button' || mode === 'layout';
        const { scheduledDelay } = observeRestartTimers(DRAIN_POLL_MS);
        const waiting = scheduledDelay(DRAIN_POLL_MS);
        const reply = await Promise.race([
          post('self-update', { branch: 'main', expectedFromSha: mode === 'web-button' ? undefined : base, drainTimeoutMs: 60_000 }),
          waiting.then(() => {
            state.updateDeploymentRun(run.id, r => { r.status = 'running'; });
            coordinator.completeAll(op.lease!, 'completed');
            if (state.getReleaseRun('late')) state.patchReleaseRun('late', { status: 'success', finishedAt: new Date().toISOString() });
            throw new Error('独立部署阻塞纯前端切换');
          }),
        ]);
        while (maintenance.observe() !== null) await nextTurn();
        expect(copied).toBe(true);
        expect(ownedCommands.includes(WEB_DIST_BUILD_COMMAND)).toBe(false);
        expect(reply.raw).toContain(success ? '"mode":"web-only"' : 'event: error');
        expect(git('rev-parse', 'HEAD')).toBe(success ? target : base);
        expect(fs.readFileSync(file, 'utf8')).toBe(success ? 'next' : 'before');
        expect(fs.readFileSync(path.join(web, 'dist/.build-sha'), 'utf8').trim()).toBe(success ? target : base);
        expect(fs.readFileSync(path.join(root, 'cds/dist/index.js'), 'utf8')).toBe('old backend');
        expect(state.getDeploymentRun(run.id)).toEqual(original);
        expect(coordinator.getActiveOperations().map(x => x.operationId)).toEqual([op.operationId]);
        expect(selfUpdateDrainBlockReason(Date.now())).toBeNull();
        expect(restartSpawn).not.toHaveBeenCalled();
        if (success) expect(state.getSelfUpdateHistory(1)[0]).toMatchObject({
          status: 'success', updateMode: 'web-only', timings: { concurrentWebUpdate: true, drainMs: 0 },
        });
      } finally { fs.rmSync(other, { recursive: true, force: true }); }
    },
  );

  it('普通更新等待在途发布安全结束，然后继续同一个更新请求', async () => {
    fullWorkflow = true;
    const startedAt = new Date().toISOString();
    state.addReleaseRun({
      releaseId: 'live-release', projectId: 'default', branchId: 'release-branch', targetId: 'target', planId: 'plan',
      commitSha: sha, artifact: { commitSha: sha } as never, status: 'running', startedAt, heartbeatAt: startedAt,
      logs: [], seq: 0,
    });
    // 排空轮询由用例推进，不等真实的两秒：它和真实文件worker快照共用等待预算时，负载稍高就会误报。
    const { scheduledDelay, fire } = observeRestartTimers(DRAIN_POLL_MS);
    const polling = scheduledDelay(DRAIN_POLL_MS), handoff = scheduledDelay(500);
    const first = post('self-update', { branch: 'main', drainTimeoutMs: 60_000, force: true });
    const ended = first.then(reply => { throw new Error(`更新请求提前结束：${reply.raw}`); });
    await Promise.race([polling, ended]);
    expect(getRestartWait()).toMatchObject({ phase: 'draining-deploys', pendingRuns: ['live-release'] });
    expect(selfUpdateDrainBlockReason(Date.now())).toBeNull();
    expect(ownedCommands.some(command => /^git (checkout|reset)/.test(command))).toBe(false);
    expect(state.getReleaseRun('live-release')?.status).toBe('running');
    expect(restartSpawn).not.toHaveBeenCalled();
    state.patchReleaseRun('live-release', { status: 'success', finishedAt: new Date().toISOString() });
    fire(DRAIN_POLL_MS);
    await Promise.race([handoff, ended]);
    fire(500);
    expect((await first).raw).toContain('event: done');
    expect(permitWrites).toEqual(['restart\n']);
    expect(state.getReleaseRun('live-release')?.status).toBe('success');
    fire(15_000);
  });

  it('远端版本无法确认时结束更新等待，在途发布仍可继续', async () => {
    fullWorkflow = true;
    const startedAt = new Date().toISOString();
    state.addReleaseRun({
      releaseId: 'live-release', projectId: 'default', branchId: 'release-branch', targetId: 'target', planId: 'plan',
      commitSha: sha, artifact: { commitSha: sha } as never, status: 'running', startedAt, heartbeatAt: startedAt,
      logs: [], seq: 0,
    });
    transport = async (command, _options, result) => command.startsWith('git ls-remote')
      ? { ...ok(), exitCode: 1, stderr: 'fixture remote unavailable' }
      : result;

    const reply = await post('self-update', { branch: 'main', drainTimeoutMs: 2_000, force: true });

    expect(reply.raw).toContain('self_update_target_unconfirmed');
    expect(reply.raw).toContain('检查远端分支和仓库连接后重新发起 CDS 更新。');
    expect(reply.raw).not.toContain('self_update_restart_cancelled');
    expect(reply.raw).not.toContain('fixture remote unavailable');
    expect(state.getSelfUpdateHistory(1)[0]).toMatchObject({ status: 'failed', failure: { stage: 'gate' } });
    expect(state.getReleaseRun('live-release')?.status).toBe('running');
    expect(shell.commands).toContain("git ls-remote --exit-code --refs origin 'refs/heads/main'");
    expect(ownedCommands.filter(command => /^git (fetch|checkout|reset)/.test(command))).toEqual([]);
    expect(restartSpawn).not.toHaveBeenCalled();
    expect(getRestartWait()).toBeNull();
    expect(selfUpdateDrainBlockReason(Date.now())).toBeNull();
  });

  it.each(['self-update', 'self-force-sync', 'self-restart'] as const)('%s保留已确认保存的原产物等待，不将未领取意图误作在途写者', async endpoint => {
    fullWorkflow = true; vi.stubEnv('CDS_SECRET_KEY', '17'.repeat(32));
    if (!state.getProject('default')) state.addProject({ id: 'default', name: '原待办归属项目', slug: 'owned-fixture' } as any);
    expect(state.getProject('default')).toBeDefined();
    state.addBranch({ id: 'artifact-waiter', projectId: 'default', branch: 'main', worktreePath: root,
      createdAt: new Date().toISOString(), status: 'idle', services: {} });
    const input = captureDeploymentInput(state.getBranch('artifact-waiter')!, [{ id: 'api', projectId: 'default',
      name: 'API', dockerImage: 'fixture/api', workDir: '.', containerPort: 3000, command: 'node index.js', prebuiltImage: true }], {});
    input.targetCommitSha = sha; input.configHash = 'fixture-config';
    input.artifactAdmission = { state: 'waiting', targetCommitSha: sha, checkedAt: '', reason: 'missing', artifacts: [] };
    const request = { branchId: 'artifact-waiter', projectId: 'default', kind: 'deploy' as const,
      trigger: 'webhook' as const, commitSha: sha, commitPinned: true, configHash: input.configHash };
    const decision = coordinator.begin(request, { waitForArtifacts: true });
    expect(decision.status).toBe('merged');
    coordinator.rememberDeploymentInput(decision.operationId, decision.generation, input);
    const run = await deploymentRuns.begin({ projectId: 'default', branchId: request.branchId, trigger: 'webhook', initialStatus: 'queued',
      operationId: decision.operationId, operationGeneration: decision.generation, operationAdmissionGeneration: decision.generation,
      commitSha: sha, configHash: input.configHash, executionInput: { request, input } });
    const originalIntent = structuredClone(state.getState().deploymentIntents![run.id]);
    expect(readDeploymentIntent(run, originalIntent)).toEqual(input);
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8')).deploymentIntents[run.id]).toEqual(originalIntent);
    const { entered, fire } = observeRestartTimers();
    const first = post(endpoint);
    const reachedHandoff = await Promise.race([entered.then(() => true), first.then(() => false)]);
    expect.soft(reachedHandoff, '可靠未领取等待应跨原正常重启保留，不等不可能运行的产物刷新').toBe(true);
    if (!reachedHandoff) { expect.soft((await first).raw).toContain('event: done'); return; }
    expect(deploymentRuns.get(run.id)?.status).toBe('queued');
    expect(coordinator.getActiveOperations()).toEqual([]);
    fire(endpoint === 'self-force-sync' ? 0 : 500);
    expect((await first).raw).toContain('event: done');
    expect(permitWrites).toEqual(['restart\n']); expect(process.exit).not.toHaveBeenCalled();
    await state.flush();
    const reopened = new StateService(path.join(root, 'state.json')); reopened.load();
    const nextCoordinator = new BranchOperationCoordinator(), recovered = new DeploymentRunService(reopened);
    expect(recovered.restoreQueued(nextCoordinator).map(value => value.id)).toEqual([run.id]);
    await recovered.waitForAcceptance(run.id);
    expect(reopened.getState().deploymentIntents![run.id]).toEqual(originalIntent);
    expect(recovered.get(run.id)?.status).toBe('queued'); expect(recovered.get(run.id)?.failure).toBeUndefined();
    expect(nextCoordinator.getArtifactWaiters()).toMatchObject([{ pending: { operationId: decision.operationId, generation: decision.generation },
      input: { artifactAdmission: { state: 'waiting', targetCommitSha: sha } } }]);
    expect(nextCoordinator.drainReady()).toEqual([]);
    expect(recovered.restoreQueued(nextCoordinator).map(value => value.id)).toEqual([run.id]);
    expect(nextCoordinator.getArtifactWaiters()).toHaveLength(1);
    await recovered.waitForAcceptance(run.id); await reopened.flush();
    fire(15_000);
  });

  it.each(['claimed-replay', 'reserved-continuation'] as const)('%s原资格过期后，首轮排空沿用既有失效结算而非永远等待', async mode => {
    const now = Date.now(), clock = vi.spyOn(Date, 'now').mockReturnValue(now - 60 * 60_000);
    try {
      const active = coordinator.begin({ projectId: 'default', branchId: 'expired', kind: mode === 'claimed-replay' ? 'pull' : 'force-rebuild',
        profileId: 'api', trigger: 'manual', continueWith: mode === 'reserved-continuation' ? 'deploy-profile' : undefined });
      expect(active.status).toBe('started');
      if (mode === 'claimed-replay') expect(coordinator.begin({ projectId: 'default', branchId: 'expired',
        kind: 'deploy', trigger: 'webhook', commitSha: sha }).status).toBe('merged');
      const claimed = coordinator.completeAll(active.lease!, 'completed');
      if (mode === 'claimed-replay') expect(claimed).toHaveLength(1);
    } finally { clock.mockRestore(); }
    expect(coordinator.getActiveOperations()).toEqual([]);
    const reply = await post('self-update', { branch: 'main', force: true, drainTimeoutMs: 0 });
    // 原Mock fetch明确终止后续流程；只断言排空通过，不把Mock冒维护完成。
    expect.soft(ownedCommands).toContain('git fetch --all --prune');
    expect.soft(reply.raw).toContain('fixture fetch stopped');
    expect.soft(reply.raw).not.toContain('self_update_restart_cancelled');
    expect(restartSpawn).not.toHaveBeenCalled();
  });

  function holdFinalFlush(call = 2) {
    const entered = gate(), release = gate(), flush = state.flush.bind(state); let calls = 0;
    vi.spyOn(state, 'flush').mockImplementation(async () => {
      if (++calls === call) { entered.resolve(); await release.promise; }
      return flush();
    });
    return { entered: entered.promise, release };
  }

  it.each(['claimed-replay', 'reserved-continuation'] as const)('%s仍有执行资格时在首个Git写入前取消维护', async mode => {
    fullWorkflow = true;
    const active = coordinator.begin({ projectId: 'default', branchId: 'other', kind: mode === 'claimed-replay' ? 'pull' : 'force-rebuild',
      profileId: 'api', trigger: 'manual', continueWith: mode === 'reserved-continuation' ? 'deploy-profile' : undefined });
    expect(active.status).toBe('started');
    if (mode === 'claimed-replay') {
      const queued = coordinator.begin({ projectId: 'default', branchId: 'other', kind: 'deploy', trigger: 'webhook', commitSha: sha });
      expect(queued.status).toBe('merged');
    }
    const claimed = coordinator.completeAll(active.lease!, 'completed');
    expect(coordinator.getActiveOperations()).toEqual([]);
    expect(coordinator.isQuiescentForRestart()).toBe(false);
    if (mode === 'claimed-replay') expect(claimed).toHaveLength(1);
    const reply = await post('self-update', { branch: 'main', force: true, drainTimeoutMs: 0 });
    expect.soft(reply.raw).toContain('self_update_restart_cancelled');
    expect.soft(ownedCommands.filter(cmd => /^git (?:fetch|checkout|reset)/.test(cmd))).toEqual([]);
    expect.soft(restartSpawn).not.toHaveBeenCalled();
    expect.soft(coordinator.isQuiescentForRestart()).toBe(false);
  });

  // 只观察原delay/剩余一秒/15000ms回调；不把手动回调冒充真实elapsed或进程退出。
  function observeRestartTimers(drainPollMs?: number) {
    const scheduled: Array<{ ms: number; run: () => void; handle: NodeJS.Timeout; live: boolean; exit: boolean }> = [];
    const entered = gate(), arrivals = new Map<number, ReturnType<typeof deferred>>();
    const realSet = global.setTimeout, realClear = global.clearTimeout;
    vi.spyOn(global, 'setTimeout').mockImplementation(((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
      const exit = String(fn).includes('process.exit(') && String(fn).includes('plannedMasterExitCode');
      const drainPoll = drainPollMs !== undefined && ms === drainPollMs;
      const delay = !exit && (ms === 0 || ms === 500 || drainPoll);
      if (delay || exit || ms === 1000 || ms === 15_000) {
        const handle = { unref: () => handle } as unknown as NodeJS.Timeout;
        const entry = { ms: ms!, run: () => fn(...args), handle, live: true, exit };
        scheduled.push(entry); arrivals.get(ms!)?.resolve();
        if (delay) {
          if (!drainPoll) entered.resolve();
          const resume = () => { if (entry.live) { entry.live = false; entry.run(); } };
          pendingDelays.push(resume);
          if (tearingDown) queueMicrotask(resume);
        }
        return handle;
      }
      return realSet(fn, ms, ...args);
    }) as typeof setTimeout);
    vi.spyOn(global, 'clearTimeout').mockImplementation((handle) => {
      const entry = scheduled.find(value => value.handle === handle);
      if (entry) entry.live = false; else realClear(handle);
    });
    const fire = (ms: number) => {
      // 最终flush也有一秒race；退出必须取生产实际安排的剩余期限回调，而非误触flush。
      const entry = scheduled.slice().reverse().find(value => value.live
        && (ms === 1000 ? value.exit : !value.exit && value.ms === ms));
      expect(entry, `缺少原${ms}ms回调`).toBeDefined();
      if (!entry) throw new Error('原重启回调未安排');
      if (ms === 1000) {
        expect(entry.ms).toBeGreaterThanOrEqual(0);
        expect(entry.ms).toBeLessThanOrEqual(1000);
      }
      entry.live = false; entry.run();
    };
    // 回调一被安排就兑现，不设等待预算；流程卡住由用例自身超时暴露，提前结束由调用方并行观察请求。
    const scheduledDelay = (ms: number) => {
      if (!arrivals.has(ms)) arrivals.set(ms, gate());
      return arrivals.get(ms)!.promise;
    };
    return { entered: entered.promise, fire, scheduledDelay };
  }

  it.each(['self-update', 'self-force-sync', 'self-restart'] as const)('%s响应须等严格交接，child close、退出与原存活回收窗口仍占用', async endpoint => {
    fullWorkflow = true;
    const { entered, fire } = observeRestartTimers(), finalFlush = holdFinalFlush();
    const writing = gate(), acknowledge = gate(), closing = gate(), close = gate();
    permitWrite = async value => { expect(value).toBe('restart\n'); writing.resolve(); await acknowledge.promise; };
    pipeClose = async () => { closing.resolve(); await close.promise; };
    let responded = false;
    const first = post(endpoint).then(reply => { responded = true; return reply; });
    await entered;
    expect(state.getActiveSelfUpdate()).toBeNull();
    await allBusy();
    expect(responded).toBe(false);
    expect(restartSpawn).not.toHaveBeenCalled();
    fire(endpoint === 'self-force-sync' ? 0 : 500);
    await finalFlush.entered;
    expect(restartSpawn).toHaveBeenCalledWith('bash', ['-p', '-c', CDS_RESTART_PERMIT_COMMAND],
      expect.objectContaining({ cwd: path.join(root, 'cds'), detached: true,
        stdio: ['ignore', expect.any(Number), expect.any(Number), 'pipe'] }));
    expect(Number.isSafeInteger(child.pid) && child.pid! > 0).toBe(true);
    expect(permitWrites).toEqual([]);
    expect(responded).toBe(false);
    expect(process.exit).not.toHaveBeenCalled();
    await allBusy();
    finalFlush.release.resolve(); await writing.promise;
    expect(permitWrites).toEqual(['restart\n']);
    expect(responded).toBe(false);
    await allBusy();
    acknowledge.resolve(); expect((await first).raw).toContain('event: done');
    await closing.promise;
    child.emit('error', new Error('fixture asynchronous error'));
    const closed = once(child, 'close'); childExitCode = 1; close.resolve(); await closed;
    expect(child.exitCode).toBe(1);
    await allBusy();
    fire(1000); expect(process.exit).toHaveBeenCalledWith(0);
    await allBusy();
    fire(15_000);
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it.each(['self-restart', 'self-force-sync'] as const)('%s同步spawn失败取消重启，异步保存及回滚收尾后才释放', async endpoint => {
    fullWorkflow = true;
    restartSpawn.mockImplementation(() => { throw new Error('fixture synchronous spawn failure'); });
    const { entered, fire } = observeRestartTimers(), preFlush = holdFinalFlush(1);
    const rollingBack = gate(), rollback = gate();
    if (endpoint === 'self-force-sync') transport = async (cmd, _options, result) => {
      if (cmd === `git checkout -f --detach ${sha}`) { rollingBack.resolve(); await rollback.promise; }
      return result;
    };
    let responded = false;
    const first = post(endpoint).then(reply => { responded = true; return reply; });
    await preFlush.entered;
    // 首轮保存仍held；先等终态缓存原只读refresh结束，不把后台命令误记成兄弟写入。
    while (['queued', 'running'].includes(selfStatusCache.getActiveJob()?.status ?? '')) {
      await nextTurn();
    }
    await allBusy();
    expect(responded).toBe(false);
    preFlush.release.resolve(); await entered;
    expect(permitWrites).toEqual([]);
    expect(responded).toBe(false);
    expect(process.exit).not.toHaveBeenCalled();
    await allBusy();
    fire(endpoint === 'self-force-sync' ? 0 : 500);
    if (endpoint === 'self-force-sync') {
      await rollingBack.promise;
      expect(responded).toBe(false);
      expect(process.exit).not.toHaveBeenCalled();
      expect(selfUpdateDrainBlockReason(Date.now())).not.toBeNull();
      expect.soft(selfUpdateDrainBlockReason(Date.now() + 20 * 60_000), '原票物理回滚尚未结束不能因十分钟期限开闸').not.toBeNull();
      await allBusy();
      rollback.resolve();
    }
    const failure = await first;
    expect(restartSpawn).toHaveBeenCalledOnce();
    expect(failure.raw).toContain('event: error');
    expect(failure.raw).not.toContain('event: done');
    expect(process.exit).not.toHaveBeenCalled();
    expect(maintenance.observe()).toBeNull();
    expect(selfUpdateDrainBlockReason(Date.now())).toBeNull();
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it('最终保存await期间新进入的真实分支资格必须取消本次重启', async () => {
    fullWorkflow = true;
    const { entered, fire } = observeRestartTimers(), finalFlush = holdFinalFlush();
    const first = post('self-restart');
    await entered; fire(500); await finalFlush.entered;
    const admitted = coordinator.begin({ projectId: 'default', branchId: 'late-during-final-save', kind: 'pull', trigger: 'manual' });
    expect(admitted.status).toBe('started'); expect(admitted.lease!.isCurrent()).toBe(true);
    finalFlush.release.resolve();
    const reply = await first;
    expect.soft(reply.raw).toContain('event: error');
    expect.soft(reply.raw).not.toContain('event: done');
    expect.soft(permitWrites).toEqual([]);
    expect.soft(admitted.lease!.isCurrent()).toBe(true);
    expect.soft(process.exit).not.toHaveBeenCalled();
    coordinator.complete(admitted.lease!, 'completed');
  });

  it('force-sync热路径build首reject仍等待迟返esbuild，不提前放入同树维护写者', async () => {
    fullWorkflow = true;
    const entered = gate(), release = gate();
    const rollingBack = gate(), rollback = gate();
    const marker = path.join(root, 'cds/dist.next/late-build-finished');
    const build = 'node scripts/build-dist-esbuild.mjs', tsc = './node_modules/.bin/tsc --noEmit';
    const dispatched: Array<{ cmd: string; options?: ExecOptions }> = [];
    transport = async (cmd, options, result) => {
      if (cmd === `git checkout -f --detach ${sha}`) {
        rollingBack.resolve(); await rollback.promise; return result;
      }
      // analyzer将后端应用路径归入hotReloadablePaths，不命中RESTART_PATTERNS或web-only。
      if (cmd.startsWith('git diff --name-only')) return ok('cds/src/routes/branches.ts\0');
      if (cmd !== build && cmd !== tsc) return result;
      dispatched.push({ cmd, options });
      if (cmd === build) {
        entered.resolve(); await release.promise;
        fs.writeFileSync(marker, 'late esbuild'); return result;
      }
      await entered.promise; throw new Error('hot-build-original-rejection');
    };
    let responded = false;
    const first = post('self-force-sync').then(reply => { responded = true; return reply; });
    await entered.promise; await nextTurn();
    expect(maintenance.observe()).toMatchObject({ stopRequested: true, activeJobCount: 1 });
    const ownerId = maintenance.observe()!.id;
    expect(dispatched.map(call => call.cmd)).toEqual([build, tsc]);
    expect(dispatched[0].options).toMatchObject({ cwd: path.join(root, 'cds'), timeout: 60_000, env: { OUT_DIR: 'dist.next' } });
    expect(dispatched[1].options).toMatchObject({ cwd: path.join(root, 'cds'), timeout: 120_000 });
    const commands = shell.commands.length;
    busy(await post('self-update-dry-run'), 'self-update-dry-run');
    expect.soft(responded).toBe(false);
    expect.soft(shell.commands).toHaveLength(commands);
    expect(fs.existsSync(marker)).toBe(false);
    release.resolve(); const reply = await first;
    expect(reply.raw).toContain('skipTsc');
    expect(reply.raw).toContain('hot-build-original-rejection');
    expect(reply.raw).not.toContain('event: done');
    expect(fs.readFileSync(marker, 'utf8')).toBe('late esbuild');
    expect(dispatched.map(call => call.cmd)).toEqual([build, tsc]);
    expect(restartSpawn).not.toHaveBeenCalled(); expect(process.exit).not.toHaveBeenCalled();
    await rollingBack.promise;
    expect(responded).toBe(true);
    expect(maintenance.observe()).toMatchObject({ id: ownerId, source: 'self-force-sync',
      phase: 'rollback', stopRequested: true, activeJobCount: 1 });
    await allBusy();
    expect(maintenance.observe()?.id).toBe(ownerId);
    rollback.resolve();
    // HTTP error先结束，finally仍须完成真实restore/Git/nginx/discard；沿原it总预算观察，不加时限。
    while (maintenance.observe() !== null) await nextTurn();
    transport = undefined;
    expect((await post('self-update-dry-run')).status).toBe(200);
  });

  it.each(['self-update', 'self-force-sync'] as const)('%s原阶段截止后不换代，真实回滚先恢复旧产物且不发重启许可', async endpoint => {
    fullWorkflow = true; realArtifactDeletes = true;
    const cds = path.join(root, 'cds'), current = path.join(cds, 'dist');
    const originalNow = performance.now.bind(performance); let elapsed = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => originalNow() + elapsed);
    let emitted = false;
    transport = async (cmd, _options, result) => {
      if (cmd === 'node scripts/build-dist-esbuild.mjs') {
        expect(fs.readFileSync(path.join(cds, 'dist.next/index.js'), 'utf8')).toBe('new backend');
        emitted = true; elapsed = 15 * 60_000;
      }
      return result;
    };
    const rename = fs.renameSync.bind(fs), activations: Array<{ from: string; to: string }> = [];
    vi.spyOn(fs, 'renameSync').mockImplementation(((from, to) => {
      if (String(from) === current || String(to) === current) activations.push({ from: String(from), to: String(to) });
      return rename(from, to);
    }) as typeof fs.renameSync);
    const stopping = vi.spyOn(maintenance, 'requestStop');
    const reply = await post(endpoint);
    while (maintenance.observe() !== null) await nextTurn();
    expect(emitted).toBe(true); expect(stopping).toHaveBeenCalled();
    expect(reply.status).toBe(200); expect(reply.raw).toContain('event: error');
    expect(reply.raw).not.toContain('event: done');
    expect(fs.readFileSync(path.join(current, 'index.js'), 'utf8')).toBe('old backend');
    expect(permitWrites).toEqual([]); expect(restartSpawn).not.toHaveBeenCalled();
    expect(process.exit).not.toHaveBeenCalled();
    // 构建已经真实产出且回滚完整，旧实现只在先换代后检查到期的来源谓词变红。
    expect.soft(activations).toEqual([]);
  });

  it('force-sync真实候选与孤儿清理经同票归属终态，成功换代不在Master递归删除', async () => {
    fullWorkflow = true; realArtifactDeletes = true;
    const cds = path.join(root, 'cds'), next = path.join(cds, 'dist.next'), orphan = path.join(cds, 'dist.old.fixture');
    for (const dir of [next, orphan]) {
      fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'nested/stale.js'), 'original stale artifact');
      artifactDeletePaths.add(dir);
    }
    const masterRemovals = observeMasterRecursiveRemoval(), { entered, fire } = observeRestartTimers();
    const first = post('self-force-sync');
    await entered;
    const owner = maintenance.observe()!;
    expect(owner).toMatchObject({ source: 'self-force-sync', stopRequested: false });
    expect(fs.readFileSync(path.join(cds, 'dist/index.js'), 'utf8')).toBe('new backend');
    expect(fs.readFileSync(path.join(cds, 'dist/.build-sha'), 'utf8').trim()).toBe(sha);
    expect(fs.existsSync(next)).toBe(false); expect(fs.existsSync(orphan)).toBe(false);
    expect(fs.readdirSync(cds).filter(name => name.startsWith('dist.old.'))).toEqual([]);
    fire(0);
    const reply = await first;
    expect(reply.status).toBe(200); expect(reply.raw).toContain('event: done');
    expect(reply.raw).not.toContain('event: error');
    expect(permitWrites).toEqual(['restart\n']); expect(process.exit).not.toHaveBeenCalled();
    // 主流程和真实产物先硬确认；旧生产应只在以下来源/归属谓词语义变红。
    expect.soft(masterRemovals).toEqual([]);
    assertOwnedDeletes(owner.id, [next, orphan]);
  });

  it.each([true, false])('后端提交切换时按完整前端输入决定是否构建 (共享输入变化=%s)', async changed => {
    fullWorkflow = true;
    const web = path.join(root, 'cds/web'), previous = new MockShellExecutor();
    const tree = (backend: string) => `040000 tree ${backend.repeat(40)}\tcds/src\n040000 tree ${'c'.repeat(40)}\tcds/web\n`;
    previous.addResponsePattern(/^git ls-tree /, () => ok(tree('b')));
    fs.writeFileSync(path.join(web, 'package.json'), '{}');
    fs.writeFileSync(path.join(web, 'dist/.web-input-sha'), await readWebBuildInputKey(previous, root));
    fs.writeFileSync(path.join(web, 'dist/.build-sha'), 'b'.repeat(40));
    fs.writeFileSync(path.join(web, 'dist/index.html'), '<script src="/app.js"></script>');
    fs.writeFileSync(path.join(web, 'dist/app.js'), 'previous');
    transport = async (cmd, _options, result) => {
      if (cmd.startsWith('git diff --name-only')) return ok(changed ? 'cds/src/shared/instance-catalog.ts\0' : 'cds/exec_cds.sh\0');
      if (cmd.startsWith('git ls-tree ')) return ok(tree(changed ? 'd' : 'b'));
      if (cmd === WEB_DIST_BUILD_COMMAND) {
        const next = path.join(web, 'dist.next');
        fs.mkdirSync(next, { recursive: true });
        fs.writeFileSync(path.join(next, 'index.html'), '<script src="/app.js"></script>');
        fs.writeFileSync(path.join(next, 'app.js'), 'rebuilt');
      }
      return result;
    };
    const { entered, fire } = observeRestartTimers();
    const update = post('self-update', { branch: 'main', drainTimeoutMs: 0, force: false });
    await entered; fire(500);
    const reply = await update;
    expect(reply.raw).toContain('event: done');
    expect(ownedCommands.includes(WEB_DIST_BUILD_COMMAND)).toBe(changed);
    expect(fs.readFileSync(path.join(web, 'dist/app.js'), 'utf8')).toBe(changed ? 'rebuilt' : 'previous');
    expect(fs.readFileSync(path.join(web, 'dist/.build-sha'), 'utf8').trim()).toBe(sha);
    expect(fs.readFileSync(path.join(web, 'dist/.web-input-sha'), 'utf8').trim()).toBe(await readWebBuildInputKey(shell, root));
  });

  it.each(['hit', 'wrong-sha', 'unavailable', 'copy-timeout', 'cleanup-unconfirmed', 'host-env', 'host-file', 'host-removed'] as const)('纯 Web 自更新沿用同提交产物，缺失或提交不符时本机重建 (%s)', async mode => {
    fullWorkflow = true;
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '1');
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT_REPO', 'fixture/owned-cds');
    const web = path.join(root, 'cds/web');
    fs.writeFileSync(path.join(web, 'package.json'), '{}');
    fs.writeFileSync(path.join(web, 'dist/index.html'), '<script src="/old.js"></script>');
    fs.writeFileSync(path.join(web, 'dist/old.js'), 'previous');
    const writeWeb = (directory: string, source: string) => {
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, 'index.html'), '<script src="/app.js"></script>');
      fs.writeFileSync(path.join(directory, 'app.js'), source);
    };
    if (mode.startsWith('host-')) {
      fs.writeFileSync(path.join(web, 'dist/.build-sha'), sha);
      fs.writeFileSync(path.join(web, 'dist/.web-input-sha'), mode === 'host-removed' ? 'local-vite-config-v1' : 'tree-v1:previous');
      if (mode === 'host-env') vi.stubEnv('VITE_CDS_PUBLIC_BASE_URL', 'https://fixture.invalid/custom');
      if (mode === 'host-file') fs.writeFileSync(path.join(web, '.env.production.local'), 'VITE_SKILL_MARKETPLACE_URL=https://fixture.invalid/custom');
      if (mode === 'host-removed') vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '0');
    }
    let created = false, resetDone = false;
    transport = async (raw, _options, result) => {
      const cmd = raw.replace(/^timeout --foreground -k 2s \d+s /, '');
      if (cmd.startsWith('git reset --hard ')) resetDone = true;
      if (mode.startsWith('host-') && cmd === 'git rev-parse HEAD' && !resetDone) return ok('b'.repeat(40));
      if (cmd.startsWith('git diff --name-only')) {
        expect(cmd).toContain('--no-renames');
        expect(cmd).toContain(' -z ');
        const paths = mode === 'hit' ? ['cds/web/src/App.tsx', 'cds/scripts/mobile-layout-smoke.mjs',
          'cds/scripts/fixtures/mobile-layout-fixtures.mjs'] : ['cds/web/src/App.tsx'];
        return ok(paths.join('\0') + '\0');
      }
      if (cmd.includes('docker pull ') && mode === 'unavailable') return { ...ok(), exitCode: 124 };
      if (cmd.startsWith('docker create ')) { created = true; return ok('c'.repeat(64)); }
      if (created && mode === 'cleanup-unconfirmed' && cmd.startsWith('docker rm ')) return { ...ok(), exitCode: 124 };
      const copy = /^docker cp \S+:(\/\S+) (\S+)$/.exec(cmd);
      if (copy?.[1] === '/manifest.json') fs.writeFileSync(copy[2], JSON.stringify({ schema: 1, sha }));
      if (copy?.[1] === '/web-dist/.') {
        if (mode === 'copy-timeout') return { ...ok(), exitCode: 124 };
        writeWeb(copy[2], 'prebuilt');
        fs.writeFileSync(path.join(copy[2], '.build-sha'), mode === 'wrong-sha' ? 'b'.repeat(40) : sha);
      }
      if (cmd === WEB_DIST_BUILD_COMMAND) writeWeb(path.join(web, 'dist.next'), 'local');
      return result;
    };
    const reply = await post('self-update', { branch: 'main', drainTimeoutMs: 0 });
    expect(reply.raw).toContain('event: done');
    expect(reply.raw).toContain('"mode":"web-only"');
    expect(reply.raw).not.toContain('event: error');
    if (mode.startsWith('host-')) {
      expect(ownedCommands.some(cmd => cmd.includes('docker pull '))).toBe(false);
      if (mode !== 'host-removed') expect(fs.readFileSync(path.join(web, 'dist/.web-input-sha'), 'utf8').trim()).toBe('local-vite-config-v1');
    }
    expect(ownedCommands.includes(WEB_DIST_BUILD_COMMAND)).toBe(mode !== 'hit');
    expect(ownedCommands.some(cmd => /docker cp \S+:\/dist\//.test(cmd))).toBe(false);
    expect(fs.readFileSync(path.join(web, 'dist/app.js'), 'utf8')).toBe(mode === 'hit' ? 'prebuilt' : 'local');
    expect(fs.readFileSync(path.join(web, 'dist/.build-sha'), 'utf8').trim()).toBe(sha);
    expect(fs.readFileSync(path.join(web, 'dist.previous/old.js'), 'utf8')).toBe('previous');
    expect(fs.readFileSync(path.join(root, 'cds/dist/index.js'), 'utf8')).toBe('old backend');
    expect(restartSpawn).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(maintenance.observe()).toBeNull(), { timeout: 15_000 });
  });

  it('self-update真实预构建失败暂存与web换代收尾经同票归属，不在Master递归删除', async () => {
    fullWorkflow = true; realArtifactDeletes = true;
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '1');
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT_REPO', 'fixture/owned-cds');
    const cds = path.join(root, 'cds'), web = path.join(cds, 'web');
    const next = path.join(web, 'dist.next'), previous = path.join(web, 'dist.previous');
    const oldHtml = '<html><script src="/assets/old.js"></script>old web</html>';
    fs.writeFileSync(path.join(web, 'package.json'), '{}');
    fs.mkdirSync(path.join(web, 'dist/assets'), { recursive: true });
    fs.writeFileSync(path.join(web, 'dist/index.html'), oldHtml);
    fs.writeFileSync(path.join(web, 'dist/assets/old.js'), 'old bundle');
    for (const dir of [next, previous]) {
      fs.mkdirSync(path.join(dir, 'nested'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'nested/retired.js'), 'retired web artifact');
    }
    artifactDeletePaths.add(next);
    const cid = 'c'.repeat(64);
    let staging: string | undefined, partialCopy = false;
    transport = async (cmd, _options, result) => {
      cmd = cmd.replace(/^timeout --foreground -k 2s \d+s /, '');
      if (cmd.startsWith('docker pull ')) {
        const names = fs.readdirSync(path.join(cds, '.cds')).filter(name => name.startsWith('prebuilt-self-update-'));
        expect(names).toHaveLength(1);
        staging = path.join(cds, '.cds', names[0]); artifactDeletePaths.add(staging);
      }
      if (cmd.startsWith('docker create ')) return ok(cid);
      if (staging && cmd === `docker cp ${cid}:/dist/. ${path.join(staging, 'dist')}`) {
        fs.mkdirSync(path.join(staging, 'dist/nested'), { recursive: true });
        fs.writeFileSync(path.join(staging, 'dist/nested/partial.js'), 'actual partial prebuilt artifact');
        partialCopy = true;
        return { ...ok(), exitCode: 1, stderr: 'fixture partial prebuilt copy' };
      }
      if (staging && cmd === `docker cp ${cid}:/web-dist/. ${path.join(staging, 'web-dist')}`) {
        fs.writeFileSync(path.join(staging, 'web-dist/partial.js'), 'actual staged web artifact');
      }
      if (staging && cmd === `docker cp ${cid}:/manifest.json ${path.join(staging, 'manifest.json')}`) {
        fs.writeFileSync(path.join(staging, 'manifest.json'), '{}');
      }
      if (cmd === WEB_DIST_BUILD_COMMAND) {
        fs.mkdirSync(path.join(next, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(next, 'index.html'), '<html><script src="/assets/new.js"></script>new web</html>');
        fs.writeFileSync(path.join(next, 'assets/new.js'), 'new bundle');
      }
      return result;
    };
    const masterRemovals = observeMasterRecursiveRemoval(), { entered, fire } = observeRestartTimers();
    const first = post('self-update', { branch: 'main', drainTimeoutMs: 0, force: false });
    await entered;
    const owner = maintenance.observe()!;
    expect(owner).toMatchObject({ source: 'self-update', stopRequested: false });
    expect(partialCopy).toBe(true); expect(staging).toBeDefined();
    if (!staging) throw new Error('真实预构建暂存前提未成立');
    expect(fs.existsSync(staging)).toBe(false); expect(fs.existsSync(next)).toBe(false);
    expect(fs.readFileSync(path.join(cds, 'dist/index.js'), 'utf8')).toBe('new backend');
    expect(fs.readFileSync(path.join(web, 'dist/index.html'), 'utf8')).toContain('new web');
    expect(fs.readFileSync(path.join(web, 'dist/assets/new.js'), 'utf8')).toBe('new bundle');
    expect(fs.readFileSync(path.join(previous, 'index.html'), 'utf8')).toBe(oldHtml);
    expect(fs.readdirSync(web).filter(name => name.startsWith('dist.previous.old.'))).toEqual([]);
    fire(500);
    const reply = await first;
    expect(reply.status).toBe(200); expect(reply.raw).toContain('event: done');
    expect(reply.raw).toContain('docker cp 解出产物失败'); expect(reply.raw).not.toContain('event: error');
    expect(permitWrites).toEqual(['restart\n']); expect(process.exit).not.toHaveBeenCalled();
    expect.soft(masterRemovals).toEqual([]);
    assertOwnedDeletes(owner.id, [next, staging]);
    expect.soft(ownedDeletes.some(receipt => receipt.removed.some(target => path.dirname(target) === web
      && path.basename(target).startsWith('dist.previous.old.')))).toBe(true);
  });

  it.each(['deadline', 'cleanup'] as const)('镜像拉取触发维护保护 %s 时不得启动本机编译或重启', async code => {
    fullWorkflow = true;
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '1');
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT_REPO', 'fixture/owned-cds');
    transport = async (cmd, _options, result) => {
      if (cmd.includes('docker pull ')) throw new OperationExecutionError(code);
      return result;
    };
    const previous = state.getSelfUpdateHistory(10).length;
    const reply = await post('self-update', { branch: 'main', drainTimeoutMs: 0, force: false });
    expect(ownedCommands.filter(v => v.includes('docker pull '))).toHaveLength(1);
    expect(reply.raw).toContain('event: error');
    expect(reply.raw).toContain('预构建镜像拉取');
    expect(reply.raw).not.toContain('未能归类');
    expect(ownedCommands.some(v => v.startsWith('pnpm install') || v.includes('docker create '))).toBe(false);
    expect(restartSpawn).not.toHaveBeenCalled();
    expect(state.getSelfUpdateHistory(10)).toHaveLength(previous + 1);
    const failure = state.getSelfUpdateHistory(1)[0].failure!;
    expect(failure.stage).toBe('prebuilt');
    expect(failure.cause).toContain('预构建镜像拉取');
    if (code === 'cleanup') {
      expect(failure.cause).toContain('恢复点回滚未完成');
      expect(reply.raw).toContain('恢复点回滚未完成');
      expect(failure.nextAction).toContain('停止');
      expect(maintenance.observe()?.state).toBe('cleanup-unconfirmed');
      busy(await post('self-update-dry-run'), 'self-update-dry-run');
    } else {
      expect(failure.cause).toContain('超时');
      expect(failure.cause).not.toContain('恢复点回滚未完成');
      await vi.waitFor(() => expect(maintenance.observe()).toBeNull(), { timeout: 15_000 });
    }
  });

  it.each([
    { name: '依赖没变且现成产物可用：全程不备份依赖', dependenciesChanged: false, prebuilt: true, saved: [true] },
    { name: '依赖变了：更新前连依赖一起备份', dependenciesChanged: true, prebuilt: true, saved: [false] },
    { name: '依赖没变但现成产物拿不到：安装依赖之前先补存', dependenciesChanged: false, prebuilt: false, saved: [true, undefined] },
    { name: '完整更新拉取超时后同票回退编译，先补存依赖', dependenciesChanged: false, prebuilt: false, saved: [true, undefined], timeout: true },
  ])('self-update $name', async ({ dependenciesChanged, prebuilt, saved, timeout = false }) => {
    fullWorkflow = true;
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT', '1');
    vi.stubEnv('CDS_SELFUPDATE_PREBUILT_REPO', 'fixture/owned-cds');
    const cds = path.join(root, 'cds');
    for (const dir of ['node_modules', 'web/node_modules']) {
      fs.mkdirSync(path.join(cds, dir), { recursive: true }); fs.writeFileSync(path.join(cds, dir, 'fixture.js'), 'installed');
    }
    const cid = 'c'.repeat(64), events: string[] = [], flags: Array<boolean | undefined> = [];
    const execute = filesPool.execOwnedOperation.bind(filesPool);
    vi.spyOn(filesPool, 'execOwnedOperation').mockImplementation((cmd, options) => {
      if (/self-maintenance-files-process/.test(cmd)) {
        const input = JSON.parse(options.stdin || '{}') as { action: string; withoutDependencies?: boolean };
        events.push(input.action);
        flags.push(input.action === 'snapshot' ? input.withoutDependencies === true : undefined);
      }
      return execute(cmd, options);
    });
    let pullLimit: number | undefined;
    transport = async (cmd, options, result) => {
      if (cmd.includes('docker pull ')) pullLimit = options?.timeout;
      cmd = cmd.replace(/^timeout --foreground -k 2s \d+s /, '');
      if (cmd.startsWith('git diff --quiet ')) return { ...ok(), exitCode: dependenciesChanged ? 1 : 0 };
      if (cmd.startsWith('docker pull ') && timeout) return { ...ok(), exitCode: 124 };
      if (cmd.startsWith('docker pull ') && !prebuilt) return { ...ok(), exitCode: 1, stderr: 'manifest unknown' };
      if (cmd.startsWith('docker create ')) return ok(cid);
      const copied = /^docker cp \S+:(\/\S+) (\S+)$/.exec(cmd);
      if (copied) {
        const [, from, to] = copied;
        if (from === '/manifest.json') fs.writeFileSync(to, JSON.stringify({ schema: 1, sha }));
        if (from === '/dist/.') fs.writeFileSync(path.join(to, 'index.js'), 'prebuilt backend');
        if (from === '/web-dist/.') {
          fs.writeFileSync(path.join(to, 'index.html'), '<script src="/app.js"></script>');
          fs.writeFileSync(path.join(to, 'app.js'), 'prebuilt web');
        }
      }
      if (cmd.startsWith('pnpm install')) events.push('install');
      return result;
    };
    const { entered, fire } = observeRestartTimers();
    const first = post('self-update', { branch: 'main', drainTimeoutMs: 0, force: false });
    await entered; fire(500);
    const reply = await first;
    expect(reply.raw).toContain('event: done'); expect(reply.raw).not.toContain('event: error');
    expect(flags).toEqual(saved);
    const timing = state.getSelfUpdateHistory(1)[0].timings!;
    const stages = timing.prebuilt!;
    expect(timing.prebuiltMs).toBeGreaterThanOrEqual(0);
    const keys = ['resolveMs', 'stageMs', 'removePreviousMs', 'pullMs', 'cleanupMs'];
    if (timeout) {
      expect(pullLimit).toBeGreaterThan(47_000);
      expect(ownedCommands.filter(v => v.includes('docker pull '))).toHaveLength(1);
      expect(reply.raw).toContain('预构建镜像拉取超时');
      expect(reply.raw).toContain('回退本机编译');
      expect(reply.raw).not.toContain('写者停止尚未确认');
    }
    if (prebuilt) keys.push('createMs', 'distCopyMs', 'webCopyMs', 'manifestCopyMs',
      'removeMs', 'manifestCheckMs', 'webInputMs', 'swapMs');
    expect(Object.keys(stages).sort()).toEqual(keys.sort());
    expect(Object.values(stages).every(v => Number.isInteger(v) && v >= 0 && v <= timing.prebuiltMs!)).toBe(true);
    expect(fs.readFileSync(path.join(cds, 'dist/index.js'), 'utf8')).toBe(prebuilt ? 'prebuilt backend' : 'new backend');
    if (prebuilt) expect(events).toEqual(['snapshot']);
    else {
      expect(events.slice(0, 3)).toEqual(['snapshot', 'dependencies', 'install']);
      expect(reply.raw).toContain('依赖目录已备份');
    }
    expect(reply.raw.includes('依赖没有变化，未重复备份')).toBe(!dependenciesChanged);
  });
});
