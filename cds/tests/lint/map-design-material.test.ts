import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildFrameworkCodeTemplate } from '../../src/services/design-framework-template.js';
import { BUILTIN_FRAMEWORK_PROFILES, resolveFrameworkProfile } from '../../src/shared/design-framework-profile.js';
import type { DesignFramework } from '../../src/shared/design-workspace.js';

const tokens = JSON.parse(readFileSync(new URL('../../../.design/map-admin/tokens.json', import.meta.url), 'utf8'));
const framework: DesignFramework = {
  id: 'FW-MAP-ADMIN', projectId: 'prd-agent',
  versions: [{ version: 6, title: 'MAP', sourceCommit: 'fixture', at: '', by: 'fixture', material: { tokens } }],
};

describe('MAP 设计规范与 CDS 展示', () => {
  it('使用规范里的双主题颜色、字号和字重，同时保留移动端画板及主色顺序', () => {
    const profile = resolveFrameworkProfile(framework);
    expect(profile.customBoards).toContainEqual(expect.objectContaining({ no: '05', shortTitle: '移动端规范' }));
    expect(profile.palettes.primary[0].cssVar).toBe('--button-primary-bg');
    expect(profile.palettes.neutral[0].cssVar).toBe('--bg-base');
    const swatches = Object.values(profile.palettes).flat();
    expect(swatches).toHaveLength(tokens.colors.length);
    for (const row of tokens.colors) {
      const cssVar = row.cssVar ?? row.use.split(' · ')[0];
      expect(swatches.find(color => color.cssVar === cssVar)).toMatchObject({ lightHex: row.light, darkHex: row.dark });
    }
    expect(profile.typeScale.map(({ role, px, weight }) => ({ use: role, size: px, weight }))).toEqual(tokens.type);
  });

  it('预览徽标使用实色，生成的明暗模板使用分隔线和 MAP 自己的状态底色', () => {
    const { palettes } = resolveFrameworkProfile(framework);
    expect(palettes.primary[1]).toMatchObject({ cssVar: '--accent-primary', lightHex: expect.stringMatching(/^#[\da-f]{6}$/i) });
    expect(palettes.neutral[2].cssVar).toBe('--border-faint');
    const template = buildFrameworkCodeTemplate(framework.projectId, { frameworks: [framework] }, { frameworkId: framework.id });
    const css = template.codeFramework.tokensCss;
    for (const theme of ['lightHex', 'darkHex'] as const) {
      expect(css).toContain(`--fw-border: ${palettes.neutral[2][theme]};`);
    }
    const statuses = BUILTIN_FRAMEWORK_PROFILES[framework.id].semanticColors;
    for (const [index, name] of ['ok', 'warn'].entries()) {
      for (const key of ['softLightHex', 'softDarkHex'] as const) {
        expect(palettes.semantic[index][key]).toBe(statuses[index][key]);
        expect(css).toContain(`--fw-${name}-soft: ${statuses[index][key]};`);
      }
    }
  });

  it('显式定义的历史色板和排版优先于同版默认值，未指定的字段沿用材料', () => {
    const revision = framework.versions[0];
    const neutral = [{ cssVar: '--bg-base', lightHex: '#eeeeee', darkHex: '#111111' }];
    const typeScale = [{ role: '正文', px: 16, weight: 500 }];
    const profile = resolveFrameworkProfile(framework, {
      ...revision, version: 5, material: { tokens: { ...tokens, profile: { palettes: { neutral }, typeScale } } },
    });
    expect(profile.neutralColors).toEqual(neutral);
    expect(profile.palettes.neutral).toEqual(neutral);
    expect(profile.typeScale).toEqual(typeScale);
    expect(profile.primaryColors[0].cssVar).toBe('--button-primary-bg');
  });
});
