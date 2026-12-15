import type { BuildProfile, DeployModeOverride } from '../types.js';

type ImageFields = { dockerImage?: unknown; image?: unknown };

export class DeployModeImageError extends Error {}

// Compose calls the mode selector "image". A direct JSON import can also leave
// this spelling in persisted profiles. Never inherit the source image when a
// prebuilt selector is present but unusable. Read-only paths include the whole
// fleet, so isolate invalid legacy data to the affected mode.
export function deployModeImage(mode: ImageFields, strict = false): string | undefined {
  const canonical = mode.dockerImage;
  const alias = Object.hasOwn(mode, 'image') ? mode.image : undefined;
  if (alias == null && (canonical == null || typeof canonical === 'string')) return canonical ?? undefined;
  if (alias != null && canonical != null && canonical !== alias) {
    if (strict) throw new DeployModeImageError('部署模式的 image 与 dockerImage 不一致，请只保留一个镜像引用');
    return '';
  }
  // Do not activate arbitrary previously ignored strings. Template expansion
  // still happens at deployment against the pinned commit and branch.
  if (typeof alias !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._/:@-]*$/.test(
    alias.replace(/\$\{CDS_(?:COMMIT_SHA|BRANCH_SLUG)\}/g, 'ref'),
  )) {
    if (strict) throw new DeployModeImageError('部署模式的 image 必须是有效的镜像引用或 CDS 镜像模板');
    return '';
  }
  return alias;
}

// Normalize at write boundaries only. Never mutate an active snapshot or a
// caller's nested objects. A profile without aliases stays on the fast path.
export function normalizeDeployModeImages(modes: BuildProfile['deployModes']): BuildProfile['deployModes'] {
  if (!modes) return modes;
  let normalized: Record<string, DeployModeOverride> | undefined;
  for (const [id, mode] of Object.entries(modes)) {
    if (!mode || !Object.hasOwn(mode, 'image')) {
      if (mode?.dockerImage != null && typeof mode.dockerImage !== 'string') deployModeImage(mode, true);
      continue;
    }
    const { image: _alias, ...next } = mode as DeployModeOverride & ImageFields;
    const dockerImage = deployModeImage(mode, true);
    normalized ??= { ...modes };
    normalized[id] = dockerImage === undefined ? next : { ...next, dockerImage };
  }
  return normalized ?? modes;
}
