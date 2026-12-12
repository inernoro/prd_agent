/**
 * 正式验收前先在本机试考：用正式取证的同一套程序，把稿件的每一屏和每个操作场景在当前代码上跑一遍。
 *
 *   pnpm design:trial --package <解开的稿件目录> [--only dsn-now,dsn-log] [--lanes 4] [--out <目录>] [--no-build]
 *
 * 稿件目录要有 design.json 和 dist/index.html（CDS「资料 → 下载原包」解开就是）。结果写在输出目录的 index.html 和 result.json。
 * 这里只帮忙先发现问题，不是正式证据：正式验收仍由 CDS 在已部署的提交上取证。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createDesignAcceptanceBrowser, type ProgramCaptureInput } from '../src/services/design-acceptance-browser.js';
import { createSharedDesignBrowser } from '../src/services/design-shared-browser.js';
import { designHandoffFailureMessages, type DesignHandoffCase } from '../src/shared/design-handoff.js';
import { designDemoImplementationPath, designSmokeLimits, type DesignScreen, type DesignTheme } from '../src/shared/design-workspace.js';

const args = process.argv.slice(2);
const option = (name: string) => { const at = args.indexOf('--' + name); return at < 0 ? undefined : args[at + 1]; };
const stop = (message: string): never => { console.error(message); process.exit(2); };
const root = fileURLToPath(new URL('..', import.meta.url));
const source = path.resolve(option('package') ?? stop('请用 --package 指定解开的稿件目录'));
const only = option('only')?.split(',').filter(Boolean);
const lanes = Math.max(1, Math.min(8, Number(option('lanes')) || Math.min(4, Math.floor(os.availableParallelism() / 2))));
const out = path.resolve(option('out') ?? path.join(os.tmpdir(), 'cds-design-trial'));
const executable = [process.env.CDS_DESIGN_BROWSER_EXECUTABLE, '/usr/bin/chromium', '/usr/bin/google-chrome', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', chromium.executablePath()].find(file => file && existsSync(file))
  ?? stop('找不到 Chrome 或 Chromium，请设置 CDS_DESIGN_BROWSER_EXECUTABLE');
for (const file of ['design.json', 'dist/index.html']) if (!existsSync(path.join(source, file))) stop(`${source} 里没有 ${file}`);

const design = JSON.parse(await readFile(path.join(source, 'design.json'), 'utf8')) as {
  title: string; project: string; screens: DesignScreen[]; handoff?: { cases?: DesignHandoffCase[] } };
const prototype = await readFile(path.join(source, 'dist/index.html'));
const web = path.join(root, 'web');
if (!args.includes('--no-build')) {
  console.log('正在构建当前代码');
  execFileSync(process.execPath, [path.join(web, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'error'], { cwd: web, stdio: 'inherit' });
}
if (!existsSync(path.join(web, 'dist/index.html'))) stop('web/dist 里没有构建结果，去掉 --no-build 再跑');
// The capture code compares the build with a commit. A private copy keeps the working build untouched.
const commit = '0'.repeat(40), build = path.join(out, 'build');
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
await cp(path.join(web, 'dist'), build, { recursive: true });
await writeFile(path.join(build, '.build-sha'), commit);

type Row = { id: string; name: string; kind: '画面' | '场景'; ok: boolean; seconds: number; note: string; difference?: number; images?: string[] };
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

const started = Date.now(), rows: Row[] = [];
let next = 0;
await Promise.all(Array.from({ length: Math.min(lanes, jobs.length) }, async () => {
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
        const slow = (value.readyMs ?? 0) > designSmokeLimits.browser, layout = value.layoutIssues ?? [], script = value.smokeFailure === 'script';
        done(!layout.length && !script, [layout.join('；'), script && '页面报错了', slow && `打开用了 ${((value.readyMs ?? 0) / 1000).toFixed(1)} 秒，本机仅供参考`].filter(Boolean).join('；') || '没发现布局问题',
          { images, difference: value.pixelDifference });
      } catch (error) { done(false, error instanceof Error ? error.message : '没跑成'); }
    }
  } finally { await pool.close(); }
}));
await rm(build, { recursive: true, force: true });

const seconds = (Date.now() - started) / 1000, failed = rows.filter(row => !row.ok);
rows.sort((a, b) => Number(a.ok) - Number(b.ok) || (b.difference ?? 0) - (a.difference ?? 0) || a.id.localeCompare(b.id));
const text = (value: string) => value.replace(/[&<>"]/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[char]!);
await writeFile(path.join(out, 'result.json'), JSON.stringify({ title: design.title, seconds, total: rows.length, failed: failed.length, rows }, null, 1));
await writeFile(path.join(out, 'index.html'), `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>试考结果</title>
<style>body{font:14px/1.6 system-ui;margin:24px;color:#222}section{margin:0 0 28px}figure{display:inline-block;width:48%;margin:0 1% 0 0}img{width:100%;border:1px solid #ccc}.bad{color:#b3261e}</style>
<h1>${text(design.title)}：${rows.length} 项，${failed.length} 项要看</h1><p>用时 ${seconds.toFixed(0)} 秒。左边设计稿，右边当前代码。差得多的排在前面，布局没问题的要人看一眼。</p>
${rows.map(row => `<section><h3 class="${row.ok ? '' : 'bad'}">${text(row.kind)} ${text(row.id)} ${text(row.name)}${row.difference === undefined ? '' : ` · 差 ${row.difference.toFixed(1)}%`}</h3><p>${text(row.note)}</p>${
  row.images ? row.images.map(image => `<figure><img loading="lazy" src="${encodeURIComponent(image)}"></figure>`).join('') : ''}</section>`).join('\n')}</html>`);
console.log(`\n${design.title}：${rows.length} 项，${failed.length} 项要看，用时 ${seconds.toFixed(0)} 秒`);
for (const row of failed) console.log(`- ${row.kind} ${row.id} ${row.name}：${row.note}`);
console.log(`对照图：${path.join(out, 'index.html')}`);
process.exit(failed.length ? 1 : 0);
