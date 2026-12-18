/**
 * 本机试查使用正式取证的程序，在当前代码上检查每个画面和操作场景。
 *
 *   pnpm design:trial --package <解开的稿件目录> [--only dsn-now,dsn-log] [--lanes 4] [--out <目录>] [--no-build]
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
import { chromium } from 'playwright';
import { createDesignAcceptanceBrowser, type ProgramCaptureInput } from '../src/services/design-acceptance-browser.js';
import { createSharedDesignBrowser } from '../src/services/design-shared-browser.js';
import { designHandoffFailureMessages, type DesignHandoffCase } from '../src/shared/design-handoff.js';
import { designDemoImplementationPath, type DesignScreen, type DesignTheme } from '../src/shared/design-workspace.js';
import type { DesignVisualChecks } from '../src/shared/design-visual.js';
import { reserveTrialDirectory, trialScreenResult } from './design-trial-report.js';

const args = process.argv.slice(2);
const option = (name: string) => { const at = args.indexOf('--' + name); return at < 0 ? undefined : args[at + 1]; };
const stop = (message: string): never => { console.error(message); process.exit(2); };
const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.resolve(option('package') ?? stop('请用 --package 指定解开的稿件目录'));
const only = option('only')?.split(',').filter(Boolean);
const lanes = Math.max(1, Math.min(8, Number(option('lanes')) || Math.min(4, Math.floor(os.availableParallelism() / 2))));
const executable = [process.env.CDS_DESIGN_BROWSER_EXECUTABLE, '/usr/bin/chromium', '/usr/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', chromium.executablePath()].find(file => file && existsSync(file))
  ?? stop('找不到 Chrome 或 Chromium，请设置 CDS_DESIGN_BROWSER_EXECUTABLE');
for (const file of ['design.json', 'dist/index.html']) if (!existsSync(path.join(source, file))) stop(`${source} 里没有 ${file}`);

const design = JSON.parse(await readFile(path.join(source, 'design.json'), 'utf8')) as {
  title: string; project: string; screens: DesignScreen[]; handoff?: { cases?: DesignHandoffCase[] } };
const prototype = await readFile(path.join(source, 'dist/index.html'));
type Row = { id: string; name: string; kind: '画面' | '场景'; ok: boolean; seconds: number; note: string;
  difference?: number; images?: string[]; pending?: string[]; checks?: DesignVisualChecks };
const version = { createdAt: new Date().toISOString(), delivery: { files: [{ path: 'src/fixtures.ts' }, { path: 'src/data-design.ts' }] } };
const implementationPath = (screen: DesignScreen) => screen.impl ?? designDemoImplementationPath(screen);
const screenOf = new Map(design.screens.map(screen => [screen.id, screen]));
const jobs = [
  ...design.screens.flatMap(screen => screen.themes.map(theme => ({ kind: '画面' as const, id: `${screen.id}.${theme}`, name: screen.name, screen, theme, programCase: undefined }))),
  ...(design.handoff?.cases ?? []).flatMap(item => {
    const screen = screenOf.get(item.screenId);
    return screen ? [{ kind: '场景' as const, id: item.id, name: item.title, screen, theme: item.theme ?? 'light' as DesignTheme, programCase: { ...item, theme: item.theme ?? 'light' } }] : [];
  }),
].filter(job => !only || only.includes(job.screen.id) || only.includes(job.id));
if (!jobs.length) stop('没有要跑的画面或场景');

const web = path.join(root, 'web');
const reuse = args.includes('--no-build');
if (reuse && !existsSync(path.join(web, 'dist/index.html'))) stop('web/dist 里没有构建结果，去掉 --no-build 再跑');
const out = await reserveTrialDirectory(option('out'));
console.log('本机试查目录', out);
const commit = '0'.repeat(40), build = await mkdtemp(path.join(os.tmpdir(), 'cds-trial-build-'));
const rows: Row[] = [];
let next = 0, started = 0;
try {
  if (reuse) await cp(path.join(web, 'dist'), build, { recursive: true });
  else {
    console.log('正在构建当前代码');
    execFileSync(process.execPath, [path.join(web, 'node_modules/vite/bin/vite.js'), 'build', '--outDir', build, '--logLevel', 'error'], { cwd: web, stdio: 'inherit' });
  }
  await writeFile(path.join(build, '.build-sha'), commit);
  started = Date.now();
  await Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, captureJobs));
} finally {
  await rm(build, { recursive: true, force: true });
}

async function captureJobs() {
  const pool = createSharedDesignBrowser((executablePath, browserArgs = []) => chromium.launch({ executablePath, args: browserArgs }));
  const capture = createDesignAcceptanceBrowser(build, executable, undefined, pool.launch as Parameters<typeof createDesignAcceptanceBrowser>[3])!;
  try {
    while (next < jobs.length) {
      const job = jobs[next++], at = Date.now();
      const done = (ok: boolean, note: string, extra: Partial<Row> = {}) => rows.push({ id: job.id, name: job.name, kind: job.kind, ok, note, seconds: (Date.now() - at) / 1000, ...extra });
      const impl = implementationPath(job.screen);
      if (!impl) { done(false, '画面没有对应的实现地址'); continue; }
      try {
        const input: ProgramCaptureInput = { prototype, screen: { ...job.screen, impl }, theme: job.theme, rules: [], commit, projectId: design.project, version,
          ...(job.programCase ? { programCase: job.programCase } : { measureSmoke: true }) };
        const value = await capture(input);
        if (!value) { done(false, '没能进入同一个画面，请核对入口和实现地址'); continue; }
        if (job.programCase) {
          const result = value.played?.result;
          if (result?.status === 'passed') done(true, '走完了');
          else done(false, result?.status === 'failed' ? `第 ${result.step} 步：${designHandoffFailureMessages[result.code]}` : '这一步要写数据或用到浏览器不给的能力');
          continue;
        }
        const images = [`${job.id}.design.png`, `${job.id}.page.png`];
        await Promise.all([writeFile(path.join(out, images[0]), value.reference), writeFile(path.join(out, images[1]), value.implementation)]);
        const { ok, note, pending } = trialScreenResult(value);
        done(ok, note, { images, difference: value.pixelDifference, pending, checks: value.checks });
      } catch (error) { done(false, error instanceof Error ? error.message : '没跑成'); }
    }
  } finally { await pool.close(); }
}

const seconds = (Date.now() - started) / 1000, failed = rows.filter(row => !row.ok);
const pending = rows.filter(row => row.pending?.length).length;
const summary = `本机试查 ${rows.length} 项，程序未通过 ${failed.length} 项，含待核对规则的画面 ${pending} 组，用时 ${seconds.toFixed(0)} 秒`;
rows.sort((a, b) => Number(a.ok) - Number(b.ok) || (b.difference ?? 0) - (a.difference ?? 0) || a.id.localeCompare(b.id));
const text = (value: string) => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
await writeFile(path.join(out, 'result.json'), JSON.stringify({ title: design.title, seconds, total: rows.length, failed: failed.length, pending, rows }, null, 1));
await writeFile(path.join(out, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>本机试查</title>
<style>body{font:14px/1.6 system-ui;margin:24px;color:#222}section{margin:0 0 28px}figure{display:inline-block;width:48%;margin:0 1% 0 0}img{width:100%;border:1px solid #ccc}.bad{color:#b3261e}</style>
<h1>${text(design.title)}</h1><p>${summary}。左边为设计稿，右边为当前代码。请逐张核对，正式验收以部署后取证为准。</p>
${rows.map(row => `<section><h3 class="${row.ok ? '' : 'bad'}">${text(row.kind)} ${text(row.id)} ${text(row.name)}${row.difference === undefined ? '' : ` · 差 ${row.difference.toFixed(1)}%`}</h3><p>${text(row.note)}</p>${
  row.images ? row.images.map(image => `<figure><img loading="lazy" src="${encodeURIComponent(image)}"></figure>`).join('') : ''}</section>`).join('\n')}</html>`);
console.log(`\n${design.title} · ${summary}。正式验收以部署后取证为准。`);
for (const row of failed) console.log(`- ${row.kind} ${row.id} ${row.name}：${row.note}`);
console.log(`对照图：${path.join(out, 'index.html')}`);
process.exitCode = failed.length ? 1 : 0;
