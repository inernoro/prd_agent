#!/usr/bin/env node
// MAP 设计框架（CDS 上的 FW-MAP-ADMIN）的材料都在 .design/map-admin/。规则、组件、初衷是手写的；
// 颜色、圆角、字体从正式样式 prd-admin/src/styles/tokens.css 读出来，不手抄。
//
//   node framework.mjs            重新生成 tokens.json 和 skeleton.html 里的颜色块
//   node framework.mjs --check    只核对，和正式样式不一致时退出码 1（prd-admin 的测试会跑）
//   node framework.mjs --pack <文件>   打成 cdscli framework publish 要的一份 JSON
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const dir = path.join(repo, '.design/map-admin');
const read = (file) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
const css = read(path.join(repo, 'prd-admin/src/styles/tokens.css')).replace(/\/\*[\s\S]*?\*\//g, '');

/* 按出现顺序合并同一主题的声明，后写的生效，和浏览器一致。只认两个主题的根选择器 */
const themes = { dark: {}, light: {} };
for (const [, selector, body] of css.matchAll(/(?:^|\})\s*([^{}@]+)\{([^{}]*)(?=\})/g)) {
  const parts = selector.split(',').map((item) => item.trim());
  const dark = parts.some((item) => item === ':root' || item === '[data-theme="dark"]');
  const light = parts.some((item) => /^(?::root)?\[data-theme="light"\]$/.test(item));
  for (const [, name, value] of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    if (dark) themes.dark[name] = value.trim();
    if (light) themes.light[name] = value.trim();
  }
}
const value = (theme, name) => {
  const found = (theme === 'light' ? themes.light[name] : undefined) ?? themes.dark[name];
  if (found === undefined) throw new Error(`tokens.css 里没有 ${name}`);
  return found.replace(/var\((--[\w-]+)\)/g, (_, inner) => value(theme, inner));
};

const COLORS = [
  ['--bg-base', '页面', '整页只有这一层底，页面自己不再铺底色'],
  ['--panel-solid', '浮起的一段', '分段控件选中的那段、弹层'],
  ['--bg-secondary', '浅底', '分段槽、查找框、次要按钮、悬停'],
  ['--bg-tertiary', '选中底', '侧栏选中行、浅底的悬停'],
  ['--nested-block-bg', '内容块', '正文里的一块重点，不描边'],
  ['--bg-card', '卡片', '可以独立拿走的一张卡'],
  ['--text-primary', '正文', '标题和主要文字'],
  ['--text-secondary', '次要文字', '段落、未选中的控件'],
  ['--text-muted', '补充文字', '时间、来源、数量'],
  ['--border-faint', '行间细线', '列表行之间'],
  ['--border-subtle', '边框', '可以独立拿走的卡、图片边'],
  ['--border-focus', '聚焦', '键盘和输入焦点'],
  ['--button-primary-bg', '主按钮', '一屏只有一个'],
  ['--button-primary-fg', '主按钮文字', '只配主按钮底色'],
  ['--accent-primary', '强调', '选中的图片、进度，不用来装饰'],
  ['--semantic-success-text', '成功', '已完成、可用'],
  ['--semantic-warning-text', '提醒', '进行中、需要留意'],
  ['--semantic-danger-text', '危险', '失败、不可恢复的操作'],
  ['--semantic-info-text', '信息', '中性的提示'],
];
const tokens = {
  source: 'prd-admin/src/styles/tokens.css',
  colors: COLORS.map(([token, name, use]) => ({ name, light: value('light', token), dark: value('dark', token), use: `${token} · ${use}` })),
  type: [
    { use: '内容大标题', size: 22, weight: 600 },
    { use: '页头标题', size: 18, weight: 600 },
    { use: '小节标题', size: 15, weight: 600 },
    { use: '列表标题、正文', size: 14, weight: 500 },
    { use: '控件', size: 13, weight: 550 },
    { use: '补充信息', size: 12, weight: 400 },
  ],
  space: [4, 8, 12, 16, 24, 32],
  radius: Object.fromEntries(['tag', 'item', 'control', 'card', 'panel', 'dialog'].map((tier) => [tier, value('light', `--radius-${tier}`)])),
  font: { sans: value('light', '--font-body'), mono: value('light', '--font-code') },
  skeleton: {
    页面外边距: '四边 16px，手机左右 8 到 10px，由 AppShell 给，页面不再加',
    页头: '一行，控件高 34px，分段高 28px，标题 18px',
    页头到内容: '16px',
    侧栏: '220px 左右，行高 32px，和正文之间只留 24px 空白',
    列表行: '最小 60px，行间一条细线',
    正文行宽: '最多 760px',
    换成上下排列: '小于 1024px',
  },
  /* cdscli design scaffold 和门禁 G-10 读这一段，知道用哪个正式前端、哪套起步页面 */
  build: {
    web: 'prd-admin',
    shellFile: 'src/layouts/AppShell.tsx',
    shellMarker: 'data-app-sidebar-account',
    readySelector: 'main [data-page]',
    lazyPlaceholders: ['src/app/navRegistry.tsx'],
    omitAssets: ['src/assets/agent-card-art/', 'src/assets/model-avatars/', 'src/assets/backdrops/'],
    starter: '.claude/skills/map-design/starter',
  },
};

const skeletonFile = path.join(dir, 'skeleton.html');
const block = `/* 由 framework.mjs 从正式样式生成 */\n${['light', 'dark'].map((theme) =>
  `${theme === 'light' ? ':root' : '@media(prefers-color-scheme:dark){:root'}{${COLORS.map(([token]) => `${token}:${value(theme, token)}`).join(';')}}${theme === 'dark' ? '}' : ''}`).join('\n')}\n`;
const outputs = {
  [path.join(dir, 'tokens.json')]: `${JSON.stringify(tokens, null, 2)}\n`,
  [skeletonFile]: read(skeletonFile).replace(/(\/\* 颜色开始 \*\/\n)[\s\S]*?(\/\* 颜色结束 \*\/)/, (_, start, end) => `${start}${block}${end}`),
};
const stale = Object.keys(outputs).filter((file) => { try { return read(file) !== outputs[file]; } catch { return true; } });

const argv = process.argv.slice(2);
if (argv.includes('--check')) {
  if (stale.length) { console.error(`设计框架和正式样式不一致：${stale.map((file) => path.basename(file)).join('、')}。运行 node .claude/skills/map-design/scripts/framework.mjs 重新生成`); process.exit(1); }
  console.log('设计框架和正式样式一致');
} else if (argv.includes('--pack')) {
  if (stale.length) { console.error('先重新生成再打包'); process.exit(1); }
  const target = argv[argv.indexOf('--pack') + 1];
  /* CDS 会拿 Git 里的这个目录逐项比对，所以内容必须来自文件，不能另写一份 */
  const text = (name) => read(path.join(dir, name)).trim();
  writeFileSync(target, JSON.stringify({ tokens, rules: text('rules.md'), components: text('components.md'), skeleton: text('skeleton.html'), charter: JSON.parse(text('charter.json')) }));
  console.log(`已打包到 ${target}`);
} else {
  for (const file of stale) { writeFileSync(file, outputs[file]); console.log(`已更新 ${path.relative(repo, file)}`); }
  if (!stale.length) console.log('没有变化');
}
