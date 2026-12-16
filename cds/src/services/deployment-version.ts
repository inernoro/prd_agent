import crypto from 'node:crypto';
import type {
  BranchEntry,
  BuildProfile,
  DeploymentVersion,
  DeploymentVersionProfile,
} from '../types.js';
import type { StateService } from './state.js';
import { resolveEffectiveProfile } from './container.js';
import { selectDefaultRollbackVersion } from './deployment-version-selection.js';

export interface CreateDeploymentVersionInput {
  projectId: string;
  branchId: string;
  commitSha: string;
  configHash: string;
  profiles: BuildProfile[];
  branch: BranchEntry;
  createdByRunId: string;
  migrations?: DeploymentVersion['migrations'];
  capabilities?: DeploymentVersion['capabilities'];
}

export class DeploymentVersionService {
  constructor(
    private readonly stateService: StateService,
    private readonly now: () => Date = () => new Date(),
  ) {}

  computeConfigHash(profiles: BuildProfile[], effectiveEnv: Record<string, string>): string {
    return computeDeploymentConfigHash(profiles, effectiveEnv);
  }

  create(input: CreateDeploymentVersionInput): DeploymentVersion {
    const versionProfiles = input.profiles.map((profile) => this.captureProfile(profile, input.branch));
    const identity = {
      projectId: input.projectId,
      branchId: input.branchId,
      commitSha: input.commitSha,
      configHash: input.configHash,
      profiles: versionProfiles,
      migrations: input.migrations || [],
      capabilities: input.capabilities || [],
    };
    const id = `dv_${sha256(stableStringify(identity)).slice(0, 24)}`;
    const existing = this.stateService.getDeploymentVersion(id);
    if (existing) return existing;
    return this.stateService.addDeploymentVersion({
      id,
      ...identity,
      createdByRunId: input.createdByRunId,
      createdAt: this.now().toISOString(),
    });
  }

  get(id: string): DeploymentVersion | undefined {
    return this.stateService.getDeploymentVersion(id);
  }

  list(filters: { projectId?: string; branchId?: string; commitSha?: string } = {}): DeploymentVersion[] {
    return this.stateService.getDeploymentVersions(filters);
  }

  resolveRollbackTarget(branchId: string, requestedVersionId?: string): DeploymentVersion | undefined {
    const branch = this.stateService.getBranch(branchId);
    if (!branch) return undefined;
    const versions = this.stateService.getDeploymentVersions({ branchId });
    if (requestedVersionId) return versions.find((version) => version.id === requestedVersionId);
    return selectDefaultRollbackVersion(versions, branch.currentVersionId);
  }

  findReusable(input: {
    projectId: string;
    branchId: string;
    commitSha: string;
    configHash: string;
  }): DeploymentVersion | undefined {
    return this.stateService.getDeploymentVersions({
      projectId: input.projectId,
      branchId: input.branchId,
      commitSha: input.commitSha,
    }).find((version) =>
      version.configHash === input.configHash
      && version.profiles.length > 0
      && version.profiles.every((profile) => profile.reusable),
    );
  }

  assertReusable(version: DeploymentVersion): void {
    const blocked = version.profiles.filter((profile) => !profile.reusable);
    if (blocked.length === 0) return;
    throw new Error(blocked.map((profile) =>
      `${profile.profileId}: ${profile.reuseBlockedReason || '产物不可复用'}`,
    ).join('; '));
  }

  materializeProfiles(version: DeploymentVersion, currentProfiles: BuildProfile[], branch: BranchEntry): BuildProfile[] {
    this.assertReusable(version);
    return version.profiles.map((snapshot) => {
      const current = currentProfiles.find((profile) => profile.id === snapshot.profileId);
      if (!current) {
        throw new Error(`当前项目缺少版本所需构建配置: ${snapshot.profileId}`);
      }
      const effective = resolveEffectiveProfile(current, branch);
      return {
        ...current,
        // 版本不持久化环境明文；运行时仍使用本次受理的分支配置，不能退回项目基线库。
        // 镜像、命令等产物契约继续由下面的版本快照固定，不重新套用当前部署模式。
        env: effective.env,
        resources: effective.resources,
        name: snapshot.name,
        dockerImage: snapshot.artifactImage,
        buildScope: snapshot.buildScope ? [...snapshot.buildScope] : undefined,
        staticWeb: snapshot.staticWeb ? structuredClone(snapshot.staticWeb) : undefined,
        command: snapshot.runtimeCommand,
        containerPort: snapshot.containerPort,
        containerWorkDir: snapshot.containerWorkDir,
        pathPrefixes: snapshot.pathPrefixes,
        subdomain: snapshot.subdomain,
        webEntry: snapshot.webEntry,
        dependsOn: snapshot.dependsOn,
        readinessProbe: snapshot.readinessProbe,
        startupSignal: snapshot.startupSignal,
        activeDeployMode: snapshot.deployedMode,
        // 历史产物已物化，不能再让当前模式定义或热更新覆写镜像与启动命令。
        deployModes: undefined,
        hotReload: undefined,
        prebuiltImage: true,
        // A local prebuilt is still inspected against its OCI revision and storage
        // image ID on each start. Never infer local availability from a past tag.
        localArtifact: snapshot.artifactKind === 'managed-image' || (
          effective.prebuiltImage === true && !effective.managedBuild && effective.localArtifact === true
          && effective.dockerImage === snapshot.artifactImage
        ),
        managedBuild: undefined,
        fallbackImage: undefined,
        sourceFallbackProfile: undefined,
      };
    });
  }

  private captureProfile(profile: BuildProfile, branch: BranchEntry): DeploymentVersionProfile {
    const service = branch.services[profile.id];
    const artifactImage = service?.deployedImage || profile.dockerImage;
    const actualMode = service?.deployedMode ?? profile.activeDeployMode ?? '';
    const managedArtifact = !!profile.managedBuild || (profile.prebuiltImage === true && /^sha256:[0-9a-f]{64}$/i.test(artifactImage));
    const reusable = (profile.prebuiltImage === true || managedArtifact) && isImmutableImageReference(artifactImage);
    return {
      profileId: profile.id,
      name: profile.name,
      artifactImage,
      buildScope: profile.buildScope ? [...profile.buildScope] : undefined,
      staticWeb: profile.staticWeb ? structuredClone(profile.staticWeb) : undefined,
      artifactKind: reusable ? (managedArtifact ? 'managed-image' : 'prebuilt-image') : 'legacy-runtime',
      reusable,
      reuseBlockedReason: reusable
        ? undefined
        : profile.prebuiltImage === true || managedArtifact
          ? '实际镜像不是 digest 或 sha-* 不可变引用'
          : 'legacy compose/source 将构建与启动写在同一 command，需 managed build/start 契约后才能复用',
      runtimeCommand: profile.managedBuild?.startCommand || profile.command,
      containerPort: profile.containerPort,
      containerWorkDir: profile.containerWorkDir,
      pathPrefixes: profile.pathPrefixes,
      subdomain: profile.subdomain,
      webEntry: profile.webEntry,
      dependsOn: profile.dependsOn,
      readinessProbe: profile.readinessProbe,
      startupSignal: profile.startupSignal,
      deployedMode: actualMode,
    };
  }
}

/** 部署输入与本地产物共用配置身份，敏感环境值只进入摘要。 */
export function computeDeploymentConfigHash(profiles: BuildProfile[], effectiveEnv: Record<string, string>): string {
  const normalizedProfiles = profiles.map((profile) => ({
    id: profile.id,
    name: profile.name,
    dockerImage: profile.dockerImage,
    command: profile.command || '',
    workDir: profile.workDir,
    containerWorkDir: profile.containerWorkDir || '',
    containerPort: profile.containerPort,
    env: profile.env || {},
    pathPrefixes: profile.pathPrefixes || [],
    subdomain: profile.subdomain || '',
    webEntry: profile.webEntry || null,
    dependsOn: profile.dependsOn || [],
    readinessProbe: profile.readinessProbe || null,
    startupSignal: profile.startupSignal || '',
    activeDeployMode: profile.activeDeployMode || '',
    prebuiltImage: profile.prebuiltImage === true,
    entrypoint: profile.entrypoint,
    resources: profile.resources || null,
    managedBuild: profile.managedBuild || null,
    buildScope: profile.buildScope,
    staticWeb: profile.staticWeb,
    cacheMounts: profile.cacheMounts,
    buildTimeout: profile.buildTimeout,
    role: profile.role,
    calls: profile.calls,
    hotReload: profile.hotReload,
    localArtifact: profile.localArtifact,
    fallbackImage: profile.fallbackImage,
    sourceFallbackProfile: profile.sourceFallbackProfile,
    dbScope: profile.dbScope,
    dbInit: profile.dbInit,
    deployModes: profile.deployModes,
  })).sort((left, right) => left.id.localeCompare(right.id));
  return sha256(stableStringify({ profiles: normalizedProfiles, effectiveEnv }));
}

export function isImmutableImageReference(image: string): boolean {
  const normalized = image.trim();
  return /^sha256:[0-9a-f]{64}$/i.test(normalized)
    || /@sha256:[0-9a-f]{64}$/i.test(normalized)
    || /:sha-[0-9a-f]{7,40}$/i.test(normalized);
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, child]) => child !== undefined)
      .sort(([left], [right]) => left.localeCompare(right));
    return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${stableStringify(child)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}
