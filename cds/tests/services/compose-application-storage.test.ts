import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { load } from 'js-yaml';
import { parseCdsCompose, toCdsCompose } from '../../src/services/compose-parser.js';
import { resolveEffectiveProfile } from '../../src/services/container.js';
import { assertProfileStorageBoundary } from '../../src/services/deployment-storage-boundary.js';
import { profileStoragePlan, renderStoragePlan, withRuntimeTmpfs } from '../../src/services/deployment-storage-plan.js';
import { SOURCE_STAGING_TARGET, withWritableSourceLayer } from '../../src/services/source-workspace.js';
import { deploymentNeedsSourceCheckout } from '../../src/services/worktree.js';
import type { BranchEntry } from '../../src/types.js';

const branch: BranchEntry = {
  id: 'feature', projectId: 'test', branch: 'feature', githubCommitSha: 'a'.repeat(40),
  worktreePath: '/checkout', status: 'idle', services: {}, createdAt: '2026-12-15',
};

describe.each([
  { file: 'cds/cds-compose.selfhost.yml', apps: ['cds'], express: true },
  { file: 'cds-compose.yml', apps: ['api', 'admin', 'llmgw', 'llmgw-serve', 'llmgw-web', 'design-opendesign'], express: true },
  { file: 'cds/cds-compose.yaml', apps: ['api', 'admin'], express: false },
])('$file 应用存储', ({ file, apps, express }) => {
  const source = readFileSync(new URL('../../../' + file, import.meta.url), 'utf8');
  const profiles = parseCdsCompose(source)!.buildProfiles.map(p => ({ ...p, projectId: branch.projectId }));

  it('导入后逐模式执行存储检查，源码使用只读快照，预构建无需检出或挂载缓存', () => {
    expect(profiles.map(p => p.id)).toEqual(expect.arrayContaining(apps));
    for (const profile of profiles) {
      const modes = Object.keys(profile.deployModes ?? {});
      if (express) expect(modes).toContain('express');
      for (const mode of [undefined, ...modes]) {
        const effective = resolveEffectiveProfile({ ...profile, activeDeployMode: mode }, branch);
        const prebuilt = mode === 'express' || profile.id === 'design-opendesign';
        expect(!!effective.prebuiltImage).toBe(prebuilt);
        assertProfileStorageBoundary(effective, branch.worktreePath);
        const plan = withWritableSourceLayer(withRuntimeTmpfs(profileStoragePlan(branch, effective, {})));
        expect(deploymentNeedsSourceCheckout([effective])).toBe(!prebuilt);
        expect(plan.mounts.map(m => m.purpose)).toEqual(prebuilt ? ['ephemeral'] : ['source', 'ephemeral']);
        if (!prebuilt) expect(plan.mounts[0]).toMatchObject({
          readOnly: true, target: SOURCE_STAGING_TARGET, workspaceTarget: effective.containerWorkDir,
        });
        expect(renderStoragePlan(plan).join(' ')).not.toMatch(/pnpm\/store|\.nuget\/packages/);
      }
    }
  });

  it('保留原有数据库卷，源码配置导出再导入也不生成共享缓存', () => {
    const yaml = load(source) as { volumes?: object; services: Record<string, { volumes?: string[] }> };
    if (apps.includes('api')) {
      expect(yaml.services.mongodb.volumes).toEqual(['mongodb-data:/data/db']);
      expect(yaml.services.redis.volumes).toEqual(['redis-data:/data']);
      const api = profiles.find(p => p.id === 'api')!;
      expect(api).toMatchObject({ workDir: '.', containerWorkDir: '/repo', env: { Changelog__RootPath: '/repo' } });
      expect(api.command).toContain('cd prd-api &&');
    }
    expect(Object.keys(yaml.volumes ?? {}).sort()).toEqual(apps.includes('api') ? ['mongodb-data', 'redis-data'] : []);
    const sourceProfiles = profiles.filter(p => !p.prebuiltImage);
    const roundTrip = parseCdsCompose(toCdsCompose(sourceProfiles, {}, [], []))!.buildProfiles;
    expect(roundTrip.map(p => p.id)).toEqual(sourceProfiles.map(p => p.id));
    expect(roundTrip.flatMap(p => p.cacheMounts ?? [])).toEqual([]);
  });
});
