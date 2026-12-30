import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorizeRegistryImage, checkRegistryAccess, pullRegistryCandidate, pullRegistryImage } from '../../src/services/registry-access.js';
import { RegistryCredentialStore } from '../../src/services/registry-credentials.js';
import { MockShellExecutor, ShellExecutor } from '../../src/services/shell-executor.js';
import { configureImageCacheGovernance, ImageCacheGovernance } from '../../src/services/image-cache-governance.js';
import { inspectDeploymentArtifacts } from '../../src/services/artifact-admission.js';
import { ArtifactVerificationAttempt } from '../../src/services/artifact-verification-probe.js';
import type { BuildProfile } from '../../src/types.js';

const dirs: string[] = [];
const repository = 'docker.cnb.cool/team/project/web';
const projectId = 'abc123';
const target = 'a'.repeat(40);
const image = repository + ':sha-' + target;
const digest = repository + '@sha256:' + '2'.repeat(64);
const profile: BuildProfile = { id: 'web', name: 'web', dockerImage: image, workDir: '.', command: '',
  containerPort: 8080, prebuiltImage: true };
const ok = (value: unknown) => ({ exitCode: 0, stdout: JSON.stringify(value), stderr: '' });
const probe = (code: string) => ok({ code, bytes: 16, sha256: '5'.repeat(64) });
const login = { username: 'robot', token: 'fixture-project-default' };
const override = { username: 'special', token: 'fixture-override-only' };

function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'registry-access-'));
  dirs.push(dir);
  const store = new RegistryCredentialStore(dir);
  store.put(projectId, { repository: '', repositories: [repository], ...login });
  const shell = new MockShellExecutor();
  shell.addResponsePattern(/^docker info/, () => ok({ Architecture: 'amd64', OSType: 'linux' }));
  shell.addResponsePattern(/^docker image inspect/, () => ok([{ Id: 'sha256:' + '1'.repeat(64),
    RepoDigests: [digest], Os: 'linux', Architecture: 'amd64', Config: { Labels: { 'org.opencontainers.image.revision': target } } }]));
  return { store, shell, dir };
}

afterEach(() => {
  configureImageCacheGovernance(undefined);
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('managed CNB pull path', () => {
  it('单独计量清单读取，未识别的响应保持未知，下一轮恢复后只拉取一次', async () => {
    const { store, shell } = setup();
    const failed = ok({ code: 'registry_unavailable', stage: 'manifest', signal: 'unknown', exitCode: 1,
      httpStatus: null, stderrBytes: 135, bytes: 136, sha256: '5'.repeat(64), stderr: override.token });
    const replies = [failed, probe('registry_ok'), probe('registry_ok')];
    shell.addResponsePattern(/^python3/, () => replies.shift()!);
    const verify = (measurement: ArtifactVerificationAttempt) =>
      inspectDeploymentArtifacts(shell, [profile, { ...profile, id: 'second' }], target, () => {},
        { registryStore: store, projectId, registryRunId: 'dr_test', measurement });
    const first = new ArtifactVerificationAttempt();
    expect(await verify(first)).toMatchObject({ state: 'waiting', reason: 'verification-unavailable' });
    expect(first.snapshot()).toMatchObject({ lastStep: 'authorize', stepsMs: { authorize: expect.any(Number) },
      signals: ['registry-manifest-unavailable'], pullRequests: 0, pullsSucceeded: 0 });
    expect(store.recentAudit(projectId)).toMatchObject([{ action: 'authorize', stage: 'manifest', signal: 'unknown' }]);
    const second = new ArtifactVerificationAttempt(true);
    expect(await verify(second)).toMatchObject({ state: 'ready' });
    expect(second.snapshot()).toMatchObject({ stepsMs: { authorize: expect.any(Number) }, pullRequests: 1, pullsSucceeded: 1 });
    expect(second.snapshot().signals).toBeUndefined();
    expect(store.recentAudit(projectId).map(item => item.action).sort()).toEqual(['authorize', 'authorize', 'pull']);
    const record = JSON.stringify([first.snapshot(), second.snapshot(), store.recentAudit(projectId)]);
    for (const secret of [override.token, login.token]) expect(record).not.toContain(secret);
  });

  it.each(['config', 'worker', 'parse', 'pull'])('授权在 %s 失败不能归入仓库清单故障', async stage => {
    const { store, shell } = setup();
    shell.addResponsePattern(/^python3/, () => ok({ code: 'registry_unavailable', stage, signal: 'unknown',
      bytes: 12, sha256: '4'.repeat(64) }));
    const measurement = new ArtifactVerificationAttempt();
    const result = await inspectDeploymentArtifacts(shell, [profile], target, () => {}, { registryStore: store, projectId, measurement });
    expect(result.reason).toBe('verification-unavailable');
    expect(measurement.snapshot()).toMatchObject({ lastStep: 'authorize', pullRequests: 0 });
    expect(measurement.snapshot().signals).toBeUndefined();
  });

  it('不将普通仓库的空操作或真正拉取失败误记成清单读取失败', async () => {
    const { store, shell } = setup();
    const plain = new ArtifactVerificationAttempt();
    await inspectDeploymentArtifacts(shell, [{ ...profile, dockerImage: 'ghcr.io/org/web:sha-' + target }], target, () => {},
      { registryStore: store, projectId, measurement: plain });
    expect(plain.snapshot().stepsMs).not.toHaveProperty('authorize');
    const replies = [probe('registry_ok'), ok({ code: 'registry_unavailable', stage: 'manifest', signal: 'unknown',
      bytes: 136, sha256: '4'.repeat(64) })];
    shell.addResponsePattern(/^python3/, () => replies.shift()!);
    const measurement = new ArtifactVerificationAttempt();
    await inspectDeploymentArtifacts(shell, [profile], target, () => {}, { registryStore: store, projectId, measurement });
    expect(measurement.snapshot()).toMatchObject({ lastStep: 'pull', pullRequests: 1 });
    expect(measurement.snapshot().signals).toBeUndefined();
  });

  it('advances only on a missing candidate, blocking cache reuse or fallback on denied and unknown access', async () => {
    const { store, shell, dir } = setup();
    const scope = { store, projectId, requestId: 'req-test' };
    const responses = ['registry_missing', 'registry_ok', 'registry_ok', 'registry_denied', 'registry_unavailable'];
    shell.addResponsePattern(/^python3/, () => probe(responses.shift()!));
    const localHit = vi.fn(async () => true);
    expect((await pullRegistryCandidate(shell, image, scope, localHit)).exitCode).toBe(1);
    expect((await pullRegistryCandidate(shell, repository + ':available', scope)).exitCode).toBe(0);
    for (const code of ['registry_denied', 'registry_unavailable']) {
      await expect(pullRegistryCandidate(shell, image, scope, localHit)).rejects.toMatchObject({ code });
    }
    expect(localHit).not.toHaveBeenCalled();
    const rows = new RegistryCredentialStore(dir).recentAudit(projectId);
    expect(rows.map(r => r.action)).toEqual(['authorize', 'authorize', 'pull', 'authorize', 'authorize']);
    expect(JSON.stringify(rows)).not.toContain(login.token);
  });
  it('checks auth before reserving and never falls through an explicit rejection to project defaults', async () => {
    const { store, shell } = setup();
    store.put(projectId, { repository, ...override });
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'protected', budgetBytes: 1, protectedReferences: () => [] });
    configureImageCacheGovernance(cache);
    const prepare = vi.spyOn(cache, 'prepare');
    const reuse = vi.spyOn(cache, 'reuseBatch');
    shell.addResponsePattern(/^python3/, () => probe('registry_denied'));
    const refused = await inspectDeploymentArtifacts(shell, [profile], target, () => {},
      { registryStore: store, projectId, registryRunId: 'dr_abc', roundPulls: new Map([[image, digest]]) });
    expect(store.recentAudit(projectId)).toMatchObject([{ deploymentRunId: 'dr_abc', action: 'authorize', code: 'registry_denied' }]);
    expect(refused.reason).toBe('access-denied');
    expect(prepare).not.toHaveBeenCalled();
    expect(reuse).not.toHaveBeenCalled();
    const calls = shell.stdins.filter(Boolean);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0]!).auth.token).toBe(override.token);
    expect(JSON.stringify([refused, shell.commands])).not.toContain(override.token);
  });
  it('binds the authorized project to direct pull, deduplicates, checks the actual revision and keeps the receipt public-safe', async () => {
    const { store, shell } = setup();
    shell.addResponsePattern(/^python3/, () => probe('registry_ok'));
    const response = await inspectDeploymentArtifacts(shell, [profile, { ...profile, id: 'web2' }], target, () => {},
      { registryStore: store, projectId });
    expect(response.state).toBe('ready');
    expect(response.artifacts[0].image).toBe(digest);
    const calls = shell.stdins.filter(Boolean).map(body => JSON.parse(body!));
    expect(calls.map(c => c.pull)).toEqual([false, true]);
    expect(calls.every(c => c.auth.token === login.token)).toBe(true);
    expect(JSON.stringify([response, shell.commands])).not.toContain(login.token);
  });
  it('rejects out of scope before any read, and revocation cannot unlock a cross-project warm cache', async () => {
    const { store, shell } = setup();
    shell.addResponsePattern(/^python3/, () => probe('registry_denied'));
    await expect(authorizeRegistryImage(shell, store, projectId, 'docker.cnb.cool/team/private:prod'))
      .rejects.toMatchObject({ code: 'registry_scope_denied' });
    expect(shell.commands).toHaveLength(0);
    for (const tenant of ['other', projectId]) {
      if (tenant === projectId) store.clear(projectId);
      const denied = await inspectDeploymentArtifacts(shell, [{ ...profile, dockerImage: digest, localArtifact: true }], target, () => {},
        { registryStore: store, projectId: tenant, inspectLocalArtifacts: true });
      expect(denied.reason).toBe('access-denied');
    }
    expect(shell.stdins.filter(Boolean).map(x => JSON.parse(x!).auth)).toEqual([null, null]);
    expect(shell.commands.some(c => c.startsWith('docker image inspect'))).toBe(false);
  });
  it('discards stale success on rotation, preserves unknown result and avoids checking unrelated registries', async () => {
    const { store, shell } = setup();
    shell.addResponsePattern(/^python3/, () => {
      store.put(projectId, { repository, ...override });
      return probe('registry_ok');
    });
    const changed = await checkRegistryAccess(store, projectId, image, shell);
    expect(changed.code).toBe('registry_unavailable');
    expect(await authorizeRegistryImage(shell, store, projectId, 'ghcr.io/team/image:tag')).toBeUndefined();
    expect(shell.commands).toHaveLength(1);
    expect((await checkRegistryAccess(store, projectId, repository, shell)).code).toBe('registry_invalid_input');
    expect((await checkRegistryAccess(store, projectId, 'docker.cnb.cool/team/private:v1', shell)).code).toBe('registry_scope_denied');
  });
  // The real worker uses /proc/self/fd to pass an anonymous file to the child. Run on Linux CI.
  it.runIf(process.platform === 'linux')('executes the actual private helper with an isolated config and never returns registry output', async () => {
    const { store, dir } = setup();
    const docker = path.join(dir, 'docker');
    writeFileSync(docker, `#!/usr/bin/env python3
import sys,os,base64,json
if sys.argv[1]=='info':print(json.dumps({'ID':'test-daemon','DockerRootDir':'/test'}));sys.exit()
file=os.path.join(os.environ['DOCKER_CONFIG'],'config.json')
assert os.path.islink(file)
secret=base64.b64decode(json.load(open(file))['auths']['docker.cnb.cool']['auth']).decode()
assert secret=='robot:fixture-project-default'
if sys.argv[1]=='manifest':print(json.dumps({'schemaVersion':2}));sys.exit()
print('denied: '+secret,file=sys.stderr)
sys.exit(1)
`, { mode: 0o700 });
    const base = new ShellExecutor();
    const shell = { exec: ((command, options) => base.exec(command, { ...options, env: { PATH: dir + ':' + process.env.PATH } })) as ShellExecutor['exec'] };
    const outcome = await checkRegistryAccess(store, projectId, image, shell);
    expect(outcome.ok).toBe(true);
    expect(outcome.evidence?.bytes).toBeGreaterThan(0);
    const pull = await pullRegistryImage(shell, image, store.resolve(projectId, image), { store, projectId });
    expect(pull.exitCode).toBe(1);
    expect(pull.stderr).toMatch(/denied/);
    expect(JSON.stringify([outcome, pull])).not.toContain(login.token);
  });

  it.runIf(process.platform === 'linux').each([
    ['manifest', 'oci', 'manifest', 'ok', null, 'registry_ok'],
    ['manifest', 'untrusted-media', 'manifest', 'ok', null, 'registry_ok'],
    ['manifest', 'malformed', 'parse', 'invalid-json', null, 'registry_unavailable'],
    ['manifest', 'bad-schema', 'parse', 'invalid-manifest', null, 'registry_unavailable'],
    ['manifest', 'x509: certificate signed by unknown authority', 'manifest', 'tls', null, 'registry_unavailable'],
    ['manifest', 'lookup registry: no such host', 'manifest', 'dns', null, 'registry_unavailable'],
    ['manifest', 'unexpected status from HEAD request to https://example.invalid/: 429 Too Many Requests', 'manifest', 'rate-limit', 429, 'registry_unavailable'],
    ['manifest', 'unauthorized: credentials rejected', 'manifest', 'denied', null, 'registry_denied'],
    ['manifest', 'no such manifest: unknown', 'manifest', 'missing', null, 'registry_missing'],
    ['manifest', 'unrecognised diagnostic', 'manifest', 'unknown', null, 'registry_unavailable'],
    ['manifest', 'timeout', 'manifest', 'timeout', null, 'registry_unavailable'],
    ['pull', 'bad-daemon', 'daemon', 'invalid-json', null, 'registry_unavailable'],
    ['pull', 'HTTP/1.1 403 Forbidden', 'pull', 'denied', 403, 'registry_denied'],
    ['pull', 'connection reset by peer', 'pull', 'connection', null, 'registry_unavailable'],
    ['pull', 'context deadline exceeded', 'pull', 'upstream-timeout', null, 'registry_unavailable'],
    ['pull', 'done', 'pull', 'ok', null, 'registry_ok'],
  ] as const)('records only safe %s worker facts for %s', async (operation, mode, stage, signal, httpStatus, code) => {
    const { store, dir } = setup();
    writeFileSync(path.join(dir, 'docker'), `#!/usr/bin/env python3
import sys,os,base64,json,time
mode=${JSON.stringify(mode)}
if sys.argv[1]=='info':
 print('unsafe-response' if mode=='bad-daemon' else json.dumps({'ID':'daemon','DockerRootDir':'/test'}))
 sys.exit()
encoded=json.load(open(os.path.join(os.environ['DOCKER_CONFIG'],'config.json')))['auths']['docker.cnb.cool']['auth']
reflection='unsafe-response '+encoded+' '+base64.b64decode(encoded).decode()
if mode in ('oci','untrusted-media','bad-schema'):
 print(json.dumps({'schemaVersion':reflection if mode=='bad-schema' else 2,'annotations':reflection,
  'mediaType':reflection if mode=='untrusted-media' else 'application/vnd.oci.image.manifest.v1+json'}))
elif mode in ('malformed','done'):print(reflection)
else:
 print(mode+': '+reflection,file=sys.stderr,flush=True)
 if mode=='timeout':time.sleep(10)
 sys.exit(1)
`, { mode: 0o700 });
    const base = new ShellExecutor();
    let worker = { stdout: '', stderr: '', exitCode: -1 };
    const shell: Pick<ShellExecutor, 'exec'> = {
      async exec(command, options) {
        const stdin = mode === 'timeout' ? JSON.stringify({ ...JSON.parse(options!.stdin!), seconds: 1 }) : options?.stdin;
        worker = await base.exec(command, { ...options, stdin, env: { PATH: dir + ':' + process.env.PATH } });
        return worker;
      },
    };
    if (operation === 'manifest') await checkRegistryAccess(store, projectId, image, shell);
    else await pullRegistryImage(shell, image, store.resolve(projectId, image), { store, projectId });
    expect(worker.exitCode).toBe(0);
    expect(worker.stderr).toBe('');
    const persisted = new RegistryCredentialStore(dir).recentAudit(projectId);
    for (const text of ['unsafe-response', login.token, login.username, Buffer.from(login.username + ':' + login.token).toString('base64')]) {
      expect(worker.stdout).not.toContain(text);
      expect(JSON.stringify(persisted)).not.toContain(text);
    }
    const row = JSON.parse(worker.stdout);
    expect(row).toEqual({
      code, stage, signal, httpStatus, exitCode: mode === 'timeout' ? null : stage === 'parse' || stage === 'daemon' || signal === 'ok' ? 0 : 1,
      schemaVersion: signal === 'ok' && stage === 'manifest' ? 2 : null,
      mediaType: mode === 'oci' ? 'application/vnd.oci.image.manifest.v1+json' : null,
      sha256: expect.stringMatching(/^[0-9a-f]{64}$/), bytes: row.stdoutBytes + row.stderrBytes + 1,
      stdoutBytes: expect.any(Number), stderrBytes: expect.any(Number),
    });
    expect(row.stdoutBytes + row.stderrBytes).toBeGreaterThan(0);
    expect(persisted).toMatchObject([{ ...row, projectId, cliReceipt: true, image, action: operation === 'pull' ? 'pull' : 'check', summary: expect.any(String) }]);
  });

  it('distinguishes an isolated configuration failure before Docker provides any response', async () => {
    const { store, dir } = setup();
    writeFileSync(path.join(dir, 'docker'), '#!/bin/sh\nexit 99\n', { mode: 0o700 });
    const base = new ShellExecutor();
    let worker = { stdout: '', stderr: '', exitCode: -1 };
    const shell: Pick<ShellExecutor, 'exec'> = {
      async exec(command, options) {
        const input = JSON.parse(options!.stdin!);
        input.auth.repository += '-mismatch';
        worker = await base.exec(command, { ...options, stdin: JSON.stringify(input), env: { PATH: dir + ':' + process.env.PATH } });
        return worker;
      },
    };
    const check = await checkRegistryAccess(store, projectId, image, shell);
    expect(check.code).toBe('registry_unavailable');
    expect(worker.exitCode).toBe(0);
    expect(worker.stderr).toBe('');
    expect(JSON.parse(worker.stdout)).toMatchObject({
      code: 'registry_unavailable', stage: 'config', signal: 'unavailable', exitCode: null,
      bytes: 0, stdoutBytes: 0, stderrBytes: 0, httpStatus: null, schemaVersion: null, mediaType: null,
    });
    expect(worker.stdout).not.toContain(login.token);
  });
});
