#!/usr/bin/env node
// 在真实浏览器里量页面是否符合 MAP 设计标准（.design/map-admin/rules.md），每项对应一个规则编号。
//
//   node measure.mjs --page <网址或 dist/index.html> [--screens list,detail] [--out <截图目录>]
//                    [--source <页面源码目录>] [--result <checks/result.json>]
//
// 每个画面量八次：电脑和三种手机尺寸，各看浅色和深色。有一项不过就以退出码 1 结束。
// --source 另外扫描源码里写死的颜色（R-02）。--result 把量到的结论写回稿件自检里同编号的项，量不了的规则保持未验证，由人看过再填。
// 量的是规则，不是好不好看：布局对不对、主次清不清楚，要看 --out 的截图。
// 需要 playwright：默认用仓库 e2e 里装好的，也可用 CDS_PLAYWRIGHT 指向 playwright 或 playwright-core 目录。
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { probeMobileReadability } from './mobile-readability.mjs';

const argv = process.argv.slice(2);
const opt = (name) => { const at = argv.indexOf(`--${name}`); return at >= 0 ? argv[at + 1] : undefined; };
const page = opt('page');
if (!page) { console.error('缺少 --page：写网址，或原型的 dist/index.html'); process.exit(2); }
const base = /^https?:/.test(page) ? page : pathToFileURL(path.resolve(page)).href;
// 画面写 example/list 即可；带 # 和开头斜杠也认（Git Bash 会改写以斜杠开头的参数，所以默认不带）
const screens = (opt('screens') ?? '').split(',').map((item) => item.trim().replace(/^#?\/?/, '')).map((item) => item && `/${item}`);
const out = opt('out');
if (out) mkdirSync(out, { recursive: true });

function findPlaywright() {
  if (process.env.CDS_PLAYWRIGHT) return process.env.CDS_PLAYWRIGHT;
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
  for (const root of ['e2e', 'cds', 'prd-admin'].map((dir) => path.join(repo, dir, 'node_modules'))) {
    for (const name of ['playwright', 'playwright-core']) if (existsSync(path.join(root, name, 'index.mjs'))) return path.join(root, name);
    const store = path.join(root, '.pnpm');
    const hit = existsSync(store) && readdirSync(store).find((name) => name.startsWith('playwright-core@'));
    if (hit) return path.join(store, hit, 'node_modules', 'playwright-core');
  }
  console.error('找不到 playwright：先在 e2e 目录运行 pnpm install，或设置 CDS_PLAYWRIGHT'); process.exit(2);
}
const { chromium } = await import(pathToFileURL(path.join(findPlaywright(), 'index.mjs')).href);
const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' })
  .catch(() => chromium.launch());

/** 默认只量主区。手机底栏在主区之外，单独按可见触区检查。 */
function probe() {
  const scope = document.querySelector('main') ?? document.body;
  const shown = (el) => {
    const box = el.getBoundingClientRect(), style = getComputedStyle(el);
    return box.width > 1 && box.height > 1 && style.visibility !== 'hidden' && Number(style.opacity) > 0.01 && !el.closest('[aria-hidden="true"]');
  };
  const name = (el) => `${(el.getAttribute('aria-label') || el.innerText || el.className || el.tagName).toString().trim().replace(/\s+/g, ' ').slice(0, 24)}`;
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true });
  const rgba = (color) => { canvas.clearRect(0, 0, 1, 1); canvas.fillStyle = color; canvas.fillRect(0, 0, 1, 1); const d = canvas.getImageData(0, 0, 1, 1).data; return [d[0], d[1], d[2], d[3] / 255]; };
  const over = (a, b) => [0, 1, 2].map((i) => a[i] * a[3] + b[i] * (1 - a[3])).concat(1);
  const light = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const floor = rgba(getComputedStyle(document.documentElement).getPropertyValue('--bg-base').trim() || '#ffffff');
  const backdrop = (el) => {
    const layers = [];
    /* 主区外面是外壳的底色和极淡的光晕，统一按页面底色算；走到主区就停，否则光晕会让每一段文字都量不了 */
    for (let at = el; at && at !== scope; at = at.parentElement) {
      const style = getComputedStyle(at);
      if (/url\(|gradient/.test(style.backgroundImage)) return null; // 图片和渐变上的字量不准，交给人看
      const color = rgba(style.backgroundColor);
      if (color[3] > 0) layers.push(color);
      if (color[3] > 0.99) break;
    }
    return layers.reverse().reduce((under, color) => over(color, under), floor);
  };

  const depth = new Map(), nested = [], contrast = [], touch = [];
  let borders = 0, texts = 0;
  for (const el of scope.querySelectorAll('*')) {
    const parent = depth.get(el.parentElement) ?? 0;
    depth.set(el, parent);
    if (el.closest('svg') || !shown(el)) continue;
    const style = getComputedStyle(el), box = el.getBoundingClientRect();
    const ring = ['Top', 'Bottom', 'Left', 'Right'].every((side) => parseFloat(style[`border${side}Width`]) > 0 && rgba(style[`border${side}Color`])[3] > 0.02);
    if (ring && box.width > 60 && box.height > 24) {
      borders += 1; depth.set(el, parent + 1);
      if (parent >= 1) nested.push(name(el));
    }
    if ([...el.childNodes].some((node) => node.nodeType === 3 && node.textContent.trim()) && !el.closest(':disabled, [aria-disabled="true"]')) {
      const under = backdrop(el);
      if (under) {
        texts += 1;
        const a = light(over(rgba(style.color), under).slice(0, 3)), b = light(under.slice(0, 3));
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        if (ratio < 4.5) contrast.push(`${name(el)} ${ratio.toFixed(2)}`);
      }
    }
    if (el.matches('button, a[href], select, textarea, input:not([type="checkbox"], [type="radio"], [type="file"]), [role="button"]') && style.display !== 'inline') {
      // 只在实际命中上下边缘时承认扩展触区，屏外、被挡和无法测量时保留原有尺寸检查。
      const shared = el.closest('header') || el.matches('.map-btn, .surface-segment, .side-nav-item, .toolbar-fill, .list-row') || el.parentElement?.querySelector(':scope > .toolbar-fill');
      const min = !shared && innerWidth < 768 ? 43.5 : 23.5;
      if (box.height < min) {
        const expanded = min === 43.5 && [-21.5, 0, 21.5].every(dy =>
          el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2 + dy)));
        if (!expanded) touch.push(`${name(el)} ${Math.round(box.height)}px`);
      }
    }
  }
  const header = scope.querySelector('header, .surface-nav-bar, [data-page-header]');
  const bars = header ? [...header.querySelectorAll('.surface-choice-group, .toolbar-actions .map-btn, .surface-nav-actions .map-btn, .toolbar-fill, .surface-search-field')].filter(shown).map((el) => Math.round(el.getBoundingClientRect().height)) : [];
  /* 右下角固定的小按钮，弹出的卡片和手机底栏不算 */
  const corner = [...document.body.querySelectorAll('button, a')].filter((el) => {
    const box = el.getBoundingClientRect();
    if (!shown(el) || box.width > 120 || innerWidth - box.right > 120 || innerHeight - box.bottom > 160) return false;
    for (let at = el; at && at !== document.body; at = at.parentElement) {
      if (getComputedStyle(at).position === 'fixed') return at.getBoundingClientRect().width <= 120;
    }
    return false;
  });
  const typing = innerWidth < 768 ? [...scope.querySelectorAll('textarea, input:not([type]), input[type="text"], input[type="search"]')].filter(shown).filter((el) => el.getBoundingClientRect().width < 160) : [];
  /* 手机上做不了的操作，不该出现在文字里 */
  const mouse = innerWidth < 768 ? [...new Set([scope.innerText, ...[...scope.querySelectorAll('textarea, input')].filter(shown).map((el) => el.placeholder)].join('\n').match(/拖拽|拖到|拖进|右键|悬停|双击|Ctrl|Cmd|⌘|Shift/g) ?? [])] : [];
  // 页面接管加号时，默认按钮仍在 DOM 中。只量可见按钮，不量圆面、SVG 或装饰镜片。
  const docks = [...document.querySelectorAll('nav.mobile-dock')].filter(shown);
  const dockErrors = [];
  if (docks.length) {
    if (docks.length > 1) dockErrors.push('底栏重复');
    const buttons = [...docks[0].querySelectorAll('button')].filter(shown);
    const slots = ['首页', '浏览', '+', '知识库', '我的'];
    const labels = buttons.map(el => el.matches('.mobile-create-slot > .mobile-create-trigger') ? '+' : el.innerText.trim());
    if (labels.length !== slots.length || labels.some((label, i) => label !== slots[i])) {
      dockErrors.push(`底栏入口或顺序不符（${labels.join('、')}）`);
    }
    let right = 0;
    buttons.forEach((el, i) => {
      const box = el.getBoundingClientRect();
      if (box.width < 43.5 || box.height < 43.5) dockErrors.push(`${labels[i]} 触区不足 44px`);
      if (box.left < 0 || box.top < 0 || box.right > innerWidth || box.bottom > innerHeight) dockErrors.push(`${labels[i]} 超出视口`);
      if (box.left < right - 0.5) dockErrors.push(`${labels[i]} 与前一项重叠或错行`);
      right = box.right;
    });
  }
  return {
    dockErrors: docks.length ? dockErrors : null,
    mouse, typing: typing.map((el) => `${name(el)} 只有 ${Math.round(el.getBoundingClientRect().width)}px 宽`),
    corner: corner.map(name),
    borders, nested: [...new Set(nested)], contrast: [...new Set(contrast)], touch: [...new Set(touch)], barHeights: [...new Set(bars)],
    shell: Boolean(document.querySelector('[data-app-sidebar-account], main')),
    primary: [...scope.querySelectorAll('.map-btn-primary')].filter(shown).length,
    /* 主区自己会滚动，横向超出时整页宽度不变，所以连同主区里占满宽度的滚动层一起看 */
    overflow: Math.max(document.documentElement.scrollWidth - innerWidth, ...[scope, ...scope.querySelectorAll('*')]
      .filter((el) => el.clientWidth > innerWidth * 0.85 && el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX) && getComputedStyle(el).overflowY !== 'hidden' && el.clientHeight > innerHeight * 0.4)
      .map((el) => el.scrollWidth - el.clientWidth)),
    texts, layoutWidth: innerWidth,
    emoji: [...scope.innerText.matchAll(/\p{Emoji_Presentation}/gu)].length,
    text: scope.innerText.trim().length,
  };
}

const CHECKS = [
  ['R-01', '页面挂在正式外壳里', (m) => m.shell && m.text > 0 ? '' : '没有外壳，或主区是空的'],
  ['R-03', '文字对比度不低于 4.5', (m) => m.texts ? m.contrast.slice(0, 4).join('；') : '没有量到任何文字'],
  ['R-04', '没有 emoji', (m) => m.emoji ? `${m.emoji} 个` : ''],
  ['R-05', '一屏最多一个主按钮', (m) => m.primary > 1 ? `${m.primary} 个` : ''],
  ['R-06', '没有整页横向溢出，可点区域够大', (m) => [m.layoutWidth > m.width + 1 ? `布局视口 ${m.layoutWidth}px，预期 ${m.width}px` : '', m.overflow > 0 ? `横向超出 ${m.overflow}px` : '', ...m.touch.slice(0, 4), ...m.typing.slice(0, 2)].filter(Boolean).join('；')],
  ['R-11', '从外到内最多一圈边框', (m) => m.nested.slice(0, 4).join('；')],
  ['R-12', '页头一行里的控件等高', (m) => m.phone || m.barHeights.length < 2 ? '' : m.barHeights.join(' / ')],
  ['R-21', '右下角最多一颗按钮', (m) => m.corner.length > 1 ? m.corner.join('、') : ''],
  ['R-27', '手机上没有鼠标和键盘的说法', (m) => m.mouse.join('、')],
  ['R-34', '手机底栏的入口顺序和触区尺寸', (m) => m.dockErrors.join('、'), (m) => m.phone && m.dockErrors !== null],
  ['R-41', '局部控件可见且能点准', (m) => m.mobile.controls.slice(0, 6).join('；'), (m) => m.mobile?.tested > 0],
  ['R-42', '图内数据格能辨认和点选', (m) => m.mobile.charts.slice(0, 4).join('；'), (m) => m.mobile?.cells > 0],
  ['R-17', '停着不动时不重绘', (m) => m.frames > 6 ? `2 秒画了 ${m.frames} 帧` : ''],
];
const results = [];
// 保留原有两种截图的文件名，避免旧对照引用失效。
const sizes = [[1280, 800, 'desktop'], [375, 812, 'phone'], [320, 568, 'phone-320'], [390, 844, 'phone-390']];
for (const screen of screens) for (const [width, height, suffix] of sizes) for (const theme of ['light', 'dark']) {
  const phone = width < 768;
  const context = await browser.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone, colorScheme: theme });
  await context.addInitScript(() => {
    window.__frames = 0;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => { window.__frames += 1; return raf(callback); };
  });
  const tab = await context.newPage(), errors = [];
  tab.on('pageerror', (error) => errors.push(error.message.slice(0, 160)));
  const url = new URL(base); url.searchParams.set('theme', theme); if (screen) url.hash = screen;
  await tab.goto(url.href, { waitUntil: 'load' });
  await tab.waitForFunction(() => (document.querySelector('main') ?? document.body).innerText.trim().length > 0, null, { timeout: 15_000 }).catch(() => undefined);
  await tab.waitForTimeout(1500);
  const before = await tab.evaluate(() => window.__frames);
  await tab.waitForTimeout(2000);
  const frames = await tab.evaluate(() => window.__frames) - before;
  const mobile = phone ? await tab.evaluate(probeMobileReadability) : null;
  const measured = { ...await tab.evaluate(probe), frames, phone, mobile, width };
  const label = `${screen || 'page'} ${phone ? '手机' : '电脑'} ${width}×${height} ${theme === 'light' ? '浅色' : '深色'}`;
  if (out) await tab.screenshot({ path: path.join(out, `${(screen || 'page').replace(/[^\w-]+/g, '-').replace(/^-|-$/g, '')}-${suffix}-${theme}.png`) });
  const items = CHECKS.filter(([, , , applies]) => !applies || applies(measured)).map(([ruleId, title, check]) => {
    const detail = check(measured);
    return { ruleId, name: `${ruleId} ${title}`, pass: !detail, ...(detail ? { detail } : {}) };
  });
  if (errors.length) items.push({ ruleId: 'R-01', name: '页面没有脚本报错', pass: false, detail: errors[0] });
  results.push({ screen: label, route: screen, phone, borders: measured.borders, items });
  const sample = mobile ? `，局部元素 ${mobile.tested}，滚动后复查 ${mobile.deferred.length}，SVG 数据格 ${mobile.cells}，无样本的项未验证` : '';
  console.log(`${items.every((item) => item.pass) ? '已测项通过' : '没过'}  ${label}（边框 ${measured.borders}${sample}）`);
  for (const item of items.filter((row) => !row.pass)) console.log(`      ${item.name}：${item.detail}`);
  await context.close();
}
await browser.close();

if (opt('source')) {
  const hits = [];
  for (const entry of readdirSync(opt('source'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.(tsx?|css)$/.test(entry.name) || /\.test\.|fixture|demo-data/.test(entry.name)) continue;
    const file = path.join(entry.parentPath, entry.name);
    readFileSync(file, 'utf8').split('\n').forEach((line, index) => {
      if (/(['"`:\s([])#(?:[0-9a-f]{6}|[0-9a-f]{3})(?:[0-9a-f]{2})?\b|\brgba?\(\s*\d/i.test(line.replace(/\/\*.*?\*\/|\/\/.*$/g, ''))) hits.push(`${path.relative(opt('source'), file)}:${index + 1}`);
    });
  }
  const item = { ruleId: 'R-02', name: 'R-02 源码里没有写死的颜色', pass: !hits.length, ...(hits.length ? { detail: hits.slice(0, 6).join('；') } : {}) };
  results.push({ screen: '源码', items: [item] });
  console.log(`${item.pass ? '通过' : '没过'}  源码${item.pass ? '' : `\n      ${item.name}：${item.detail}`}`);
}

if (opt('result')) {
  const report = JSON.parse(readFileSync(opt('result'), 'utf8'));
  for (const row of report.items) {
    const measured = results.flatMap((screen) => screen.items.filter((item) => item.ruleId === row.ruleId).map((item) => ({ ...item, screen: screen.screen })));
    if (!measured.length) {
      if (['R-41', 'R-42'].includes(row.ruleId)) {
        row.pass = false; row.status = 'unverified'; row.evidence = '未量到适用对象，需在有数据的对应状态复查';
      }
      continue;
    }
    const failed = measured.filter((item) => !item.pass);
    // 同一画面已有样本，但某个手机尺寸或主题没有，不能用其余组合的通过覆盖这个缺口。
    if (!failed.length && ['R-41', 'R-42'].includes(row.ruleId)) {
      const hasSample = (screen) => screen.items.some(item => item.ruleId === row.ruleId);
      const sampledRoutes = new Set(results.filter(hasSample).map(screen => screen.route));
      const gaps = results.filter(screen => screen.phone && sampledRoutes.has(screen.route) && !hasSample(screen));
      if (gaps.length) {
        row.pass = false; row.status = 'unverified';
        row.evidence = `下列组合缺少可测样本，需复核：${gaps.map(screen => screen.screen).join('、')}`.slice(0, 500);
        continue;
      }
    }
    row.pass = !failed.length; row.status = failed.length ? 'failed' : 'passed';
    row.evidence = failed.length ? failed.map((item) => `${item.screen}：${item.detail}`).join('；').slice(0, 500) : `measure.mjs 实测 ${measured.length} 次都通过`;
  }
  report.passed = report.items.filter((row) => row.pass).length;
  writeFileSync(opt('result'), `${JSON.stringify(report, null, 2)}\n`);
  const left = report.items.filter((row) => row.status === 'unverified').map((row) => row.ruleId ?? row.id);
  console.log(`已写入自检：${report.passed}/${report.items.length} 通过${left.length ? `，还要人看的：${left.join('、')}` : ''}`);
}
process.exit(results.some((row) => row.items.some((item) => !item.pass)) ? 1 : 0);
