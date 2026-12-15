import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BuildProfile, CacheMount, Project } from '../../src/types.js';
import { isLegacySelfCache } from '../../src/services/legacy-self-cache.js';
import { resolveEffectiveProfile } from '../../src/services/container.js';
import { assertProfileStorageBoundary } from '../../src/services/deployment-storage-boundary.js';
import { StateService } from '../../src/services/state.js';
import { deploymentNeedsSourceCheckout } from '../../src/services/worktree.js';

const repo = 'https://github.com/inernoro/prd_agent.git';
const store = 'cds-self-pnpm-store';
const target = '/pnpm/store';
const installer = 'cd cds && corepack enable && corepack prepare pnpm@10.28.2 --activate && pnpm config set store-dir /pnpm/store && pnpm install --frozen-lockfile && pnpm build && cd web && pnpm install --frozen-lockfile && pnpm build && cd .. && node dist/index.js';
const updated = installer.replace('pnpm install', '( [ -x node_modules/.bin/tsc ] || rm -rf node_modules ) && pnpm install')
  .replace('cd web && pnpm install', 'cd web && ( [ -x node_modules/.bin/vite ] || rm -rf node_modules ) && pnpm install');
const project: Project = {
  id: 'p', slug: 'cds-self', name: 'Self', kind: 'git', gitRepoUrl: repo, createdAt: '2026-07-15', updatedAt: '2026-07-15',
  composeSource: 'import-approved',
  composeYaml: `x-cds-project: {name: cds-self, repo: "${repo}"}
services:
  cds:
    image: node:20-slim
    command: ${installer}
    volumes: [".:/repo", "${store}:${target}"]
volumes:
  ${store}:
`,
};
const legacy = (hostPath: string): CacheMount => ({ hostPath, containerPath: target });
const named: CacheMount = { ...legacy(store), kind: 'volume' };
function profile(...mounts: CacheMount[]): BuildProfile {
  return {
    id: 'cds-cds-self', projectId: 'p', name: 'cds', dockerImage: 'node:20-slim', command: updated,
    containerPort: 9900, workDir: '.', containerWorkDir: '/repo', cacheMounts: mounts,
    env: { CDS_PREVIEW_INSTANCE: '1', CDS_STORAGE_MODE: 'json' },
    deployModes: { express: { label: '极速版', command: 'cd /app/cds && node dist/index.js', prebuilt: true,
      image: 'ghcr.io/inernoro/prd_agent/cds-preview:sha-${CDS_COMMIT_SHA}' } } as BuildProfile['deployModes'],
  };
}

describe('retire the CDS Self compiler cache only when both import and active declaration match', () => {
  let root: string, checkout: string, base: string, file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cds-self-cache-'));
    checkout = path.join(root, 'prd_agent');
    base = path.join(checkout, '.cds-cache', 'prd-agent');
    file = path.join(root, 'state.json');
    vi.stubEnv('CDS_CACHE_BASE', path.join(root, 'new-cache-base'));
  });
  afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(root, { recursive: true, force: true }); });

  function seed(p: BuildProfile, extra = {}) {
    const state = new StateService(file, checkout);
    state.load();
    fs.writeFileSync(file, JSON.stringify({ ...state.getState(), projects: [project], buildProfiles: [p], ...extra }));
  }

  it.each(['expanded', 'volume'])('cold-start migration is durable and idempotent for %s', async kind => {
    const original = kind === 'expanded' ? legacy(path.join(base, store)) : named;
    const sentinel = path.join(base, store, 'sentinel');
    fs.mkdirSync(path.dirname(sentinel), { recursive: true });
    fs.writeFileSync(sentinel, 'retain');
    const old = legacy('previous');
    seed({ ...profile(original), retiredCatalogCacheMounts: [old] });
    for (let i = 0; i < 2; i++) {
      const state = new StateService(file, checkout);
      state.load();
      const p = state.getBuildProfile('cds-cds-self')!;
      expect(p.cacheMounts).toEqual([]);
      expect(p.retiredCatalogCacheMounts).toEqual([old, original]);
      expect(state.getProject('p')?.composeYaml).toBe(project.composeYaml);
      const express = resolveEffectiveProfile({ ...p, activeDeployMode: 'express' });
      expect(express.prebuiltImage).toBe(true);
      expect(deploymentNeedsSourceCheckout([express])).toBe(false);
      expect(deploymentNeedsSourceCheckout([p])).toBe(true);
      for (const candidate of [p, express]) assertProfileStorageBoundary(candidate, checkout);
      await state.flush();
    }
    expect(fs.readFileSync(sentinel, 'utf8')).toBe('retain');
    expect(fs.existsSync(path.join(root, 'new-cache-base'))).toBe(false);
  });

  it('leaves custom cache, user binds, ambiguous and retained data declarations untouched', () => {
    const generated = legacy(path.join(base, store));
    const raw = profile(generated);
    expect(isLegacySelfCache(raw, project, [base])).toBe(true);
    const unknown = [
      profile({ ...generated, kind: 'bind' }), profile({ ...generated, readOnly: false }), profile({ ...named, readOnly: true }),
      profile({ ...named, storage: { purpose: 'persistent' } as CacheMount['storage'] }),
      profile({ ...generated, containerPath: '/data' }), profile(legacy('/foreign' + generated.hostPath)),
      profile(legacy(base + '/other/../' + store)), profile(legacy('/data/cds/another/cache/' + store)),
      profile({ ...generated, kind: 'volume' }), profile({ ...named, hostPath: 'user-cache' }), profile(named, generated),
      { ...raw, command: 'custom' }, { ...raw, entrypoint: 'custom' }, { ...raw, env: {} }, { ...raw, id: 'other' }, { ...raw, projectId: 'other' },
      { ...raw, deployModes: { express: { label: 'custom', command: 'node custom.js' } } },
    ];
    for (const candidate of unknown) expect(isLegacySelfCache(candidate, project, [base])).toBe(false);
    for (const change of [{ slug: 'other' }, { gitRepoUrl: 'another' }, { githubRepoFullName: 'fork/repo' }, { composeSource: 'manual-edit' as const },
      { composeYaml: project.composeYaml!.replace('services:', 'services:\n  other: {}') },
      { composeYaml: '[' }, { composeYaml: project.composeYaml!.replace(':/pnpm/store', ':/other') },
      { composeYaml: project.composeYaml!.replace('    image:', '    x-cds-storage: {}\n    image:') },
      { composeYaml: project.composeYaml!.trim() + ' {external: true}' }]) {
      expect(isLegacySelfCache(raw, { ...project, ...change }, [base])).toBe(false);
    }
  });

  it.each(['birth', 'published', 'publication'])('preserves original digest for %s private storage', async stage => {
    const target = { kind: 'profile', projectId: project.id, serviceId: 'cds-cds-self', branchId: 'b' };
    const binding = { target, declarationDigest: 'held' };
    seed(profile(named), stage === 'birth' ? { storageBirths: { key: { binding: { ...target, scope: 'branch-private' } } } }
      : stage === 'published' ? { profileStorageBindings: { key: binding } }
      : { profileStoragePublications: { key: { binding } } });
    const state = new StateService(file, checkout);
    state.load();
    expect(state.getBuildProfile(target.serviceId)?.cacheMounts).toEqual([named]);
    expect(state.getBuildProfile(target.serviceId)?.retiredCatalogCacheMounts).toBeUndefined();
    await state.flush();
  });
});
