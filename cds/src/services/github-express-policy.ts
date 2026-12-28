import type { BuildProfile, BuildProfileOverride, Project } from '../types.js';
import { deployModeImage } from './deploy-mode-image.js';

// The one enrolled project is version controlled. No HTTP field, user role,
// branch or CI payload can opt it out. CDS Self shares the repo, not the ID.
export function githubExpressLocked(project?: Project | null): boolean {
  return project?.id === 'prd-agent' && project.githubRepoFullName?.toLowerCase() === 'inernoro/prd_agent';
}

export const githubExpressConflict = {
  error: 'github_express_required',
  message: '项目已锁定 GitHub 极速版。只能运行本仓库对应服务的预构建镜像。请检查 GitHub Actions 和镜像回执，不能切换到本地构建。',
  requiredMode: 'express',
} as const;

export class GithubExpressError extends Error {
  readonly status = 409;
  readonly code = githubExpressConflict.error;
  constructor() { super(githubExpressConflict.message); }
}

function repository(id: string): string | undefined {
  // The server's published component name differs from its CDS profile.
  const component = /^([a-z0-9]+(?:-[a-z0-9]+)*)-prd-agent$/.exec(id)?.[1];
  if (!component) return undefined;
  return 'ghcr.io/inernoro/prd_agent/prdagent-' + (component === 'api' ? 'server' : component);
}

function tag(id: string, image?: string): string {
  const repo = repository(id);
  if (!repo || typeof image !== 'string' || !image.startsWith(repo)) return '';
  return image.slice(repo.length);
}

const pinned = /^:sha-[0-9a-f]{40}@sha256:[0-9a-f]{64}$/;
const template = ':sha-${CDS_COMMIT_SHA}';

// Only this exact template and this component may cross the literal-image boundary.
export function isExpressTemplate(id: string, image: string): boolean {
  return tag(id, image) === template;
}

export function validExpressOverride(override?: BuildProfileOverride): boolean {
  return (override?.activeDeployMode == null || override.activeDeployMode === 'express')
    && !override?.command && !override?.entrypoint && !override?.dockerImage;
}

export function validExpressDefaults(profiles: BuildProfile[], defaults?: Project['defaultDeployModes']): boolean {
  return !!defaults && profiles.every(p => defaults[p.id] === 'express')
    && Object.values(defaults).every(mode => mode === 'express');
}

function validFallbacks(id: string, value: BuildProfile['fallbackImage']): boolean {
  return value == null || (Array.isArray(value) ? value : [value]).every(f => {
    const suffix = tag(id, f);
    return suffix === ':branch-${CDS_BRANCH_SLUG}' || /^:branch-[a-zA-Z0-9_.-]+$/.test(suffix);
  });
}

// Compose declares selectors without choosing a mode. An omitted selection
// may inherit only a verified express contract. Never trust the source baseline,
// change a caller's input, or accept an explicit reset to the default mode.
export function expressBaseline(p: BuildProfile): BuildProfile {
  if (p.activeDeployMode !== undefined) return p;
  const mode = p.deployModes?.express;
  return mode?.prebuilt === true && !mode.command && !p.managedBuild && !p.entrypoint
    && tag(p.id, deployModeImage(mode)) === template ? { ...p, activeDeployMode: 'express' } : p;
}

export function assertExpressDefinition(original: BuildProfile): void {
  const p = expressBaseline(original);
  const mode = p.deployModes?.express;
  if (p.activeDeployMode !== 'express' || !mode || mode.prebuilt !== true || p.managedBuild
      || p.localArtifact || p.sourceFallbackProfile || p.entrypoint || mode.command
      || tag(p.id, deployModeImage(mode)) !== template
      || !validFallbacks(p.id, mode.fallbackImage ?? p.fallbackImage)) throw new GithubExpressError();
}

/** Require the resolved runtime contract too. A reusable deployment version
 * has no modes, and admission materializes a local, digest-pinned GHCR image. */
export function validExpressRuntime(p: BuildProfile): boolean {
  const suffix = tag(p.id, p.dockerImage);
  const fixed = pinned.test(suffix) || /^@sha256:[0-9a-f]{64}$/.test(suffix);
  return p.prebuiltImage === true && !p.managedBuild && !p.entrypoint && !p.command
    && (p.activeDeployMode === 'express' || (!p.activeDeployMode && fixed && !p.deployModes))
    && (fixed || (!p.localArtifact && (suffix === template || /^:sha-[0-9a-f]{40}$/.test(suffix))))
    && validFallbacks(p.id, p.fallbackImage);
}

/** Running evidence only. Never infer an actual deployment from a desired mode. */
export function hasExpressReceipt(p: BuildProfile, service?: {
  status: string; deployedImage?: string; deployedMode?: string; sourceCommitSha?: string;
}): boolean {
  return service?.status === 'running' && !service.deployedMode && !service.sourceCommitSha
    && p.activeDeployMode === 'express' && validExpressRuntime(p)
    && pinned.test(tag(p.id, service.deployedImage));
}
