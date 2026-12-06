import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/*
 * 验收不是考试：页面、提示语和技能说明里写「检查项、查、判定」，不写「题、考、答题、判题」。
 * 用户 2026-12-06 定下的叫法；这里拦住新写进去的考试说法。
 * 「问题、标题、主题」等普通词不算；判断、幂等判断也不算。
 */
const root = path.resolve(__dirname, '../..');
const repo = path.resolve(root, '..');
const files = [
  'web/src/pages/design-workspace/DesignAcceptancePanel.tsx',
  'web/src/pages/design-workspace/DesignControl.tsx',
  'web/src/pages/design-workspace/DesignQuestionView.tsx',
  'web/src/pages/design-workspace/DesignWays.tsx',
  'src/services/acceptance-tasks.ts',
  'src/services/design-acceptance-fixtures.ts',
  'src/services/design-acceptance-observations.ts',
  'src/services/design-package.ts',
  'src/services/design-question-evidence.ts',
  'src/shared/design-control.ts',
  'src/shared/design-question-ways.json',
  'src/shared/design-questions.ts',
].map(file => path.join(root, file)).concat([
  '.claude/skills/cds/SKILL.md',
  '.claude/skills/cds/reference/design-intake.md',
  '.claude/skills/cds/cli/cdscli.py',
  '.claude/skills/cds-build/SKILL.md',
].map(file => path.join(repo, file)));
const examWords = /(?<![问标主话课议专难])题|(?<![参思])考(?![虑证])|没答|等判(?!断)|试答|试考|重新答|重答|只答|机器答|让机器答|最先答|待答/;

describe('验收用检查项的说法', () => {
  it.each(files)('%s 不用考试的说法', file => {
    const lines = readFileSync(file, 'utf8').split(/\r?\n/);
    const found = lines.flatMap((line, index) => examWords.test(line) && !line.includes('旧说法') ? [`${index + 1}: ${line.trim().slice(0, 120)}`] : []);
    expect(found).toEqual([]);
  });

  it('设计工作区的验收说法只出现在这一份清单里的文件', () => {
    const workspace = readFileSync(path.join(root, 'src/services/design-workspace.ts'), 'utf8').split(/\r?\n/);
    const found = workspace.flatMap((line, index) => /验收|检查项|判定|锁定/.test(line) && examWords.test(line) ? [`${index + 1}: ${line.trim().slice(0, 120)}`] : []);
    expect(found).toEqual([]);
  });
});
