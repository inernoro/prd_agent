import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sealToken, unsealToken } from '../../src/infra/secret-seal.js';
import {
  normalizeCnbRepository, RegistryCredentialStore, RegistryPolicyError,
} from '../../src/services/registry-credentials.js';

const repository = 'docker.cnb.cool/team/api';
const web = 'docker.cnb.cool/team/web';
const digest = '@sha256:' + 'a'.repeat(64);
const specific = { repository, username: 'fixture-account', token: 'fixture-secret' };
const fallback = { repository: '', username: 'fixture-default', token: 'fixture-default-secret', repositories: [repository, web] };

describe('CNB repository validation', () => {
  it('accepts only exact repository names with Docker tags and/or immutable digests', () => {
    for (const suffix of ['', ':v1.2-rc_0', digest, ':edge' + digest]) {
      expect(normalizeCnbRepository(repository + suffix)).toBe(repository);
    }
    const nested = 'docker.cnb.cool/org/team/a--x__y.z';
    expect(normalizeCnbRepository(nested)).toBe(nested);
    for (const invalid of [
      'team/api', 'docker.cnb.cool/api', 'docker.cnb.cool.evil/team/api', 'docker.cnb.cool:443/team/api',
      'docker.cnb.cool/TEAM/api', 'docker.cnb.cool/team/../api', 'docker.cnb.cool//team/api',
      'docker.cnb.cool/team%2fapi', 'docker.cnb.cool/team\\api', 'docker.cnb.cool/team/.hidden',
      'docker.cnb.cool@evil/team/api', 'evil@docker.cnb.cool/team/api', 'https://' + repository,
      ' ' + repository, repository + '\n', repository + '?tag=1', repository + '/#1', repository + ':',
      repository + ':-x', repository + ':one:two', repository + '@sha256:bad', repository + digest + '1',
      repository + ':tag' + digest + '@evil', repository + ':' + 'a'.repeat(129), repository + 'a'.repeat(255),
    ]) expect(normalizeCnbRepository(invalid), invalid).toBeUndefined();
  });
});

describe('project CNB credential store', () => {
  let dir: string, vault: string, store: RegistryCredentialStore;
  beforeEach(() => {
    vi.stubEnv('CDS_SECRET_KEY', '');
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-cnb-'));
    vault = path.join(dir, 'registry-credentials');
    store = new RegistryCredentialStore(dir);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function records() {
    return fs.readdirSync(vault).filter(name => name.endsWith('.json')).map(name => path.join(vault, name));
  }

  function journals() {
    return fs.readdirSync(vault).filter(name => name.endsWith('.audit')).map(name => path.join(vault, name));
  }

  function expectError(operation: () => unknown, code: RegistryPolicyError['code']) {
    expect(operation).toThrowError(expect.objectContaining({ name: 'RegistryPolicyError', code }));
  }

  it('uses a private persistent node key and returns only public metadata after restart', () => {
    expect(store.configured()).toBe(false);
    expect(store.managedHost()).toBe(false);
    expect(store.resolve('p', repository)).toBeUndefined();
    expect(fs.existsSync(vault)).toBe(false);
    const metadata = store.put('p', specific);
    expect(metadata).toEqual({ repository, repositories: [], updatedAt: expect.any(String), version: expect.any(String) });
    expect(store.list('p')).toEqual([metadata]);
    expect(fs.statSync(vault).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(vault)).toHaveLength(2);
    for (const file of [path.join(vault, 'node.key'), ...records()]) {
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      const content = fs.readFileSync(file, 'utf8');
      expect(content).not.toContain(specific.username);
      expect(content).not.toContain(specific.token);
    }

    const code = `
      import { RegistryCredentialStore } from './src/services/registry-credentials.ts';
      const auth = new RegistryCredentialStore(process.argv[1]).resolve('p', process.argv[2]);
      if (!auth || auth.token !== 'fixture-secret') process.exit(1);
      process.stdout.write(auth.version);
    `;
    expect(execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, dir, repository],
      { encoding: 'utf8', env: { NODE_ENV: 'test' } })).toBe(metadata.version);
  });

  it('resolves exact overrides first, rotates versions and limits defaults to the explicit allowlist', () => {
    const primary = store.put('p', specific);
    const defaultMeta = store.put('p', fallback);
    expect(store.resolve('p', repository + ':dev')).toEqual({ ...specific, version: primary.version });
    expect(store.resolve('p', web + digest)).toEqual({
      repository: web, username: fallback.username, token: fallback.token, version: defaultMeta.version,
    });
    for (const denied of [repository + '-other', repository + '/child', repository + ':bad:', 'https://' + repository]) {
      expectError(() => store.resolve('p', denied), 'registry_scope_denied');
    }
    expect(store.resolve('p', 'docker.cnb.cool.evil/team/api')).toBeUndefined();
    expect(store.resolve('p', 'ghcr.io/team/api')).toBeUndefined();
    expect(store.resolve('other', repository)).toBeUndefined();
    const rotated = store.put('p', { ...specific, token: 'fixture-rotated' });
    expect(rotated.version).not.toBe(primary.version);
    expect(store.resolve('p', repository)?.token).toBe('fixture-rotated');
    expect(store.remove('p', repository)).toBe(true);
    expect(store.remove('p', repository)).toBe(false);
    expect(store.resolve('p', repository)?.version).toBe(defaultMeta.version);
    expect(store.remove('p', '')).toBe(true);
    expect(new RegistryCredentialStore(dir).resolve('p', repository)).toBeUndefined();
    expect(store.configured()).toBe(false);
  });

  it('keeps projects independent and drops only the deleted project', () => {
    store.put('one', specific);
    store.put('two', fallback);
    expect(store.has('one')).toBe(true);
    expect(store.clear('one')).toBe(true);
    expect(store.clear('one')).toBe(false);
    expect(store.has('one')).toBe(false);
    expect(store.configured()).toBe(true);
    expect(store.resolve('two', repository)?.username).toBe(fallback.username);
    expect(store.clear('two')).toBe(true);
    expect(store.configured()).toBe(false);
    expect(new RegistryCredentialStore(dir).managedHost()).toBe(true);
  });

  it('reloads only the latest 64 encrypted summaries, newest first, independently of credential revocation', () => {
    const evidence = { image: repository, code: 'registry_denied', response: { bytes: 14, sha256: 'a'.repeat(64) } };
    expect(store.recentAudit('p')).toEqual([]);
    store.put('p', specific);
    for (let attempt = 1; attempt <= 67; attempt++) store.recordAudit('p', { ...evidence, attempt });
    store.remove('p', repository);
    expect(store.configured()).toBe(false);
    const [journal] = journals();
    expect(fs.statSync(journal).mode & 0o777).toBe(0o700);
    expect(fs.readdirSync(journal)).toHaveLength(64);
    const latest = path.join(journal, '67');
    expect(fs.statSync(latest).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(latest, 'utf8')).not.toContain(repository);
    const restarted = new RegistryCredentialStore(dir);
    expect(restarted.recentAudit('p')).toEqual(Array.from({ length: 64 }, (_, i) => ({ ...evidence, attempt: 67 - i })));
    expect(restarted.recentAudit('other')).toEqual([]);
    expect(restarted.clear('p')).toBe(true);
    expect(store.recentAudit('p')).toEqual([]);
    expect(journals()).toEqual([]);
  });

  it('authenticates the project and sequence of journal entries and rejects credential substitution', () => {
    vi.stubEnv('CDS_SECRET_KEY', 'ab'.repeat(32));
    store.recordAudit('one', { code: 'registry_ok' });
    const [first] = journals();
    store.recordAudit('two', { code: 'registry_denied' });
    const second = journals().find(name => name !== first)!;
    fs.copyFileSync(path.join(first, '1'), path.join(second, '1'));
    expectError(() => store.recentAudit('two'), 'registry_unavailable');
    store.recordAudit('one', { code: 'registry_missing' });
    fs.copyFileSync(path.join(first, '2'), path.join(first, '1'));
    expectError(() => store.recentAudit('one'), 'registry_unavailable');
    store.put('one', specific);
    fs.copyFileSync(records()[0], path.join(first, '1'));
    expectError(() => store.recentAudit('one'), 'registry_unavailable');
    expect(store.clear('one')).toBe(true);
    expect(journals()).toEqual([second]);
  });

  it('rejects symlinked journals for both reads and writes', () => {
    store.recordAudit('p', { code: 'registry_ok' });
    const [journal] = journals();
    const elsewhere = path.join(dir, 'outside');
    fs.renameSync(journal, elsewhere);
    fs.symlinkSync(elsewhere, journal);
    expectError(() => store.recentAudit('p'), 'registry_unavailable');
    expectError(() => store.recordAudit('p', { code: 'registry_denied' }), 'registry_unavailable');
    expectError(() => store.clear('p'), 'registry_unavailable');
    expect(fs.readdirSync(elsewhere)).toEqual(['1']);
  });

  it('rejects ambiguous credentials and malformed selectors without widening or erasing scope', () => {
    store.put('p', specific);
    for (const patch of [
      { username: '' }, { username: 'name:secret' }, { token: '\n' }, { token: null }, { unknown: true },
      { repository: undefined }, { repository: '' }, { repository: repository + ':edge' },
      { repository: '', repositories: [web, '*'] }, { repository: '', repositories: [repository + digest] },
      { repository: '', repositories: [] }, { repository: '', repositories: [null] }, { repositories: [web] },
    ]) expectError(() => store.put('p', { ...specific, ...patch }), 'registry_invalid_input');
    expectError(() => store.remove('p', repository + ':edge'), 'registry_invalid_input');
    expectError(() => store.put('../unsafe', specific), 'registry_invalid_input');
    expectError(() => store.resolve('p', web), 'registry_scope_denied');
    expect(store.resolve('p', repository)?.token).toBe(specific.token);
  });

  it('never silently downgrades a configured system key to a node key or plaintext', () => {
    vi.stubEnv('CDS_SECRET_KEY', 'ab'.repeat(32));
    store.put('p', specific);
    expect(fs.readdirSync(vault)).toHaveLength(1);
    for (const missingOrWrong of ['', 'cd'.repeat(32)]) {
      vi.stubEnv('CDS_SECRET_KEY', missingOrWrong);
      expectError(() => store.resolve('p', repository), 'registry_unavailable');
      expectError(() => store.put('p', fallback), 'registry_unavailable');
    }
    vi.stubEnv('CDS_SECRET_KEY', 'ab'.repeat(32));
    expect(store.resolve('p', repository)?.token).toBe(specific.token);
  });

  it('keeps the previous policy and cleans up temporary files when publishing a rotation fails', () => {
    const original = store.put('p', specific);
    const before = fs.readdirSync(vault);
    const rename = vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fixture write failure'); });
    try {
      expectError(() => store.put('p', { ...specific, token: 'fixture-replacement' }), 'registry_unavailable');
    } finally { rename.mockRestore(); }
    expect(fs.readdirSync(vault)).toEqual(before);
    const restarted = new RegistryCredentialStore(dir);
    expect(restarted.resolve('p', repository)).toEqual({ ...specific, version: original.version });
  });

  it('rejects authenticated records copied from another project, truncated tags, and raw plaintext', () => {
    store.put('one', specific);
    const [first] = records();
    store.put('two', fallback);
    const second = records().find(file => file !== first)!;
    const raw = fs.readFileSync(first, 'utf8');
    fs.writeFileSync(second, raw);
    expectError(() => store.resolve('two', repository), 'registry_unavailable');
    const parsed = JSON.parse(raw);
    parsed.sealed.tag = parsed.sealed.tag.slice(0, 16);
    const modified = JSON.parse(raw);
    modified.sealed.data += '%';
    for (const invalid of [JSON.stringify(parsed), JSON.stringify(modified), JSON.stringify({ keyScope: 'node', sealed: raw }), specific.token]) {
      fs.writeFileSync(first, invalid);
      expectError(() => store.list('one'), 'registry_unavailable');
      expectError(() => store.resolve('one', repository), 'registry_unavailable');
      expect(() => store.resolve('one', repository)).not.toThrow(specific.token);
      expect(store.configured()).toBe(true);
    }
  });

  it('does not fall through to a valid default when an override is damaged', () => {
    vi.stubEnv('CDS_SECRET_KEY', 'ab'.repeat(32));
    store.put('p', fallback);
    store.put('p', specific);
    const [file] = records();
    const envelope = JSON.parse(fs.readFileSync(file, 'utf8'));
    const policy = JSON.parse(unsealToken(envelope.sealed));
    policy.entries[1].token = '';
    envelope.sealed = sealToken(JSON.stringify(policy));
    fs.writeFileSync(file, JSON.stringify(envelope));
    expectError(() => store.resolve('p', repository), 'registry_unavailable');
  });

  it('rejects symlinks, unsafe permissions and missing node keys', () => {
    const elsewhere = path.join(dir, 'other');
    fs.mkdirSync(elsewhere, { mode: 0o700 });
    fs.symlinkSync(elsewhere, vault);
    const nested = new RegistryCredentialStore(path.join(vault, 'nested'));
    expectError(() => nested.put('p', specific), 'registry_unavailable');
    expectError(() => store.managedHost(), 'registry_unavailable');
    expectError(() => store.put('p', specific), 'registry_unavailable');
    expect(fs.readdirSync(elsewhere)).toEqual([]);
    fs.unlinkSync(vault);
    store.put('p', specific);
    const [record] = records();
    fs.renameSync(record, path.join(elsewhere, 'record'));
    fs.symlinkSync(path.join(elsewhere, 'record'), record);
    expectError(() => store.list('p'), 'registry_unavailable');
    fs.unlinkSync(record);
    fs.renameSync(path.join(elsewhere, 'record'), record);
    const key = path.join(vault, 'node.key');
    fs.chmodSync(key, 0o644);
    expectError(() => store.list('p'), 'registry_unavailable');
    fs.chmodSync(key, 0o600);
    fs.renameSync(key, path.join(elsewhere, 'key'));
    expectError(() => store.put('p', fallback), 'registry_unavailable');
    fs.symlinkSync(path.join(elsewhere, 'key'), key);
    expectError(() => store.list('p'), 'registry_unavailable');
  });
});
