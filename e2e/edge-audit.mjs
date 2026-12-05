/**
 * 边缘检查：选中、聚焦、悬停、按下的时候，有没有哪一圈被切掉。判据在 edge-audit-core.mjs。
 *
 * 用法：
 *   node e2e/edge-audit.mjs --page https://<地址>/document-store            任意一页，静止、悬停、聚焦、按下各查一遍
 *   node e2e/edge-audit.mjs --page <地址> --screens e2e/edge-audit-emergence.mjs   再照脚本走到选中、打开这些状态
 *
 * 可选：
 *   --widths 1440,1920,1000,375   默认四种都跑；375 按手机（触屏）开
 *   --themes dark,light           默认两种都跑
 *   --scope 'main, [role=dialog]' 只看哪一块
 *   --out 目录                    每处存一张放大图，另存 report.json
 *   --state 文件                  登录态（playwright 的 storageState）；或者给 MAP_USER、MAP_PASSWORD 环境变量，自己登录
 *
 * 报出来一处就以退出码 1 结束。有意切掉的写进 ALLOW，逐条说明原因。
 * 浏览器用 e2e 里装好的 playwright；CDS_PLAYWRIGHT 可以指向别处的 playwright 或 playwright-core。
 */
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ALLOW, BOTTOM_FN, EDGE_FN } from './edge-audit-core.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export async function loadChromium() {
  let dir = process.env.CDS_PLAYWRIGHT;
  for (const root of [path.join(HERE, 'node_modules'), path.join(HERE, '../prd-admin/node_modules')]) {
    if (dir) break;
    for (const name of ['playwright', 'playwright-core', '@playwright/test']) if (!dir && existsSync(path.join(root, name, 'index.mjs'))) dir = path.join(root, name);
    const store = path.join(root, '.pnpm'), hit = !dir && existsSync(store) && readdirSync(store).find((n) => n.startsWith('playwright-core@'));
    if (hit) dir = path.join(store, hit, 'node_modules/playwright-core');
  }
  if (!dir) throw new Error('找不到 playwright：先在 e2e 目录装依赖，或设置 CDS_PLAYWRIGHT');
  return (await import(pathToFileURL(path.join(dir, 'index.mjs')).href)).chromium;
}
export const launch = async () => {
  const chromium = await loadChromium();
  return process.env.CHROME_PATH ? chromium.launch({ executablePath: process.env.CHROME_PATH }) : chromium.launch({ channel: 'chrome' }).catch(() => chromium.launch());
};

const CONTROL = 'button, a[href], input:not([type=hidden], [type=file]), textarea, select, [role=button], [role=tab], [role=option], [role=menuitem], [tabindex]:not([tabindex="-1"])';
/** 动画和过渡直接到头，量的是停下来以后的样子 */
const SETTLE = '*, *::before, *::after { transition-duration: 0s !important; transition-delay: 0s !important; animation-duration: .001s !important; animation-delay: 0s !important; scroll-behavior: auto !important; caret-color: transparent !important; }';

/**
 * 查现在这一屏。
 * @param page playwright 的页面
 * @param {{ scope?: string, allow?: typeof ALLOW, states?: string[], limit?: number, onFound?: (item: any) => Promise<void> }} o
 *   keepMouse 不动鼠标：正拖着东西、正指着东西的时候用
 *   states 默认静止、悬停、聚焦、按下都查；只想看某个特别状态的静止画面就给 ['静止']
 */
export async function auditScreen(page, { scope = 'body', allow = ALLOW, states = ['静止', '悬停', '聚焦', '按下'], limit = 160, onFound, keepMouse } = {}) {
  const style = await page.addStyleTag({ content: SETTLE });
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
  if (states.includes('静止')) { await probe('静止'); await add('滚到头', await page.evaluate(BOTTOM_FN, scope)); }

  /* 同一种控件查第一个、最后一个和中间一个：贴边的总在两头 */
  const ids = states.some((s) => s !== '静止') ? await page.evaluate(([scope, CONTROL]) => {
    const groups = new Map();
    for (const root of document.querySelectorAll(scope)) for (const el of [root, ...root.querySelectorAll(CONTROL)]) {
      if (!el.matches(CONTROL) || el.disabled || el.hasAttribute('data-edge')) continue;
      const s = getComputedStyle(el), r = el.getBoundingClientRect();
      if (s.visibility === 'hidden' || r.width < 4 || r.height < 4 || Number(s.opacity) === 0) continue;
      const key = `${el.tagName}|${el.className}|${el.parentElement?.className}|${el.getAttribute('aria-pressed')}|${el.getAttribute('data-testid')}`;
      groups.set(key, [...(groups.get(key) ?? []), el]);
    }
    let n = 0;
    for (const list of groups.values()) for (const el of new Set([list[0], list[list.length >> 1], list.at(-1)])) el.setAttribute('data-edge', String(n++));
    return n;
  }, [scope, CONTROL]) : 0;
  const client = states.includes('按下') && ids ? await page.context().newCDPSession(page) : undefined;
  if (client) { await client.send('DOM.enable'); await client.send('CSS.enable'); }
  const back = await page.evaluate(() => { window.__edgeScroll = [...document.querySelectorAll('*')].filter((e) => e.scrollTop || e.scrollLeft).map((e) => [e, e.scrollLeft, e.scrollTop]); return window.__edgeScroll.length; });
  for (let i = 0; i < Math.min(ids, limit); i++) {
    const only = `[data-edge="${i}"]`, el = page.locator(only).first();
    if (!await el.count()) continue;
    if (states.includes('聚焦')) {
      await page.keyboard.press('Shift');                                   // 让浏览器按键盘操作处理，才会出聚焦的描边
      /* 滚进来交给浏览器和页面自己做，等它停稳 */
      await el.evaluate((e) => { e.focus(); return new Promise((done) => { let was = '', same = 0, n = 0; const look = () => { const r = e.getBoundingClientRect(), now = `${r.x},${r.y}`; same = now === was ? same + 1 : 0; was = now; if (same > 5 || ++n > 60) done(); else requestAnimationFrame(look); }; look(); }); });
      await probe('聚焦', only, true);
      await el.evaluate((e) => e.blur()).catch(() => {});
    }
    const spot = states.includes('悬停') || client ? await el.evaluate((e) => { if (!e.closest('.react-flow, [data-pannable]')) e.scrollIntoView({ block: 'nearest', inline: 'nearest' }); const r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2; return { x, y, on: e.contains(document.elementFromPoint(x, y)) }; }) : undefined;
    if (states.includes('悬停') && spot?.on) { await page.mouse.move(spot.x, spot.y); await probe('悬停', only); await page.mouse.move(1, 1); }
    if (client) {
      /* 按下用浏览器调试接口强制，不真的按：真按会把东西点开、拖走 */
      const { root } = await client.send('DOM.getDocument'), { nodeId } = await client.send('DOM.querySelector', { nodeId: root.nodeId, selector: only }).catch(() => ({}));
      if (nodeId) { await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: ['hover', 'active'] }); await probe('按下', only); await client.send('CSS.forcePseudoState', { nodeId, forcedPseudoClasses: [] }); }
    }
  }
  await page.evaluate(() => { for (const e of document.querySelectorAll('[data-edge]')) e.removeAttribute('data-edge'); for (const [e, x, y] of window.__edgeScroll ?? []) { e.scrollLeft = x; e.scrollTop = y; } delete window.__edgeScroll; });
  void back;
  await client?.detach();
  await style.evaluate((e) => e.remove()).catch(() => {});
  return { found: [...all.values()], excused, checked: Math.min(ids, limit) };
}

/** 把一处放大拍下来，周围留一圈，看得出是被谁切的 */
export async function closeUp(page, item, file) {
  const view = page.viewportSize(), pad = 36, x = Math.max(0, item.at.l - pad), y = Math.max(0, item.at.t - pad);
  const w = Math.min(view.width - x, Math.min(item.at.r - item.at.l, 420) + pad * 2), h = Math.min(view.height - y, Math.min(item.at.b - item.at.t, 320) + pad * 2);
  if (w > 4 && h > 4) await page.screenshot({ path: file, clip: { x, y, width: w, height: h } }).catch(() => {});
}

export const line = (f) => `${f.rule}：${f.what}${f.words ? `「${f.words}」` : ''}，${f.states.join('、')}，${f.by ? `被 ${f.by} ` : ''}${f.side}边 ${f.px}px${f.count > 1 ? `，同类 ${f.count} 处` : ''}`;

async function main() {
  const argv = process.argv.slice(2), opt = (name, or) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : or; };
  const url = opt('page');
  if (!url) { console.error('缺少 --page：要查哪个地址'); process.exit(2); }
  const out = opt('out'), scope = opt('scope', 'body'), session = opt('state');
  const walk = opt('screens') ? (await import(pathToFileURL(path.resolve(opt('screens'))).href)).screens : async ({ check }) => check('打开就看到的');
  if (out) mkdirSync(out, { recursive: true });
  const browser = await launch(), report = [];
  let shots = 0;
  for (const width of opt('widths', '1440,1920,1000,375').split(',').map(Number)) for (const theme of opt('themes', 'dark,light').split(',')) {
    const phone = width < 768, context = await browser.newContext({
      viewport: { width, height: phone ? 812 : width >= 1900 ? 1080 : width <= 1100 ? 760 : 900 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: 2, colorScheme: theme, ...(session && existsSync(session) ? { storageState: session } : {}),
    });
    await context.addInitScript((mode) => { try { localStorage.setItem('map-mobile-theme-v2', JSON.stringify({ state: { mode }, version: 0 })); } catch { /* 存不了就按系统主题 */ } }, theme);
    const page = await context.newPage();
    if (process.env.MAP_USER && process.env.MAP_PASSWORD && !(session && existsSync(session))) {
      await page.goto(new URL('/login', url).href); await page.fill('input[type=text]', process.env.MAP_USER); await page.fill('input[type=password]', process.env.MAP_PASSWORD); await page.keyboard.press('Enter');
      await page.waitForURL((u) => !u.pathname.startsWith('/login'));
      if (session) await context.storageState({ path: session });
    }
    await page.goto(url); await page.waitForLoadState('networkidle').catch(() => {}); await page.waitForTimeout(800);
    const check = async (name, o = {}) => {
      const r = await auditScreen(page, { scope, ...o, onFound: out ? async (f) => { f.shot = `${String(++shots).padStart(3, '0')}.png`; await closeUp(page, f, path.join(out, f.shot)); } : undefined });
      report.push({ screen: name, width, theme, ...r });
      console.log(`${width} ${theme} ${name}：${r.found.length ? `${r.found.length} 处` : '没有'}（试了 ${r.checked} 个控件）`);
      for (const f of r.found) console.log(`  - ${line(f)}${f.shot ? `  ${f.shot}` : ''}`);
    };
    try { await walk({ page, check, width, phone, theme, url }); } catch (error) { report.push({ screen: '没走完', width, theme, found: [], excused: {}, checked: 0, error: String(error.message).slice(0, 300) }); console.log(`${width} ${theme} 没走完：${String(error.message).slice(0, 300)}`); }
    await context.close();
  }
  await browser.close();
  const kinds = new Map();
  for (const s of report) for (const f of s.found) { const key = [f.rule, f.what, f.by, f.side].join('|'); kinds.set(key, { ...(kinds.get(key) ?? { ...f, where: [] }), where: [...(kinds.get(key)?.where ?? []), `${s.width} ${s.theme} ${s.screen}`] }); }
  const excused = {}; for (const s of report) for (const [why, n] of Object.entries(s.excused)) excused[why] = (excused[why] ?? 0) + n;
  if (out) writeFileSync(path.join(out, 'report.json'), JSON.stringify({ url, kinds: [...kinds.values()], excused, screens: report }, null, 2));
  console.log(`\n查了 ${report.length} 屏，${kinds.size} 种问题。有意这样画的：${Object.entries(excused).map(([why, n]) => `${why}（${n} 次）`).join('；') || '没有'}`);
  process.exit(kinds.size || report.some((s) => s.error) ? 1 : 0);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
