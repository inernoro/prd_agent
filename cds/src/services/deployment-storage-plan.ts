import { loadReceipt } from './legacy-data.js';
import { authorizeRegistryImage, pullRegistryImage } from './registry-access.js';
import type { RegistryCredentialStore } from './registry-credentials.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type { BranchEntry, BuildProfile, CdsConfig, InfraService, IShellExecutor, StorageBinding } from '../types.js';
import { boundedStorageOptions, boundedStorageProvider, validateBoundedStorageProof, type BoundedStorageProof } from './bounded-storage-provider.js';

export class UnsafeDeploymentStorageError extends Error {
  readonly code = 'unsafe_deployment_storage';
  constructor(readonly serviceId: string, readonly reason: string) {
    super(`unsafe_deployment_storage: 服务 '${serviceId}' 的新挂载计划被拒绝 (${reason})；保留原容器与数据，请提供明确的安全存储绑定。`);
    this.name = 'UnsafeDeploymentStorageError';
  }
}

export type PlannedMount = Readonly<{ kind: 'bind' | 'volume' | 'tmpfs'; source: string; target: string; readOnly: boolean;
  purpose: 'source' | 'config' | 'cache' | 'persistent' | 'ephemeral'; storage?: Readonly<StorageBinding>; sourceRoot?: string; workspaceTarget?: string; serverTool?: true; previewAssets?: true }>;
export const PREVIEW_COMPAT_ASSET_TARGET = '/app/cds/web/dist.previous/assets';
export type StoragePlanOwner = Readonly<{instanceId?: string; projectId: string; branchId?: string; serviceId: string}>;
export type DeploymentStoragePlan = Readonly<{ version: 1; owner?: StoragePlanOwner; mounts: readonly PlannedMount[]; digest: string }>;
const quote = (s: string) => "'" + s.replace(/'/g, "'\\''") + "'";
function fail(reason: string): never { throw new UnsafeDeploymentStorageError('plan', reason); }
const validKey = (v: unknown): v is string => typeof v === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(v);

export function assertStorageDeclaration(mount: { readOnly?: boolean; storage?: StorageBinding }, kind: 'bind' | 'volume'): void {
  // Read-only is not host authority: a socket can still control its daemon.
  // User config/cache binds require a future independently pinned contract.
  if (kind === 'bind') fail('storage-bind-pin-required');
  const s = mount.storage;
  if (!s) fail('storage-contract-required');
  if (s.version !== 1 || !['cache', 'persistent'].includes(s.purpose)
    || !['branch-private', 'project-shared'].includes(s.scope)
    || ![s.instanceId, s.projectId, s.serviceId, s.mountKey].every(validKey)
    || (s.scope === 'branch-private' ? !validKey(s.branchId) : s.branchId !== undefined)) fail('storage-contract-invalid');
  if (s.policy !== undefined && (s.policy !== 'xxl-task-logs-v1' || s.purpose !== 'persistent' || s.scope !== 'branch-private' || s.mountKey !== 'xxl-task-logs')) fail('storage-policy-invalid');
}

export function stableStorageVolumeName(s: StorageBinding): string {
  assertStorageDeclaration({storage: s}, 'volume');
  const identity = [s.version, s.instanceId, s.projectId, s.scope, s.branchId || '', s.serviceId, s.mountKey, s.purpose];
  return `cds-storage-v1-${createHash('sha256').update(JSON.stringify(identity)).digest('hex')}`;
}
export function storageOwnerLabels(s: StorageBinding): Record<string, string> {
  return { 'cds.storage.version': '1', 'cds.storage.instance': s.instanceId, 'cds.storage.project': s.projectId,
    'cds.storage.scope': s.scope, 'cds.storage.branch': s.branchId || '', 'cds.storage.service': s.serviceId,
    'cds.storage.key': s.mountKey, 'cds.storage.purpose': s.purpose };
}

// Project sharing is granted only by a matching, root-published import, never by profile input.
function imported(m: PlannedMount, owner?: StoragePlanOwner) {
  const s = m.storage;
  if (!s || !/^import-[a-f0-9]{48}$/.test(s.mountKey)) return;
  if (!owner?.branchId || s.purpose !== 'persistent' || m.readOnly || s.policy
    || (s.scope === 'branch-private' && s.branchId !== owner.branchId)) fail('storage-owner-mismatch');
  const row = loadReceipt(s, m.target);
  if (!row || row.name !== m.source || s.mountKey !== 'import-' + row.birthNonce) fail('storage-birth-unconfirmed');
  return row;
}

function seal(mounts: PlannedMount[], identity: {instanceId?: string; projectId: string; branchId?: string; serviceId: string}): DeploymentStoragePlan {
  const targets = new Set<string>();
  for (const m of mounts) {
    if (!m.source || /[\x00\r\n,:]/.test(m.source) || !path.posix.isAbsolute(m.target)
      || /[\x00\r\n,:]/.test(m.target) || path.posix.normalize(m.target) !== m.target) fail('storage-path-invalid');
    if (targets.has(m.target)) fail('storage-target-duplicate');
    targets.add(m.target);
    if (m.purpose === 'source' && !m.readOnly) fail('source-must-be-readonly');
    if (m.kind === 'bind' && m.purpose !== 'source') fail('storage-bind-pin-required');
    if (m.kind === 'volume' || !m.readOnly) {
      assertStorageDeclaration(m, m.kind === 'volume' ? 'volume' : 'bind');
      const s = m.storage!;
      if (!identity.instanceId || s.instanceId !== identity.instanceId || s.projectId !== identity.projectId
        || s.serviceId !== identity.serviceId || (!imported(m, identity) &&
          (s.scope !== (identity.branchId ? 'branch-private' : 'project-shared') || s.branchId !== identity.branchId))) fail('storage-owner-mismatch');
      if (m.source !== stableStorageVolumeName(s)) fail('storage-name-mismatch');
      if (s.policy && (m.readOnly || m.target !== '/data/applogs/xxl-job')) fail('storage-policy-target');
    }
  }
  const frozen = mounts.map(m => Object.freeze({...m, ...(m.storage ? {storage: Object.freeze({...m.storage})} : {})}));
  return Object.freeze({version: 1, owner: Object.freeze({...identity}), mounts: Object.freeze(frozen), digest: createHash('sha256').update(JSON.stringify(frozen)).digest('hex')});
}

export function profileStoragePlan(entry: Pick<BranchEntry, 'id' | 'projectId' | 'worktreePath'>, profile: BuildProfile,
  config: Pick<CdsConfig, 'storageInstanceId'>): DeploymentStoragePlan {
  const mounts: PlannedMount[] = [];
  if (!profile.prebuiltImage && !profile.managedBuild) {
    const source = path.resolve(entry.worktreePath, profile.workDir || '.');
    const relative = path.relative(path.resolve(entry.worktreePath), source);
    if (relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) fail('source-outside-checkout');
    mounts.push({kind: 'bind', source, target: profile.containerWorkDir || '/app', readOnly: true, purpose: 'source', sourceRoot: path.resolve(entry.worktreePath)});
  }
  for (const m of profile.cacheMounts || []) mounts.push({kind: m.kind === 'volume' ? 'volume' : 'bind', source: m.kind === 'volume' ? m.hostPath : path.resolve(entry.worktreePath, m.hostPath),
    target: m.containerPath, readOnly: m.readOnly === true, purpose: m.storage?.purpose || 'config', storage: m.storage});
  return seal(mounts, {instanceId: config.storageInstanceId, projectId: entry.projectId || 'default', branchId: entry.id, serviceId: profile.id});
}
export function infraStoragePlan(service: Pick<InfraService, 'id' | 'projectId' | 'volumes'>,
  config: Pick<CdsConfig, 'storageInstanceId' | 'repoRoot'>): DeploymentStoragePlan {
  return seal((service.volumes || []).map(m => ({kind: m.type === 'bind' ? 'bind' : 'volume',
    source: m.type === 'bind' ? path.resolve(config.repoRoot, m.name) : m.name, target: m.containerPath,
    readOnly: m.readOnly === true, purpose: m.storage?.purpose || 'config', storage: m.storage})),
  {instanceId: config.storageInstanceId, projectId: service.projectId || 'default', serviceId: service.id});
}

/** No -v auto-mkdir and no Docker image copy-up into fresh persistent storage. */
export function renderStoragePlan(plan: DeploymentStoragePlan): string[] {
  if (plan.version !== 1 || createHash('sha256').update(JSON.stringify(plan.mounts)).digest('hex') !== plan.digest
    || plan.mounts.some(m => m.purpose === 'source' && !m.readOnly || m.kind === 'bind' && (!m.readOnly || (m.purpose !== 'source' && m.serverTool !== true && m.previewAssets !== true))
      || m.previewAssets && (m.kind !== 'bind' || m.purpose !== 'cache' || m.target !== PREVIEW_COMPAT_ASSET_TARGET || !m.readOnly)
      || m.kind === 'tmpfs' && (m.source !== 'tmpfs' || m.target !== '/tmp' || m.purpose !== 'ephemeral' || m.readOnly))) fail('storage-plan-invalid');
  return plan.mounts.map(m => m.kind === 'tmpfs' ? `--tmpfs ${quote(m.target)}` : `--mount ${quote(`type=${m.kind},${m.kind === 'volume' ? 'source' : 'src'}=${m.source},dst=${m.target}${m.readOnly ? ',readonly' : ''}${m.kind === 'volume' ? ',volume-nocopy' : ''}`)}`);
}

/** This mount is created by the parent for the exact server-enrolled preview scope. */
export function withPreviewCompatibilityAssets(plan: DeploymentStoragePlan, source: string): DeploymentStoragePlan {
  renderStoragePlan(plan);
  const target = PREVIEW_COMPAT_ASSET_TARGET;
  const overlaps = (dst: string) => dst === target || dst.startsWith(`${target}/`) || target.startsWith(`${dst}/`);
  if (!path.isAbsolute(source) || /[,:\r\n\x00]/.test(source) || plan.mounts.some(m => overlaps(m.target))) fail('preview-compatibility-mount-invalid');
  const mount: PlannedMount = Object.freeze({kind: 'bind', purpose: 'cache', source, target, readOnly: true, previewAssets: true});
  const mounts = Object.freeze([...plan.mounts, mount]);
  return Object.freeze({...plan, mounts, digest: createHash('sha256').update(JSON.stringify(mounts)).digest('hex')});
}

/** The fixed runtime temporary layer is explicit and never a host/data binding. */
export function withRuntimeTmpfs(plan: DeploymentStoragePlan, enabled = true): DeploymentStoragePlan {
  renderStoragePlan(plan);
  if (!enabled) return plan;
  if (plan.mounts.some(m => m.target === '/tmp')) fail('storage-target-duplicate');
  const mounts = Object.freeze([...plan.mounts, Object.freeze({kind:'tmpfs' as const,source:'tmpfs',target:'/tmp',readOnly:false,purpose:'ephemeral' as const})]);
  return Object.freeze({...plan, version:1, mounts, digest:createHash('sha256').update(JSON.stringify(mounts)).digest('hex')});
}

/** Append only read-only host tools to an already validated accepted plan. */
export function withReadOnlyTools(plan: DeploymentStoragePlan, tools: ReadonlyArray<{source: string; target: string}>): DeploymentStoragePlan {
  renderStoragePlan(plan);
  const mounts = [...plan.mounts, ...tools.map(t => {
    if (!path.posix.isAbsolute(t.source) || !path.posix.isAbsolute(t.target) || /[,:\r\n\x00]/.test(t.source + t.target)
      || plan.mounts.some(m => m.target === t.target)) fail('storage-tool-invalid');
    return Object.freeze({...t, kind: 'bind' as const, readOnly: true, purpose: 'config' as const, serverTool: true as const});
  })];
  return Object.freeze({...plan, version: 1, mounts: Object.freeze(mounts), digest: createHash('sha256').update(JSON.stringify(mounts)).digest('hex')});
}

export type StorageBirthRequirements = Record<string, {birthNonce:string;daemonId:string;mountpoint:string;createdAt:string;bounded?:BoundedStorageProof}>;

/** Read-only preflight; unknown existing storage is never taken over. Allocation is separate. */
export async function inspectStoragePlan(shell: IShellExecutor, plan: DeploymentStoragePlan, allowMissing = false, births: StorageBirthRequirements = {}): Promise<void> {
  renderStoragePlan(plan);
  const proof = structuredClone(births), volumes = plan.mounts.filter(m => m.kind === 'volume');
  for (const mount of volumes) {
    const row = imported(mount, plan.owner);
    if (!row) continue;
    if (proof[mount.source]) fail('storage-birth-unconfirmed');
    const { birthNonce, daemonId, mountpoint, createdAt } = row;
    proof[mount.source] = { birthNonce, daemonId, mountpoint, createdAt };
  }
  if (Object.entries(proof).some(([name,row]) => !volumes.some(m => m.source === name) || !row || !/^[a-f0-9]{48}$/.test(row.birthNonce)
    || !row.daemonId || !row.mountpoint || !Number.isFinite(Date.parse(row.createdAt)))) fail('storage-birth-unconfirmed');
  const checkDaemon = async () => {
    if (!Object.keys(proof).length) return;
    const result = await shell.exec("docker info --format '{{.ID}}'", {executionLane:'observation'});
    if (result.exitCode !== 0 || Object.values(proof).some(row => row.daemonId !== result.stdout.trim())) fail('storage-birth-unconfirmed');
  };
  await checkDaemon();
  for (const m of plan.mounts.filter(m => m.kind === 'volume')) {
    const result = await shell.exec(`docker volume inspect ${quote(m.source)}`, {executionLane: 'observation'});
    if (result.exitCode !== 0) {
      if (/no such volume/i.test(result.stderr)) { if (allowMissing && !proof[m.source] && !m.storage?.policy) continue; fail('storage-existing-volume-required'); }
      fail('storage-identity-unknown');
    }
    let info: {Name?: string; Driver?: string; Options?: unknown; Mountpoint?: string; CreatedAt?: string; Labels?: Record<string,string>}[];
    try { info = JSON.parse(result.stdout); } catch { fail('storage-identity-unknown'); }
    if (!Array.isArray(info!) || info!.length !== 1 || info![0]?.Name !== m.source
      || Object.entries(storageOwnerLabels(m.storage!)).some(([k,v]) => !Object.hasOwn(info![0].Labels || {}, k) || info![0].Labels?.[k] !== v)) fail('storage-owner-unconfirmed');
    const actual = info![0], birth = proof[m.source], nativeBirth = actual.Labels?.['cds.storage.birth'];
    if (nativeBirth !== undefined || birth) {
      if (!birth || nativeBirth !== birth.birthNonce || actual.Mountpoint !== birth.mountpoint || actual.CreatedAt !== birth.createdAt) fail('storage-birth-unconfirmed');
    }
    let optionsConfirmed = actual.Options === null || typeof actual.Options === 'object' && !Array.isArray(actual.Options) && Object.keys(actual.Options!).length === 0;
    if (m.storage?.policy) {
      if (!birth?.bounded) fail('storage-bounded-birth-required');
      validateBoundedStorageProof(birth.bounded);
      const seen = await boundedStorageProvider(shell,'inspect',{name:m.source,birthNonce:birth.birthNonce,daemonId:birth.daemonId,binding:m.storage,target:m.target});
      if (JSON.stringify(seen) !== JSON.stringify(birth.bounded)) {
        // Providers may serialize object keys in a different order.
        if (Object.entries(seen).some(([key,value]) => birth.bounded![key as keyof BoundedStorageProof] !== value)) fail('storage-bounded-receipt-changed');
      }
      const expected = boundedStorageOptions(birth.bounded);
      optionsConfirmed = !!actual.Options && typeof actual.Options === 'object' && !Array.isArray(actual.Options)
        && Object.keys(actual.Options).length === 3 && Object.entries(expected).every(([k,v]) => (actual.Options as Record<string,unknown>)[k] === v);
    } else if (birth?.bounded) fail('storage-policy-mismatch');
    if (actual.Driver !== 'local' || !optionsConfirmed || typeof actual.Mountpoint !== 'string'
      || !path.posix.isAbsolute(actual.Mountpoint) || actual.Mountpoint.split('/').includes('.deployment-sources')
      || !actual.Mountpoint.endsWith('/' + m.source + '/_data')) fail('storage-driver-unconfirmed');
  }
  await checkDaemon();
}

/** Runtime is deliberately not a storage allocator. A missing stable volume is a hold,
 * including first deployment on a different executor; it cannot authorize a new empty DB. */
export async function materializeStoragePlan(shell: IShellExecutor, plan: DeploymentStoragePlan): Promise<void> {
  await inspectStoragePlan(shell, plan, false);
}

/** Freeze the actual image and reject Dockerfile VOLUME declarations absent from this plan. */
export async function resolveStorageImage(shell: IShellExecutor, image: string, plan: DeploymentStoragePlan, pullMissing = false, registry?: RegistryCredentialStore): Promise<string> {
  renderStoragePlan(plan);
  if (!image || image.includes('${')) fail('storage-image-unresolved');
  const auth = await authorizeRegistryImage(shell, registry, plan.owner?.projectId, image);
  // Docker 29 omits absent optional keys; direct .Config.Volumes raises instead of returning null.
  const query = `docker image inspect ${quote(image)} --format '[{{json .Id}},{{json (index .Config "Volumes")}}]'`;
  let result = await shell.exec(query, {executionLane: 'observation'});
  if (result.exitCode !== 0 && pullMissing && /no such (object|image)/i.test(result.stderr)) {
    const pull = await pullRegistryImage(shell, image, auth, { store: registry, projectId: plan.owner?.projectId });
    if (pull.exitCode !== 0) fail('storage-image-unavailable');
    result = await shell.exec(query, {executionLane: 'observation'});
  }
  if (result.exitCode !== 0) fail('storage-image-identity-unknown');
  let id: unknown, volumes: unknown;
  try {
    const parts = JSON.parse(result.stdout);
    if (!Array.isArray(parts) || parts.length !== 2) fail('storage-image-identity-unknown');
    [id, volumes] = parts;
  } catch { fail('storage-image-identity-unknown'); }
  if (typeof id !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(id)) fail('storage-image-identity-unknown');
  if (image.startsWith('sha256:') && id !== image) fail('storage-image-identity-mismatch');
  if (volumes !== null && (typeof volumes !== 'object' || Array.isArray(volumes))) fail('storage-image-volumes-unknown');
  for (const target of Object.keys(volumes || {})) {
    if (!path.posix.isAbsolute(target) || path.posix.normalize(target) !== target || !plan.mounts.some(m => m.target === target)) {
      fail('storage-image-volume-unbound');
    }
  }
  return id;
}
