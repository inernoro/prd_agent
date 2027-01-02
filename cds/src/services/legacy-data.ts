import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { resolveCacheBase } from './cache-paths.js';
import type { BuildProfile, StorageBinding } from '../types.js';

// Only a host administrator can publish these receipts. No HTTP, project env or profile can select the directory.
export const receiptDir = '/var/lib/cds-data-imports';
export type ImportOwner = { instanceId: string; projectId: string; serviceId: string; branchId?: string };
export type ImportReceipt = {
  owner: ImportOwner; source: string; target: string; digest: string; name: string;
  birthNonce: string; daemonId: string; mountpoint: string; createdAt: string;
};
export const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const receiptFile = (o: ImportOwner, target: string) => path.join(receiptDir,
  fingerprint([o.instanceId, o.projectId, o.serviceId, o.branchId || '', target]) + '.json');

export function importBinding(o: ImportOwner, nonce: string): StorageBinding {
  return { version: 1, instanceId: o.instanceId, projectId: o.projectId, serviceId: o.serviceId,
    scope: o.branchId ? 'branch-private' : 'project-shared', ...(o.branchId ? { branchId: o.branchId } : {}),
    purpose: 'persistent', mountKey: 'import-' + nonce };
}

export function loadReceipt(o: ImportOwner, target: string): ImportReceipt | undefined {
  const file = receiptFile(o, target);
  try {
    fs.lstatSync(file);
    for (const dir of ['/var', '/var/lib', receiptDir, file]) {
      const stat = fs.lstatSync(dir);
      if (stat.uid !== 0 || stat.mode & 0o022 || (dir === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory())) throw Error();
    }
    const row = JSON.parse(fs.readFileSync(file, 'utf8')) as ImportReceipt;
    if (row.target !== target || receiptFile(row.owner, target) !== file || !/^[a-f0-9]{48}$/.test(row.birthNonce)
      || !/^[a-f0-9]{64}$/.test(row.digest) || !path.isAbsolute(row.source)) throw Error();
    return row;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new Error('storage_import_unconfirmed');
  }
}

export function migratedProfile(profile: BuildProfile, entry: {id: string; projectId: string}, instanceId?: string,
  read = loadReceipt): BuildProfile {
  if (!instanceId || !entry.id || !entry.projectId || profile.projectId !== entry.projectId
    || !Array.isArray(profile.cacheMounts) || !profile.cacheMounts.length) return profile;
  const owner = { instanceId, projectId: entry.projectId, serviceId: profile.id };
  let changed = false;
  const mounts = profile.cacheMounts.map(m => {
    if (!m || m.storage || m.readOnly || typeof m.containerPath !== 'string') return m;
    let shared, own;
    try {
      shared = read(owner, m.containerPath);
      own = read({ ...owner, branchId: entry.id }, m.containerPath);
    } catch { return m; } // Keep the original unsafe declaration for normal denial.
    const row = own || shared;
    if (!row || (shared && own) || (row.source !== m.hostPath && path.basename(row.source) !== m.hostPath)) return m;
    changed = true;
    return { kind: 'volume' as const, containerPath: m.containerPath, hostPath: row.name, storage: importBinding(row.owner, row.birthNonce) };
  });
  return changed ? { ...profile, cacheMounts: mounts } : profile;
}

export function legacySource(repo: string, source: string) {
  const slug = path.basename(repo).replace(/[^a-zA-Z0-9-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').toLowerCase() || 'default';
  const roots = [path.join(repo, '.cds-cache', slug), resolveCacheBase(slug, repo)];
  return roots.includes(path.dirname(source)) && path.resolve(source) === source && /^[\w-][\w.-]*$/.test(path.basename(source))
    && path.basename(source).toLowerCase() !== 'database-passes';
}

/** Mutation guards must retain imported owners even if a profile is no longer active. */
export function activeImports(instanceId?: string): ImportReceipt[] {
  if (!instanceId) return [];
  let files: string[];
  try { files = fs.readdirSync(receiptDir); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw Error('storage_import_unconfirmed');
  }
  const claims: ImportReceipt[] = [];
  for (const name of files.filter(file => /^[a-f0-9]{64}\.json$/.test(file))) {
    const file = path.join(receiptDir,name);
    const {owner,target} = JSON.parse(fs.readFileSync(file,'utf8')) as ImportReceipt;
    if (owner.instanceId !== instanceId) continue;
    const row = loadReceipt(owner,target);
    if (!row || receiptFile(owner,target) !== file) throw Error('storage_import_unconfirmed');
    claims.push(row);
  }
  return claims;
}
