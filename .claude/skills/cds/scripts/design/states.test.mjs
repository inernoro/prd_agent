/**
 * 画面检查自己的检查：故意做坏的要报出来，说得对是谁切的、哪一边、几像素；做对的一处都不能报。
 * 跑法：node --test .claude/skills/cds/scripts/design/states.test.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { launchBrowser } from './browser.mjs';
import { MOVING_FN, TYPING_FN } from './states-core.mjs';
import { auditScreen, entryReadyProblem } from './states.mjs';

let browser, page;
before(async () => { browser = await launchBrowser(); page = await browser.newPage({ viewport: { width: 800, height: 600 } }); });
after(() => browser.close());

const BASE = '<style>* { box-sizing: border-box; margin: 0 } body { font: 14px/1.5 sans-serif; background: #fff } button { border: 0; background: #ddd; height: 40px; padding: 0 14px; font: inherit } :focus-visible { outline: none } .ring:focus-visible { outline: 2px solid #c00; outline-offset: 2px }</style>';
const run = async (html, o) => { const open = () => page.setContent(BASE + html); await open(); return (await auditScreen(page, { states: ['静止', '悬停', '聚焦', '按下', '选中', '拖动'], reopen: open, ...o })).found; };
const one = (list, rule, side) => list.find((f) => f.rule === rule && (!side || f.side === side));

const BAD = {
  '选中描边被横向滚动行切掉上下': ['<div class="row" style="display:flex;gap:8px;overflow-x:auto;width:300px;margin:60px">' + '<button style="flex:none;outline:3px solid #c00">材料</button>'.repeat(6) + '</div>', '外圈被切', '上', 3],
  '第一个贴着滚动行的左边，滚到头也看不全': ['<div class="row" style="display:flex;gap:8px;overflow-x:auto;width:300px;margin:60px;padding:10px 0">' + '<button class="ring" style="flex:none">材料</button>'.repeat(6) + '</div>', '滚到头也看不全', '左', 4],
  '聚焦时才有的描边被面板切掉': ['<div style="overflow:hidden;width:200px;margin:60px"><button class="ring" style="width:100%">行</button></div>', '外圈被切', '左', 4],
  '按下才有的一圈被切掉': ['<style>.press:active { box-shadow: 0 0 0 5px #c00 }</style><div style="overflow:hidden;margin:60px;width:200px;padding:2px"><button class="press">按</button></div>', '外圈被切', '左', 3],
  '角标伸到卡片外面': ['<div style="overflow:hidden;position:relative;width:120px;height:60px;margin:60px"><span style="position:absolute;right:-6px;top:-6px;width:18px;height:18px;background:#c00;border-radius:50%"></span></div>', '本身被切', '右', 6],
  '画布把滚动弹回去，焦点落在外面': ['<div data-pannable onscroll="this.scrollLeft=0" style="position:relative;overflow:hidden;width:200px;height:80px;margin:60px"><button class="ring" style="position:absolute;left:170px;width:90px">卡</button></div>', '焦点走到了没露出来的地方', '右', 60],
  '点进输入框，外面那个框的描边被提示条盖住': ['<style>.box:focus-within { outline: 3px solid #c00 }</style><div style="position:relative;margin:80px;width:240px"><div class="box" style="padding:10px;background:#eee"><input></div><div style="position:absolute;left:-10px;right:-10px;bottom:100%;height:40px;background:#333"></div></div>', '描边被旁边的盖住', '上', 3],
  '文字切掉下半': ['<div style="overflow:hidden;height:28px;width:200px;margin:60px"><p>第一行字<br>第二行字</p></div>', '文字被切掉半行', '下'],
  '文字横着切断没有省略号': ['<div style="overflow:hidden;white-space:nowrap;width:60px;margin:60px">很长很长的一段名字放不下</div>', '文字横着被切断', '右'],
  '圆角卡片里露出直角': ['<div style="border-radius:16px;background:#eee;width:200px;margin:60px"><div style="background:#c00;height:50px"></div><p>字</p></div>', '圆角里露出直角'],
  '选中描边被旁边的盖住': ['<div style="margin:60px;position:relative"><button style="outline:4px solid #c00;width:100px">甲</button><div style="position:absolute;left:100px;top:0;width:100px;height:40px;background:#333"></div></div>', '描边被旁边的盖住', '右'],
  '滚到头最后一项被底栏压住': ['<div style="position:relative;height:300px"><div style="height:300px;overflow-y:auto">' + '<p style="height:60px">一行</p>'.repeat(8) + '<button>最后一个</button></div><div style="position:absolute;left:0;right:0;bottom:0;height:50px;background:#333"></div></div>', '滚到头，最后一项被压住'],
};
const CARD = (more, inner = '') => `<div data-pannable style="position:relative;overflow:hidden;width:400px;height:300px;margin:40px"><button aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')" style="position:absolute;width:120px;height:60px;${more}">卡</button>${inner}</div>`;
Object.assign(BAD, {
  '点中画布边上的卡，没有整个露出来': [CARD('left:330px;top:20px'), '选中的没有整个露出来', '右', 50],
  '点中的卡被停在底部的操作条盖住': [CARD('left:40px;top:200px', '<div style="position:absolute;left:0;right:0;bottom:0;height:60px;background:#333"></div>'), '选中的被浮层盖住', '下'],
  '选中才有的外圈被切': [`<style>[aria-pressed=true] { outline: 3px solid #c00 }</style><div style="overflow:hidden;width:200px;margin:60px"><button aria-pressed="false" onclick="this.setAttribute('aria-pressed','true')" style="width:100%">行</button></div>`, '外圈被切', '左', 3],
  '整棵缩进来以后字读不了': ['<div style="width:400px;transform:scale(.5);transform-origin:0 0"><p style="font-size:14px">缩小以后的正文</p></div>', '字太小', '', 7],
  '几句话全堆在左上角': ['<div style="position:relative;height:200px"><p style="position:absolute;left:0;top:0">第一句很长的原文</p><p style="position:absolute;left:0;top:0">第二句也很长的原文</p></div>', '两段字叠在一起', ''],
});
for (const [name, [html, rule, side, px]] of Object.entries(BAD)) {
  test(`要报：${name}`, async () => {
    const list = await run(html), hit = one(list, rule, side);
    assert.ok(hit, `没报出来，只报了 ${JSON.stringify(list.map((f) => [f.rule, f.side, f.px]))}`);
    if (px) assert.ok(Math.abs(hit.px - px) <= 0.6, `量成了 ${hit.px}`);
  });
}
test('要报：悬停放大以后伸出去，只在悬停时报', async () => {
  const list = await run('<style>.grow:hover { transform: scale(1.2) }</style><div style="overflow:hidden;width:110px;height:100px;margin:60px"><button class="grow" style="width:90px;height:60px;margin:2px">大</button></div>');
  const hit = list.find((f) => f.side === '左');
  assert.ok(hit); assert.deepEqual(hit.states.filter((s) => s === '静止'), []); assert.ok(hit.states.includes('悬停'));
});

const GOOD = {
  '点中画布边上的卡，镜头跟着挪过去': CARD('left:330px;top:20px').replace('onclick="', `onfocus="this.style.left='240px'" onclick="this.style.left='240px';`),
  '一层不透明的面板盖在正文上': '<div style="position:relative;height:120px"><p>下面的一行正文写得很长</p><div style="position:absolute;left:0;top:0;background:#fff;width:300px;height:40px"><p>上面面板里的字</p></div></div>',
  '滚走的字和别的字在同一个位置': '<div style="position:relative;height:200px"><p style="height:20px">标题写在这里</p><div style="height:60px;overflow:auto;margin-top:-20px;padding-top:20px"><p style="margin-top:-60px">滚走了的一句话</p></div></div>',
  '弹窗开着，后面的控件不试': `${CARD('left:330px;top:20px')}<div style="position:fixed;inset:0;background:rgb(0 0 0 / .4)"><div role="dialog" style="margin:100px;background:#fff;padding:20px"><button>关</button></div></div>`,
  '滚动行留够了内边距，滚进来时也留一圈': '<div style="display:flex;gap:8px;overflow-x:auto;width:300px;margin:54px;padding:6px;scroll-padding:6px">' + '<button class="ring" style="flex:none">材料</button>'.repeat(6) + '</div>',
  '描边画在内侧': '<style>.in:focus-visible { outline: 2px solid #c00; outline-offset: -2px }</style><div style="overflow:hidden;width:200px;margin:60px"><button class="in" style="width:100%">行</button></div>',
  '滚到外面是正常的': '<div style="height:200px;overflow-y:auto;margin:60px;padding:6px">' + '<p style="height:50px;background:#eee">一行</p>'.repeat(9) + '</div>',
  '里层滚到头还差一点，外层再滑就看得到': '<div style="height:300px;overflow-y:auto"><div style="height:40px">提示</div><div style="height:300px;overflow-y:auto">' + '<p style="height:60px">一行</p>'.repeat(8) + '<button>最后一个</button></div></div><div style="position:fixed;left:0;right:0;top:300px;height:60px;background:#333"></div>',
  '窗口边上只露出去一层虚影': '<div style="position:fixed;right:4px;top:80px;width:120px;height:60px;background:#eee;box-shadow:0 10px 40px rgb(0 0 0 / .4)"></div>',
  '省略号外面再套一层裁切': '<div style="overflow:hidden;width:120px;margin:60px"><p style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">很长很长的一段名字放不下很长很长</p></div>',
  '省略号和限制行数': '<div style="margin:60px;width:120px"><p style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">很长很长的一段名字放不下</p><p style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">很长很长的一段名字放不下很长很长的一段名字放不下很长很长</p></div>',
  '图片铺满画框': '<div style="overflow:hidden;width:120px;height:80px;margin:60px"><img style="width:140px;height:100px;margin:-10px" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"></div>',
  '绝对定位的不受没定位的外层裁切': '<div style="position:relative;margin:60px"><div style="overflow:hidden;width:60px;height:20px"><span style="position:absolute;left:40px;width:60px;height:60px;background:#c00"></span></div></div>',
};
for (const [name, html] of Object.entries(GOOD)) test(`不能报：${name}`, async () => assert.deepEqual((await run(html)).map((f) => [f.rule, f.what, f.side, f.px, f.states]), []));

test('写明原因的才放过，次数照样数', async () => {
  await page.setContent(BASE + '<div class="cover" style="overflow:hidden;width:100px;height:60px;margin:60px"><i class="art" style="display:block;width:90px;height:90px;background:#c00"></i></div>');
  const r = await auditScreen(page, { allow: [{ what: '.art', by: '.cover', why: '一张画' }] });
  assert.equal(r.found.length, 0); assert.ok(r.excused['一张画'] > 0);
});

test('要求减少动态：大块的还在移动要报，小的等待图标不算', async () => {
  await page.setContent('<style>@keyframes go { to { transform: translateX(40px) } } i { display: block; animation: go 1s infinite; background: #c00 }</style><body><i id="big" style="width:200px;height:200px"></i><i style="width:16px;height:16px"></i>');
  assert.deepEqual((await page.evaluate(MOVING_FN, 'body')).map(f => [f.rule, f.px]), [['要求减少动态，还在动', 200]]);
});
test('手机上打字：旁边的发送按钮落到键盘后面要报，还在屏幕里不报', async () => {
  const form = gap => `<body style="margin:0"><form style="padding-top:${gap}px"><textarea id="t" style="display:block;height:40px"></textarea><button type="button" style="height:44px">发送</button></form>`;
  await page.setContent(form(540)); assert.equal((await page.evaluate(TYPING_FN, '#t'))[0]?.rule, '打字时旁边的按钮被键盘盖住');
  await page.setContent(form(100)); assert.deepEqual(await page.evaluate(TYPING_FN, '#t'), []);
});

test('一份稿件：第一版全查并写回执；只改一屏时别的沿用；没显卡时空转要报', { timeout: 240_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'states-')), tool = fileURLToPath(new URL('states.mjs', import.meta.url)), git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const write = (name, body) => { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body)); };
  const check = (...more) => { const r = spawnSync(process.execPath, [tool, '--dir', dir, ...more], { encoding: 'utf8' }); return { code: r.status, log: r.stderr, receipt: JSON.parse(readFileSync(path.join(dir, 'checks/states.json'), 'utf8')) }; };
  const html = (two, extra = '') => `<!doctype html><style>body{margin:0;font:14px sans-serif}main{padding:20px}button{height:44px}button:focus-visible{outline:2px solid #06c;outline-offset:2px}</style><main></main><script>const draw=()=>{document.querySelector('main').innerHTML='<h1 id="'+location.hash.slice(2)+'">'+(location.hash==='#/two'?${JSON.stringify(two)}:'一')+'</h1><button>保存</button>'};draw();${extra}</script>`;
  const screen = (id, route) => ({ id, name: id, route, viewport: 'desktop', themes: ['light', 'dark'], entryReadySelector: `#${id}` });
  try {
    write('design.json', { prototype: 'dist/index.html', screens: [screen('one', '#/one'), screen('two', '#/two')] }); write('versions.json', { versions: [] }); write('dist/index.html', html('二'));
    const first = check();
    assert.equal(first.code, 0, first.log); assert.equal(first.receipt.status, 'passed');
    assert.deepEqual(first.receipt.screens.one, ['1000', '1440', '1920', '375', '减少动态', '慢机器', '手机打字']);

    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qm', 'v1');
    write('versions.json', { path: '', versions: [{ version: 1, commit: git('rev-parse', 'HEAD') }] }); write('dist/index.html', html('二改'));
    const second = check();
    assert.deepEqual(second.receipt.screens.one, ['同 V1']); assert.equal(second.receipt.screens.two.length, 7);

    /* 背景一直在画三维画面：有显卡时没感觉，没有显卡时全靠处理器画 */
    const spin = `<canvas id="sky" width="1200" height="800" style="position:fixed;inset:0;z-index:-1"></canvas><script>const g=document.getElementById('sky').getContext('webgl'),p=g.createProgram(),add=(t,x)=>{const h=g.createShader(t);g.shaderSource(h,x);g.compileShader(h);g.attachShader(p,h)};add(g.VERTEX_SHADER,'attribute vec2 a;void main(){gl_Position=vec4(a,0,1);}');add(g.FRAGMENT_SHADER,'precision highp float;uniform float t;void main(){float v=0.;for(int i=0;i<40;i++)v+=sin(gl_FragCoord.x*.01*float(i)+t);gl_FragColor=vec4(v,v,.2,1);}');g.linkProgram(p);g.useProgram(p);g.bindBuffer(g.ARRAY_BUFFER,g.createBuffer());g.bufferData(g.ARRAY_BUFFER,new Float32Array([-1,-1,3,-1,-1,3]),g.STATIC_DRAW);g.enableVertexAttribArray(0);g.vertexAttribPointer(0,2,g.FLOAT,false,0,0);const u=g.getUniformLocation(p,'t');(function go(t){g.uniform1f(u,t/900);g.drawArrays(g.TRIANGLES,0,3);requestAnimationFrame(go)})(0)</script>`;
    write('dist/index.html', html('二').replace('<main>', `${spin}<main>`));
    const busy = check('--all');
    assert.equal(busy.code, 1); assert.ok(busy.receipt.kinds.some(k => k.rule === '没有显卡时，停着不动也占着处理器'), busy.log);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('就绪选择器在画面里匹配到不止一个：报出来，一个就不报', async () => {
  const screen = { id: 'ask', entryReadySelector: '.card' };
  await page.setContent('<main><div class="card">甲</div><div class="card">乙</div><div class="card">丙</div></main>');
  assert.match(await entryReadyProblem(page, screen), /ask 的 entryReadySelector「\.card」匹配到 3 个元素，CDS 按严格模式等它，生成不了缩略图/);
  await page.setContent('<main><div class="card">甲</div></main>');
  assert.equal(await entryReadyProblem(page, screen), undefined);
});

test('一份稿件的画面就绪选择器不唯一：画面检查不通过，回执写明是哪一屏', { timeout: 240_000 }, () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'states-ready-')), tool = fileURLToPath(new URL('states.mjs', import.meta.url));
  const write = (name, body) => { mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body)); };
  const cards = n => `<!doctype html><style>body{margin:0;font:14px sans-serif}main{padding:20px}</style><main>${'<p class="card">一段材料</p>'.repeat(n)}</main>`;
  const check = () => { const r = spawnSync(process.execPath, [tool, '--dir', dir], { encoding: 'utf8' }); return { code: r.status, log: r.stderr, receipt: JSON.parse(readFileSync(path.join(dir, 'checks/states.json'), 'utf8')) }; };
  try {
    write('design.json', { prototype: 'dist/index.html', screens: [{ id: 'ask', name: '围绕材料提问', route: '#/ask', viewport: 'phone', themes: ['light'], entryReadySelector: '.card' }] });
    write('versions.json', { versions: [] }); write('dist/index.html', cards(3));
    const bad = check();
    assert.equal(bad.code, 1); assert.equal(bad.receipt.status, 'failed');
    assert.ok(bad.receipt.kinds.some(k => k.rule === '就绪选择器不唯一，CDS 生成不了缩略图' && /ask 的 entryReadySelector「\.card」匹配到 3 个元素/.test(k.what)), bad.log);
    /* 上一版就是这样发的：内容没变的画面会沿用上一版，这一条也不能因此漏掉 */
    const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
    git('init', '-q'); git('add', '-A'); git('-c', 'user.name=a', '-c', 'user.email=a@example.com', 'commit', '-qm', 'v1');
    write('versions.json', { path: '', versions: [{ version: 1, commit: git('rev-parse', 'HEAD') }] });
    const kept = check();
    assert.ok(kept.receipt.kinds.some(k => k.rule === '就绪选择器不唯一，CDS 生成不了缩略图'), kept.log);
    write('dist/index.html', cards(1));
    const good = check();
    assert.ok(!good.receipt.kinds.some(k => k.rule.startsWith('就绪选择器')), good.log);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
