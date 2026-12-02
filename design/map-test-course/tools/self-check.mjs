// 作者自检：在还原的 CDS 预览容器里逐画面打开原型，收集控制台与 CSP 报错并测量；再按真实路径跑业务流程。
// 人工 / 截图类验收项的结论来自 tools/walkthrough.json（作者逐画面走查记录）。写 checks/result.json。
//   node tools/self-check.mjs --checkout <仓库根> [--shots <截图目录>]
import http from 'node:http';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { audit } from './order-audit.mjs';
import { depth } from './depth-audit.mjs';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2); const opt = k => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : undefined; };
const checkout = path.resolve(opt('checkout') ?? path.join(dir, '..', '..'));
const shots = opt('shots') ? path.resolve(opt('shots')) : null;
const screensOnly = argv.includes('--screens-only');
if (shots) mkdirSync(shots, { recursive: true });
let chromium;
try { ({ chromium } = createRequire(path.join(checkout, 'prd-admin', 'package.json'))('playwright')); } catch { ({ chromium } = createRequire(import.meta.url)('playwright')); }

const design = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8'));
const walkthrough = existsSync(path.join(dir, 'tools/walkthrough.json')) ? JSON.parse(readFileSync(path.join(dir, 'tools/walkthrough.json'), 'utf8')) : {};
const contract = JSON.parse(readFileSync(path.join(checkout, '.claude/skills/cds/cli/design-preview-contract.json'), 'utf8'));
const raw = readFileSync(path.join(dir, design.prototype), 'utf8');
const head = raw.match(/<head(?:\s[^>]*)?>/i);
const html = raw.slice(0, head.index + head[0].length) + `<script data-entry-timeout="${contract.entryTimeoutMs}">\n${contract.bridge.join('\n')}\n</script>` + raw.slice(head.index + head[0].length);

/* ---------- 静态检查 ---------- */
const read = f => readFileSync(f, 'utf8');
const strip = s => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const pageDir = path.join(dir, 'src/added/pages/learning-course');
const pageFiles = readdirSync(pageDir).filter(f => /\.(tsx?|css)$/.test(f)).map(f => path.join(pageDir, f));
const center = path.join(dir, 'src/overrides/pages/learning-center/LearningCenterPage.tsx');
const svcFile = path.join(dir, 'src/added/services/real/learningCourses.ts');
const svcFile2 = path.join(dir, 'src/added/services/real/tutorialAgent.ts');
const centerBase = read(path.join(checkout, 'prd-admin/src/pages/learning-center/LearningCenterPage.tsx'));
const colorRe = /#[0-9a-fA-F]{3,8}\b|rgba?\(\s*\d/g;
const hexHits = pageFiles.flatMap(f => (strip(read(f)).match(colorRe) ?? []).map(m => `${path.basename(f)}: ${m}`));
/* 学习中心页本身有历史硬编码：只看本稿新增的行 */
const centerAdded = read(center).split('\n').filter(l => !centerBase.includes(l));
const centerHits = centerAdded.flatMap(l => l.match(colorRe) ?? []);
const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{1F000}-\u{1F2FF}]/u;
const emojiHits = [...pageFiles, svcFile, svcFile2, center].filter(f => emoji.test(read(f))).map(f => path.basename(f));
const nav = read(path.join(dir, 'src/overrides/app/navRegistry.tsx'));
const fixtures = read(path.join(dir, 'src/fixtures.ts'));
const toolbox = read(path.join(dir, 'src/overrides/stores/toolboxStore.ts'));
const navOk = nav.includes("path: '/tutorial-agent'") && nav.includes("path: '/tutorial-agent/new'") && nav.includes("path: '/tutorial-agent/drafts/:draftId'") && /path: '\/tutorial-agent',[\s\S]{0,700}section: 'toolbox'[\s\S]{0,300}wip: true/.test(nav) && /builtin-tutorial-agent[\s\S]{0,600}wip: true/.test(toolbox);
const svc = strip(read(svcFile)), svc2 = strip(read(svcFile2));
const svcOk = [svc, svc2].every(x => x.includes("from '@/services/real/apiClient'") && !/\bfetch\(/.test(x)) && /apiMultipartRequest/.test(svc2);
const pagesUseSuccess = pageFiles.filter(f => /res\.success/.test(read(f))).length;

/* ---------- 容器 ---------- */
const server = http.createServer((req, res) => {
  if (req.url.startsWith('/proto')) { res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': contract.csp.join('; ') }); res.end(html); return; }
  const q = new URL(req.url, 'http://x').searchParams;
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><iframe id="f" sandbox="allow-scripts" allow="autoplay" src="/proto?theme=${q.get('theme')}${q.get('route') ?? ''}" style="border:0;width:100vw;height:100vh;display:block"></iframe></body></html>`);
}).listen(0);
const port = server.address().port;
const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
const luminance = ([r, g, b]) => { const f = c => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b); };
const ratio = (a, b) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

async function open(screen, theme) {
  const phone = screen.viewport === 'phone';
  const ctx = await browser.newContext({ viewport: phone ? { width: 375, height: 812 } : { width: 1440, height: 900 }, deviceScaleFactor: 1, isMobile: phone, hasTouch: phone });
  const page = await ctx.newPage();
  const errors = [];
  page.on('console', m => { if (['error', 'warning'].includes(m.type())) errors.push(`${m.type()}: ${m.text()}`.slice(0, 240)); });
  page.on('pageerror', e => errors.push(`pageerror: ${String(e).slice(0, 240)}`));
  await page.goto(`http://127.0.0.1:${port}/?theme=${theme}&route=${encodeURIComponent(screen.route)}`);
  const frame = page.frame({ url: /\/proto/ }) ?? page.frames()[1];
  try { await frame.waitForSelector('[data-lc-ready]', { timeout: 15000 }); } catch { /* 下面统一报 */ }
  for (const a of screen.entryActions ?? []) { try { await frame.click(a, { timeout: 5000 }); } catch { errors.push(`入口动作失败：${a}`); } await page.waitForTimeout(400); }
  try { await frame.waitForSelector(screen.entryReadySelector, { timeout: 8000 }); } catch { errors.push(`未就绪：${screen.entryReadySelector}`); }
  await page.waitForTimeout(600);
  /* CDS 桥接只认恰好命中一个可见元素的就绪选择器 */
  const hits = await frame.$$eval(screen.entryReadySelector, els => els.filter(e => e.getClientRects().length > 0).length).catch(() => 0);
  if (hits !== 1) errors.push(`就绪选择器须恰好命中 1 个可见元素，实际 ${hits}：${screen.entryReadySelector}`);
  return { ctx, page, frame, errors };
}

const screens = [];
for (const screen of design.screens) {
  for (const theme of screen.themes) {
    const { ctx, page, frame, errors } = await open(screen, theme);
    const m = await frame.evaluate(() => {
      const root = document.querySelector('[data-lc-ready]');
      const style = getComputedStyle(document.documentElement);
      const visible = el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
      const small = root ? [...root.querySelectorAll('button, a[href], input, textarea, select')].filter(visible)
        .filter(el => el.getBoundingClientRect().height < 43.5 && !el.closest('[data-qc-touch-exempt]'))
        .map(el => `${el.tagName.toLowerCase()}「${(el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 14)}」${Math.round(el.getBoundingClientRect().height)}px`) : [];
      return {
        inShell: !!root && [...document.querySelectorAll('a, button')].some(el => !root.contains(el) && /知识库|百宝箱|首页/.test(el.textContent || el.getAttribute('aria-label') || '')),
        overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        small, text: document.body.innerText,
        primaries: [...document.querySelectorAll('.map-btn-primary')].filter(visible).map(b => b.textContent.trim()),
        vars: ['--text-primary', '--text-secondary', '--text-muted', '--bg-base'].map(v => style.getPropertyValue(v).trim()),
        wipBadge: /试运行/.test(document.body.innerText),
        type: (() => {
          const sizes = new Set(), weights = new Set(), sans = new Set();
          if (!root) return { sizes: [], weights: [], sans: [] };
          const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
          while (w.nextNode()) {
            const n = w.currentNode; if (!n.textContent.trim()) continue;
            const el = n.parentElement; const r = el.getBoundingClientRect(); if (!r.width || r.bottom < 0 || r.top > innerHeight) continue;
            const cs = getComputedStyle(el); sizes.add(cs.fontSize); weights.add(cs.fontWeight);
            if (!/mono|Menlo|Consolas/i.test(cs.fontFamily)) sans.add(cs.fontSize);
          }
          return { sizes: [...sizes], weights: [...weights], sans: [...sans] };
        })(),
      };
    });
    const toRgb = (value, base) => {
      const hex = value.match(/^#([0-9a-f]{6})$/i);
      if (hex) return [0, 2, 4].map(i => parseInt(hex[1].slice(i, i + 2), 16));
      const rgba = value.match(/rgba?\(([^)]+)\)/);
      if (!rgba) return null;
      const [r, g, b, a = 1] = rgba[1].split(',').map(Number);
      return base ? [r, g, b].map((c, i) => Math.round(c * a + base[i] * (1 - a))) : [r, g, b];
    };
    const bg = toRgb(m.vars[3]);
    const contrast = bg ? m.vars.slice(0, 3).map(v => { const c = toRgb(v, bg); return c ? Number(ratio(c, bg).toFixed(2)) : null; }) : [];
    const order = await audit(frame);
    const dep = await depth(frame);
    if (shots) await page.screenshot({ path: path.join(shots, `${screen.id}-${theme}.png`) });
    screens.push({ id: screen.id, theme, viewport: screen.viewport, errors, overflow: m.overflow, small: m.small, contrast, inShell: m.inShell, emojiInText: emoji.test(m.text), primaries: m.primaries, wipBadge: m.wipBadge, text: m.text, type: m.type, order, depth: dep });
    await ctx.close();
  }
}

if (screensOnly) { console.log(JSON.stringify(screens.map(s => ({ id: s.id, theme: s.theme, ...s.depth })))); await browser.close(); server.close(); process.exit(0); }
/* ---------- 业务流程（真实路径） ---------- */
const scr = id => design.screens.find(s => s.id === id);
const flows = {};
async function flow(id, screenId, theme, fn) {
  const { ctx, frame, page, errors } = await open(scr(screenId), theme);
  try { flows[id] = await fn(frame, page); } catch (e) { flows[id] = { pass: false, note: `执行出错：${e.message.split('\n')[0].slice(0, 200)}` }; }
  if (errors.length) flows[id] = { pass: false, note: `${flows[id].note}；报错：${errors[0]}` };
  await ctx.close();
}
const wait = ms => new Promise(r => setTimeout(r, ms));
const text = (f, s) => f.$eval(s, el => el.textContent.trim());

const bodyText = f => f.evaluate(() => document.body.innerText);
await flow('A-08', 'draft-generating', 'light', async (f, page) => {
  const t = await bodyText(f);
  await page.reload(); const g = page.frame({ url: /\/proto/ }) ?? page.frames()[1];
  await g.waitForSelector('[data-lc-ready=draft-generating]', { timeout: 15000 });
  const again = await g.$$eval('[data-lc=lesson-progress] [data-gen]', els => els.length);
  return { pass: /已用 /.test(t) && /预计还需约/.test(t) && /依据/.test(t) && again > 0, note: `生成画面有「已用 / 预计还需约 / 依据」；刷新后仍是同一份草稿，${again} 课的进度原样恢复` };
});
await flow('A-13', 'agent-new', 'light', async f => {
  const dis0 = await f.$eval('[data-lc=start-outline]', b => b.disabled);
  const hint0 = await text(f, '[data-lc=create-hint]');
  await f.click('[data-lc=use-sample]'); await f.waitForSelector('[data-lc=source-list]');
  await wait(300);
  const topic = await f.$eval('[data-lc=topic]', i => i.value);
  const en = await f.$eval('[data-lc=start-outline]', b => !b.disabled);
  return { pass: dis0 && /主题|模板|资料/.test(hint0) && topic.length > 0 && en, note: `打开时主按钮 disabled，提示「${hint0}」；点「用示例资料」后主题「${topic}」、资料列表出现、主按钮可用` };
});
await flow('A-14', 'agent-new', 'dark', async f => {
  await f.click('[data-lc=use-sample]'); await f.waitForSelector('[data-lc=source-list]'); await wait(300);
  await f.click('[data-lc=start-outline]');
  await f.waitForSelector('[data-lc-ready=draft-outlining]', { timeout: 8000 });
  const run = await f.evaluate(() => /RUN/.test(document.querySelector('[data-lc=agent-run]')?.innerText ?? ''));
  const model = await text(f, '[data-lc=run-model]');
  const t0 = Date.now();
  await f.waitForSelector('[data-lc-ready=draft-outline]', { timeout: 15000 });
  const n = await f.$$eval('[data-lc=outline-title]', els => els.length);
  return { pass: run && model.length > 3 && n > 0, note: `提交后进入拟大纲，日志有 RUN 行、模型「${model}」；约 ${Math.round((Date.now() - t0) / 1000)} 秒后出现可编辑大纲（${n} 课）` };
});
await flow('A-15', 'draft-outline', 'light', async f => {
  const n0 = await f.$$eval('[data-lc=outline-title]', els => els.length);
  await f.fill('[data-lesson-outline=wk1] [data-lc=outline-title]', '收集本周素材');
  await f.click('[data-lesson-outline=wk3] [data-lc=outline-delete]');
  await f.click('[data-lc=generate]');
  await f.waitForSelector('[data-lc=lesson-progress]', { timeout: 8000 });
  const rows = await f.$$eval('[data-lc=lesson-progress] [data-gen]', els => els.map(e => e.innerText.split('\n').find(x => x.trim().length > 2)));
  return { pass: rows.length === n0 - 1 && rows.some(r => r?.includes('收集本周素材')), note: `大纲 ${n0} 课；改第 1 课课名、删第 3 课后生成，进度里 ${rows.length} 课，第 1 课为「${rows[0]}」` };
});
await flow('A-17', 'draft-generating', 'dark', async f => {
  const failed = await f.$$eval('[data-lc=part-failed]', els => els.length);
  await f.click('[data-lc=retry-part]');
  await f.waitForSelector('[data-lc-ready=draft-ready]', { timeout: 15000 });
  const left = await f.$$eval('[data-lc=part-failed]', els => els.length);
  const pub = await f.$eval('[data-lc=publish]', b => !b.disabled);
  return { pass: failed === 1 && left === 0 && pub, note: `失败 ${failed} 项（第 1 课视频）；点「重做这一项」后进入待发布，失败 ${left} 项，发布按钮可用（失败存在时代码里 disabled）` };
});
await flow('A-18', 'draft-ready', 'light', async f => {
  await f.click('[data-lc=preview]'); await f.waitForSelector('[data-lc=preview-bar]', { timeout: 8000 });
  const bar = await text(f, '[data-lc=preview-bar]');
  await f.click('[data-lc=preview-bar] a'); await f.waitForSelector('[data-lc=publish]', { timeout: 8000 });
  await f.click('[data-lc=publish]'); await f.waitForSelector('[data-lc=published]', { timeout: 8000 });
  const stats = await text(f, '[data-lc=published]');
  const inCenter = await f.evaluate(async () => { const r = await fetch('/api/tutorial-agent/tutorials'); const j = await r.json(); return j.data.learnable.some(x => x.courseId === 'kb-team-docs'); });
  return { pass: /预览/.test(bar) && /在学/.test(stats) && inCenter, note: `预览条「${bar.slice(0, 30)}」；发布后显示「${stats.replace(/\s+/g, ' ').slice(0, 40)}」，学习中心可学列表出现这门教程` };
});
await flow('A-22', 'lesson-video', 'light', async f => {
  const note = await text(f, '[data-lc=resume-note]');
  await f.click('[data-line="3"]'); await wait(500);
  const t = await f.$eval('video', v => v.currentTime);
  const cur = await f.$eval('[data-line="3"]', el => el.getAttribute('aria-current'));
  return { pass: Math.abs(t - 13.2) < 0.8 && cur === 'true' && /0:09/.test(note), note: `打开提示「${note.slice(0, 18)}」；点第 4 行后 currentTime=${t.toFixed(1)}，aria-current=${cur}` };
});
await flow('A-23', 'lesson-no-video', 'light', async f => {
  const p1 = await text(f, '[data-lc=pdf-page]');
  await f.click('[aria-label=下一页]'); await wait(700);
  const p2 = await text(f, '[data-lc=pdf-page]');
  const v = await f.$eval('[data-lc=media-video]', b => ({ dis: b.disabled, unit: b.querySelector('.lc-unit')?.textContent }));
  const href = await f.$eval('[data-lc=pdf-download]', a => a.getAttribute('href').slice(0, 20));
  return { pass: p1 === '第 4 / 8 页' && p2 === '第 5 / 8 页' && v.dis && v.unit === '无' && href.startsWith('data:application/pdf'), note: `打开「${p1}」，下一页「${p2}」；视频页签 disabled 显示「${v.unit}」；可下载` };
});
await flow('A-24', 'lesson-article', 'light', async f => {
  const pressed = await f.$eval('[data-lc=media-article]', b => b.getAttribute('aria-pressed'));
  await f.$eval('[data-lc=article-end]', el => el.scrollIntoView({ block: 'center' })); await wait(700);
  const fin = await f.$eval('[data-lc=article-end]', el => el.dataset.finished);
  return { pass: pressed === 'true' && fin === 'true', note: `用 ?lesson=l1&media=article 打开即为图文；滚动到文末 data-finished=${fin}` };
});
await flow('A-26', 'lesson-follow', 'light', async f => {
  await f.click('[data-step=l1s2] [data-lc=copy-prompt]'); await wait(400);
  const st = await f.$eval('[data-step=l1s2] [data-lc=copy-prompt]', b => b.dataset.copied);
  const msg = await text(f, '[data-step=l1s2] [data-lc=copy-state]');
  return { pass: ['ok', 'manual'].includes(st) && /已复制|手动复制/.test(msg), note: `点「复制给智能体」后 data-copied=${st}，提示「${msg}」（预览沙箱可能拦截剪贴板，此时选中文字请手动复制）` };
});
await flow('A-27', 'lesson-follow', 'dark', async f => {
  const ids = await f.$$eval('[data-step]', els => els.map(e => e.dataset.step));
  for (const id of ids) { await f.click(`[data-step=${id}] [data-lc=step-done]`); await f.waitForSelector(`[data-step=${id}][data-done=true]`, { timeout: 5000 }); }
  await wait(400);
  const lesson = await f.$eval('[data-lesson=l1]', el => el.dataset.status);
  const top = await text(f, '[data-lc=course-progress]');
  await f.click(`[data-step=${ids[0]}] [data-lc=step-undo]`); await f.waitForSelector(`[data-step=${ids[0]}][data-done=false]`, { timeout: 5000 }); await wait(400);
  const top2 = await text(f, '[data-lc=course-progress]');
  return { pass: lesson === 'done' && /已学 1\/5/.test(top) && /已学 0\/5/.test(top2), note: `点完 ${ids.length} 步后目录第 1 课 data-status=${lesson}，顶部「${top}」；撤销第 1 步后「${top2}」` };
});
await flow('A-28', 'lesson-follow', 'light', async f => {
  const run = async (txt) => {
    if (!(await f.$('[data-step=l1s2] [data-lc=check-input]'))) await f.click('[data-step=l1s2] [data-lc=open-check]');
    await f.fill('[data-step=l1s2] [data-lc=check-input]', txt);
    await f.click('[data-step=l1s2] [data-lc=check-submit]');
    await f.waitForSelector('[data-step=l1s2] [data-lc=check-verdict]', { timeout: 10000 });
    return f.$eval('[data-step=l1s2] [data-lc=check-verdict]', el => [el.dataset.verdict, el.textContent.trim()]);
  };
  const short = await run('找到了');
  await f.$eval('[data-step=l1s2] [data-lc=check-verdict]', el => el.removeAttribute('data-lc'));
  const full = await run('1. src/checkout/applyCoupons.ts:13 满减被乘上折扣率，输入 299 元满 200 减 30 再 9 折，期望 242.10 实际 272.00');
  return { pass: short[0] === 'needs-work' && full[0] === 'pass', note: `短内容→${short[0]}「${short[1].slice(0, 24)}」；完整回复→${full[0]}「${full[1].slice(0, 20)}」` };
});
await flow('A-30', 'agent-new', 'light', async f => {
  await f.setInputFiles('[data-lc=file-input]', { name: 'empty.md', mimeType: 'text/markdown', buffer: Buffer.alloc(0) });
  await f.waitForSelector('[data-lc=source-list]'); await wait(300);
  const row = await f.$eval('[data-lc=source-list]', el => el.innerText);
  await f.fill('[data-lc=topic]', '测试主题');
  const dis = await f.$eval('[data-lc=start-outline]', b => b.disabled);
  return { pass: /文件是空的/.test(row) && dis, note: `上传空文件后资料列表写「${row.split('\n').find(l => /空/.test(l))}」；填了主题主按钮仍 disabled（至少要一份可用资料）` };
});
await flow('A-31', 'agent-home', 'light', async f => {
  const row = await f.$eval('[data-lc=mine-row]', el => el.innerText.replace(/\s+/g, ' '));
  await f.click('[data-lc=mine-row] button');
  await f.waitForSelector('[data-lc-ready^=draft-]', { timeout: 8000 });
  const st = await f.$eval('[data-lc-ready^=draft-]', el => el.dataset.lcReady);
  return { pass: !!st, note: `首页第一份「${row.slice(0, 40)}」，点「继续」打开草稿页，就绪状态 ${st}` };
});
await flow('A-38', 'lesson-start', 'light', async f => {
  const m = await f.evaluate(() => { const sc = document.querySelector('.lc-scroll'); const st = document.querySelector('[data-step]'); const top = st.getBoundingClientRect().top - sc.getBoundingClientRect().top; return { top: Math.round(top), vh: sc.clientHeight, before: [...document.querySelectorAll('button, a[href]')].filter(e => { const r = e.getBoundingClientRect(); return r.height > 0 && r.top < st.getBoundingClientRect().top; }).length }; });
  await f.click('[data-step=l1s1] [data-lc=explain]'); await wait(1600);
  const v = await f.$eval('[data-step=l1s1] video', el => ({ t: el.currentTime, paused: el.paused }));
  await f.$eval('[data-step=l1s1] video', el => { el.currentTime = 8.7; return el.play().catch(() => undefined); }); await wait(1200);
  const stop = await f.$eval('[data-step=l1s1] video', el => ({ t: el.currentTime, paused: el.paused }));
  await f.click('[data-lc=lesson-row][data-lesson=l2]'); await f.waitForSelector('[data-step=l2s1]'); await wait(400);
  await f.click('[data-step=l2s1] [data-lc=explain]'); await wait(400);
  const page = await f.$eval('[data-step=l2s1] [data-lc=explain-page] figcaption', el => el.textContent);
  return { pass: m.top < m.vh && m.before <= 12 && v.t >= 4.3 && v.t < 8.9 && stop.paused && stop.t <= 9.4 && /第 4 页/.test(page), note: `打开第 1 课，第 1 步在首屏 ${m.top}px 处（首屏高 ${m.vh}px），之前可点元素 ${m.before} 个；看讲解从 ${v.t.toFixed(1)} 秒播放，到 ${stop.t.toFixed(1)} 秒自动停；第 2 课看教材显示「${page.slice(0, 18)}」` };
});
await flow('A-39', 'lesson-follow', 'light', async (f, page) => {
  await f.fill('[data-step=l1s1] [data-field="改动链接"]', 'https://code.example/merge/482');
  await f.fill('[data-step=l1s1] [data-field="一句话需求"]', '先减后折，应付不低于 0');
  await f.click('[data-step=l1s1] h3'); await wait(500);
  const s2 = await f.evaluate(() => ({ v: document.querySelector('[data-step=l1s2] [data-field="改动链接"]').value, chip: document.querySelector('[data-step=l1s2] .lc-chip')?.textContent, prompt: document.querySelector('[data-step=l1s2] [data-lc=agent-prompt]').innerText, state: document.querySelector('[data-step=l1s2] [data-lc=copy-state]').innerText }));
  const saved = await f.evaluate(async () => { const r = await fetch('/api/learning/courses/automation-testing'); const j = await r.json(); return j.data.lessons[0].fields; });
  return { pass: s2.v === 'https://code.example/merge/482' && /已从第 1 步带过来/.test(s2.chip ?? '') && !/\{改动链接\}|\{一句话需求\}/.test(s2.prompt) && s2.prompt.includes('先减后折') && s2.state === '已经填好，可以复制了' && saved?.['改动链接'] === 'https://code.example/merge/482', note: `第 2 步「改动链接」已带上并标「${s2.chip}」，话里无花括号、提示「${s2.state}」；服务端已存 ${Object.keys(saved ?? {}).length} 个字段` };
});
await flow('A-40', 'lesson-follow', 'dark', async f => {
  for (const id of ['l1s1', 'l1s2', 'l1s3', 'l1s4']) { await f.click(`[data-step=${id}] [data-lc=step-done]`); await f.waitForSelector(`[data-step=${id}][data-done=true]`, { timeout: 5000 }); }
  await wait(400);
  const prim = await f.$$eval('.map-btn-primary', els => els.filter(e => e.getClientRects().length).map(e => e.textContent.trim()));
  const card = await text(f, '[data-lc=lesson-complete]');
  await f.click('[data-lc=next-lesson]'); await wait(700);
  const h1 = await text(f, 'h1');
  return { pass: prim.length === 1 && /下一课：视觉验收/.test(prim[0]) && /第 1 课学完了/.test(card) && h1 === '视觉验收：截图、对照、标注', note: `四步做完出现「${card.slice(0, 7)}」，页面主按钮只有「${prim.join('、')}」，点击后进入「${h1}」` };
});
await browser.close(); server.close();

/* ---------- 汇总 ---------- */
const S = id => screens.filter(s => s.id === id);
const every = (rows, fn) => rows.length > 0 && rows.every(fn);
const phones = screens.filter(s => s.viewport === 'phone');
const desktopContrast = screens.filter(s => ['lesson-follow', 'agent-home'].includes(s.id));
const measure = {
  'A-01': { pass: every(screens, s => s.inShell), note: screens.every(s => s.inShell) ? `${screens.length} 次打开都在 AppShell 主区内，壳的导航在页面之外` : '不在壳内：' + screens.filter(s => !s.inShell).map(s => s.id + '/' + s.theme).join('、') },
  'A-02': { pass: hexHits.length === 0 && centerHits.length === 0, note: hexHits.length || centerHits.length ? [...hexHits, ...centerHits].join('；') : `pages/learning-course ${pageFiles.length} 个文件与学习中心页新增行无颜色字面量` },
  'A-03': { pass: every(desktopContrast, s => s.contrast.length === 3 && s.contrast.every(c => c >= 4.5)), note: desktopContrast.map(s => `${s.id}/${s.theme}：正文 ${s.contrast[0]}，次要 ${s.contrast[1]}，弱化 ${s.contrast[2]}`).join('；') },
  'A-04': { pass: emojiHits.length === 0 && screens.every(s => !s.emojiInText), note: emojiHits.length ? emojiHits.join('、') : '源码与全部画面渲染文本无 emoji' },
  'A-06': { pass: every(phones, s => s.overflow <= 0 && s.small.length === 0), note: phones.map(s => `${s.id}/${s.theme}：溢出 ${s.overflow}px${s.small.length ? '，小于 44px：' + [...new Set(s.small)].join('、') : '，新增可点元素均 ≥ 44px'}`).join('；') },
  'A-07': { pass: navOk, note: navOk ? 'navRegistry 有 /tutorial-agent（section: toolbox、wip: true）与 /new、/drafts/:draftId 两条子路由；toolboxStore 有 builtin-tutorial-agent（wip: true）' : '注册不全' },
  'A-10': { pass: svcOk && pagesUseSuccess >= 3, note: `learningCourses.ts 与 tutorialAgent.ts 只经 apiRequest / apiMultipartRequest（无裸 fetch）；${pagesUseSuccess} 个页面文件按 res.success 分支、错误取 res.error?.message` },
};
const SCALE = new Set(['13px', '14px', '16px', '24px', '40px']);
const typeBad = screens.filter(s => s.type.sizes.length > 5 || s.type.weights.some(w => !['400', '600'].includes(w)) || s.type.sans.some(x => !SCALE.has(x)));
const maxSizes = Math.max(...screens.map(s => s.type.sizes.length));
measure['A-34'] = { pass: typeBad.length === 0, note: typeBad.length ? typeBad.map(s => `${s.id}/${s.theme}：字号 ${s.type.sizes.join('、')}；字重 ${s.type.weights.join('、')}`).join('；') : `${screens.length} 次打开：字号全部落在 13 / 14 / 16 / 24 / 40（与 Next.js Learn 实测刻度一致，代码 13）；每屏最多 ${maxSizes} 种字号；字重只有 400 / 600` };
const orderBad = screens.filter(s => s.order.wraps.length || s.order.baselines.length);
measure['A-35'] = { pass: orderBad.length === 0, note: orderBad.length ? orderBad.map(s => `${s.id}/${s.theme}：${[...s.order.wraps, ...s.order.baselines].slice(0, 3).join('；')}`).join('；') : `${screens.length} 次打开：按钮、页签与单行标签无折行；同一行内不同字号的文字基线差均 ≤ 2.5px` };
const depthBad = screens.filter(s => s.depth.visual < 3 || s.depth.raised < 2 || s.depth.muted > 40);
measure['A-37'] = { pass: depthBad.length === 0, note: depthBad.length ? depthBad.map(s => `${s.id}/${s.theme}：画面 ${s.depth.visual}%、凸起 ${s.depth.raised}、弱化字 ${s.depth.muted}%`).join('；') : `${screens.length} 次打开：首屏画面 ${Math.min(...screens.map(s => s.depth.visual))}%–${Math.max(...screens.map(s => s.depth.visual))}%，凸起层 ${Math.min(...screens.map(s => s.depth.raised))}–${Math.max(...screens.map(s => s.depth.raised))} 个，弱化色文字最多 ${Math.max(...screens.map(s => s.depth.muted))}%` };
for (const [id, r] of Object.entries(flows)) measure[id] = r;
const errorsTotal = screens.reduce((n, s) => n + s.errors.length, 0);
const primaryNote = [...new Set(screens.filter(s => s.viewport === 'desktop').map(s => `${s.id}：${s.primaries.join('、') || '无'}`))].join('；');
const items = design.acceptance.map(a => {
  const auto = measure[a.id];
  const human = walkthrough[a.id];
  const status = auto ? (auto.pass ? 'passed' : 'failed') : human ? human.status : 'unverified';
  const note = auto ? `测量：${auto.note}` : human?.note ?? '未走查';
  return { id: a.id, ...(a.ruleId ? { ruleId: a.ruleId } : {}), name: `${a.id}${a.ruleId ? ' ' + a.ruleId : ''} ${a.rule}`.slice(0, 160), pass: status === 'passed', status, note };
});
const primaryOk = screens.every(s => s.primaries.length <= 1);
items.push({ id: 'C-01', name: 'C-01 预览容器零报错（所有画面 × 主题）', pass: !errorsTotal, status: errorsTotal ? 'failed' : 'passed', note: errorsTotal ? screens.filter(s => s.errors.length).map(s => `${s.id}/${s.theme}：${s.errors[0]}`).join('；') : `${screens.length} 次打开，控制台与 CSP 报错 0 条` });
items.push({ id: 'C-02', name: 'C-02 每屏 primary 按钮不超过一个（测量，供 A-05 人工核对）', pass: primaryOk, status: primaryOk ? 'passed' : 'failed', note: primaryNote.slice(0, 900) });
const out = { runAt: new Date().toISOString().slice(0, 10), browser: 'Chromium（Playwright），本机还原 CDS 预览容器（技能 design-preview-contract.json 的 CSP 响应头与桥接脚本、sandbox="allow-scripts"），桌面 1440×900 与手机 375×812、浅色与深色', url: design.prototype, total: items.length, passed: items.filter(i => i.pass).length, items };
writeFileSync(path.join(dir, 'checks/result.json'), JSON.stringify(out, null, 2) + '\n');
console.log(JSON.stringify({ passed: out.passed, total: out.total, failed: items.filter(i => !i.pass).map(i => `${i.id}: ${i.note}`.slice(0, 300)) }, null, 1));
