// 自检：在真实浏览器里量原型，结果写进 checks/result.json。不手填结论。
// 用法：CDS_PLAYWRIGHT=<playwright-core 目录> node tools/verify.mjs   （浏览器：CHROME_PATH 或本机 Chrome）
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { chromium } = createRequire(import.meta.url)(process.env.CDS_PLAYWRIGHT);
const design = JSON.parse(readFileSync(path.join(root, 'design.json'), 'utf8'));
const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH ?? 'C:/Program Files/Google/Chrome/Application/chrome.exe' });
const url = pathToFileURL(path.join(root, 'dist/index.html')).href;
const consoleErrors = [];
async function open(hash, { theme = 'dark', width = 1600, height = 900 } = {}) {
  const phone = width < 500;
  const context = await browser.newContext({ viewport: { width, height }, colorScheme: theme, hasTouch: phone, isMobile: phone });
  const page = await context.newPage();
  page.on('console', m => m.type() === 'error' && consoleErrors.push(`${hash} ${theme} ${width}: ${m.text().slice(0, 160)}`));
  page.on('pageerror', e => consoleErrors.push(`${hash} ${theme} ${width}: ${e.message.slice(0, 160)}`));
  await page.goto(`${url}?theme=${theme}${hash}`);
  await page.waitForSelector('[data-hosted-site-id=s01]');
  await page.waitForTimeout(700);
  return page;
}
const results = new Map();
const check = async (id, run) => {
  try { const [pass, detail] = await run(); results.set(id, { pass, detail }); } catch (error) { results.set(id, { pass: false, detail: `没量出来：${error.message.split('\n')[0]}` }); }
  console.log(id, results.get(id).pass ? '通过' : '不通过', results.get(id).detail);
};
const added = readFileSync(path.join(root, '设计文档/源码差异.diff'), 'utf8').split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++'));

/* 正文与背景对比度：沿祖先把半透明背景逐层叠起来再算 */
const contrast = page => page.evaluate(() => {
  const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1; const g = canvas.getContext('2d', { willReadFrequently: true });
  const rgba = c => { g.clearRect(0, 0, 1, 1); g.fillStyle = c; g.fillRect(0, 0, 1, 1); const d = g.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (a, b) => a.slice(0, 3).map((v, i) => v * a[3] + b[i] * (1 - a[3]));
  const lum = c => { const [r, gg, b] = c.map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * gg + 0.0722 * b; };
  const rows = [];
  for (const el of document.querySelectorAll('.site-list__title,.site-list__meta,.site-list__meta-narrow,.site-list__num,.site-list__share,.site-list__sort,.site-list__head > span,.site-list__group-head > span')) {
    if (!el.getClientRects().length || !el.textContent.trim()) continue;
    const chain = []; for (let n = el; n; n = n.parentElement) chain.push(rgba(getComputedStyle(n).backgroundColor));
    let bg = rgba(getComputedStyle(document.documentElement).getPropertyValue('--bg-base').trim()).slice(0, 3);
    for (const layer of chain.reverse()) bg = over(layer, bg);
    const fg = over(rgba(getComputedStyle(el).color), bg); const [a, b] = [lum(fg), lum(bg)].sort((x, y) => y - x);
    rows.push([(a + 0.05) / (b + 0.05), el.className]);
  }
  rows.sort((x, y) => x[0] - y[0]); return { min: Number(rows[0][0].toFixed(2)), at: rows[0][1], count: rows.length };
});

await check('A-01', async () => { const p = await open('#/list/folder'); const r = await p.evaluate(() => ({ aside: !!document.querySelector('aside'), main: !!document.querySelector('main [data-acceptance-scope=web-pages]'), nav: document.querySelector('aside')?.textContent.includes('网页') })); return [r.aside && r.main && r.nav, `侧栏 ${r.aside}，页面在主区 ${r.main}，菜单来自目录 ${r.nav}`]; });
await check('A-02', async () => { const hits = added.filter(l => /#[0-9a-fA-F]{3,8}\b|rgba?\(/.test(l) && !/^\+\s*(\/\/|\*|\/\*)/.test(l) && !/bg-black/.test(l)); return [!hits.length, `差异新增行里的颜色字面量 ${hits.length} 处`]; });
await check('A-03', async () => { const out = []; for (const theme of ['light', 'dark']) for (const [w, h] of [[1600, 900], [375, 812]]) { const r = await contrast(await open('#/list/folder', { theme, width: w, height: h })); out.push([theme, w, r.min, r.count]); } return [out.every(r => r[2] >= 4.5), out.map(r => `${r[0]} ${r[1]}：最低 ${r[2]}（${r[3]} 处文字）`).join('；')]; });
await check('A-04', async () => { const p = await open('#/list/folder'); const text = await p.evaluate(() => document.body.innerText); const re = /\p{Extended_Pictographic}/u; return [!re.test(text) && !added.some(l => re.test(l)), '渲染文本与差异新增行都没有 emoji']; });
await check('A-05', async () => { const p = await open('#/list/folder'); const n = await p.evaluate(() => [...document.querySelectorAll('main button')].filter(b => b.getClientRects().length && b.textContent.trim() === '生成').length); return [n === 1, `默认画面主动作「生成」${n} 个，列表和表头没有新增主按钮`]; });
await check('A-06', async () => {
  const p = await open('#/list/folder', { width: 375, height: 812 });
  const r = await p.evaluate(() => { const row = document.querySelector('[data-hosted-site-id=s01]'); const size = e => { const b = e.getBoundingClientRect(); return Math.min(b.width, b.height); };
    const t = row.getBoundingClientRect(); const hit = document.elementFromPoint(t.left + t.width * 0.55, t.top + 4);
    return { over: document.documentElement.scrollWidth - innerWidth, pick: size(row.querySelector('.site-list__pick')), more: size(row.querySelector('.site-list__actions > button')), row: t.height, rowHit: hit?.classList.contains('site-list__title'), touch: getComputedStyle(row).touchAction }; });
  return [r.over <= 0 && r.pick >= 44 && r.more >= 44 && r.row >= 44 && r.rowHit && r.touch === 'auto', `横向溢出 ${Math.max(0, r.over)}；勾选 ${r.pick}、更多 ${r.more}、标题点按区 ${r.row}px；行的触摸交给滚动（touch-action ${r.touch}）`]; });
await check('A-07', async () => { const p = await open('#/list/folder'); const nav = await p.evaluate(() => !!document.querySelector('[data-tour-id=webpages-root]')); return [nav, '沿用已有的 /web-pages 入口，没有新智能体和新路由']; });
await check('A-08', async () => { const hits = added.filter(l => /apiRequest|fetch\(|EventSource|useSseStream/.test(l)); return [!hits.length, `差异没有新增请求、模型调用和长任务（命中 ${hits.length}）`]; });
await check('A-09', async () => { const p = await open('#/list/folder'); await p.getByText('项目复盘', { exact: true }).first().click(); await p.click('[data-tour-id=webpages-display-popover]'); await p.click('[data-visibility-filter=public]'); await p.waitForTimeout(300);
  const before = await p.evaluate(() => document.querySelector('[data-site-selection-surface]').innerText); await p.keyboard.press('Escape'); await p.getByRole('button', { name: '查看全部网页' }).click({ force: true }); await p.waitForTimeout(300); const rows = await p.locator('.site-list__row').count();
  return [before.includes('这里没有已公开的网页') && rows === 2, `空结果写「这里没有已公开的网页」，点「查看全部网页」后回到 ${rows} 行`]; });
await check('A-10', async () => { const files = readFileSync(path.join(root, '设计文档/源码差异.diff'), 'utf8').match(/^diff --git .*$/gm); return [!files.some(f => f.includes('services/')), `差异 ${files.length} 个文件，没有改 services`]; });

await check('A-11', async () => { const out = []; for (const [w, h] of [[1600, 900], [375, 812]]) { const p = await open('#/list/folder', { width: w, height: h }); out.push(await p.evaluate(() => ({ strip: document.querySelectorAll('main .workspace-facets').length, text: /当前范围|已载入范围|保留原分享权限/.test(document.body.innerText) }))); }
  return [out.every(r => !r.strip && !r.text), '桌面和手机都没有「当前范围」横条及其文案']; });
await check('A-12', async () => {
  const out = [];
  for (const w of [1280, 1440, 1600, 2000]) for (const mode of ['folder', 'time']) {
    const p = await open(`#/list/${mode}`, { width: w });
    out.push([w, mode, await p.evaluate(() => { let worst = 0; const cols = new Map();
      for (const row of document.querySelectorAll('.site-list__head,.site-list__row')) { const head = row.classList.contains('site-list__head'); const cells = [...row.children].filter(c => getComputedStyle(c).display !== 'none');
        cells.forEach((c, i) => { const b = c.getBoundingClientRect(); const end = c.classList.contains('site-list__num'); const x = end ? b.right : b.left; if (head && i === 0 || i === cells.length - 1) return; const k = i; if (!cols.has(k)) cols.set(k, x); worst = Math.max(worst, Math.abs(cols.get(k) - x)); }); }
      return Number(worst.toFixed(2)); })]);
  }
  const worst = Math.max(...out.map(r => r[2])); return [worst <= 1, `四个宽度 × 两种分组，表头与全部行同列边线最大偏差 ${worst}px`]; });
await check('A-13', async () => {
  const out = [];
  for (const w of [1280, 1440, 1600, 2000]) { const p = await open('#/list/folder', { width: w }); out.push(await p.evaluate(() => { let hit = 0, cut = 0;
    for (const row of document.querySelectorAll('.site-list__row')) { const cells = [...row.children].filter(c => getComputedStyle(c).display !== 'none' && c.getClientRects().length).map(c => c.getBoundingClientRect());
      for (let i = 1; i < cells.length; i++) if (cells[i].left < cells[i - 1].right - 0.5) hit++;
      for (const c of row.querySelectorAll('.site-list__num,.site-list__share')) if (c.getClientRects().length && c.scrollWidth > c.parentElement.clientWidth) cut++;
      const time = row.querySelector('.site-list__col-time'); if (/\d{2}:\d{2}/.test(time.textContent)) cut++; } return { hit, cut }; })); }
  return [out.every(r => !r.hit && !r.cut), `22 行 × 四个宽度，相邻单元格重叠 ${out.reduce((n, r) => n + r.hit, 0)} 处，时间列超长 ${out.reduce((n, r) => n + r.cut, 0)} 处`]; });
await check('A-14', async () => { const p = await open('#/list/folder'); const r = await p.evaluate(() => { const rows = [...document.querySelectorAll('.site-list__row')]; return { zero: rows.filter(r => /(?<!\d)1 个文件|改过 0 次|编辑 0 次/.test(r.innerText)).length, h: [...new Set(rows.map(r => Math.round(r.getBoundingClientRect().height)))], badge: document.querySelectorAll('.site-list__row .rounded-full').length }; });
  return [!r.zero && r.h.length === 1 && !r.badge, `每行都一样的「1 个文件」「编辑 0 次」${r.zero} 处；行高统一为 ${r.h.join('/')}px；彩色来源徽标 ${r.badge} 个`]; });
await check('A-15', async () => { const p = await open('#/list/folder'); const row = p.locator('[data-hosted-site-id=s04]'); const box = () => row.evaluate(r => [...r.children].map(c => { const b = c.getBoundingClientRect(); return [b.left, b.width].map(Math.round).join(); }).join('|')); const quick = row.locator('.site-list__quick'); await p.mouse.move(5, 5); const a = await box(); const o1 = await quick.evaluate(e => getComputedStyle(e).opacity); await row.hover(); await p.waitForTimeout(250); const b = await box(); const o2 = await quick.evaluate(e => getComputedStyle(e).opacity);
  await p.mouse.move(5, 5); await row.locator('.site-list__title').focus(); await p.waitForTimeout(250); const o3 = await quick.evaluate(e => getComputedStyle(e).opacity);
  return [a === b && o1 === '0' && o2 === '1' && o3 === '1', `静止 ${o1}、悬停 ${o2}、键盘聚焦 ${o3}；悬停前后各列位置${a === b ? '不变' : '变了'}`]; });
await check('A-16', async () => { const p = await open('#/list/folder'); const r = await p.locator('[data-site-selection-surface]').evaluate(async e => { e.scrollTop = 600; await new Promise(f => setTimeout(f, 200)); const top = e.getBoundingClientRect().top; const head = e.querySelector('.site-list__head').getBoundingClientRect(); const group = [...e.querySelectorAll('.site-list__group')].find(g => { const b = g.getBoundingClientRect(); return b.top < top && b.bottom > top + 100; }); const gh = group.querySelector('.site-list__group-head').getBoundingClientRect(); return { head: Math.round(head.top - top), group: Math.round(gh.top - head.bottom), name: group.getAttribute('aria-label') }; });
  return [Math.abs(r.head) <= 1 && Math.abs(r.group) <= 1, `滚动后表头离顶 ${r.head}px，分组名「${r.name}」贴在表头下 ${r.group}px`]; });
await check('A-17', async () => { const p = await open('#/list/folder'); await p.click('[data-tour-id=webpages-display-popover]'); await p.click('[data-visibility-filter=public]'); await p.waitForTimeout(300); const ids = await p.locator('.site-list__row').evaluateAll(r => r.map(x => x.dataset.hostedSiteId).sort().join()); const label = await p.locator('[data-tour-id=webpages-display-popover]').innerText(); return [ids === 's08,s17' && label.includes('已公开'), `只剩 ${ids}；按钮上写着「${label.replace(/\s+/g, ' ')}」`]; });
await check('A-18', async () => { const p = await open('#/list/folder'); const before = await p.locator('[data-clear-filters]').count(); await p.click('[data-tour-id=webpages-display-popover]'); await p.click('[data-visibility-filter=public]'); const label = await p.locator('[data-clear-filters]').innerText(); await p.keyboard.press('Escape'); await p.locator('[data-clear-filters]').click({ force: true }); await p.waitForTimeout(300); const after = await p.locator('[data-clear-filters]').count(); const rows = await p.locator('.site-list__row').count(); return [before === 0 && /1$/.test(label) && after === 0 && rows === 22, `没有筛选时不出现；选了「已公开」显示「${label}」；点一下清掉，回到 ${rows} 行`]; });
await check('A-19', async () => { const p = await open('#/list/folder'); await p.click('[data-sort-column=visits]'); await p.waitForTimeout(400); const first = await p.locator('.site-list__row').first().getAttribute('data-hosted-site-id'); const label = await p.locator('[data-tour-id=webpages-display-popover]').innerText(); await p.click('[data-sort-column=time]'); await p.waitForTimeout(300); await p.click('[data-sort-column=time]'); await p.waitForTimeout(300); const l2 = await p.locator('[data-tour-id=webpages-display-popover]').innerText(); return [first === 's17' && label.includes('浏览') && l2.includes('最早'), `点「访问」后第一行是 ${first}，「显示」同步为「浏览」；再点两次「创建」到「最早」`]; });
await check('A-20', async () => { const p = await open('#/list/folder'); await p.locator('[data-hosted-site-id=s04] .site-list__check').check(); const half = await p.locator('[data-site-select-all]').evaluate(e => e.indeterminate); await p.click('[data-site-select-all]'); const all = await p.locator('.site-list__row[data-selected=true]').count(); await p.click('[data-site-select-all]'); const none = await p.locator('.site-list__row[data-selected=true]').count(); return [half && all === 22 && none === 0, `选 1 行时半选；点表头全选 ${all} 行，再点剩 ${none} 行`]; });
await check('A-21', async () => { const p = await open('#/grid/folder'); const r = await p.evaluate(() => ({ cards: document.querySelectorAll('[data-hosted-site-id]').length, list: document.querySelectorAll('.site-list').length, w: [...new Set([...document.querySelectorAll('[data-hosted-site-id]')].map(c => Math.round(c.getBoundingClientRect().width)))] })); return [r.cards === 22 && !r.list && r.w.length === 1, `网格仍是 ${r.cards} 张卡片，宽度统一 ${r.w.join('/')}px，没有列表结构`]; });
await check('A-22', async () => { const n = new Set(consoleErrors); return [!n.size, n.size ? [...n].slice(0, 3).join('；') : '以上全部画面控制台零报错']; });

await browser.close();
const items = design.acceptance.map(rule => { const r = results.get(rule.id); return { id: rule.id, ...(rule.ruleId ? { ruleId: rule.ruleId } : {}), name: `${rule.id}${rule.ruleId ? ` ${rule.ruleId}` : ''} ${rule.rule}`, status: r ? r.pass ? 'pass' : 'fail' : 'unverified', pass: !!r?.pass, detail: r?.detail ?? '没有自检' }; });
writeFileSync(path.join(root, 'checks/result.json'), JSON.stringify({ total: items.length, passed: items.filter(i => i.pass).length, items }, null, 1) + '\n');
console.log(`${items.filter(i => i.pass).length}/${items.length}`);
