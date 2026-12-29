import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

// PR 的轻量检查会执行 tests/lint。直接跑主干使用的审计，防止两套规则漂移。
it('分支上的 CDS 界面须同时通过主干的布局与交互审计', () => {
  const cwd = fileURLToPath(new URL('../../../', import.meta.url));
  const output = execFileSync(process.execPath, ['scripts/audit-cds-ui-regressions.mjs'], { cwd, encoding: 'utf8' });
  expect(output).toContain('CDS UI regression audit passed');
});
