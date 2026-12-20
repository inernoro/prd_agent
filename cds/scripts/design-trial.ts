/**
 * 本机试查使用正式取证的程序，在当前代码上检查每个画面和操作场景。
 *
 *   pnpm design:trial --package <解开的稿件目录> [--only dsn-now,dsn-log | --retry <上轮 result.json>] [--lanes 4] [--out <目录>] [--no-build]
 *
 * 稿件目录要有 design.json 和 dist/index.html（CDS「资料 → 下载原包」解开就是）。结果写在输出目录的 index.html 和 result.json。
 * 已有输出目录时另建子目录。正式验收仍由 CDS 在已部署的提交上取证。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { chromium } from 'playwright';
import { createDesignAcceptanceBrowser, fingerprintInstalledDesignBuild, type ProgramCaptureInput } from '../src/services/design-acceptance-browser.js';
import { createSharedDesignBrowser } from '../src/services/design-shared-browser.js';
import { designHandoffFailureMessages, type DesignHandoffCase } from '../src/shared/design-handoff.js';
import { designDemoImplementationPath, type DesignScreen } from '../src/shared/design-workspace.js';
import { designDigest } from '../src/services/design-package.js';
import { PlanningError } from '../src/services/engineering-planning-input.js';
import { retryTrialJobs, selectTrialJobs, trialJobs, type TrialInputs, type TrialReport, type TrialRow } from './design-trial-scope.js';
import { reserveTrialDirectory, trialComparison, trialHtml, trialScreenResult, trialSummary } from './design-trial-report.js';

const stop = (message: string): never => { console.error(message); process.exit(2); };
function parseTrialArgs() {
  const args = process.argv.slice(2);
  if (args[0] === '--') args.shift();
  try {
    const { values, tokens } = parseArgs({ args, tokens: true, options: {
      package: { type: 'string' }, only: { type: 'string' }, retry: { type: 'string' },
      out: { type: 'string' }, lanes: { type: 'string' }, 'no-build': { type: 'boolean' },
    } });
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option') continue;
      if (seen.has(token.name) || token.value === '') stop(`请为 --${token.name} 提供一个参数`);
      seen.add(token.name);
    }
    return values;
  } catch (error) { return stop(error instanceof Error ? error.message : '请核对试查参数'); }
}
const args = parseTrialArgs();
const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.resolve(args.package ?? stop('请用 --package 指定解开的稿件目录'));
const { only, retry } = args;
if (only && retry) stop('请选择 --only 或 --retry 其中一种范围');
const lanes = Math.max(1, Math.min(8, Math.trunc(Number(args.lanes)) || Math.min(4, Math.floor(os.availableParallelism() / 2))));
const executable = [process.env.CDS_DESIGN_BROWSER_EXECUTABLE, '/usr/bin/chromium', '/usr/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', chromium.executablePath()].find(file => file && existsSync(file))
  ?? stop('找不到 Chrome 或 Chromium，请设置 CDS_DESIGN_BROWSER_EXECUTABLE');
for (const file of ['design.json', 'dist/index.html']) if (!existsSync(path.join(source, file))) stop(`${source} 里没有 ${file}`);

const manifest = await readFile(path.join(source, 'design.json'));
const design = JSON.parse(manifest.toString('utf8')) as {
  title: string; project: string; screens: DesignScreen[]; handoff?: { cases?: DesignHandoffCase[] } };
const prototype = await readFile(path.join(source, 'dist/index.html'));
const startedAt = new Date().toISOString();
const version = { createdAt: startedAt, delivery: { files: [{ path: 'src/fixtures.ts' }, { path: 'src/data-design.ts' }] } };
const implementationPath = (screen: DesignScreen) => screen.impl ?? designDemoImplementationPath(screen);
function planTrial() {
  try {
    const all = trialJobs(design.screens, design.handoff?.cases);
    return { all, selected: only ? selectTrialJobs(all, only) : all };
  } catch (error) { return stop(error instanceof Error ? error.message : '请核对试查清单'); }
}
const { all, selected } = planTrial();
let jobs = selected;
let prior: Awaited<ReturnType<typeof retryTrialJobs>> | undefined;

const web = path.join(root, 'web');
const reuse = args['no-build'];
if (reuse && !existsSync(path.join(web, 'dist/index.html'))) stop('web/dist 里没有构建结果，去掉 --no-build 再跑');
let out!: string, inputs!: TrialInputs;
let revision: string | null = null;
let dirty: boolean | undefined;
if (!reuse) {
  try {
    const git = (...params: string[]) => execFileSync('git', params, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    revision = git('rev-parse', 'HEAD');
    // Earlier reports under cds/ can make the checkout dirty. Only the actual commit and assets identify the build.
    dirty = Boolean(git('status', '--porcelain', '--', '.'));
  } catch { /* A source archive has no Git metadata. The asset digest still identifies the build. */ }
}
const build = await mkdtemp(path.join(os.tmpdir(), 'cds-trial-build-'));
const rows: TrialRow[] = [];
let next = 0, started = 0;
try {
  if (reuse) await cp(path.join(web, 'dist'), build, {
    recursive: true, filter: file => file !== path.join(web, 'dist', '.build-sha'),
  });
  else {
    console.log('正在构建当前代码');
    execFileSync(process.execPath, [path.join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', build, '--logLevel', 'error'], { cwd: web, stdio: 'inherit' });
  }
  const marker = path.join(build, '.build-sha');
  // The local browser checks only the disposable copy. Never attribute a cached build to HEAD.
  await writeFile(marker, 'local', { flag: 'wx' });
  const digest = await fingerprintInstalledDesignBuild(build, 'local');
  if (!digest) throw new Error('无法核对本机前端构建');
  inputs = { project: design.project, manifest: designDigest(manifest), prototype: designDigest(prototype), build: digest, revision };
  await writeFile(marker, digest);
  if (retry) {
    prior = await retryTrialJobs(all, inputs, retry);
    jobs = prior.jobs;
    version.createdAt = prior.demoAt;
  }
  out = await reserveTrialDirectory(args.out);
  console.log('本机试查目录', out);
  started = Date.now();
  await Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, captureJobs));
} catch (error) {
  console.error(error instanceof SyntaxError ? '请提供上轮试查的 result.json' : error instanceof Error ? error.message : '试查未完成');
  process.exitCode = 2;
} finally {
  await rm(build, { recursive: true, force: true });
}
if (process.exitCode === 2) process.exit(2);

async function captureJobs() {
  const pool = createSharedDesignBrowser((executablePath, browserArgs = []) => chromium.launch({ executablePath, args: browserArgs }));
  const capture = createDesignAcceptanceBrowser(build, executable, undefined, pool.launch as Parameters<typeof createDesignAcceptanceBrowser>[3])!;
  try {
    while (next < jobs.length) {
      const job = jobs[next++], at = Date.now();
      const done = (issues: string[], note: string, extra: Partial<TrialRow> = {}) => rows.push({
        id: job.id, name: job.name, kind: job.kind, screenId: job.screen.id, theme: job.theme, issues,
        ok: !issues.length, note, seconds: (Date.now() - at) / 1000, ...extra,
      });
      const impl = implementationPath(job.screen);
      if (!impl) { done(['binding'], '画面没有对应的实现地址'); continue; }
      try {
        const input: ProgramCaptureInput = { prototype, screen: { ...job.screen, impl }, theme: job.theme, rules: [], commit: inputs.build, projectId: design.project, version,
          ...(job.programCase ? { programCase: job.programCase } : { measureSmoke: true }) };
        const value = await capture(input);
        if (!value) { done(['capture'], '没能进入同一个画面，请核对入口和实现地址'); continue; }
        const { fixtureDigest } = value;
        const expected = prior?.failures.get(job.id)?.fixtureDigest;
        if (expected && fixtureDigest !== expected) {
          done(['fixture'], '演示数据与上轮不同，请重新试查');
          continue;
        }
        if (job.programCase) {
          const result = value.played?.result;
          if (result?.status === 'passed') done([], '走完了', { fixtureDigest });
          else if (result?.status === 'failed') done([`flow:${result.step}:${result.code}`], `第 ${result.step} 步：${designHandoffFailureMessages[result.code]}`, { fixtureDigest });
          else done(['incomplete'], '场景未跑完，请核对操作和浏览器能力', { fixtureDigest });
          continue;
        }
        const images = [`${job.id}.design.png`, `${job.id}.page.png`];
        await Promise.all([writeFile(path.join(out, images[0]), value.reference, { flag: 'wx' }),
          writeFile(path.join(out, images[1]), value.implementation, { flag: 'wx' })]);
        const { issues, note, pending } = trialScreenResult(value);
        const imageDigests = [designDigest(value.reference), designDigest(value.implementation)];
        done(issues, note, { images, imageDigests, fixtureDigest, difference: value.pixelDifference, pending, checks: value.checks });
      } catch (error) {
        done([error instanceof PlanningError ? error.code : 'capture'], error instanceof Error ? error.message : '没跑成');
      }
    }
  } finally { await pool.close(); }
}

const seconds = (Date.now() - started) / 1000, failed = rows.filter(row => !row.ok);
const pending = rows.filter(row => row.pending?.length).length;
if (prior) for (const row of rows) row.comparison = trialComparison(row, prior.failures.get(row.id));
const report: TrialReport = {
  title: design.title, inputs, dirty, startedAt, demoAt: version.createdAt, scope: prior ? 'retry' : only ? 'only' : 'all',
  previous: prior?.digest, seconds, available: all.length, total: rows.length, failed: failed.length, pending, rows,
};
rows.sort((a, b) => Number(a.ok) - Number(b.ok) || (b.difference ?? 0) - (a.difference ?? 0) || a.id.localeCompare(b.id));
await writeFile(path.join(out, 'result.json'), JSON.stringify(report, null, 1));
const previousHtml = retry && path.join(path.dirname(retry), 'index.html');
await writeFile(path.join(out, 'index.html'), trialHtml(report, retry ? path.relative(out, retry) : undefined,
  previousHtml && existsSync(previousHtml) ? path.relative(out, previousHtml) : undefined));
console.log(`\n${design.title} · ${trialSummary(report)}。正式验收以部署后取证为准。`);
for (const row of failed) console.log(`- ${row.kind} ${row.id} ${row.name}：${row.note}`);
console.log(`对照图：${path.join(out, 'index.html')}`);
process.exitCode = failed.length ? 1 : 0;
