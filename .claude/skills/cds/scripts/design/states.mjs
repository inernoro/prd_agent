#!/usr/bin/env node
// 画面检查：把每个画面在各种状态和各种机器上都走一遍，报出使用者一上手就会看到的毛病。原型和线上页面用同一份。
//
//   node states.mjs --dir <稿件目录> [--only 画面,画面] [--all]      查原型，写 checks/states.json，门禁 G-13 核对它
//   node states.mjs --page <网址> [--screens 走屏脚本.mjs]            查线上或本机的页面
//
// 查什么：
//   状态：静止、悬停、键盘聚焦、按下、选中、拖动、滚到头。选中的外圈、阴影、角标有没有被切，选中的那个有没有露全，字有没有被切、叠住、缩得太小。
//   机器：1920、1440、1000、375 四种宽，深浅两种外观；系统要求减少动态；没有显卡、处理器慢四倍；手机打字时只剩上半截屏幕。
//
// 省时间：先和上一版的原型逐屏比内容和样式，一模一样的沿用，只查变了的（--all 全部重来）。
// 画布和特效靠脚本动，从内容看不出变没变：原型一改，画布重查选中和拖动，特效重查慢机器。
// 有意这样画的，写进 <稿件目录>/tools/states-allow.json：[{ "what": "被切的", "by": "切它的", "why": "原因" }]，选择器要具体，次数照样数。
// 可选：--out 目录（每处存一张放大图）、--widths、--themes、--scope（线上页面只看哪一块）、--state 登录态文件，或 MAP_USER 和 MAP_PASSWORD 环境变量。
// 走屏脚本导出 screens({ page, check, width, phone, theme, url })，走到一个状态就 await check('名字')。
// 退出码：0 没有问题；1 有问题，或画面没走完；2 参数或环境问题。
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { designContentDigest, designStates } from '../../cli/design-publication-rules.mjs';
import { launchBrowser } from './browser.mjs';
import { BOTTOM_FN, EDGE_FN, MOVING_FN, PRINT_FN, SELECTED_FN, TEXT_FN, TYPING_FN } from './states-core.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sha = value => createHash('sha256').update(value).digest('hex');
const CONTROL = 'button, a[href], input:not([type=hidden], [type=file]), textarea, select, [role=button], [role=tab], [role=option], [role=menuitem], [tabindex]:not([tabindex="-1"])';
const PICK = '[aria-pressed], [aria-selected], [aria-checked]:not(input), [role=option], .react-flow__node, [data-selectable]';
const DRAG = '[draggable=true], .react-flow__node.draggable, [data-draggable]';
/** 动画和过渡直接到头，量的是停下来以后的样子 */
const SETTLE = '*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: .001s !important; animation-delay: 0s !important; scroll-behavior: auto !important; caret-color: transparent !important; }';
/** 外壳的导航来自正式代码，不是稿件画的：只看主区和弹出来的东西 */
const SCOPE = () => document.querySelector('main') ? 'main, [role=dialog], [role=menu], [role=listbox]' : 'body';
const EVERY = ['静止', '悬停', '聚焦', '按下', '选中', '拖动'];

/** 给同一种控件的第一个、中间一个和最后一个编号：贴边的总在两头。画布上的卡逐个都要 */
const mark = (page, scope, selector, name) => page.evaluate(([scope, selector, name]) => {
  const groups = new Map();
  /* 弹窗开着的时候，后面的控件点不到 */
  const modal = [...document.querySelectorAll('[role=dialog], [aria-modal=true]')].filter(el => { const r = el.getBoundingClientRect(), top = document.elementFromPoint(2, innerHeight / 2); let at = top; while (at && getComputedStyle(at).position !== 'fixed') at = at.parentElement; return r.width > 4 && at && at.getBoundingClientRect().width > innerWidth * 0.9 && !at.querySelector('main'); }).at(-1);
  for (const root of document.querySelectorAll(scope)) for (const el of [root, ...root.querySelectorAll(selector)]) {
    if (!el.matches(selector) || el.disabled || el.hasAttribute(name) || modal && !modal.contains(el)) continue;
    const s = getComputedStyle(el), r = el.getBoundingClientRect();
    if (s.visibility === 'hidden' || r.width < 4 || r.height < 4 || Number(s.opacity) === 0) continue;
    const key = `${el.tagName}|${el.className}|${el.parentElement?.className}|${el.getAttribute('aria-pressed')}|${el.getAttribute('data-testid')}`;
    groups.set(key, [...(groups.get(key) ?? []), el]);
  }
  let n = 0;
  for (const list of groups.values()) for (const el of list[0].matches('.react-flow__node') && name === 'data-pick' ? list.slice(0, 24) : new Set([list[0], list[list.length >> 1], list.at(-1)])) el.setAttribute(name, String(n++));
  return n;
}, [scope, selector, name]);

/**
 * 查现在这一屏。
 * @param page playwright 的页面
 * @param {{ scope?: string, allow?: {what:string,by?:string,why:string}[], states?: string[], limit?: number, keepMouse?: boolean, reopen?: () => Promise<void>, onFound?: (item: any) => Promise<void> }} o
 *   states 默认静止、悬停、聚焦、按下。选中和拖动会真的点、真的拖，只在给了 reopen（能重新打开这一屏）时做
 *   keepMouse 不动鼠标：正拖着东西、正指着东西的时候用
 */
export async function auditScreen(page, { scope = 'body', allow = [], states = EVERY.slice(0, 4), limit = 160, onFound, keepMouse, reopen } = {}) {
  let style = await page.addStyleTag({ content: SETTLE });
  const all = new Map(), excused = {};
  const add = async (state, list) => {
    for (const item of list) {
      const key = [item.rule, item.what, item.by, item.side].join('|'), had = all.get(key);
      if (had) { had.count += 1; had.px = Math.max(had.px, item.px); if (!had.states.includes(state)) had.states.push(state); continue; }
      const one = { ...item, states: [state], count: 1 };
      all.set(key, one);
      if (onFound) await onFound(one);
    }
  };
  const probe = async (state, only, focused) => {
    const r = await page.evaluate(EDGE_FN, { scope, allow, only, focused });
    for (const [why, n] of Object.entries(r.excused)) excused[why] = (excused[why] ?? 0) + n;
    await add(state, r.found);
  };
  if (!keepMouse) await page.mouse.move(1, 1);
  if (states.includes('静止')) { await probe('静止'); await add('滚到头', await page.evaluate(BOTTOM_FN, scope)); await add('静止', await page.evaluate(TEXT_FN, scope)); }

  const each = states.some(s => ['悬停', '聚焦', '按下'].includes(s)), ids = each ? await mark(page, scope, CONTROL, 'data-edge') : 0;
  const client = states.includes('按下') && ids ? await page.context().newCDPSession(page) : undefined;
  if (client) { await client.send('DOM.enable'); await client.send('CSS.enable'); }
  await page.evaluate(() => { window.__edgeScroll = [...document.querySelectorAll('*')].filter(e => e.scrollTop || e.scrollLeft).map(e => [e, e.scrollLeft, e.scrollTop]); });
  for (let i = 0; i < Math.min(ids, limit); i++) {
    const only = `[data-edge="${i}"]`, el = page.locator(only).first();
    if (!await el.count()) continue;
    if (states.includes('聚焦')) {
      await page.keyboard.press('Shift');                                   // 让浏览器按键盘操作处理，才会出聚焦的描边
      /* 滚进来交给浏览器和页面自己做，等它停稳 */
      await el.evaluate(e => { e.focus(); return new Promise(done => { let was = '', same = 0, n = 0; const look = () => { const r = e.getBoundingClientRect(), now = `${r.x},${r.y}`; same = now === was ? same + 1 : 0; was = now; if (same > 2 || ++n > 60) done(); else requestAnimationFrame(look); }; look(); }); });
      await probe('聚焦', only, true);
      await el.evaluate(e => e.blur()).catch(() => {});
    }
    const spot = states.includes('悬停') || client ? await el.evaluate(e => { if (!e.closest('.react-flow, [data-pannable]')) e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; return { x, y, on: e.contains(document.elementFromPoint(x, y)) }; }) : undefined;
    if (states.includes('悬停') && spot?.on) { await page.mouse.move(spot.x, spot.y); await probe('悬停', only); await page.mouse.move(1, 1); }
    if (client) {
      /* 按下用浏览器调试接口强制，不真的按：真按会把东西点开、拖走 */
      const { root } = await client.send('DOM.getDocument'), { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector: only }).catch(() => ({}));
      if (nodeId) { await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover', 'active'] }); await probe('按下', only); await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }); }
    }
  }
  await page.evaluate(() => { for (const e of document.querySelectorAll('[data-edge]')) e.removeAttribute('data-edge'); for (const [e, x, y] of window.__edgeScroll ?? []) { e.scrollLeft = x; e.scrollTop = y; } delete window.__edgeScroll; });
  await client?.detach();

  /* 选中和拖动会改变页面：点掉了、换屏了就重新打开，从下一个接着试 */
  let touched = 0;
  const again = async () => { await reopen(); style = await page.addStyleTag({ content: SETTLE }); };
  for (const [state, selector, name, most] of reopen ? [['选中', PICK, 'data-pick', 40], ['拖动', DRAG, 'data-drag-try', 4]] : []) {
    if (!states.includes(state)) continue;
    const total = Math.min(await mark(page, scope, selector, name), most);
    for (let i = 0; i < total; i++) {
      const only = `[${name}="${i}"]`, el = page.locator(only).first();
      if (!await el.count()) { await again(); await mark(page, scope, selector, name); if (!await el.count()) continue; }
      touched += 1;
      if (state === '选中') {
        await el.evaluate(e => { if (!e.closest('.react-flow, [data-pannable]')) e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); e.click(); }).catch(() => {});
        /* 镜头、列表可能要挪一下才停稳 */
        await page.waitForFunction(only => { const e = document.querySelector(only), r = e?.getBoundingClientRect(), now = e ? `${r.x},${r.y},${r.width}` : '-'; const w = window; w.__same = now === w.__was ? (w.__same ?? 0) + 1 : 0; w.__was = now; return w.__same > 8; }, only, { timeout: 2500 }).catch(() => {});
        if (!await el.count()) continue;
        const on = await el.evaluate(e => e.matches('[aria-pressed=true], [aria-selected=true], [aria-checked=true], [data-selected], .selected, .react-flow__node.selected'));
        if (on) { await probe('选中', only); await add('选中', await page.evaluate(SELECTED_FN, only)); }
      } else {
        const box = await el.boundingBox(), view = page.viewportSize(); if (!box || box.x < 0 || box.y < 0 || box.x + 20 > view.width || box.y + 20 > view.height) continue;
        const x = box.x + Math.min(box.width / 2, 60), y = box.y + Math.min(box.height / 2, 14);
        await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + Math.sign(view.width / 2 - x) * 60, y + 24, { steps: 5 }); await page.waitForTimeout(60);
        await probe('拖动', only); await page.mouse.up(); await page.mouse.move(1, 1); await page.keyboard.press('Escape');
      }
    }
  }
  await style.evaluate(e => e.remove()).catch(() => {});
  return { found: [...all.values()], excused, checked: Math.min(ids, limit) + touched };
}

/** 把一处放大拍下来，周围留一圈，看得出是被谁切的 */
export async function closeUp(page, item, file) {
  const view = page.viewportSize(), pad = 36, x = Math.max(0, item.at.l - pad), y = Math.max(0, item.at.t - pad);
  const w = Math.min(view.width - x, Math.min(item.at.r - item.at.l, 420) + pad * 2), h = Math.min(view.height - y, Math.min(item.at.b - item.at.t, 320) + pad * 2);
  if (w > 4 && h > 4) await page.screenshot({ path: file, clip: { x, y, width: w, height: h } }).catch(() => {});
}

/**
 * CDS 生成缩略图时按严格模式等 entryReadySelector（cds/src/services/design-framework-browser.ts 的 readPrototypeScreen，
 * 不取 first）：匹配到不止一个元素就等不到，这一屏没有缩略图。本地打开画面时用同一条：在稿件声明的那种屏上必须正好一个。
 * （2026-12-03 DSN-1B2D3594 V3「围绕材料提问」的就绪选择器匹配三个元素，线上一直缺缩略图，只好再发 V4）
 */
export async function entryReadyProblem(page, screen) {
  const count = await page.locator(screen.entryReadySelector).count();
  return count === 1 ? undefined
    : `${screen.id} 的 entryReadySelector「${screen.entryReadySelector}」匹配到 ${count} 个元素，CDS 按严格模式等它，生成不了缩略图。改成只指向这一屏独有的一个元素（例如给它加一个 data- 属性再选它）`;
}

const line = f => `${f.rule}：${f.what}${f.words ? `「${f.words}」` : ''}，${f.states.join('、')}，${f.by ? `被 ${f.by} ` : ''}${f.side ? `${f.side}边 ` : ''}${!f.px && !f.more ? '' : `${f.px}${/^(ms|%)$/.test(f.more) ? f.more : `px${f.more ? `（${f.more}）` : ''}`}`}${f.count > 1 ? `，同类 ${f.count} 处` : ''}`;
const viewport = width => ({ width, height: width < 768 ? 812 : width >= 1900 ? 1080 : width <= 1100 ? 760 : 900 });
const kindsOf = report => {
  const kinds = new Map();
  for (const row of report) for (const f of row.found) {
    const key = [f.rule, f.what, f.by, f.side].join('|'), had = kinds.get(key) ?? { rule: f.rule, what: f.what, words: f.words, by: f.by, side: f.side, px: f.px, more: f.more, states: [], where: [], ...(f.shot ? { shot: f.shot } : {}) };
    had.px = Math.max(had.px, f.px); for (const s of f.states) if (!had.states.includes(s)) had.states.push(s);
    had.where.push(`${row.screen} ${row.run}`); kinds.set(key, had);
  }
  return [...kinds.values()].sort((a, b) => b.where.length - a.where.length);
};
const excusedOf = report => { const sum = {}; for (const row of report) for (const [why, n] of Object.entries(row.excused)) sum[why] = (sum[why] ?? 0) + n; return sum; };

/* ───────── 原型 ───────── */
/** 上一版的原型：登记的最后一版，从 git 里取（别人发的版本用 sync 取回的快照）。取不到就当没有，全部都查 */
function previousPrototype(dir, design) {
  try {
    const registry = JSON.parse(readFileSync(path.join(dir, 'versions.json'), 'utf8')), last = registry.versions.at(-1), git = args => execFileSync('git', args, { cwd: dir, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'ignore'] });
    const prefix = git(['rev-parse', '--show-prefix']).toString().trim(), at = `${last.snapshot ?? last.commit}:${registry.path ? registry.path.replace(/\/*$/, '/') : prefix}`;
    const was = JSON.parse(git(['show', `${at}design.json`]).toString());
    return { version: last.version, screens: was.screens ?? [], html: git(['show', `${at}${was.prototype ?? design.prototype ?? 'dist/index.html'}`]) };
  } catch { return undefined; }
}

async function checkPrototype({ dir, only, all, out }) {
  const started = Date.now(), design = JSON.parse(readFileSync(path.join(dir, 'design.json'), 'utf8')), file = path.join(dir, design.prototype ?? 'dist/index.html');
  const html = readFileSync(file), receiptFile = path.join(dir, designStates.file), allowFile = path.join(dir, 'tools/states-allow.json');
  const allow = existsSync(allowFile) ? JSON.parse(readFileSync(allowFile, 'utf8')) : [], before = all ? undefined : previousPrototype(dir, design);
  /* 电脑和手机共用一个地址的画面只开一次 */
  const places = new Map(), keyOf = s => s.route + JSON.stringify(s.entryActions ?? []);
  for (const s of design.screens ?? []) if (!only || only.includes(s.id)) places.set(keyOf(s), [...(places.get(keyOf(s)) ?? []), s]);
  const jobs = [], report = [], runs = {}, same = new Set(), moving = new Set(), painting = new Set();
  const origin = 'https://cds-design.invalid', csp = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; font-src data:; img-src data: blob:; media-src data: blob:; frame-src data: blob: 'self'";
  let shots = 0; if (out) mkdirSync(out, { recursive: true });
  const plan = () => {
    for (const [n, list] of [...places.values()].entries()) {
      const themes = [...new Set(list.flatMap(s => s.themes))], wide = list.some(s => s.viewport === 'desktop'), theme = themes[n % themes.length];
      if (list.every(s => same.has(s.id))) {
        if (list.some(s => moving.has(s.id))) jobs.push({ list, width: wide ? 1000 : 375, theme, run: wide ? '1000' : '375', states: ['选中', '拖动'] });
        if (list.some(s => painting.has(s.id))) jobs.push({ list, width: wide ? 1440 : 375, theme, run: '慢机器' });
        continue;
      }
      for (const [w, width] of designStates.widths.entries()) {
        if (width >= 768 && !wide) continue;
        /* 外观只影响颜色，不影响谁切谁：每种宽里逐个控件试一种外观，另一种看静止的样子 */
        for (const [t, theme] of themes.entries()) jobs.push({ list, width, theme, run: `${width}`, each: t === (n + w) % themes.length });
      }
      jobs.push({ list, width: wide ? 1440 : 375, theme, run: '减少动态' }, { list, width: wide ? 1440 : 375, theme, run: '慢机器' }, { list, width: 375, theme, run: '手机打字' });
    }
  };
  const serve = (context, body) => context.route('**/*', route => route.request().isNavigationRequest() && route.request().url().startsWith(origin) ? route.fulfill({ contentType: 'text/html; charset=utf-8', body, headers: { 'Content-Security-Policy': csp } }) : route.request().url().startsWith('data:') ? route.continue() : route.abort());
  /** 一屏的指纹。开不起来就给一个谁也对不上的 */
  const print = async (browser, body, s) => {
    const phone = s.viewport === 'phone', context = await browser.newContext({ viewport: viewport(phone ? 375 : 1440), isMobile: phone, hasTouch: phone, colorScheme: s.themes[0], reducedMotion: 'reduce' });
    try {
      const page = await context.newPage(); await serve(context, body);
      await page.goto(`${origin}/prototype?theme=${s.themes[0]}${s.route}`, { waitUntil: 'load', timeout: 20_000 });
      for (const action of s.entryActions ?? []) await page.locator(action).first().click({ timeout: 8000 });
      await page.locator(s.entryReadySelector).first().waitFor({ timeout: 12_000 }); await page.waitForTimeout(500);
      /* 就绪选择器不唯一的画面不沿用上一版，要走一遍，好在回执里报出来 */
      if (await entryReadyProblem(page, s)) return Symbol('就绪选择器不唯一');
      const scope = await page.evaluate(SCOPE), has = selector => page.evaluate(([scope, selector]) => [...document.querySelectorAll(scope)].some(el => el.querySelector(selector)), [scope, selector]);
      if (await has(`.react-flow, [data-pannable], ${DRAG}`)) moving.add(s.id);
      if (await has('canvas')) painting.add(s.id);
      return sha(await page.evaluate(PRINT_FN, scope));
    } catch { return Symbol('没开起来'); } finally { await context.close(); }
  };
  const work = async (browser, job) => {
    const { list, width, theme, run } = job, phone = width < 768, own = list.find(s => (s.viewport === 'phone') === phone), s = own ?? list[0], slow = run === '慢机器';
    const context = await browser.newContext({ viewport: viewport(width), isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1, colorScheme: theme, reducedMotion: run === '减少动态' ? 'reduce' : 'no-preference' });
    const page = await context.newPage(), errors = [], found = [], row = { screen: s.id, run: ['减少动态', '慢机器', '手机打字'].includes(run) ? run : `${run} ${theme}`, found, excused: {}, checked: 0 };
    page.on('pageerror', error => errors.push(String(error.message).slice(0, 120)));
    await serve(context, html);
    const simple = (rule, more = {}) => found.push({ rule, what: s.name, words: '', by: '', side: '', px: 0, more: '', at: { l: 0, t: 0, r: 0, b: 0 }, states: [run], count: 1, ...more });
    const limitMs = s.entryTimeoutMs ?? 8000;
    const open = async () => {
      const at = Date.now();
      await page.goto('about:blank'); await page.goto(`${origin}/prototype?theme=${theme}${s.route}`, { waitUntil: 'load', timeout: slow ? limitMs * 2 : limitMs });
      for (const action of s.entryActions ?? []) await page.locator(action).first().click({ timeout: limitMs }).catch(error => { if (own) throw error; });
      /* 就绪标志按稿件声明的那种屏写的。窄窗口可能换了排法，标志在别的分页里：有就行，不强求看得见 */
      const declared = own && (phone || width >= 1440);
      await page.locator(own ? s.entryReadySelector : 'body').first().waitFor(declared ? { timeout: slow ? limitMs * 2 : limitMs } : { state: 'attached', timeout: 2000 }).catch(error => { if (declared) throw error; });
      const took = Date.now() - at;
      if (declared) { const problem = await entryReadyProblem(page, s); if (problem) throw Object.assign(new Error(problem), { notReady: true }); }
      if (!slow) await page.waitForTimeout(900);
      return took;
    };
    try {
      const cdp = slow && await context.newCDPSession(page); if (slow) await cdp.send('Emulation.setCPUThrottlingRate', { rate: designStates.slowdown });
      const took = await open(), scope = await page.evaluate(SCOPE);
      const shot = async item => { if (out) { item.shot = `${String(++shots).padStart(3, '0')}.png`; await closeUp(page, item, path.join(out, item.shot)); } };
      if (slow) {
        if (took > designStates.openMs) simple('慢机器上打开太久', { px: took, more: 'ms' });
        /* 没有显卡时画面由另一个进程用处理器画，所以量整个浏览器：停着不动还占半个核以上，点什么都会慢 */
        const used = async () => (await browser.meter.send('SystemInfo.getProcessInfo')).processInfo.reduce((sum, p) => sum + p.cpuTime, 0);
        await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 }); await page.waitForTimeout(900);
        const was = await used(), from = Date.now(); await page.waitForTimeout(1100);
        const share = Math.round((await used() - was) * 1000 / (Date.now() - from) * 100);
        if (share > designStates.idleCpu) simple('没有显卡时，停着不动也占着处理器', { px: share, more: '%' });
      } else if (run === '减少动态') {
        for (const item of await page.evaluate(MOVING_FN, scope)) found.push({ ...item, states: [run], count: 1 });
        const r = await auditScreen(page, { scope, allow, states: ['静止'], onFound: shot }); found.push(...r.found); row.excused = r.excused;
      } else if (run === '手机打字') {
        const total = await mark(page, scope, 'textarea, input:not([type=hidden], [type=file], [type=checkbox], [type=radio], [type=range])', 'data-type');
        for (let i = 0; i < Math.min(total, 6); i++) {
          const only = `[data-type="${i}"]`; row.checked += 1;
          await page.locator(only).first().focus().catch(() => {}); await page.setViewportSize({ width: 375, height: 812 - designStates.keyboard }); await page.waitForTimeout(150);
          await page.evaluate(only => { const e = document.querySelector(only), r = e?.getBoundingClientRect(); if (r && (r.bottom > innerHeight || r.top < 0)) e.scrollIntoView({ block: 'nearest' }); }, only);
          for (const item of await page.evaluate(TYPING_FN, only)) found.push({ ...item, states: [run], count: 1 });
          await page.setViewportSize({ width: 375, height: 812 });
        }
      } else {
        const r = await auditScreen(page, { scope, allow, onFound: shot, states: job.states ?? (job.each ? EVERY : ['静止']), reopen: async () => { await open(); } });
        found.push(...r.found); Object.assign(row, { excused: r.excused, checked: r.checked });
      }
      if (errors.length) simple('页面报错', { what: errors[0] });
      for (const each of list) (runs[each.id] ??= new Set()).add(run);
    } catch (error) {
      if (error.notReady) simple('就绪选择器不唯一，CDS 生成不了缩略图', { what: error.message });
      else if (slow && !job.again) { job.again = true; await context.close(); return 'again'; }
      else simple(slow ? '慢机器上打开太久' : '这一屏没走完', { more: String(error.message).split('\n')[0].slice(0, 200), what: s.name });
    }
    await context.close(); report.push(row);
  };
  /* 普通的一起跑；慢机器的量的是时间和处理器占用，一个一个跑，超时的再单独试一次才算 */
  const pool = async (list, size, options) => {
    if (!list.length) return;
    const browser = await launchBrowser(options); if (options.slow) browser.meter = await browser.newBrowserCDPSession();
    await Promise.all(Array.from({ length: size }, async () => { for (let job = list.shift(); job; job = list.shift()) if (await work(browser, job) === 'again') list.push(job); }));
    await browser.close();
  };
  const size = Math.max(2, Math.min(8, Math.floor(availableParallelism() / 2)));
  if (before) {
    const browser = await launchBrowser(), list = [...places.values()].flat().filter(s => before.screens.some(old => old.id === s.id && keyOf(old) === keyOf(s) && old.viewport === s.viewport && s.themes.every(t => old.themes.includes(t))));
    await Promise.all(Array.from({ length: size }, async () => { for (let s = list.shift(); s; s = list.shift()) { const [was, now] = [await print(browser, before.html, s), await print(browser, html, s)]; if (was === now) same.add(s.id); } }));
    await browser.close();
  }
  plan();
  await pool(jobs.filter(job => job.run !== '慢机器'), size, {});
  await pool(jobs.filter(job => job.run === '慢机器'), 1, { slow: true });

  const kinds = kindsOf(report), seconds = Math.round((Date.now() - started) / 1000), tried = report.reduce((sum, row) => sum + row.checked, 0);
  const receipt = { policy: designStates.policy, status: kinds.length ? 'failed' : 'passed', prototype: designContentDigest(html), checkedAt: new Date().toISOString(), seconds,
    screens: Object.fromEntries([...places.values()].flat().map(s => [s.id, [...(same.has(s.id) ? [`同 V${before.version}`] : []), ...[...runs[s.id] ?? []].sort()]])), tried, kinds, excused: excusedOf(report), allow };
  if (!only) { mkdirSync(path.dirname(receiptFile), { recursive: true }); writeFileSync(receiptFile, JSON.stringify(receipt, null, 1) + '\n'); }
  if (out) writeFileSync(path.join(out, 'report.json'), JSON.stringify(receipt, null, 1));
  for (const f of kinds) console.error(`  - ${line({ ...f, count: f.where.length })}（${f.where.slice(0, 3).join('；')}${f.where.length > 3 ? `，共 ${f.where.length} 屏` : ''}）${f.shot ? `  ${f.shot}` : ''}`);
  console.log(JSON.stringify({ states: receipt.status, kinds: kinds.length, looked: report.length, tried, same: same.size, excused: Object.values(receipt.excused).reduce((a, b) => a + b, 0), seconds }));
  return kinds.length ? 1 : 0;
}

/* ───────── 线上或本机的页面：不点、不拖，免得动到真数据；要看选中和拖动，用走屏脚本走到那一步 ───────── */
async function checkPage({ url, opt }) {
  const out = opt('out'), scope = opt('scope', 'body'), session = opt('state'), report = [], allow = opt('allow') ? JSON.parse(readFileSync(opt('allow'), 'utf8')) : [];
  const module = opt('screens') ? await import(pathToFileURL(path.resolve(opt('screens'))).href) : {}, walk = module.screens ?? (async ({ check }) => check('打开就看到的'));
  if (out) mkdirSync(out, { recursive: true });
  const browser = await launchBrowser(); let shots = 0;
  for (const width of opt('widths', designStates.widths.join(',')).split(',').map(Number)) for (const theme of opt('themes', 'dark,light').split(',')) {
    const phone = width < 768, context = await browser.newContext({ viewport: viewport(width), isMobile: phone, hasTouch: phone, deviceScaleFactor: 2, colorScheme: theme, ...(session && existsSync(session) ? { storageState: session } : {}) });
    await context.addInitScript(mode => { try { localStorage.setItem('map-mobile-theme-v2', JSON.stringify({ state: { mode }, version: 0 })); } catch { /* 存不了就按系统外观 */ } }, theme);
    const page = await context.newPage();
    if (process.env.MAP_USER && process.env.MAP_PASSWORD && !(session && existsSync(session))) {
      await page.goto(new URL('/login', url).href); await page.fill('input[type=text]', process.env.MAP_USER); await page.fill('input[type=password]', process.env.MAP_PASSWORD); await page.keyboard.press('Enter');
      await page.waitForURL(at => !at.pathname.startsWith('/login')); if (session) await context.storageState({ path: session });
    }
    await page.goto(url); await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(800);
    const check = async (name, o = {}) => {
      const r = await auditScreen(page, { scope, allow: [...allow, ...(module.ALLOW ?? [])], ...o, onFound: out ? async f => { f.shot = `${String(++shots).padStart(3, '0')}.png`; await closeUp(page, f, path.join(out, f.shot)); } : undefined });
      report.push({ screen: name, run: `${width} ${theme}`, ...r });
      console.log(`${width} ${theme} ${name}：${r.found.length ? `${r.found.length} 处` : '没有'}（试了 ${r.checked} 个控件）`);
      for (const f of r.found) console.log(`  - ${line(f)}${f.shot ? `  ${f.shot}` : ''}`);
    };
    try { await walk({ page, check, width, phone, theme, url }); } catch (error) { report.push({ screen: '没走完', run: `${width} ${theme}`, found: [], excused: {}, checked: 0, error: String(error.message).slice(0, 300) }); console.log(`${width} ${theme} 没走完：${String(error.message).slice(0, 300)}`); }
    await context.close();
  }
  await browser.close();
  const kinds = kindsOf(report), excused = excusedOf(report);
  if (out) writeFileSync(path.join(out, 'report.json'), JSON.stringify({ url, kinds, excused, screens: report }, null, 2));
  console.log(`\n查了 ${report.length} 屏，${kinds.length} 种问题。有意这样画的：${Object.entries(excused).map(([why, n]) => `${why}（${n} 次）`).join('；') || '没有'}`);
  return kinds.length || report.some(row => row.error) ? 1 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const argv = process.argv.slice(2), opt = (name, or) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : or; };
  const dir = opt('dir'), url = opt('page');
  if (!dir === !url) { console.error('用法：node states.mjs --dir <稿件目录>　或　node states.mjs --page <网址>'); process.exit(2); }
  try { process.exitCode = dir ? await checkPrototype({ dir: path.resolve(dir), only: opt('only')?.split(','), all: argv.includes('--all'), out: opt('out') && path.resolve(opt('out')) }) : await checkPage({ url, opt }); }
  catch (error) { console.error(error.message); process.exitCode = 2; }
}
