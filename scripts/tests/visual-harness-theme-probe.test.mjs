import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

// 从 harness 源码里把主题探测那个判定函数**取出来真跑**，而不是断言某几行字面存在。
// 断言字面存在只能证明「有人写过这几个字」，证明不了它对透明背景给什么答案
// —— 而这次的缺陷正是「代码看着对、对 rgba(0,0,0,0) 答错」。
const harnessPath = new URL('../../.claude/skills/create-visual-test-to-kb/scripts/harness.mjs', import.meta.url);
const source = readFileSync(harnessPath, 'utf8');

function extractOpaqueTheme() {
  const start = source.indexOf('const opaqueTheme = (el) => {');
  assert.notEqual(start, -1, 'harness 里找不到 opaqueTheme —— 主题探测被改名或删了，这条守卫会静默失效');
  let depth = 0;
  let i = source.indexOf('{', start);
  for (; i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    else if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  const body = source.slice(start, i + 1) + ';';
  // eslint-disable-next-line no-new-func
  return new Function('getComputedStyle', `${body} return opaqueTheme;`);
}

const makeProbe = (backgroundColor) =>
  extractOpaqueTheme()(() => ({ backgroundColor }));

test('完全透明的底色不当成纯黑：浅色页不许被记成 dark', () => {
  // body 背景常是 rgba(0,0,0,0)（看得见的底色其实来自 html 或更外层）。
  // 只看 rgb 三个 0 会判成 dark —— 双主题证据比不量还错。
  assert.equal(makeProbe('rgba(0, 0, 0, 0)')({}), null);
});

test('半透明底色也不作数，往外层找', () => {
  assert.equal(makeProbe('rgba(255, 255, 255, 0.4)')({}), null);
});

test('不透明底色照常量出明暗', () => {
  assert.equal(makeProbe('rgb(9, 9, 11)')({}), 'dark');
  assert.equal(makeProbe('rgb(250, 250, 250)')({}), 'light');
  assert.equal(makeProbe('rgba(9, 9, 11, 1)')({}), 'dark');
});

test('拿不到元素或颜色时返回 null 而不是猜一个', () => {
  assert.equal(makeProbe('rgb(0,0,0)')(null), null);
  assert.equal(makeProbe('')({}), null);
  assert.equal(makeProbe('transparent')({}), null);
});

test('body 透明时会退到 html，两者都不透明不了才退媒体查询', () => {
  // 这一条守的是调用点的接线：只取 body 的话，透明 body 会一路掉到 prefers-color-scheme，
  // 而无头浏览器对那个问题永远答 light。
  assert.match(source, /const measured = opaqueTheme\(document\.body\) \|\| opaqueTheme\(root\);/);
  assert.match(source, /if \(measured\) return measured;/);
});

test('主题跟随标注所在的可见大面板，不取按钮、半透明遮罩或底层应用壳', () => {
  // 用实际传给浏览器的函数测试，确保只改了工具函数却没有接入截图时也会失败。
  const start = 'const resolvedTheme = await page.evaluate(';
  const i = source.indexOf(start);
  const end = source.indexOf(').catch(() => null);', i);
  assert.ok(i >= 0 && end > i);
  const probe = source.slice(i + start.length, end);
  const surface = (backgroundColor, width, height, parentElement) => ({
    backgroundColor, getBoundingClientRect: () => ({ width, height }), parentElement,
  });
  function measure(base, panel, button, popup = false) {
    const body = surface(base, 1440, 900, null);
    const overlay = surface('rgba(0,0,0,0.35)', 1440, 900, body);
    const drawer = popup
      ? { ...surface(panel, 284, 188, body), position: 'fixed' }
      : surface(panel, 432, 754, overlay);
    const target = surface(button, 36, 36, drawer);
    const document = {
      body, documentElement: { getAttribute: () => 'dark' },
      elementFromPoint: (x, y) => x === 1402 && y === 824 ? target : body,
    };
    const evaluate = (fn, mark) => fn(mark);
    const rawPixelBoxes = [{ x: 1384, y: 806, w: 36, h: 36 }];
    return new Function('document', 'getComputedStyle', 'innerWidth', 'innerHeight', 'evaluate', 'rawPixelBoxes',
      'return evaluate(' + probe + ');')(document, el => el, 1440, 900, evaluate, rawPixelBoxes);
  }
  const light = 'rgb(248, 247, 245)', dark = 'rgb(18, 21, 24)';
  assert.equal(measure(dark, light, dark), 'light');
  // Chromium 将 color-mix(in srgb, ...) 面板序列化成 color(srgb ...)，底层应用壳一直为深色。
  assert.equal(measure(dark, 'color(srgb 0.946 0.941 0.938)', dark), 'light');
  assert.equal(measure(light, 'color(srgb 0.05 0.08 0.1)', light), 'dark');
  assert.equal(measure(light, 'color(srgb 0 0 0 / 0.4)', dark), 'light');
  assert.equal(measure(light, dark, light), 'dark');
  // 独立挂在 body 上的悬浮菜单，用面板颜色，不能被深色应用壳或高亮菜单项覆盖。
  assert.equal(measure(dark, light, dark, true), 'light');
  assert.equal(measure(light, dark, light, true), 'dark');
  assert.equal(measure(light, 'rgba(9, 9, 9, 0.2)', dark), 'light');
});
