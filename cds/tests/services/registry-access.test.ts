import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorizeRegistryImage, checkRegistryAccess, pullRegistryImage } from '../../src/services/registry-access.js';
import { RegistryCredentialStore } from '../../src/services/registry-credentials.js';
import { MockShellExecutor, ShellExecutor } from '../../src/services/shell-executor.js';
import { configureImageCacheGovernance, ImageCacheGovernance } from '../../src/services/image-cache-governance.js';
import { inspectDeploymentArtifacts } from '../../src/services/artifact-admission.js';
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
  it('checks auth before reserving and never falls through an explicit rejection to project defaults', async () => {
    const { store, shell } = setup();
    store.put(projectId, { repository, ...override });
    const cache = new ImageCacheGovernance({ shell, catalog: '/unused', instanceId: 'protected', budgetBytes: 1, protectedReferences: () => [] });
    configureImageCacheGovernance(cache);
    const prepare = vi.spyOn(cache, 'prepare');
    const reuse = vi.spyOn(cache, 'reuseBatch');
    shell.addResponsePattern(/^python3/, () => probe('registry_denied'));
    const refused = await inspectDeploymentArtifacts(shell, [profile], target, () => {},
      { registryStore: store, projectId, roundPulls: new Map([[image, digest]]) });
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
  it('executes the actual private helper with an isolated config and never returns registry output', async () => {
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
    const pull = await pullRegistryImage(shell, image, store.resolve(projectId, image));
    expect(pull.exitCode).toBe(1);
    expect(pull.stderr).toMatch(/denied/);
    expect(JSON.stringify([outcome, pull])).not.toContain(login.token);
  });
});
