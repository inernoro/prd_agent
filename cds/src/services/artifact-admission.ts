import { authorizeRegistryImage, pullRegistryImage, RegistryReadError } from './registry-access.js';
import { RegistryPolicyError, type RegistryCredentialStore } from './registry-credentials.js';
import type { BuildProfile, IShellExecutor } from '../types.js';
import { DOCKER_NO_BASIC_AUTH_CREDENTIALS, DOCKER_REGISTRY_DENIED } from './image-cache-program.js';
import type { WorktreeService } from './worktree.js';
import { shellQuoteArg } from './secure-database-cli.js';
import { configuredImageCacheGovernance, ImageCacheBudgetError, ImageCachePullSlotLimitError, type ObservedImageMetadata } from './image-cache-governance.js';
import type { ArtifactConflict, ArtifactVerificationStep, ArtifactWaitReason } from '../shared/artifact-verification-metrics.js';
import type { ArtifactVerificationAttempt } from './artifact-verification-probe.js';
import {
  componentInputComparator, imageRepositoryOf, normalizeBuildScope, normalizeFallbackImages, normalizeImageRevision, proveFallbackImage,
  type ProveFallbackImageInput,
} from './prebuilt-reuse.js';

export type { ArtifactWaitReason } from '../shared/artifact-verification-metrics.js';

export interface VerifiedDeploymentArtifact {
  profileIds: string[];
  requestedImage: string;
  image: string;
  revision: string;
  platform: string;
  selectedImage?: string;
  proof?: { kind: 'exact-target' } | { kind: 'component-unchanged'; buildScope: string[] };
}

export interface ArtifactInspectionOptions {
  /** Supplied by the executor, never serialized in deployment intents. */
  registryStore?: RegistryCredentialStore;
  registryRunId?: string;
  projectId?: string;
  inspectLocalArtifacts?: boolean;
  retry?: { profileId?: string };
  /** Check this service before earlier successful pins on conflict retries, including fresh producer wakes. */
  conflictProfileId?: string;
  /** Local-only hints from successful exact-tag pulls in this project and waiter snapshot. */
  roundPulls?: Map<string, string>;
  /** Server-selected current version of this branch only. Never forwarded to an executor. */
  replayImages?: ReadonlySet<string>;
  /** Private progress from the same queued target and executor. Digests are rechecked before admission. */
  previousArtifacts?: readonly VerifiedDeploymentArtifact[];
  measurement?: ArtifactVerificationAttempt;
  /** Identity pinned by the runtime storage admission for this local profile. */
  localStorageImageId?: string;
  isComponentUnchangedSince?: ProveFallbackImageInput['isComponentUnchangedSince'];
  remainingMs?: () => number;
}

/** 每轮一次封顶；旧无 owner 的执行器请求保留只读比较，不能借此取得 fetch 资格。 */
export function artifactInspectionContext(shell: IShellExecutor, worktree: Pick<WorktreeService, 'ensureCommitAvailable'> | undefined,
  repoRoot: string, assertCurrent: () => void, limitMs = 120_000, measurement?: ArtifactVerificationAttempt): ArtifactInspectionOptions & { remainingMs: () => number } {
  if (!Number.isFinite(limitMs) || limitMs <= 0) throw new Error('产物核验剩余时间无效');
  const deadline = performance.now() + Math.min(limitMs, 120_000);
  const remainingMs = () => {
    assertCurrent(); const remaining = Math.floor(deadline - performance.now());
    if (remaining <= 0) {
      measurement?.signal('deadline');
      throw new Error('产物核验已超时，请稍后重试');
    }
    return remaining;
  };
  const compare = componentInputComparator(shell, repoRoot, () => { remainingMs(); }, remainingMs, true);
  // Several service roles may use the same immutable build inputs. Keep
  // successful proofs only for this repository, owner and verification round.
  const availableCommits = new Set<string>();
  const unchangedInputs = new Set<string>();
  return { remainingMs, measurement, isComponentUnchangedSince: async (from, to, scope) => {
    remainingMs();
    const key = JSON.stringify([from, to, scope]);
    if (unchangedInputs.has(key)) return true;
    if (worktree) {
      for (const sha of [from, to]) {
        if (availableCommits.has(sha)) continue;
        await worktree.ensureCommitAvailable(repoRoot, sha, assertCurrent, remainingMs);
        availableCommits.add(sha);
      }
    }
    const unchanged = await compare(from, to, scope);
    if (unchanged) unchangedInputs.add(key);
    return unchanged;
  } };
}

/** 私有输入的一部分；公开事件只发等待原因，不发 registry 输出或认证细节。 */
export interface ArtifactAdmission {
  state: 'waiting' | 'ready';
  targetCommitSha: string;
  checkedAt: string;
  executorId?: string;
  reason?: ArtifactWaitReason;
  conflict?: ArtifactConflict;
  /** Only the controller populates this clock, bound to the original private intent. */
  conflictWait?: { since: number; checks: number; nextAt: number; receipt?: string };
  profileIds?: string[];
  artifacts: VerifiedDeploymentArtifact[];
}

function platformArchitecture(value: unknown): string | undefined {
  if (value === 'amd64' || value === 'x86_64') return 'amd64';
  if (value === 'arm64' || value === 'aarch64') return 'arm64';
  if (value === '386' || value === 'arm' || value === 'ppc64le' || value === 's390x') return value;
  return undefined;
}

function readJson(value: string): any {
  try { return JSON.parse(value); } catch { return undefined; }
}

type PullFailure = { reason: ArtifactWaitReason; signal?: 'registry-no-credentials'; conflict?: ArtifactConflict };

function classifyPullFailure(stdout: string, stderr: string, image: string): PullFailure {
  if (DOCKER_NO_BASIC_AUTH_CREDENTIALS.test(stderr.trimEnd() || stdout.trimEnd())) {
    return { reason: 'access-denied', signal: 'registry-no-credentials' };
  }
  const output = `${stderr}\n${stdout}`;
  // registry 明确拒绝与明确不存在分开；网络、超时、daemon等错误不得猜成镜像缺失。
  if (DOCKER_REGISTRY_DENIED.test(output)) return { reason: 'access-denied' };
  if (/manifest unknown|manifest not found|name unknown|not found: manifest/i.test(output)) return { reason: 'missing' };
  // Docker29/containerd uses this exact resolution diagnostic. Only match
  // the requested reference twice; unrelated "not found" stays unknown.
  if (output.trim().endsWith(`failed to resolve reference "${image}": ${image}: not found`)) return { reason: 'missing' };
  return { reason: 'verification-unavailable' };
}

/** 全部必需预构建角色检查通过才返回ready，共用引用只拉取和核验一次。 */
export async function inspectDeploymentArtifacts(
  shell: IShellExecutor, profiles: readonly BuildProfile[], targetCommitSha: string,
  assertCurrent: () => void = () => {},
  options: ArtifactInspectionOptions = {},
): Promise<ArtifactAdmission> {
  const target = targetCommitSha.toLowerCase();
  const measurement = options.measurement;
  const time = <T>(step: ArtifactVerificationStep, work: () => Promise<T>) => measurement ? measurement.time(step, work) : work();
  const checkedAt = new Date().toISOString();
  const required = profiles.filter(profile => profile.prebuiltImage && !profile.managedBuild && (options.inspectLocalArtifacts || !profile.localArtifact));
  const progress = new Map<string, VerifiedDeploymentArtifact>();
  const group = (items: Iterable<VerifiedDeploymentArtifact>) => {
    const grouped = new Map<string, VerifiedDeploymentArtifact>();
    for (const { profileIds, ...evidence } of items) {
      const key = JSON.stringify(evidence);
      const existing = grouped.get(key);
      if (existing) existing.profileIds.push(...profileIds);
      else grouped.set(key, { ...evidence, profileIds: [...profileIds] });
    }
    return [...grouped.values()];
  };
  const waiting = (reason: ArtifactWaitReason, profileIds?: string[], conflict?: ArtifactConflict): ArtifactAdmission => ({
    state: 'waiting', targetCommitSha: target, checkedAt, reason, profileIds,
    ...(conflict && { conflict }),
    artifacts: options.previousArtifacts ? group(progress.values()) : [],
  });
  if (!/^[0-9a-f]{40}$/.test(target)) return waiting('target-unresolved');
  for (const profile of required) {
    const image = profile.dockerImage?.trim();
    if (!image || image.includes('${')) return waiting('image-unresolved', [profile.id]);
  }
  if (!required.length) return { state: 'ready', targetCommitSha: target, checkedAt, artifacts: [] };
  const candidatesFor = (profile: BuildProfile) => {
    const primary = profile.dockerImage.trim();
    return [primary, ...normalizeFallbackImages(profile.fallbackImage).filter(image => image !== primary
      && !image.includes('${') && imageRepositoryOf(image) === imageRepositoryOf(primary))];
  };
  const primaryNeedsTarget = (profile: BuildProfile, primary: string) => !profile.localArtifact && !primary.includes('@sha256:');
  const candidates = new Map(required.map(profile => [profile.id, candidatesFor(profile)]));
  for (const profile of required) {
    const [primary, ...fallbacks] = candidates.get(profile.id)!;
    const prior = options.previousArtifacts?.find(item => item.profileIds.includes(profile.id) && item.requestedImage === primary
      && /^.+@sha256:[0-9a-f]{64}$/.test(item.image) && imageRepositoryOf(item.image) === imageRepositoryOf(primary)
      && (fallbacks.includes(item.selectedImage || '') || item.selectedImage === primary
        && (!primaryNeedsTarget(profile, primary) || item.revision === target)));
    if (prior) progress.set(profile.id, { ...prior, profileIds: [profile.id] });
  }
  const checkInspection = () => { assertCurrent(); options.remainingMs?.(); };
  const startCommand = async (command: string, timeout: number, executionLane: 'observation' | 'operation') => {
    assertCurrent();
    return shell.exec(command, { timeout: Math.min(timeout, options.remainingMs?.() ?? timeout), beforeStart: checkInspection, executionLane });
  };
  const exec = async (command: string, timeout = 30_000, executionLane: 'observation' | 'operation' = 'observation') => {
    const result = await startCommand(command, timeout, executionLane);
    checkInspection();
    return result;
  };
  // 实际Docker daemon平台，不能用Master进程或开发者电脑的架构代替执行器。
  const daemon = await time('daemon', () => exec("docker info --format '{{json .}}'")).catch(() => undefined);
  if (!daemon || daemon.exitCode) return waiting('verification-unavailable');
  const info = readJson(daemon.stdout);
  const arch = platformArchitecture(info?.Architecture);
  const system = info?.OSType;
  if (!arch || typeof system !== 'string' || !system) return waiting('verification-unavailable');
  const cache = configuredImageCacheGovernance();
  // Authorization precedes both the warm cache and any reservation. Reuse only
  // within this operation, including when several profiles name the same image.
  const grants = new Map<string, ReturnType<typeof authorizeRegistryImage>>();
  function grant(image: string) {
    let active = grants.get(image);
    if (!active) {
      active = authorizeRegistryImage(shell, options.registryStore, options.projectId, image,
        { beforeStart: checkInspection, timeout: options.remainingMs?.() }, options.registryRunId, measurement);
      grants.set(image, active);
    }
    return active;
  }
  const reused = new Map<string, ObservedImageMetadata>();
  if (cache && options.replayImages?.size) {
    // Only replay the exact GHCR artifact already serving this project. Managed
    // registry grants, mutable tags and other versions keep the normal pull path.
    const fixed = new Map<string, string>();
    for (const profile of required) {
      const image = profile.dockerImage;
      if (!options.replayImages.has(image) || profile.localArtifact || progress.has(profile.id)
        || !/^ghcr\.io\/[a-z0-9._/-]+(?::sha-[a-f0-9]{40})?@sha256:[a-f0-9]{64}$/.test(image)) continue;
      fixed.set(image, imageRepositoryOf(image) + image.slice(image.indexOf('@')));
      if (fixed.size === 16) break;
    }
    if (fixed.size) {
      const digests = [...new Set(fixed.values())];
      const checked = await time('reserve', () => cache.reuseDeploymentDigests(digests, checkInspection, options.remainingMs?.()))
        .catch(() => undefined);
      checkInspection();
      for (const [image, digest] of fixed) {
        const row = checked?.[digest];
        if (row?.RepoDigests?.length === 1 && row.RepoDigests[0] === digest) reused.set(image, row);
      }
    }
  }
  if (cache && options.roundPulls?.size) {
    const hints = new Map<string, string>();
    for (const profile of required) {
      const image = profile.dockerImage.trim();
      const digest = options.roundPulls.get(image);
      if (!progress.has(profile.id) && primaryNeedsTarget(profile, image) && image.endsWith(`:sha-${target}`) && digest) {
        // Batch reuse has no access hook. Managed images go through inspect below.
        if (options.registryStore && /^docker\.cnb\.cool\//i.test(image)) continue;
        hints.set(image, digest);
        if (hints.size === 16) break;
      }
    }
    if (hints.size) {
      const checked = await time('reserve', () => cache.reuseBatch(Object.fromEntries(hints), checkInspection, options.remainingMs?.()))
        .catch(() => undefined);
      checkInspection();
      for (const [image, digest] of hints) {
        const row = checked?.[image];
        if (row?.RepoDigests?.length === 1 && row.RepoDigests[0] === digest) reused.set(image, row);
      }
    }
  }
  type Inspection = (PullFailure & { absent?: boolean }) | { image: string; revision: string; platform: string; pendingLocal?: boolean };
  const inspections = new Map<string, Promise<Inspection>>();
  // Bound optional registry reads across all services. Stop on the first
  // inconclusive lookup. A later, required use of the same tag must still pull.
  let aliasLookups = 6;
  const missingAliases = new Set<string>();
  const inspect = (image: string, needsPull: boolean, exactTarget = false, fallback: 'none' | 'alias' | 'fallback' | 'digest' = 'none'): Promise<Inspection> => {
    const allowPendingFallback = fallback === 'alias' || fallback === 'fallback';
    const registryHint = fallback === 'digest';
    const key = JSON.stringify([image, needsPull, exactTarget, allowPendingFallback, registryHint]);
    const cached = inspections.get(key); if (cached) return cached;
    const promise = (async (): Promise<Inspection> => {
      let auth: Awaited<ReturnType<typeof grant>>;
      try { auth = await grant(image); }
      catch (error) {
        assertCurrent();
        if (error instanceof RegistryReadError && error.code === 'registry_missing') return { reason: 'missing' };
        if (error instanceof RegistryPolicyError && error.code === 'registry_scope_denied'
          || error instanceof RegistryReadError && error.code === 'registry_denied') return { reason: 'access-denied' };
        return { reason: 'verification-unavailable' };
      }
      checkInspection();
      if (fallback === 'alias' && auth === undefined && cache && options.projectId && options.remainingMs) {
        if (!missingAliases.has(image) && aliasLookups > 0 && options.remainingMs() >= 12_000) {
          aliasLookups--;
          const projectId = options.projectId;
          const missing = await time('inspect', () => cache.optionalAliasMissing(image, projectId, checkInspection))
            .catch(() => undefined);
          checkInspection();
          if (missing) missingAliases.add(image);
          else if (missing === undefined) aliasLookups = 0;
        }
        if (missingAliases.has(image)) {
          inspections.delete(key);
          return { reason: 'missing' };
        }
      }
      let pin: { token: string } | undefined;
      let confirmedImage = needsPull && (exactTarget || !allowPendingFallback && options.replayImages?.has(image))
        ? reused.get(image) : undefined;
      if (confirmedImage) measurement?.reuseImage();
      let pendingLocal = false;
      let pulled = false;
      const digestPinned = /^.+@sha256:[0-9a-f]{64}$/.test(image);
      const storagePinned = !needsPull && options.localStorageImageId &&
        (digestPinned || /^sha256:[0-9a-f]{64}$/.test(image));
      // This local image already belongs to the admitted deployment graph. Do
      // not issue another pull receipt in parallel startup; still verify Docker's
      // current identity, revision and platform against that graph.
      if (cache && !storagePinned && !confirmedImage) {
        const reuseRevision = options.retry && exactTarget && image.endsWith(`:sha-${target}`) ? target : undefined;
        try {
          // Only a configured same-repository fallback can use an independently
          // pinned local digest during a pending pull. It still needs the proof below.
          const args = [image, checkInspection, !needsPull, needsPull && !digestPinned, needsPull, reuseRevision] as const;
          const prepared = await time('reserve', () => allowPendingFallback ? cache.prepare(...args, true) : cache.prepare(...args));
          if (prepared.knownMissing) return { reason: 'missing' };
          if (prepared.awaitingPullResult) {
            measurement?.signal('pull-reservation-pending');
            return { reason: 'verification-unavailable' };
          }
          if (prepared.absent) return { reason: 'verification-unavailable', absent: true };
          if (prepared.token) pin = { token: prepared.token };
          confirmedImage = prepared.confirmedImage;
          pendingLocal = allowPendingFallback && !!confirmedImage;
          if (confirmedImage) measurement?.reuseImage();
        }
        catch (error) {
          assertCurrent();
          if (error instanceof ImageCacheBudgetError) measurement?.signal('image-budget');
          if (error instanceof ImageCachePullSlotLimitError) measurement?.signal('pull-slot-limit');
          return { reason: error instanceof ImageCacheBudgetError ? 'cache-budget' : 'verification-unavailable' };
        }
      }
      let failure: PullFailure | undefined;
      if (needsPull && cache && !confirmedImage) {
        if (!pin) return { reason: 'verification-unavailable' };
        const token = pin.token;
        measurement?.requestPull();
        let budgetChanged = false;
        const pull = await time('pull', () => cache.executePull(token, image, checkInspection, options.remainingMs, auth)).catch(error => {
          budgetChanged = error instanceof ImageCacheBudgetError;
          if (budgetChanged) measurement?.signal('image-budget');
          return undefined;
        });
        if (!pull?.recorded) {
          // A lost reply may follow a durable receipt. Only the host's single
          // token-specific settlement can recover it. Still validate the image below.
          const settled = await time('receipt', () => cache.settlePulls(token, true)).catch(() => []);
          const receipt = settled.length === 1 ? settled[0] : undefined;
          if (receipt?.outcome === 'success') {
            measurement?.succeedPull();
            confirmedImage = receipt.freshImage;
          } else if (receipt?.outcome === 'missing' || receipt?.outcome === 'access-denied') {
            failure = { reason: receipt.outcome };
            const signals = receipt.diagnostic?.signals;
            if (receipt.outcome === 'access-denied' && Array.isArray(signals) && signals.some(signal => signal?.code === 'registry-no-credentials')) {
              failure.signal = 'registry-no-credentials';
            }
          } else {
            measurement?.signal(receipt?.outcome === 'never-started' ? 'pull-never-started' : 'pull-result-unknown');
            assertCurrent(); return { reason: budgetChanged ? 'cache-budget' : 'verification-unavailable' };
          }
        } else {
          // The native receipt is durable. Try the fast path before rechecking
          // this caller's deadline. The scheduled pass can finish without it.
          if (pull.outcome === 'success') measurement?.succeedPull();
          const settlements = await time('receipt', () => cache.settlePulls(token)).catch(() => []);
          const settled = settlements.find(row => row.outcome === 'success');
          if (pull.outcome !== 'success') {
            failure = { reason: pull.outcome };
            if (pull.outcome === 'access-denied' && pull.signal === 'registry-no-credentials') failure.signal = pull.signal;
          } else if (!settled) {
            measurement?.signal('receipt-unconfirmed');
            assertCurrent();return { reason: 'verification-unavailable' };
          } else confirmedImage = settled.freshImage;
        }
        pin = undefined;
        pulled = !failure;
      } else if (needsPull && !cache) {
        measurement?.requestPull();
        const pull = await time('pull', () => pullRegistryImage(shell, image, auth,
          { store: options.registryStore, projectId: options.projectId, registryRunId: options.registryRunId },
          { timeout: Math.min(90_000, options.remainingMs?.() ?? 90_000), beforeStart: checkInspection, executionLane: 'operation' })).catch(() => undefined);
        if (!pull) { assertCurrent();return { reason: 'verification-unavailable' }; }
        if (pull.exitCode) failure = classifyPullFailure(pull.stdout, pull.stderr, image);
        else measurement?.succeedPull();
      }
      try { checkInspection(); }
      catch { assertCurrent(); return { reason: 'verification-unavailable' }; }
      if (failure) return failure;
      let metadata = confirmedImage;
      if (!metadata) {
        const inspection = await time('inspect', () => exec(`docker image inspect ${shellQuoteArg(image)}`)).catch(() => undefined);
        if (!inspection || inspection.exitCode) {
          assertCurrent();
          return { reason: 'verification-unavailable', absent: inspection?.stderr.trim().endsWith(`No such image: ${image}`) };
        }
        const parsed = readJson(inspection.stdout);
        metadata = Array.isArray(parsed) && parsed.length === 1 ? parsed[0] : undefined;
      }
      if (pin) {
        try { await time('receipt', () => cache!.confirm(pin!.token, assertCurrent)); }
        catch { assertCurrent(); measurement?.signal('receipt-unconfirmed'); return { reason: 'verification-unavailable' }; }
      }
      const digests = Array.isArray(metadata?.RepoDigests) ? metadata.RepoDigests : [];
      // The descriptor is only a hint. A stale or misattributed pull receipt
      // must not turn an unrelated image into proof for that repository digest.
      if (registryHint && !digests.includes(image)) {
        measurement?.signal('receipt-unconfirmed');
        return { reason: 'verification-unavailable' };
      }
      const revision = normalizeImageRevision(metadata?.Config?.Labels?.['org.opencontainers.image.revision']);
      const reject = (kind: ArtifactConflict['kind']): PullFailure => ({
        reason: kind === 'platform-different' ? 'platform-mismatch' : 'revision-mismatch',
        conflict: { kind, candidate: pendingLocal ? 'pending-local' : allowPendingFallback ? 'fallback' : 'primary', revision: revision || undefined,
          digest: digests.find(ref => typeof ref === 'string' && imageRepositoryOf(ref) === imageRepositoryOf(image)
            && /@sha256:[a-f0-9]{64}$/.test(ref))?.split('@')[1] },
      });
      if (!revision) return reject('revision-missing');
      if (exactTarget && revision !== target) return reject('revision-different');
      const imageArch = platformArchitecture(metadata?.Architecture);
      if (!imageArch || metadata?.Os !== system || imageArch !== arch) return reject('platform-different');
      // 核验本地内容ID，并保存OCI固定digest用于运行及版本台账；不保存可变tag。
      const immutable = metadata?.Id;
      if (typeof immutable !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(immutable)) return { reason: 'verification-unavailable' };
      if (storagePinned && immutable !== options.localStorageImageId) return { reason: 'verification-unavailable' };
      // 已按固定仓库digest查询并核验内容，保留可跨执行器取回的引用。
      const digest = digestPinned ? `${imageRepositoryOf(image)}@${image.split('@')[1]}`
        : !needsPull ? immutable : Array.isArray(metadata?.RepoDigests)
        ? metadata.RepoDigests.find((value: unknown) => typeof value === 'string' && /^.+@sha256:[0-9a-f]{64}$/.test(value)
          && imageRepositoryOf(value) === imageRepositoryOf(image)) : undefined;
      if (!digest) return { reason: 'verification-unavailable' };
      if (pulled && exactTarget && image.endsWith(`:sha-${target}`)) options.roundPulls?.set(image, digest);
      return { image: digest, revision, platform: `${system}/${arch}`, pendingLocal };
    })();
    inspections.set(key, promise); return promise;
  };
  // Check the blocker before reopening the other pinned digests. All prior
  // proofs are still rechecked on the path to ready, including platform and Git.
  const prioritize = (profile: BuildProfile) => profile.id === options.conflictProfileId ? -1
    : progress.has(profile.id) ? 0 : profile.id === options.retry?.profileId ? 1 : 2;
  for (const profile of [...required].sort((a, b) => prioritize(a) - prioritize(b))) {
    const allowed = candidates.get(profile.id)!;
    const primary = allowed[0], scope = normalizeBuildScope(profile.buildScope);
    let rejected: ArtifactConflict | undefined;
    const prove = async (result: Exclude<Inspection, { reason: ArtifactWaitReason }>, selectedImage: string) => {
      const proof = await time('compare', () => proveFallbackImage({ revision: result.revision, targetSha: target,
        buildScope: scope, isComponentUnchangedSince: options.isComponentUnchangedSince }));
      checkInspection();
      const { pendingLocal, ...metadata } = result;
      if (proof.accepted) progress.set(profile.id, { profileIds: [profile.id], requestedImage: primary, selectedImage, ...metadata,
        proof: proof.reason === 'exact-target' ? { kind: 'exact-target' } : { kind: 'component-unchanged', buildScope: scope! } });
      else rejected = {
        kind: proof.reason === 'missing-build-scope' ? 'scope-missing'
          : proof.reason === 'component-changed-or-unverifiable' ? 'inputs-different' : 'comparison-unavailable',
        candidate: pendingLocal ? 'pending-local' : selectedImage === primary ? 'primary' : 'fallback',
        revision: result.revision, digest: result.image.split('@')[1],
      };
      return proof.accepted;
    };
    try {
      const prior = progress.get(profile.id);
      if (prior) {
        const local = await inspect(prior.image, false);
        checkInspection();
        if ('reason' in local && local.reason === 'verification-unavailable' && !local.absent) return waiting(local.reason, [profile.id]);
        if (!('reason' in local) && local.image === prior.image && local.revision === prior.revision && local.platform === prior.platform
          && await prove(local, prior.selectedImage!)) continue;
        progress.delete(profile.id);
        rejected = undefined;
      }
      let allowFallback = false, lastReason: ArtifactWaitReason = 'missing';
      for (const [index, selectedImage] of allowed.entries()) {
        if (index && !allowFallback) break;
        const exactTarget = !index && primaryNeedsTarget(profile, primary);
        // Only after the exact SHA is missing, and only if another configured
        // same-repository candidate remains. Never fast-forward the last tag.
        const optionalAlias = index === 1 && allowed.length > 2 && !profile.localArtifact && !prior
          && !options.retry && !options.conflictProfileId && !options.replayImages?.size
          && !!scope && !!options.isComponentUnchangedSince && primary === imageRepositoryOf(primary) + ':sha-' + target;
        const result = await inspect(selectedImage, index > 0 || !profile.localArtifact, exactTarget,
          optionalAlias ? 'alias' : index ? 'fallback' : 'none');
        assertCurrent();
        if ('reason' in result) {
          // An optional alias cannot establish why the required primary is unavailable.
          if (index > 0 && result.reason === 'access-denied') continue;
          if (result.reason !== 'missing') {
            if (result.signal) measurement?.signal(result.signal);
            return waiting(result.reason, [profile.id], result.conflict);
          }
          if (!index) allowFallback = true;
          continue;
        }
        if (exactTarget && result.revision !== target) return waiting('revision-mismatch', [profile.id]);
        if (await prove(result, selectedImage)) break;
        // An overdue tag lookup can only prove the local digest. If it is
        // stale, resolve the current alias once, never starting a second tag
        // writer. The new digest goes through normal authorization, reservation,
        // receipt, platform and input checks before it can replace that hint.
        if (result.pendingLocal && cache && index > 0 && selectedImage.startsWith('ghcr.io/')) {
          measurement?.signal('pending-fallback-rejected');
          const fixed = await time('inspect', () => cache.pendingFallbackDigest(selectedImage, result.platform, options.projectId || '',
            checkInspection, options.remainingMs?.())).catch(() => undefined);
          checkInspection();
          if (fixed && fixed !== result.image && imageRepositoryOf(fixed) === imageRepositoryOf(selectedImage)
            && /^.+@sha256:[a-f0-9]{64}$/.test(fixed)) {
            measurement?.signal('registry-digest-rechecked');
            const live = await inspect(fixed, true, false, 'digest');
            checkInspection();
            if ('reason' in live) {
              if (live.reason !== 'missing' && live.reason !== 'access-denied') {
                return waiting(live.reason, [profile.id], live.conflict && { ...live.conflict, candidate: 'fallback' });
              }
            } else if (live.image === fixed && await prove(live, selectedImage)) break;
          }
        }
        lastReason = rejected?.kind === 'comparison-unavailable' ? 'verification-unavailable' : 'revision-mismatch';
      }
      if (!progress.has(profile.id)) return waiting(lastReason, [profile.id], rejected);
    } catch {
      assertCurrent();
      return waiting('verification-unavailable', [profile.id]);
    }
  }
  assertCurrent();
  return { state: 'ready', targetCommitSha: target, checkedAt, artifacts: group(progress.values()) };
}

/** Master独立证明远端回执的组件等价；布尔声明和远端传来的scope均不是信任根。 */
export async function verifyArtifactAdmission(profiles: readonly BuildProfile[], target: string, admission: ArtifactAdmission,
  compare: ArtifactInspectionOptions['isComponentUnchangedSince'], assertCurrent: () => void): Promise<boolean> {
  if (admission.state !== 'ready' || admission.targetCommitSha !== target || !Array.isArray(admission.artifacts)) return false;
  const required = profiles.filter(profile => profile.prebuiltImage && !profile.managedBuild && !profile.localArtifact);
  const roles = new Set(required.map(profile => profile.id));
  if (admission.artifacts.some(item => !Array.isArray(item?.profileIds) || !item.profileIds.length
    || new Set(item.profileIds).size !== item.profileIds.length || item.profileIds.some(role => !roles.has(role)))) return false;
  for (const profile of required) {
    const matches = admission.artifacts.filter(item => item.profileIds.includes(profile.id));
    if (matches.length !== 1) return false;
    const artifact = matches[0], selected = artifact.selectedImage || artifact.requestedImage;
    if (artifact.requestedImage !== profile.dockerImage || !normalizeImageRevision(artifact.revision)
      || !/^.+@sha256:[0-9a-f]{64}$/.test(artifact.image) || !/^linux\/(amd64|arm64|386|arm|ppc64le|s390x)$/.test(artifact.platform)
      || ![profile.dockerImage, ...normalizeFallbackImages(profile.fallbackImage)].includes(selected)
      || imageRepositoryOf(artifact.image) !== imageRepositoryOf(selected)
      || imageRepositoryOf(selected) !== imageRepositoryOf(profile.dockerImage)) return false;
    if (artifact.revision === target) {
      if (artifact.proof && artifact.proof.kind !== 'exact-target') return false;
      continue;
    }
    if (selected === profile.dockerImage && !profile.dockerImage.includes('@sha256:')) return false;
    const scope = normalizeBuildScope(profile.buildScope);
    if (!scope || artifact.proof?.kind !== 'component-unchanged'
      || JSON.stringify([...scope].sort()) !== JSON.stringify([...(normalizeBuildScope(artifact.proof.buildScope) || [])].sort())) return false;
    const proof = await proveFallbackImage({ revision: artifact.revision, targetSha: target, buildScope: scope, isComponentUnchangedSince: compare });
    assertCurrent(); if (!proof.accepted) return false;
  }
  assertCurrent(); return true;
}

function verifiedRuntimeImage(artifact: VerifiedDeploymentArtifact): string {
  // Docker 按 @digest 运行固定内容；提交标签只携带此前 OCI revision 已核验的身份。
  // 不从待发布目标或部署版本猜运行号，纯本机配置 ID 仍保持未知。
  const [repository, digest] = artifact.image.split('@');
  return digest && /^[0-9a-f]{40}$/.test(artifact.revision)
    ? `${repository.replace(/:[^/:]+$/, '')}:sha-${artifact.revision}@${digest}` : artifact.image;
}

/** 只在完整准入后物化本次已确认内容，原配置快照不被覆写。 */
export function admittedArtifactProfile(profile: BuildProfile, admission?: ArtifactAdmission): BuildProfile {
  if (!profile.prebuiltImage || profile.managedBuild || profile.localArtifact || !admission) return profile;
  if (admission.state !== 'ready') throw new Error('部署产物尚未完成核验');
  const artifact = admission.artifacts.find(item => item.profileIds.includes(profile.id)
    && [item.requestedImage, item.image, verifiedRuntimeImage(item)].includes(profile.dockerImage));
  if (!artifact) throw new Error('当前服务不在本次产物准入清单中');
  return { ...profile, dockerImage: verifiedRuntimeImage(artifact), localArtifact: true, fallbackImage: undefined,
    sourceFallbackProfile: undefined };
}
