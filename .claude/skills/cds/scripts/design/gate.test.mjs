// 本地门禁要先拦下 CDS 发布时才会退回的写法：附件名、演示数据的文件集合。
// 跑法：node --test .claude/skills/cds/scripts/design/gate.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { designAttachmentExtensions, designDemoDataFiles, isDesignAttachmentName } from '../../cli/design-publication-rules.mjs';

const gate = fileURLToPath(new URL('gate.mjs', import.meta.url));

/** 一份最小稿件：一屏、一条交互验收项、一个带附件的交接场景、两份演示数据源码 */
function rejections({ attachName = '材料.md', demoFiles = designDemoDataFiles } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'design-gate-'));
  try {
    const write = (name, body) => { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), body); };
    for (const file of demoFiles) write(file, `export const ${path.basename(file, '.ts').replace(/\W/g, '')} = 1;\n`);
    const sha256 = createHash('sha256').update(demoFiles.map(file => `export const ${path.basename(file, '.ts').replace(/\W/g, '')} = 1;\n`).join('')).digest('hex');
    write('design.json', JSON.stringify({
      project: 'p', title: '稿件', date: '2026-12-01', prototypeVersion: 1, notes: '', docs: [], source: 'src',
      screens: [{ id: 'ask', name: '围绕材料提问', route: '#/ask', viewport: 'desktop', themes: ['light'], entryReadySelector: '[data-ready]' }],
      acceptance: [{ id: 'A-01', screenId: 'ask', rule: '上传材料后显示文件名', expected: '显示文件名', how: 'human', interaction: true }],
      handoff: { cases: [{ id: 'attach-file', title: '上传材料', screenId: 'ask', ruleIds: ['A-01'], steps: [
        { action: 'attach', selector: 'input[type=file]', name: attachName, value: '材料正文' },
        { action: 'expect', selector: '.file-name', check: 'text', equals: attachName },
      ] }] },
      demoData: { files: demoFiles, sha256, note: '演示数据' },
    }));
    const result = spawnSync(process.execPath, [gate, '--dir', dir, '--expect', '1'], { encoding: 'utf8' });
    assert.equal(result.status, 1, result.stderr);
    return result.stderr;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('附件名和 CDS 解析交接计划用同一条判据', () => {
  for (const name of ['材料.md', 'brief.TXT', 'notes.markdown']) assert.ok(isDesignAttachmentName(name), name);
  for (const name of ['brief.pdf', 'docs/材料.md', 'C:材料.md', '材料.md.exe', '']) assert.ok(!isDesignAttachmentName(name), name);
  /* 提示里列的后缀和判据一致 */
  for (const extension of designAttachmentExtensions) assert.ok(isDesignAttachmentName(`材料${extension}`), extension);
});

test('交接场景附件名是 .pdf：本地门禁报出来，并说清只收哪几种', () => {
  const log = rejections({ attachName: '需求说明.pdf' });
  assert.match(log, /G-12 场景 attach-file 第 1 步 的附件名「需求说明\.pdf」CDS 不收：只能是 \.txt、\.md、\.markdown 结尾/);
});

test('交接场景附件名是 .md：不报附件名', () => {
  assert.doesNotMatch(rejections(), /附件名/);
});

test('demoData 多列了一份文件：本地门禁报出来，并写明只能是哪两份', () => {
  const log = rejections({ demoFiles: [...designDemoDataFiles, 'src/extra-data.ts'] });
  assert.match(log, /G-01 demoData\.files 只能正好是 src\/fixtures\.ts、src\/data-design\.ts 这 2 份（现在是 .*src\/extra-data\.ts）/);
});

test('demoData 少一份：同样报出来', () => {
  assert.match(rejections({ demoFiles: ['src/fixtures.ts'] }), /demoData\.files 只能正好是/);
});

test('demoData 正好是规定的两份：不报 demoData', () => {
  assert.doesNotMatch(rejections(), /demoData/);
});
