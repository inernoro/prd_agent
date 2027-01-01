#!/usr/bin/env node
// MAP 设计框架（CDS 上的 FW-MAP-ADMIN）的材料都在 .design/map-admin/。规则、组件、初衷是手写的；
// 颜色、圆角、字体从正式样式 prd-admin/src/styles/tokens.css 读出来，不手抄。
//
//   node framework.mjs            重新生成 tokens.json（含手机规范）和 skeleton.html 里的颜色块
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

// CDS 的扩展画板读取结构化表格。直接取规范原文，避免在技能、仓库和画板里分别维护规则。
const rules = read(path.join(dir, 'rules.md')).trim();
const components = read(path.join(dir, 'components.md')).trim();
function table(markdown, heading) {
  const section = markdown.split(heading + '\n')[1]?.split(/^#{2,3} /m)[0] ?? '';
  const [columns, separator, ...rows] = section.split('\n').filter(line => line.startsWith('|'))
    .map(line => line.slice(1, -1).split('|').map(cell => cell.trim().replaceAll('`', '')));
  if (!separator?.every(cell => /^:?-{3,}:?$/.test(cell)) || !rows.length || rows.some(row => row.length !== columns.length)) {
    throw new Error(`找不到完整的规范表格 ${heading}`);
  }
  return { title: heading.replace(/^#+ /, ''), columns, rows };
}
const mobile = title => table(rules, '### ' + title);
const steps = mobile('入口与步数');
const examples = table(components, '### 先定首屏和动作');
const parts = table(components, '### 组件和尺寸');
const corrections = table(components, '## 常见的错和改法');
const mobileBoard = {
  no: '05', shortTitle: '移动端规范', eyebrow: '公共底座 M-01~M-11 × MAP 山野',
  headline: '公共硬公约打底，保留 MAP 山野首页与工作区特色',
  lead: '继承全仓公共移动端公约（.design/mobile-common/rules.md · M-01~M-11，标杆库 BRD-F7D9AE）。沿用山野纸面与五槽镜片底栏，检查密集数据能否辨认、控件能否点准、返回后能否继续。',
  brief: {
    definition: '适用于 MAP 手机页面和电脑工作区的窄屏适配。',
    howTo: '选一个同类页面，确定入口和返回去向，复用组件，按末尾的清单实际操作。',
    costOfViolation: '标题折行、加号重复、正文滑不动或最后一项被挡住，都会让用户无法完成任务。',
  },
  sections: [
    { id: 'examples', kind: 'cards', title: examples.title,
      cards: examples.rows.map(([title, body, source]) => ({ title, body, rule: source })) },
    { id: 'steps', kind: 'table', ...steps },
    { id: 'navigation', kind: 'table', ...mobile('导航与操作') },
    { id: 'layout', kind: 'table', ...mobile('纸面、顶栏与底栏') },
    { id: 'workspace', kind: 'table', ...mobile('从电脑工作区到手机') },
    { id: 'components', kind: 'table', ...parts, subtitle: '路径从 prd-admin/src/ 开始。尺寸沿用共用组件和样式变量。' },
    { id: 'review', kind: 'table', ...mobile('交付前亲自走一遍'),
      ruleNote: '同路径、同数据、同尺寸、同主题和滚动位置做对照。分别标明真机、浏览器模拟和未验证的操作。' },
  ],
};

const COLORS = [
  ['--bg-base', '页面', '工作区底色，页面自己不再铺底色'],
  ['--panel-solid', '浮起的一段', '分段控件选中的那段、弹层'],
  ['--bg-secondary', '浅底', '分段槽、查找框、次要按钮、悬停'],
  ['--bg-tertiary', '选中底', '侧栏选中行、浅底的悬停'],
  ['--nested-block-bg', '内容块', '正文里的一块重点，不描边'],
  ['--bg-card', '卡片', '可以独立拿走的一张卡'],
  ['--text-primary', '正文', '标题和主要文字'],
  ['--text-secondary', '次要文字', '段落、未选中的控件'],
  ['--text-muted', '补充文字', '时间、来源、数量'],
  ['--border-faint', '行间细线', '列表行之间'],
  ['--border-subtle', '边框', '必要的分隔，普通内容卡不描边'],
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
  mobileCommonRef: '.design/mobile-common/tokens.json',
  // resolveFrameworkProfile 将这些字段合入 FW-MAP-ADMIN 的五块内置画板。
  // 扩展画板放在 tokens 顶层，CDS 导出内置 profile 时也能保留。
  customBoards: [mobileBoard],
  profile: {
    id: 'FW-MAP-ADMIN', systemKey: 'map',
    canvasHeroThesis: '先看首屏能否直接处理内容，再看导航与操作有没有占用多余空间。电脑沿用工作区布局，手机见 05 移动端规范。',
    humanRecognitionOneLiner: '山野白的首页与阅读区，暖灰底上的白卡，单行顶栏，手机底栏的选中镜片和中央加号。',
    summary03: '电脑用 PageHeader 和 SegmentPills，手机复用 AppShell、MobileTabBar 与底部面板。首页插画和普通操作图标分别选用。长任务持续展示阶段和进度。',
    agentManifest: {
      rulesSource: '.design/mobile-common/rules.md（全仓移动端公共公约 M-01~M-11）、.design/map-admin/rules.md 与 .claude/rules/llm-gateway.md',
      hardGates: [
        'R-11 主区有边框的元素不嵌套',
        'R-12 电脑页头单行，控件高 34px',
        'R-08 模型调用显示流式内容或阶段进度，静止等待不超过 2 秒',
        'R-06、R-27 手机宽 375px 时整页无横向溢出，不依赖鼠标和快捷键',
        'R-34 标准手机底栏只显示五个入口，触区至少 44 × 44px',
        'R-35 实际滑到末尾并打开键盘，确认最后一项和提交可点',
        'R-40 至 R-42 窄屏用真实密集数据定位异常、点开核对再返回，检查局部裁切、触区和图内文字',
      ],
    },
    brandNote: '保留 MAP 品牌与明暗配色，首页和阅读用山野白，工作区用浅暖灰和白卡。',
    iconSetNote: '操作图标用 lucide-react。手机首页、继续和新建共用 HomeIcon 与 AppGrid illustrated 的手作插画。',
    artboardBriefs: {
      '00': { howTo: '电脑工作页沿用单行工具栏，手机按 05 移动端规范安排入口、返回和创建。新功能先在百宝箱登记并标为开发中。' },
      '03': { howTo: '先按页面任务选共用件。手机入口、手作插画和镜片底栏见 05 移动端规范。' },
    },
    spacingRule: '电脑工作页外边距 16px，页头控件高 34px。手机工作页外边距 8 到 10px，新触区至少 44px。',
    adjustmentsTitle: corrections.title,
    adjustments: corrections.rows.map(([before, after], i) => ({ no: i + 1, before, after })),
    workbenchTitle: '常用入口和操作步数',
    workbenchSubtitle: '继续和新建各有落点，完整路径见 05 移动端规范。',
    workbenchEntries: [
      ...steps.rows.map(([block, rule, count]) => ({ block, rule, currentScope: '手机', nextScope: `新入口也应在 ${count} 步内到达` })),
      { block: '百宝箱注册', rule: '在 toolboxStore.ts 的 BUILTIN_TOOLS 注册，默认标为开发中', currentScope: '内置智能体', nextScope: '验收通过后转正式' },
      { block: '通知铃铛', rule: '仅 needsAttention 要求立即处理的事项弹窗一次，其余收进铃铛', currentScope: '桌面和手机', nextScope: '保持已读状态同步' },
    ],
    codeMappings: [
      ...table(components, '## 共用件').rows.map(([pattern, rule, component]) => ({ pattern, component, rule })),
      ...parts.rows.map(([pattern, component, rule]) => ({ pattern: `手机 · ${pattern}`, component, rule })),
    ],
  },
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
    页头: '电脑一行，控件高 34px，分段高 28px，标题 18px',
    手机外壳: `顶栏 ${value('dark', '--mobile-header-height')}，底栏 ${value('dark', '--mobile-tab-height')}，顶部和底部安全区各计算一次`,
    手机纸面: `浅色首页和阅读区用 --bg-paper（${value('light', '--bg-paper')}），工作页用 --bg-base 和 --bg-card`,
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
  writeFileSync(target, JSON.stringify({ tokens, rules, components, skeleton: text('skeleton.html'), charter: JSON.parse(text('charter.json')) }));
  console.log(`已打包到 ${target}`);
} else {
  for (const file of stale) { writeFileSync(file, outputs[file]); console.log(`已更新 ${path.relative(repo, file)}`); }
  if (!stale.length) console.log('没有变化');
}
