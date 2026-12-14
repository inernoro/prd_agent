import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CNB_HOST, CNB_TOKEN, CNB_USERNAME, CNB_VERSION, isCnbRepository, normalizeCnbRepository } from '../shared/registry-credentials.js';
import { isSealedSecret, isSealingEnabled, sealToken, unsealToken } from '../infra/secret-seal.js';

export * from '../shared/registry-credentials.js';

export interface RegistrySummary {
  repository: string;
  repositories: string[];
  updatedAt: string;
  version: string;
}

export interface RegistryAuth {
  repository: string;
  username: string;
  token: string;
  version: string;
}

type Entry = RegistrySummary & RegistryAuth;

const errors = {
  registry_invalid_input: [400, '镜像仓库凭据格式不正确，请检查用户名、访问令牌和不含标签的完整仓库路径。'],
  registry_scope_denied: [403, '此镜像不在项目授权范围内，请在项目设置中核对仓库路径和凭据。'],
  registry_unavailable: [503, '项目镜像凭据存储不可用，请联系管理员检查密钥和文件权限后重试。'],
} as const;

export class RegistryPolicyError extends Error {
  readonly status: number;
  constructor(readonly code: keyof typeof errors) {
    super(errors[code][1]);
    this.name = 'RegistryPolicyError';
    this.status = errors[code][0];
  }
}

function registration(payload: unknown): Omit<Entry, 'updatedAt' | 'version'> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
    || !['repository', 'username', 'token'].every(key => Object.hasOwn(payload, key))
    || Object.keys(payload).some(key => !['repository', 'repositories', 'username', 'token'].includes(key))) {
    throw new RegistryPolicyError('registry_invalid_input');
  }
  const { repository, username, token, repositories = [] } = payload as Record<string, unknown>;
  const allowed = Array.isArray(repositories) ? [...new Set(repositories)] : undefined;
  if (typeof username !== 'string' || !CNB_USERNAME.test(username) || typeof token !== 'string' || !CNB_TOKEN.test(token)
    || (repository !== '' && !isCnbRepository(repository))
    || !allowed || !allowed.every(isCnbRepository)
    || (repository === '' ? allowed.length === 0 : allowed.length > 0)) {
    throw new RegistryPolicyError('registry_invalid_input');
  }
  return { repository, username, token, repositories: allowed };
}

function summary({ repository, repositories, updatedAt, version }: Entry): RegistrySummary {
  return { repository, repositories, updatedAt, version };
}

// Never propagate filesystem paths, crypto errors or JSON excerpts to callers.
function storage<T>(operation: () => T): T {
  try { return operation(); }
  catch { throw new RegistryPolicyError('registry_unavailable'); }
}

function assertPrivate(stat: fs.Stats): void {
  if ((stat.mode & 0o077) || (process.getuid && stat.uid !== process.getuid())) {
    throw new Error('Unsafe permissions');
  }
}

function readPrivate(file: string): Buffer | undefined {
  let fd: number;
  try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    assertPrivate(stat);
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('Invalid credential file');
    return fs.readFileSync(fd);
  } finally { fs.closeSync(fd); }
}

function atomicWrite(file: string, content: string | Buffer, exclusive = false): void {
  const temporary = path.join(path.dirname(file), '.' + randomBytes(16).toString('hex'));
  const fd = fs.openSync(temporary, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, content); fs.fsyncSync(fd); }
    finally { fs.closeSync(fd); }
    // Concurrent first use must never replace a key that another process already published.
    if (exclusive) {
      try { fs.linkSync(temporary, file); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    } else fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function nodeKey(directory: string, create: boolean): Buffer {
  const file = path.join(directory, 'node.key');
  let key = readPrivate(file);
  if (!key && create) {
    atomicWrite(file, randomBytes(32), true);
    key = readPrivate(file);
  }
  if (key?.length !== 32) throw new Error('Missing node key');
  return key;
}

function validBase64(value: unknown, size?: number): boolean {
  if (typeof value !== 'string' || !value) return false;
  const bytes = Buffer.from(value, 'base64');
  return (size === undefined || bytes.length === size) && bytes.toString('base64') === value;
}

/** The primary owns one sealed policy per immutable project ID, outside project state and deployment snapshots. */
export class RegistryCredentialStore {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = path.resolve(directory, 'registry-credentials');
  }

  private ready(create = false): boolean {
    // Check existing ancestors before a recursive mkdir can follow a link outside the data directory.
    let parent = path.dirname(this.directory);
    while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
      if (!create) return false;
      parent = path.dirname(parent);
    }
    if (fs.realpathSync(parent) !== parent) throw new Error('Unsafe storage path');
    if (create) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const stat = fs.lstatSync(this.directory, { throwIfNoEntry: false });
    if (!stat) return false;
    assertPrivate(stat);
    if (!stat.isDirectory()) throw new Error('Unsafe storage directory');
    return true;
  }

  private file(projectId: string): string {
    if (typeof projectId !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(projectId)) {
      throw new RegistryPolicyError('registry_invalid_input');
    }
    return path.join(this.directory, createHash('sha256').update(projectId).digest('hex') + '.json');
  }

  private read(projectId: string): Entry[] {
    const file = this.file(projectId);
    return storage(() => {
      if (!this.ready()) return [];
      const content = readPrivate(file);
      if (!content) return [];
      const { keyScope, sealed } = JSON.parse(content.toString('utf8'));
      if ((keyScope !== 'node' && keyScope !== 'system') || !isSealedSecret(sealed)
        || !validBase64(sealed.iv, 12) || !validBase64(sealed.tag, 16) || !validBase64(sealed.data)) {
        throw new Error('Invalid sealed credentials');
      }
      const key = keyScope === 'node' ? nodeKey(this.directory, false) : undefined;
      const policy = JSON.parse(unsealToken(sealed, key));
      if (policy.schema !== 'cnb-v1' || policy.projectId !== projectId || policy.keyScope !== keyScope
        || !Array.isArray(policy.entries) || !policy.entries.length) throw new Error('Invalid project policy');
      // Validate the entire policy before selecting an entry. A broken override cannot expose the default.
      const seen = new Set<string>();
      return policy.entries.map(({ version, updatedAt, ...credentials }: Entry) => {
        const item = registration(credentials);
        if (seen.has(item.repository) || typeof version !== 'string' || !CNB_VERSION.test(version)
          || new Date(updatedAt).toISOString() !== updatedAt) throw new Error('Invalid credential record');
        seen.add(item.repository);
        return { ...item, version, updatedAt };
      });
    });
  }

  private write(projectId: string, entries: Entry[]): void {
    const file = this.file(projectId);
    storage(() => {
      if (!this.ready(true)) throw new Error('Missing credential directory');
      if (!entries.length) fs.unlinkSync(file);
      else {
        const keyScope = isSealingEnabled() ? 'system' : 'node';
        const key = keyScope === 'node' ? nodeKey(this.directory, true) : undefined;
        const sealed = sealToken(JSON.stringify({ schema: 'cnb-v1', projectId, keyScope, entries }), key);
        if (!isSealedSecret(sealed)) throw new Error('Missing encryption key');
        atomicWrite(file, JSON.stringify({ keyScope, sealed }));
      }
      const fd = fs.openSync(this.directory, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    });
  }

  configured(): boolean {
    return storage(() => this.ready() && fs.readdirSync(this.directory).some(name => name.endsWith('.json')));
  }

  /** A previously authorized private image can remain in the host cache after the last credential is revoked. */
  managedHost(): boolean {
    return storage(() => this.ready());
  }

  has(projectId: string): boolean {
    return this.read(projectId).length > 0;
  }

  list(projectId: string): RegistrySummary[] {
    return this.read(projectId).map(summary);
  }

  put(projectId: string, payload: unknown): RegistrySummary {
    const entry = { ...registration(payload), version: randomBytes(16).toString('hex'), updatedAt: new Date().toISOString() };
    const entries = this.read(projectId).filter(item => item.repository !== entry.repository);
    this.write(projectId, [...entries, entry]);
    return summary(entry);
  }

  remove(projectId: string, repository: string): boolean {
    if (repository !== '' && !isCnbRepository(repository)) throw new RegistryPolicyError('registry_invalid_input');
    const entries = this.read(projectId);
    const remaining = entries.filter(item => item.repository !== repository);
    if (remaining.length === entries.length) return false;
    this.write(projectId, remaining);
    return true;
  }

  clear(projectId: string): boolean {
    if (!this.has(projectId)) return false;
    this.write(projectId, []);
    return true;
  }

  resolve(projectId: string, image: string): RegistryAuth | undefined {
    if (!CNB_HOST.test(image)) return undefined;
    const entries = this.read(projectId);
    if (!entries.length) return undefined;
    const repository = normalizeCnbRepository(image);
    if (!repository) throw new RegistryPolicyError('registry_scope_denied');
    const entry = entries.find(item => item.repository === repository)
      ?? entries.find(item => !item.repository && item.repositories.includes(repository));
    if (!entry) throw new RegistryPolicyError('registry_scope_denied');
    return { repository, username: entry.username, token: entry.token, version: entry.version };
  }
}
