/**
 * 「Browser Layout Smoke」只在它的输入变化时跑，所以触发范围必须覆盖全部真实输入。
 * 前端与检查脚本会引用 cds/src 里的文件：只写 cds/web/** 的话，改了那些文件的 PR
 * 会静默跳过浏览器检查。这里用打包器求出真实依赖，再逐个核对是否落在触发范围里。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import yaml from 'js-yaml';
import { describe, expect, it } from 'vitest';

const cds = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const repo = path.dirname(cds);
type Job = { if?: string; steps: Array<{ name?: string; run?: string; if?: string }>; strategy?: { matrix: { part: number[] } } };
const source = fs.readFileSync(path.join(repo, '.github/workflows/cds.yml'), 'utf8');
const workflow = yaml.load(source) as {
  jobs: Record<string, Job & { steps: Array<{ with?: { filters?: string } }> }>;
};
const filters = yaml.load(workflow.jobs.changes.steps.find(step => step.with?.filters)!.with!.filters!) as Record<string, string[]>;
const covered = (file: string) => filters.web.some(pattern =>
  pattern.endsWith('/**') ? file.startsWith(pattern.slice(0, -2)) : file === pattern);

const scripts = (JSON.parse(fs.readFileSync(path.join(cds, 'package.json'), 'utf8')) as { scripts: Record<string, string> }).scripts;
/** 作业里真正执行的检查脚本，从 run 命令解析，新增一条检查会自动纳入。 */
const checks = workflow.jobs['web-smoke'].steps.flatMap(step => [...(step.run ?? '').matchAll(/pnpm run (\S+)/g)])
  .map(match => scripts[match[1]]?.match(/scripts\/\S+\.mjs/)?.[0]).filter((file): file is string => Boolean(file));

async function inputsOf(entry: string): Promise<string[]> {
  const result = await build({
    entryPoints: [entry], absWorkingDir: cds, bundle: true, write: false, metafile: true, outdir: 'unused',
    platform: 'node', format: 'esm', packages: 'external', logLevel: 'silent', alias: { '@': path.join(cds, 'web/src') },
    loader: { '.css': 'empty', '.svg': 'empty', '.png': 'empty', '.woff2': 'empty' },
    // 检查脚本里 page.evaluate 使用的是浏览器侧地址，不是本机文件。
    plugins: [{ name: 'browser-urls', setup: api => {
      api.onResolve({ filter: /^\/(src|node_modules)\// }, args => ({ path: args.path, external: true }));
    } }],
  });
  return Object.keys(result.metafile.inputs)
    .map(file => path.relative(repo, path.resolve(cds, file)).split(path.sep).join('/'));
}

describe('浏览器布局检查的触发范围', () => {
  it('覆盖前端与每个检查脚本的真实依赖', async () => {
    expect(checks.length).toBeGreaterThanOrEqual(7);
    const inputs = new Set((await Promise.all(['web/src/main.tsx', 'web/vite.config.ts', ...checks].map(inputsOf))).flat());
    // 依赖图没解析出来时不能判绿：前端确实引用了 cds/src/shared。
    expect([...inputs].some(file => file.startsWith('cds/src/shared/'))).toBe(true);
    expect([...inputs].filter(file => !covered(file)).sort()).toEqual([]);
  });

  it('分成几份后，每条检查仍恰好在其中一份里跑', () => {
    const parts = workflow.jobs['web-smoke'].strategy!.matrix.part;
    const steps = workflow.jobs['web-smoke'].steps.filter(step => /pnpm run (smoke|audit):/.test(step.run ?? ''));
    expect(steps.length).toBe(checks.length);
    for (const step of steps) expect(parts.map(part => `matrix.part == ${part}`), step.name).toContain(step.if);
  });

  it('主干按范围运行，手动触发保留完整检查', () => {
    expect(workflow.jobs['web-smoke'].if).toContain("needs.changes.outputs.web == 'true'");
    expect(workflow.jobs['web-smoke'].if).toContain("github.event_name == 'workflow_dispatch'");
    expect(source).toMatch(/push:\s*\n\s*branches: \[main\]/);
    expect(source).not.toMatch(/^  pull_request:/m);
  });
});
