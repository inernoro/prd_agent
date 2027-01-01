import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { probeMobileReadability } from '../../.claude/skills/map-design/scripts/mobile-readability.mjs';

// PR 的 Script guards 已有系统 Chrome，无需项目服务、登录、截图或额外依赖。
// 在真实窄视口排版，保留 SVG 缩放、伪元素、滚动和 elementFromPoint 的实际行为。
function measure(markup, width = 375) {
  const fixture = `<!doctype html><style>
    body{margin:0} button{box-sizing:border-box;width:80px;height:44px}
    </style>${markup}
    <script>
      const result = (${probeMobileReadability.toString()})();
      parent.document.querySelector('output').textContent =
        encodeURIComponent(JSON.stringify({ ...result, width: innerWidth, page: document.documentElement.scrollWidth }));
    </script>`;
  const html = `<!doctype html><output></output><iframe width="${width}" height="568"
    srcdoc="${fixture.replaceAll('&', '&amp;').replaceAll('"', '&quot;')}"></iframe>`;
  const dom = execFileSync(process.env.CHROME_PATH || 'google-chrome', [
    '--headless=new', '--disable-background-networking', '--dump-dom',
    'data:text/html;charset=utf-8,' + encodeURIComponent(html),
  ], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  const encoded = dom.match(/<output>([^<]+)<\/output>/)?.[1];
  assert.ok(encoded, '未取得浏览器的实测结果');
  const result = JSON.parse(decodeURIComponent(encoded));
  assert.equal(result.width, width);
  return result;
}

test('整页没有横滚，仍找出热力图的空格、短名、缩放后的微字和小触区', () => {
  const r = measure(`<svg width="300" height="100" viewBox="0 0 600 200">
    <g style="cursor:pointer"><title>低频异常</title><rect width="50" height="80"/></g>
    <g><title>提交记录</title><rect x="60" width="120" height="100"/>
      <text x="64" y="40" font-size="18">re…</text></g>
    <g role="button"><rect x="200" width="180" height="100"/>
      <text x="204" y="40" font-size="24">日志</text></g>
    </svg>`);
  assert.equal(r.page, r.width);
  assert.equal(r.cells, 3);
  assert.deepEqual(r.charts, ['svg(0,0) 缺名 1 格、残缺短名 1 格、字小于 11px 1 格、可点格不足 44px 1 格']);
});

test('局部裁切、窄列、主区外弹出菜单、折叠行与真实遮挡分别可见', () => {
  const r = measure(`<main style="overflow:hidden">
    <div style="width:90px;overflow:hidden"><input style="width:180px;height:44px"></div>
    <h2 style="width:16px;font:16px/20px sans-serif;word-break:break-all">请求记录</h2>
    <details><summary style="height:20px">独立额度</summary></details>
    <button>详情</button><div style="height:44px;width:80px;position:relative;margin-top:-44px"></div>
    </main><aside role="menu" style="position:fixed;left:192px;top:80px;width:170px;height:100px">更多</aside>`, 320);
  assert.equal(r.page, 320);
  const failures = r.controls.join('\n');
  assert.match(failures, /input.*横向被裁/);
  assert.match(failures, /h2.*标题挤成窄列/);
  assert.match(failures, /menu.*横向被裁/);
  assert.match(failures, /summary.*触区不足/);
  assert.match(failures, /button.*中心被挡/);
});

test('正常横滑、透明触区、图标、隐藏图和可辨认的数据格不误报', () => {
  const r = measure(`<style>
    button{position:relative;width:36px;height:32px;margin:8px}
    button::before{content:"";position:absolute;inset:-8px}
    </style><div style="width:100px;overflow:auto;white-space:nowrap"><button>甲</button><button>乙</button><button>丙</button></div>
    <svg width="20" height="20"><rect width="16" height="16"/></svg>
    <svg hidden style="display:none"><g><title>旧图</title><rect width="20" height="20"/></g></svg>
    <svg width="160" height="70"><g role="button"><rect width="150" height="64"/>
      <text y="28" font-size="14">接口告警 3 次</text></g></svg>`, 390);
  assert.ok(r.tested > 0);
  assert.deepEqual(r.controls, []);
  assert.equal(r.cells, 1);
  assert.deepEqual(r.charts, []);
});

test('底栏下的项还有滚动余量时留待末尾复查，最后一项被挡必须报错', () => {
  const page = `<div style="height:520px"></div><button>末行</button>
    <footer style="position:fixed;inset:auto 0 0;height:64px"></footer>`;
  const first = measure(page + '<div style="height:200px"></div>');
  assert.deepEqual(first.controls, []);
  assert.equal(first.deferred.length, 1);
  assert.match(measure(page).controls.join(' '), /中心被挡/);
});

test('只给读屏软件的表头不误报，实际可见的窄列和顶栏下第一项仍要查', () => {
  const r = measure(`<button>首项</button>
    <header style="position:fixed;inset:0 0 auto;height:48px"></header>
    <table><thead style="position:absolute;clip:rect(0,0,0,0);width:1px;height:1px;overflow:hidden">
      <tr><th>最近使用</th></tr></thead></table>
    <button style="position:relative;clip-path:inset(50%);width:1px;height:1px;overflow:hidden">减少动态</button>
    <h3 style="width:16px;font:16px/20px sans-serif;word-break:break-all">应用统计</h3>`);
  assert.equal(r.tested, 2);
  assert.equal(r.controls.length, 2);
  assert.match(r.controls.join(' '), /h3.*标题挤成窄列/);
  assert.match(r.controls.join(' '), /button.*中心被挡/);
});

test('局部竖滚只量滚入的控件，滚进来的小按钮仍能检出', () => {
  const list = `<div id="rows" style="height:44px;overflow-y:auto">
    <button style="display:block">甲</button><button style="display:block;width:26px">乙</button>
    <button style="display:block">丙</button></div>`;
  const first = measure(list);
  assert.equal(first.tested, 1);
  assert.deepEqual(first.controls, []);
  const second = measure(list + '<script>document.getElementById("rows").scrollTop = 44</script>');
  assert.equal(second.tested, 1);
  assert.match(second.controls.join(' '), /26×44，触区不足/);
});

test('固定菜单可跨过普通裁切层，但不能越过实际定位包含块或视口', () => {
  const menu = (parent, top, left) => `<div style="width:100px;height:90px;overflow:hidden;${parent}">
    <div role="menu" style="position:fixed;top:${top}px;left:${left}px;width:150px;height:44px">
      <button>查看</button>
    </div></div>`;
  const r = measure(menu('', 10, 150) + menu('transform:translateX(0)', 10, 60) + menu('', 220, 270));
  assert.equal(r.tested, 6);
  assert.equal(r.controls.filter(c => c.startsWith('menu') && c.includes('横向被裁')).length, 2);
  assert.equal(r.controls.some(c => c.includes('(150,10)')), false);
});

test('外层滚动不能补救内层硬裁切，能滚入的半行留到滚动后复查', () => {
  const r = measure(`<div style="height:120px;overflow:auto">
    <div style="height:15px;overflow:hidden"><button>已裁</button></div>
    <div style="height:60px;overflow:auto"><button style="display:block">甲</button><button>乙</button></div>
    <div style="height:500px"></div></div>`);
  assert.equal(r.deferred.length, 1);
  assert.equal(r.controls.length, 1);
  assert.match(r.controls[0], /纵向被裁/);
});

test('文档已经下滚也不能移走固定控件、吸顶控件或困在顶栏下的局部滚动区', () => {
  const r = measure(`<div style="height:1800px">
    <button style="position:fixed;left:0;top:0">固定</button>
    <button style="position:sticky;margin-left:90px;top:0">吸顶</button>
    <div style="position:fixed;left:180px;top:0;height:46px;overflow:auto">
      <div style="height:120px"></div><button>内层</button></div></div>
    <header style="position:fixed;inset:0 0 auto;height:60px;z-index:2"></header>
    <script>scrollTo(0,200);document.querySelector('div div').scrollTop=120</script>`);
  assert.equal(r.deferred.length, 0);
  assert.equal(r.controls.filter(c => c.includes('中心被挡')).length, 3);
});

test('屏幕上下边缘照查小按钮，允许触区往屏幕内侧扩展', () => {
  const r = measure(`<style>
    button{position:fixed;height:24px;left:0;top:0}
    .large{left:100px}.large::after{content:"";position:absolute;inset:0 0 -22px}
    </style><button>顶部</button><button style="top:auto;bottom:0">底部</button>
    <button class="large">扩展</button>`);
  assert.equal(r.tested, 3);
  assert.equal(r.controls.length, 2);
  assert.ok(r.controls.every(c => c.startsWith('button(0,') && c.includes('80×24，触区不足')));
});

test('吸顶行可回滚解除遮挡，仍须经过外层裁切', () => {
  const r = measure(`<div style="height:120px"></div>
    <button style="position:sticky;top:0">可回滚</button>
    <div style="height:15px;overflow:hidden;margin-top:220px">
      <button style="position:sticky;top:0">已裁切</button></div>
    <div style="height:1200px"></div>
    <header style="position:fixed;inset:0 0 auto;height:60px;z-index:2"></header>
    <script>scrollTo(0,180)</script>`);
  assert.equal(r.deferred.length, 1);
  assert.equal(r.controls.length, 1);
  assert.match(r.controls[0], /纵向被裁/);
});

test('图格露出一半时区分可以滚到的文字和真正被隐藏的文字', () => {
  const chart = overflow => `<div style="height:48px;overflow:${overflow}">
    <svg width="180" height="112"><g><title>请求</title><rect width="180" height="100"/>
      <text x="4" y="92" font-size="15">请求</text></g></svg></div>`;
  const r = measure(chart('auto') + chart('hidden'));
  assert.equal(r.cells, 2);
  assert.equal(r.charts.length, 1);
  assert.match(r.charts[0], /缺名 1 格/);
});

test('中心可点仍要查裁切后的高度，能滚出完整按钮的单列复查', () => {
  const r = measure(`<div style="height:24px;overflow:hidden"><button>只有上半</button></div>
    <div style="height:64px;overflow:auto"><div style="height:40px"></div>
    <button style="display:block">可以滚出</button></div>`);
  assert.equal(r.controls.length, 1);
  assert.match(r.controls[0], /80×24，触区不足/);
  assert.equal(r.deferred.length, 1);
});

test('数据格里完全横向裁掉的标签算缺名，整格不可见时不计入样本', () => {
  const chart = (x, tile = 0) => `<svg style="overflow:hidden" width="180" height="80">
    <g><title>详情</title><rect x="${tile}" width="160" height="80"/>
    <text x="${x}" y="40" font-size="16">请求量</text></g></svg>`;
  const r = measure(chart(400) + chart(410, 400) + chart(6) +
    '<div style="width:80px;overflow:hidden">' + chart(100) + '</div>');
  assert.equal(r.cells, 3);
  assert.equal(r.charts.length, 2);
  assert.ok(r.charts.every(c => c.includes('缺名 1 格')));
});

test('正式测量入口调用同一检查，覆盖三档手机和桌面，不把缺样本算通过', () => {
  const cli = readFileSync(new URL('../../.claude/skills/map-design/scripts/measure.mjs', import.meta.url), 'utf8');
  assert.match(cli, /await tab\.evaluate\(probeMobileReadability\)/);
  for (const size of ['320, 568', '375, 812', '390, 844', '1280, 800']) assert.ok(cli.includes(size));
  assert.match(cli, /'R-41'.*mobile\.controls.*tested > 0/);
  assert.match(cli, /'R-42'.*mobile\.charts.*cells > 0/);
  assert.match(cli, /if \(!measured\.length\)[\s\S]*?row\.status = 'unverified'/);
});
