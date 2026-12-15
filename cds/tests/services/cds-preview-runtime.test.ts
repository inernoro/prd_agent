import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseCdsCompose, toCdsCompose } from '../../src/services/compose-parser.js';
import { normalizeDeployModeImages } from '../../src/services/deploy-mode-image.js';
import { resolveEffectiveProfile } from '../../src/services/container.js';
import type { BranchEntry } from '../../src/types.js';
import { CDS_SKILL_KEYS } from '../../src/shared/agent-setup.js';
import { decideProjectScope, resolveProjectScope } from '../../src/services/project-scope.js';

describe('CDS Self 预构建预览契约', () => {
  it('导入真实 compose 后能按精确 SHA 解析隔离运行模式', () => {
    const parsed = parseCdsCompose(fs.readFileSync(path.resolve('cds-compose.selfhost.yml'), 'utf8'))!;
    const profile = parsed.buildProfiles.find((item) => item.id === 'cds')!;
    expect(Object.keys(parsed.envMeta!)).toEqual(['CDS_PREVIEW_USERNAME', 'CDS_PREVIEW_PASSWORD']);
    expect(parsed.envMeta!.CDS_PREVIEW_PASSWORD.kind).toBe('required');
    const branch = { id: 'self-feature', branch: 'feature/classifications', githubCommitSha: 'a'.repeat(40),
      profileOverrides: { cds: { activeDeployMode: 'express' } } } as unknown as BranchEntry;
    const effective = resolveEffectiveProfile(profile, branch);
    expect(effective.prebuiltImage).toBe(true);
    expect(effective.dockerImage).toBe(`ghcr.io/inernoro/prd_agent/cds-preview:sha-${'a'.repeat(40)}`);
    expect(effective.command).toBe('cd /app/cds && node dist/index.js');
    expect(effective.env).toMatchObject({ CDS_PREVIEW_INSTANCE: '1', CDS_STORAGE_MODE: 'json', CDS_REPO_ROOT: '/app' });
    const inputs = ['cds/**', '.github/workflows/cds-prebuilt.yml', ...CDS_SKILL_KEYS.map(key => `.claude/skills/${key}/**`)];
    expect(profile.buildScope).toEqual([inputs[0], 'cds-instances.json', ...inputs.slice(1)]);
    expect(effective.buildScope).toEqual(inputs);
    expect(decideProjectScope(resolveProjectScope(parsed.buildProfiles), ['cds-instances.json']).matched).toBe(true);
    for (const key of CDS_SKILL_KEYS) {
      expect(decideProjectScope(resolveProjectScope(parsed.buildProfiles), [`.claude/skills/${key}/SKILL.md`]).matched).toBe(true);
    }
  });
});

describe('部署模式的镜像字段', () => {
  const source = fs.readFileSync(path.resolve('cds-compose.selfhost.yml'), 'utf8');
  const branch = {
    id: 'self-test', branch: 'feature/test', githubCommitSha: 'a'.repeat(40), ciTargetSha: 'b'.repeat(40),
    profileOverrides: { cds: { dockerImage: null, activeDeployMode: 'express' } },
  } as unknown as BranchEntry;
  const profile = parseCdsCompose(source)!.buildProfiles.find(item => item.id === 'cds')!;
  const { dockerImage, ...fields } = profile.deployModes!.express;
  const legacy = { ...profile, deployModes: { express: { ...fields, image: dockerImage } } };
  const expected = 'ghcr.io/inernoro/prd_agent/cds-preview:sha-' + branch.ciTargetSha;

  it('存量 JSON 只有 image 时从极速模式选图，不取源码基础镜像，保留目标 SHA 和环境', () => {
    const before = structuredClone(legacy);
    expect(resolveEffectiveProfile(legacy, branch)).toEqual(expect.objectContaining({
      dockerImage: expected, prebuiltImage: true, containerPort: 9900, command: 'cd /app/cds && node dist/index.js',
    }));
    expect(resolveEffectiveProfile(legacy, branch, { preserveImageTemplates: true }).dockerImage).toBe(dockerImage);
    expect(resolveEffectiveProfile(legacy).dockerImage).toBe('node:20-slim');
    expect(legacy).toEqual(before);
  });

  it('存量 JSON 经 Compose 往返及导入后仍使用同一目标镜像', () => {
    const yaml = toCdsCompose([legacy], {}, [], []);
    const reloaded = parseCdsCompose(yaml)!.buildProfiles.find(item => item.id === 'cds')!;
    expect(resolveEffectiveProfile(reloaded, branch).dockerImage).toBe(expected);
    expect(reloaded.deployModes!.express).not.toHaveProperty('image');
    expect(normalizeDeployModeImages(profile.deployModes)).toBe(profile.deployModes);
    expect(normalizeDeployModeImages({ express: { ...legacy.deployModes.express, dockerImage } })).toEqual(profile.deployModes);
    expect(parseCdsCompose(source.replace('image: "ghcr.io/', 'dockerImage: "ghcr.io/'))!
      .buildProfiles[0].deployModes!.express.dockerImage).toBe(dockerImage);
  });

  it('冲突拒绝导入，读取时不让单个旧模式中断其他分支', () => {
    const bad = { ...profile, deployModes: { express: { ...legacy.deployModes.express, dockerImage: 'other:tag' } } };
    expect(() => normalizeDeployModeImages(bad.deployModes)).toThrow('不一致');
    expect(() => parseCdsCompose(source.replace('image: "ghcr.io/', 'dockerImage: other:tag\n      image: "ghcr.io/'))).toThrow('不一致');
    expect(resolveEffectiveProfile(bad, branch).dockerImage).toBe('');
    expect(resolveEffectiveProfile(profile, branch).dockerImage).toBe(expected);
  });

  it.each(['', '-wrong', 'image:tag extra', 'repo:${OTHER}', 'repo:tag\nnext', 42])('不激活非法别名 %j', image => {
    const invalid = { ...legacy, deployModes: { express: { ...fields, image } } };
    expect(() => normalizeDeployModeImages(invalid.deployModes)).toThrow('镜像引用');
    expect(resolveEffectiveProfile(invalid, branch).dockerImage).toBe('');
  });
});
