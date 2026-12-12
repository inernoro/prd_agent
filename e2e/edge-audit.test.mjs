/**
 * 边缘检查自己的检查：故意做坏的要报出来，说得对是谁切的、哪一边、几像素；做对的一处都不能报。
 * 跑法：node --test e2e/edge-audit.test.mjs
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { auditScreen, launch } from './edge-audit.mjs';

let browser, page;
before(async () => { browser = await launch(); page = await browser.newPage({ viewport: { width: 800, height: 600 } }); });
after(() => browser.close());

const BASE = '<style>* { box-sizing: border-box; margin: 0 } body { font: 14px/1.5 sans-serif; background: #fff } button { border: 0; background: #ddd; height: 40px; padding: 0 14px; font: inherit } :focus-visible { outline: none } .ring:focus-visible { outline: 2px solid #c00; outline-offset: 2px }</style>';
const run = async (html, o) => { await page.setContent(BASE + html); return (await auditScreen(page, o)).found; };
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
