import { createHash } from 'node:crypto';
import path from 'node:path';
import { JSON_SCHEMA, load } from 'js-yaml';
import type { BuildProfile, Project } from '../types.js';
import { deployModeImage } from './deploy-mode-image.js';

const store = 'cds-self-pnpm-store';
const repo = 'https://github.com/inernoro/prd_agent.git';

// Self's build command was upgraded separately from its approved Compose.
// Accept the three shipped pnpm installers only (9a44a1363, cd8ed51a0, 5a588516e).
const installers = new Set([
  'cc33a8067f504f193f5b2291ee6eda52c72684a08adfc1998c62f86ebf1b9e1e',
  '518b2ad12fc83b46d7fc81536e8cf9ed6579fd6882bca44afde0ac7fddcb4fbd',
  'fa36c443d7f675ec7a2159d2158a99b3e10bd0600b02e132accad87f5d514728',
]);
const officialInstaller = (command: unknown) => typeof command === 'string'
  && installers.has(createHash('sha256').update(command.trim()).digest('hex'));

function declaresSelfStore(text: string): boolean {
  if (typeof text !== 'string' || text.length > 64 * 1024) return false;
  try {
    const doc = load(text, { schema: JSON_SCHEMA }) as {
      'x-cds-project'?: { name?: string; repo?: string };
      services?: { cds?: { image?: string; command?: string; volumes?: string[]; 'x-cds-storage'?: unknown } };
      volumes?: Record<string, unknown>;
    };
    const self = doc?.services?.cds;
    return doc?.['x-cds-project']?.name === 'cds-self' && doc['x-cds-project'].repo === repo
      && Object.keys(doc.services || {}).length === 1 && Object.keys(doc.volumes || {}).length === 1
      && self?.image === 'node:20-slim' && officialInstaller(self.command)
      && self['x-cds-storage'] === undefined && doc.volumes?.[store] === null
      && Array.isArray(self.volumes) && self.volumes.length === 2
      && self.volumes[0] === '.:/repo' && self.volumes[1] === store + ':/pnpm/store';
  } catch {
    return false; // An unreadable historical template cannot establish provenance.
  }
}

/** Match a whole legacy Self declaration, never infer ownership from a target or
 * directory suffix. Before 35c87db2a the loader expanded this volume into a path.
 * Later imports retained its name. Neither variant needs a physical operation. */
export function isLegacySelfCache(profile: BuildProfile, project: Project | undefined, cacheRoots: readonly string[]): boolean {
  if (!project || project.id !== profile.projectId || project.slug !== 'cds-self'
    || project.gitRepoUrl !== repo || project.composeSource !== 'import-approved'
    || (project.githubRepoFullName && project.githubRepoFullName !== 'inernoro/prd_agent')
    || profile.id !== 'cds-cds-self' || profile.dockerImage !== 'node:20-slim'
    || profile.workDir !== '.' || profile.containerWorkDir !== '/repo' || profile.containerPort !== 9900
    || profile.env?.CDS_PREVIEW_INSTANCE !== '1' || profile.env.CDS_STORAGE_MODE !== 'json'
    || profile.managedBuild || profile.prebuiltImage || profile.staticWeb || profile.hotReload?.enabled
    || profile.entrypoint !== undefined || !officialInstaller(profile.command)
    || profile.cacheMounts?.length !== 1) return false;
  const modeCount = Object.keys(profile.deployModes || {}).length;
  const express = profile.deployModes?.express;
  if (modeCount && (modeCount !== 1 || !express
    || express.prebuilt !== true || express.command !== 'cd /app/cds && node dist/index.js'
    || deployModeImage(express) !== 'ghcr.io/inernoro/prd_agent/cds-preview:sha-${CDS_COMMIT_SHA}')) return false;
  const [mount] = profile.cacheMounts;
  if (mount.containerPath !== '/pnpm/store' || mount.storage !== undefined || mount.readOnly !== undefined
    || Object.keys(mount).some(key => !['kind', 'hostPath', 'containerPath'].includes(key))) return false;
  const named = mount.kind === 'volume' && mount.hostPath === store;
  const expanded = mount.kind === undefined && cacheRoots.some(root => path.isAbsolute(root) && mount.hostPath === path.join(root, store));
  return (named || expanded) && declaresSelfStore(project.composeYaml || '');
}
