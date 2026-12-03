import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/** MAP 设计标准（.design/map-admin）是唯一一份。这里守住它和正式代码、常驻规则、技能之间不各写各的。 */
const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (file: string) => readFileSync(path.join(repo, file), 'utf8');
const idsIn = (text: string) => [...new Set(text.match(/R-\d{2}/g) ?? [])].sort();
const rules = read('.design/map-admin/rules.md');
const defined = [...rules.matchAll(/^\| (R-\d{2}) \| (.+?) \| (.+?) \|$/gm)].map(([, id, , method]) => ({ id, method }));

describe('MAP 设计标准', () => {
  it('颜色、圆角和骨架图与正式样式一致', () => {
    const script = path.join(repo, '.claude/skills/map-design/scripts/framework.mjs');
    expect(() => execFileSync(process.execPath, [script, '--check'], { encoding: 'utf8', stdio: 'pipe' })).not.toThrow();
  });

  it('规则编号不重复，每条写明自动还是人工检查', () => {
    expect(defined.length).toBeGreaterThan(0);
    expect(new Set(defined.map((rule) => rule.id)).size).toBe(defined.length);
    expect(defined.filter((rule) => !/^(自动|人工)：/.test(rule.method)).map((rule) => rule.id)).toEqual([]);
  });

  it('写着自动检查的规则，测量脚本真的会量', () => {
    const automatic = defined.filter((rule) => rule.method.startsWith('自动')).map((rule) => rule.id).sort();
    expect(idsIn(read('.claude/skills/map-design/scripts/measure.mjs'))).toEqual(automatic);
  });

  it('常驻规则和组件清单只引用标准里有的编号和文件', () => {
    const known = defined.map((rule) => rule.id);
    for (const file of ['.claude/rules/admin-surface-hierarchy.md', '.design/map-admin/components.md', '.design/map-admin/charter.json']) {
      expect(idsIn(read(file)).filter((id) => !known.includes(id)), file).toEqual([]);
    }
    const components = [...read('.design/map-admin/components.md').matchAll(/components\/(?:design|ui)\/\w+\.tsx/g)].map(([file]) => file);
    expect(components.filter((file) => !existsSync(path.join(repo, 'prd-admin/src', file)))).toEqual([]);
  });
});
