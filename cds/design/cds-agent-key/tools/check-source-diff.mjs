// 源码差异能不能直接用：在 CDS 的干净基线检出上 git apply 设计文档/源码差异.diff，
// 前端跑 tsc -b --noEmit、后端跑 tsc --noEmit，再撤回。结果写 checks/source-diff.json。
// 另外核对：差异里前端文件的改后内容，与原型构建用的 src/overrides/ 逐字一致（原型 = 基线 + 这份差异）。
// 用法：node tools/check-source-diff.mjs <CDS 基线检出目录>（需要 cds/node_modules 与 cds/web/node_modules；检出必须干净）
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const checkout = path.resolve(process.argv[2] ?? '');
const diff = path.join(here, '设计文档', '源码差异.diff');
const git = (...args) => execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--', 'cds', 'changelogs')) { console.error('检出目录的 cds 不干净，先还原再检查'); process.exit(2); }
const base = git('rev-parse', 'HEAD');
const proto = JSON.parse(readFileSync(path.join(here, 'prototype.json'), 'utf8'));
if (!base.startsWith(proto.baseline.slice(0, 12))) { console.error(`检出 ${base} 不是原型基线 ${proto.baseline}`); process.exit(2); }
const tsc = (cwd, args) => {
  const run = spawnSync(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['tsc', ...args], { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  return `${run.stdout}\n${run.stderr}`.split('\n').filter(line => /error TS\d+/.test(line)).map(line => line.trim().slice(0, 240));
};
const sha = file => createHash('sha256').update(readFileSync(file)).digest('hex');
git('apply', '--whitespace=nowarn', diff);
let web = [], server = [], mismatched = [];
try {
  web = tsc(path.join(checkout, 'cds', 'web'), ['-b', '--noEmit']);
  server = tsc(path.join(checkout, 'cds'), ['--noEmit']);
  const pairs = [...Object.entries(proto.overrides ?? {}), ['src/lib/agentKeyCatalog.ts', 'src/overrides/lib/agentKeyCatalog.ts']];
  for (const [formal, copy] of pairs) {
    const applied = path.join(checkout, proto.web, formal);
    const normalized = file => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    if (normalized(applied) !== normalized(path.join(here, copy))) mismatched.push(formal);
  }
} finally { git('apply', '-R', '--whitespace=nowarn', diff); }
const files = [...execFileSync('git', ['apply', '--numstat', diff], { cwd: checkout, encoding: 'utf8' }).matchAll(/\t(\S+)$/gm)].map(m => m[1]);
const result = { base, files: files.length, webTscErrors: web.length, serverTscErrors: server.length, overridesMatchDiff: mismatched.length === 0, mismatched, diffSha256: sha(diff), errors: [...web, ...server].slice(0, 30) };
writeFileSync(path.join(here, 'checks', 'source-diff.json'), JSON.stringify(result, null, 1) + '\n');
console.log(JSON.stringify({ base: base.slice(0, 10), files: files.length, webTscErrors: web.length, serverTscErrors: server.length, overridesMatchDiff: result.overridesMatchDiff }));
process.exit(web.length || server.length || mismatched.length ? 1 : 0);
