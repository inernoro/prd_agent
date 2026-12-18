#!/usr/bin/env node
/* 导出内置四套权威设计框架的可发布材料 JSON（供 cdscli framework publish 直接发布）
 * 用法：
 *   pnpm --dir cds exec tsx scripts/export-builtin-frameworks.mjs \
 *     --base <live-frameworks.json> --out <output-dir>
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { BUILTIN_FRAMEWORK_PROFILES } from '../src/shared/builtin-framework-profiles.js';

const EMOJI_OR_CIRCLED_RE = /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B00}-\u{2BFF}\u{2139}\u{2460}-\u{2473}]/u;

function parseArgs(argv) {
  const result = { base: '', out: '' };
  for (let i = 2; i < argv.length; i += 1) {
    if (argv[i] === '--base' && argv[i + 1]) {
      result.base = resolve(argv[++i]);
    } else if (argv[i] === '--out' && argv[i + 1]) {
      result.out = resolve(argv[++i]);
    }
  }
  if (!result.out) {
    throw new Error('请通过 --out <dir> 指定导出目录');
  }
  return result;
}

function cleanCharter(charter) {
  if (!charter || typeof charter !== 'object') return undefined;
  const allowed = ['status', 'intent', 'problems', 'nonGoals', 'scope', 'owner', 'example', 'ruleSources', 'moduleDiffs'];
  const out = {};
  for (const key of allowed) {
    if (charter[key] !== undefined && charter[key] !== null) {
      out[key] = charter[key];
    }
  }
  return out;
}

function buildLlmgwDocument(profile) {
  const allColors = [
    ...profile.primaryColors,
    ...profile.neutralColors,
    ...profile.semanticColors,
    ...profile.specialColors,
  ].map((c) => ({
    name: c.name,
    light: c.lightHex,
    dark: c.darkHex,
    use: `${c.cssVar} · ${c.use}`,
  }));

  const rules = [
    '### R-01 六组语义控制台外壳（ConsoleLayout）',
    '',
    '所有网关管理与排障页面必须挂载在 `llmgw/web/src/components/ConsoleLayout.tsx` 正式壳体内，严格归入「工作区、路由、开发者、组织、治理、设置」6 组可折叠侧栏导航之一。顶栏常驻当前生效租户切换器、上游健康摘要胶囊与「返回 MAP 工作台」SSO 互通入口，严禁页内再套二级侧栏壳。',
    '',
    '### R-02 七档锁死字阶与等宽遥测数字（SSOT）',
    '',
    '全站严格锁定 Plus Jakarta Sans 七档字阶：`20px`（页主标题）、`17px`（抽屉/弹窗标题）、`15px`（分组头）、`14px`（正文表单）、`13px`（贴边表格数据行）、`12px`（表头与时间戳）、`11px`（状态微徽标），严禁私设字号。一切延迟毫秒（TTFT）、Token 数量、金额与 Trace ID 强制使用 `JetBrains Mono` 与 `font-variant-numeric: tabular-nums` 对齐。',
    '',
    '### R-03 双主题表面与白天零黑底铁律',
    '',
    '全部背景、边框与文字取自 `llmgw/web/src/theme.css` 语义令牌。白天主题采用高对比冷白底（`#F7F8FA` / `#FFFFFF`）与冷灰报文槽（`#EFF1F6`）配深墨字；仅暗色主题切换为深空蓝黑底座（`#0B0D13` / `#121620`）。亮色模式下严禁硬编码任何暗黑背景块。',
    '',
    '### R-04 贴边无阴影日志表与右侧深潜抽屉',
    '',
    '遥测请求表与渠道池矩阵采用 100% 贴边全宽、零卡片外阴影平面（仅靠 1px `--border-subtle` 分隔），配置与文档说明区限宽 `42em`。查看单条请求的调用链多跳重试（CallTrace）与脱敏报文一律在右侧滑出 `GenerationDetailsDrawer`，严禁整页跳转丢失原列表滚动位置与筛选胶囊。',
    '',
    '### R-05 写操作会话单次锁（mutationOutcome）',
    '',
    '签发租户密钥、轮换密钥、新建上游渠道池与修改预算硬上限必须接入 `mutationOutcome` 写入会话锁。请求在途或网关响应超时未决时立即锁死二次提交，引导管理员先刷新核对列表，彻底杜绝弱网连点签发出多把幽灵生产密钥。',
    '',
    '### R-06 401 服务网关鉴权阻断自救契约',
    '',
    '当浏览器本地持有的管理密钥缺失或过期触发 `401/403` 时，严禁整页白屏或无限循环报错；必须原地渲染带直达按钮的鉴权自救横条或状态卡，一键跳往免鉴权挂载的「设置 · 服务网关连接」面板完成密钥重绑。',
    '',
    '### R-07 单次明文密钥回执与全程掩码',
    '',
    '新签发的 API Key 完整明文仅在创建成功回执框内展示一次供复制；此后在密钥列表、请求日志、CSV 导出与诊断摘要中一律掩码为 `sk-gw...末四位`，严禁提供二次明文查看接口。',
    '',
    '### R-08 第三方上游返回 100% 脱敏审计与窄屏护焦',
    '',
    '每次上游模型调用（无论 200 命中、429 故障转移、5xx 熔断或超时解析异常）均须剥离凭据后持久化原始响应证据，并在详情抽屉对照展示「上游脱敏返回」与「网关本地判定」（根 `AGENTS.md` §12）。视口 `<= 860px` 时侧栏自动收进抽屉并对底层主区标记 `inert` 隔离键盘焦点，`375px` 手机视口零横向溢出。',
  ].join('\n');

  const components = [
    '## LLMGW 网关核心组件清单',
    '',
    '| 场景职责 | 标准组件 | 源码归属与硬约束 |',
    '|---|---|---|',
    '| 6 组可折叠控制台外壳 | `ConsoleLayout` | `src/components/ConsoleLayout.tsx` · 含租户栏、SSO 跳转与 `<=860px` inert 抽屉 |',
    '| 贴边全宽请求遥测日志表 | `LogsTable` | 零外阴影、行高 36px、`tabular-nums` 数字列、点行滑出右侧抽屉 |',
    '| 右侧调用链与脱敏报文抽屉 | `GenerationDetailsDrawer` | 四段展示：多跳时间轴、请求摘要、脱敏上游返回体、Token 计费明细 |',
    '| 调用链多跳追踪步骤条 | `CallTraceFlow` | 还原网关鉴权 -> 主池 429/超时 -> 备池 200 回包的逐跳耗时 |',
    '| 写会话防重动作按钮 | `GatewayButton` + `useMutationOutcome` | 全屏唯一星云紫主按钮；写超时锁死防重，吊销/熔断必弹影响确认框 |',
    '| 单次明文密钥签发弹窗 | `ApiKeyRevealDialog` | 创建成功当刻单次复制明文，关闭后全站仅露 `sk-gw...xxxx` 掩码 |',
    '| 上游供应商渠道健康卡 | `ProviderChannelCard` | 展示主备权重、近 5 分钟成功率、P95 首字延迟 TTFT 与半开探针态 |',
    '| 路由异常下一步自救卡 | `RoutingAlertActionCard` | 429 激增或配额临近阈值时给出唯一提权分流或扩容动作 |',
    '| 在线流式快测与连通探针 | `ConnectivityTester` | 实时回显 SSE 流式正文、TTFT 首字毫秒与实际命中渠道节点 |',
    '| 遥测时间窗与筛选胶囊条 | `LogsFilterToolbar` + `TimeWindowSegmented` | `15m / 24h / 7d` 零闪烁切换，非默认过滤必出可一键清除胶囊 |',
  ].join('\n');

  const skeleton = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>LLMGW 统一模型网关外壳骨架</title>',
    '<style>',
    '*{box-sizing:border-box}',
    ':root{color-scheme:light dark;font:13px/1.5 "Plus Jakarta Sans","PingFang SC","Microsoft YaHei",system-ui,sans-serif}',
    'body{margin:0;background:light-dark(#F7F8FA,#0B0D13);color:light-dark(#141824,#EEF1F7)}',
    '.shell{display:grid;grid-template-columns:196px minmax(0,1fr);min-height:100vh}',
    'aside{border-right:1px solid light-dark(#E3E6EE,#222838);background:light-dark(#FFFFFF,#121620);padding:12px 10px}',
    '.brand{font-size:15px;font-weight:700;padding:4px 8px 10px;border-bottom:1px solid light-dark(#E3E6EE,#222838);margin-bottom:10px;display:flex;justify-content:space-between;align-items:center}',
    '.badge-purple{font-size:11px;font-weight:600;padding:2px 6px;border-radius:4px;background:light-dark(#F0EEFD,#1D1A3B);color:light-dark(#4638C2,#B6AEFC)}',
    '.grp{font-size:11px;font-weight:600;color:light-dark(#5B6478,#848FA6);padding:8px 8px 4px}',
    '.nav-item{padding:6px 8px;border-radius:6px;font-size:13px;color:light-dark(#3E4659,#A7B0C2)}',
    '.nav-item.active{background:light-dark(#F0EEFD,#1D1A3B);color:light-dark(#4638C2,#B6AEFC);font-weight:600}',
    '.top{height:48px;border-bottom:1px solid light-dark(#E3E6EE,#222838);background:light-dark(#FFFFFF,#121620);padding:0 16px;display:flex;align-items:center;justify-content:space-between;gap:12px}',
    '.metrics{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));border-bottom:1px solid light-dark(#E3E6EE,#222838);background:light-dark(#FFFFFF,#121620)}',
    '.metric{padding:10px 16px;border-right:1px solid light-dark(#E3E6EE,#222838);font-variant-numeric:tabular-nums}',
    '.metric b{display:block;font-size:17px;margin-top:2px}',
    '.work{display:grid;grid-template-columns:minmax(0,1fr) 260px}',
    'table{width:100%;border-collapse:collapse;background:light-dark(#FFFFFF,#121620);font-variant-numeric:tabular-nums}',
    'th,td{padding:8px 12px;text-align:left;border-bottom:1px solid light-dark(#E3E6EE,#222838);font-size:12px}',
    'th{color:light-dark(#5B6478,#848FA6);font-weight:600;background:light-dark(#F7F8FA,#0F131C)}',
    '.ok{padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;background:light-dark(#E8F7F1,#102A20);color:light-dark(#068A5F,#38C78A)}',
    '.warn{padding:2px 6px;border-radius:4px;font-size:11px;font-weight:600;background:light-dark(#FEF5E6,#2D200D);color:light-dark(#C97306,#F2A33A)}',
    '.drawer{border-left:1px solid light-dark(#D5DBE8,#2A3246);background:light-dark(#FFFFFF,#121620);padding:12px}',
    'pre{margin:8px 0 0;padding:8px;border-radius:6px;background:light-dark(#EFF1F6,#080A0F);color:light-dark(#1A2030,#DCE2F0);font:11px/1.45 "JetBrains Mono",monospace;overflow:auto}',
    '@media (max-width:760px){.shell{grid-template-columns:1fr}aside{display:none}.work{grid-template-columns:1fr}.metrics{grid-template-columns:repeat(2,minmax(0,1fr))}}',
    '</style>',
    '</head>',
    '<body class="lg-console-shell">',
    '<div class="shell">',
    '  <aside>',
    '    <div class="brand"><span>LLMGW 网关</span><span class="badge-purple">v2</span></div>',
    '    <div class="grp">01 工作区</div><div class="nav-item">概览与对话快测</div>',
    '    <div class="grp">02 路由</div><div class="nav-item">模型目录与渠道池</div>',
    '    <div class="grp">03 开发者</div><div class="nav-item active">请求遥测日志</div><div class="nav-item">API 密钥</div>',
    '    <div class="grp">04 组织与治理</div><div class="nav-item">租户配额与脱敏审计</div>',
    '    <div class="grp">05 设置</div><div class="nav-item">服务网关连接自救</div>',
    '  </aside>',
    '  <main>',
    '    <header class="top">',
    '      <div><strong>请求遥测日志</strong> · 租户 <code>prd-agent-prod</code></div>',
    '      <div><span class="ok">上游健康 12/12</span> · <span>MAP SSO 互通</span></div>',
    '    </header>',
    '    <section class="metrics">',
    '      <div class="metric"><span>近 15m 请求量</span><b>18,420</b></div>',
    '      <div class="metric"><span>直连+转移成功率</span><b>99.94%</b></div>',
    '      <div class="metric"><span>P95 首字延迟 TTFT</span><b>412 ms</b></div>',
    '      <div class="metric"><span>今日预算消耗</span><b>$43.00 / $50.00</b></div>',
    '    </section>',
    '    <section class="work">',
    '      <table>',
    '        <thead><tr><th>Trace ID</th><th>调用方 AppCaller</th><th>模型</th><th>TTFT</th><th>状态</th></tr></thead>',
    '        <tbody>',
    '          <tr><td><code>req_9f3a81c2</code></td><td>prd-api.review</td><td>claude-sonnet-4</td><td>380 ms</td><td><span class="ok">200 直连命中</span></td></tr>',
    '          <tr><td><code>req_9f3a81b9</code></td><td>cds.design-audit</td><td>gemini-2.5-pro</td><td>640 ms</td><td><span class="warn">2 跳 · 故障转移</span></td></tr>',
    '          <tr><td><code>req_9f3a81a4</code></td><td>map.defect-triage</td><td>gpt-4.1</td><td>290 ms</td><td><span class="ok">200 直连命中</span></td></tr>',
    '        </tbody>',
    '      </table>',
    '      <aside class="drawer">',
    '        <strong>调用链抽屉 · req_9f3a81b9</strong>',
    '        <p style="font-size:12px;color:light-dark(#3E4659,#A7B0C2);margin:6px 0">第 1 跳 anthropic-hk 429 (180ms) -> 第 2 跳 vertex-sg 200 (460ms)</p>',
    '        <pre>{"upstream":"vertex-sg","status":200,"auth":"[REDACTED]","tokens":2410}</pre>',
    '      </aside>',
    '    </section>',
    '  </main>',
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');

  return {
    charter: {
      status: 'draft',
      intent: profile.charterSummary.intent,
      problems: profile.charterSummary.problems,
      nonGoals: profile.charterSummary.nonGoals,
      scope: {
        system: 'LLMGW',
        modules: ['工作区与对话快测', '路由与上游渠道池', 'API 密钥与请求日志', '组织与多租户', '预算治理与脱敏审计', '服务网关设置'],
      },
      owner: profile.charterSummary.owner,
      ruleSources: [
        { rule: 'R-01、R-04', from: 'LLMGW 6 组语义控制台与右侧详情抽屉', evidence: 'llmgw/web/src/components/ConsoleLayout.tsx' },
        { rule: 'R-02、R-03', from: 'Plus Jakarta Sans 七档字阶与双主题令牌', evidence: 'llmgw/web/src/theme.css' },
        { rule: 'R-05、R-06、R-08', from: '写会话防重锁、401 设置自救与上游响应脱敏审计', evidence: 'llmgw/AGENTS.md 与根 AGENTS.md §12' },
      ],
      moduleDiffs: [
        {
          module: '对话快测（Playground）',
          diff: '左右分栏参数台与实时 SSE 流式消息视窗',
          reason: '需在同一屏对照模型推理参数、首字延迟 TTFT 与流式输出正文。',
          decision: 'module',
        },
        {
          module: '服务网关设置',
          diff: '未鉴权 401 状态下仍允许直接挂载渲染并读写本地连接凭据',
          reason: '保障管理密钥过期后管理员拥有零死锁的本地自救恢复入口。',
          decision: 'framework',
        },
      ],
    },
    tokens: {
      source: 'llmgw/web/src/theme.css',
      colors: allColors,
      type: profile.typeScale.map((t) => ({ use: t.role, size: t.px, weight: t.weight })),
      space: profile.spacingScale,
      radius: { badge: '4px', control: '6px', card: '8px', modal: '12px' },
      font: {
        sans: "'Plus Jakarta Sans', -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Microsoft YaHei', sans-serif",
        mono: "'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace",
      },
      skeleton: {
        控制台导航: '左侧 6 组语义可折叠侧栏（220px），<=860px 自动切为 inert 护焦抽屉',
        顶部上下文栏: '48px 固定栏，显示当前租户、上游健康比与 MAP SSO 双向跳转',
        遥测主表: '100% 贴边全宽零阴影表格，行高 36px，数值列强制 tabular-nums',
        表单与说明带: '最大舒适阅读宽度 42em',
        调用链深潜: '右侧滑出 GenerationDetailsDrawer（多跳轨迹 + 脱敏上游原始报文）',
      },
      build: {
        web: 'llmgw/web',
        shellFile: 'src/components/ConsoleLayout.tsx',
        shellMarker: 'lg-console-shell',
      },
      profile,
    },
    rules,
    components,
    skeleton,
  };
}

function buildFieldMobileDocument(profile) {
  const allColors = [
    ...profile.primaryColors,
    ...profile.neutralColors,
    ...profile.semanticColors,
    ...profile.specialColors,
  ].map((c) => ({
    name: c.name,
    light: c.lightHex,
    dark: c.darkHex,
    use: `${c.cssVar} · ${c.use}`,
  }));

  const rules = [
    '### R-01 375px 单手拇指区与 48px 手套触控底线',
    '',
    '所有页面基于 `375×812` 移动竖屏单列满宽构建（`320px–430px` 视口零横向滚动）。核心推进主动作（扫码核验、确认签收）一律钉死在屏幕底部 `52px + env(safe-area-inset-bottom)` 拇指安全栏右侧；一切按钮、步进器按键与关闭热区宽高不小于 `48×48px`，主次与危险按钮间距不小于 `12px`。',
    '',
    '### R-02 能扫码不点选、能点选零打字',
    '',
    '单据定位走激光头或摄像头扫码（旁留「条码污损？输单号后 4 位」大键帽兜底）；件数微调默认采用 `48×48px` 加减步进器（`GloveStepper`）；异常原因与交接方式采用整块可点大号选项卡片（高 `>= 64px`），严禁在严寒或月台现场强迫工人敲长串软键盘文字。',
    '',
    '### R-03 单号末四位放大分段防看串',
    '',
    '所有运单号、箱唛与批次标识自动按 4 位留白分段展示，最后 4 位核验尾号固定使用 `20–22px` 等宽加粗深墨色高亮槽，确保贴箱一臂距离肉眼零看串；支持顶栏一键切换「大字模式」（全阶字号 `+2px`）。',
    '',
    '### R-04 户外强光高对比与白天零黑底铁律',
    '',
    '采用深海蓝（`#1B3A5C` / 暗色 `#4E8FD4`）与琥珀橙（`#D97706` / 暗色 `#F59E0B`）双主色。白天户外模式必须使用防眩光冷灰底（`#F3F5F8`）衬纯白单据卡（`#FFFFFF`）与加粗实线控件描边（`#A9B6C7`），一级正文对比度 `>= 9.8:1`；白天主题严禁出现任何暗黑背景块。',
    '',
    '### R-05 75vh 底部核验抽屉与实收差异强制留证',
    '',
    '登记数量差异、选库位或拍照取证一律从底部拉起最大高度 `75vh` 的圆角抽屉（露出上方 25% 原单号背景），严禁超过两级页面跳转。只要实收件数不等于应收件数，必须点选差异原因并至少拍摄 1 张现场取证照片（自动压印库位时间水印），否则签收主按钮保持待补齐锁止提示。',
    '',
    '### R-06 车间冷库断网不断活（离线加密暂存队列）',
    '',
    '检测到冷库、货运电梯弱网或断网时，严禁弹窗锁死屏幕或丢失已拍照片；签收草稿与原图立即加密写入本机离线队列，并在 `48px` 顶栏下方常驻 `36px` 琥珀色离线提示条（「已暂存 N 单，联网自动补传」），工人可无缝继续扫下一托货。',
    '',
    '### R-07 409 同班组并发签收遮罩硬拦截',
    '',
    '同班组两名工人先后扫同一实物托盘触发 `409` 版本锁冲突时，立即弹出高辨识遮罩提示框，直白报出「工友张师傅已于 04:18 完成签收（12 件）」并一键跳往下一待办单，彻底杜绝重复入库记账。',
    '',
    '### R-08 电梯超时幂等防重扣与直白人话反馈',
    '',
    '点击签收瞬间进电梯断流未收到回执时，按单据幂等键锁死二次扣减按钮，引导出电梯后「核对入库状态」。全站严禁出现 `504 / Timeout / Null` 等技术黑话，且轻提示胶囊一律靠顶栏下方弹出，绝不遮挡底部拇指操作区。',
  ].join('\n');

  const components = [
    '## 标识助手移动端现场作业核心组件清单（14 类）',
    '',
    '| 现场职责 | 标准组件 | 触控与防呆硬约束 |',
    '|---|---|---|',
    '| 375px 安全区作业外壳 | `FieldMobileShell` | 固定 `48px` 工位顶栏 + 离线琥珀驻留条 + `52px` 拇指吸底安全栏 |',
    '| 48px 现场高对比按钮 | `FieldTouchButton` | 深海蓝唯一主签收钮；危险「整托拒收」收进次级并强制二次确认 |',
    '| 三态运单任务单据卡 | `WaybillTaskCard` | 单列满宽，最多 4 锚点（突出末四位单号、状态胶囊、件数、库位） |',
    '| 当前工位下一步焦点卡 | `CurrentStopActionCard` | 首屏黄金位置顶，琥珀橙左标指引当前库位与剩余待扫箱数 |',
    '| 单据箱唛核验键值行 | `ManifestKvRow` | 行高 `>= 40px`，批次号按 4 位空格分段等宽对齐 |',
    '| 户外双通道状态胶囊 | `FieldStatusPill` | 高饱和边框柔底 + `12px` 加粗中文状态词（差异态直出差额） |',
    '| 车间顶置提示横条 | `WorkshopNoticeBanner` | 口语化直报激光枪就绪、少货补拍照片要求与铅封号异常阻断 |',
    '| 大触控清点与处置卡片 | `HandoverModeCards` | 整卡高 `>= 64px` 替代小下拉框，戴棉线手套一把点准 |',
    '| 48px 手套数量步进器 | `GloveStepper` | `48×48px` 大号加减键免弹软键盘微调件数，自动锁止 0 下限 |',
    '| 拇指区吸底操作栏 | `ThumbBottomBar` | 单主钮 / 左暂存右签收 / 差异留证汇总确认三式，预留安全底距 |',
    '| 75vh 底部核验圆角抽屉 | `FieldBottomSheet` | 顶圆角 `20px` + 拉手条，上方留 25% 遮罩露出原单尾号防忘 |',
    '| 班次库区单手速筛条 | `ShiftQuickFilter` | 最多 2 维胶囊横滑速筛，激活过滤一键重置 |',
    '| 现场拍照取证九宫格 | `PhotoEvidenceGrid` | 上限 3 张，离线原图本地加密暂存并自动压印单号时间水印 |',
    '| 三步核验条与大字切换 | `ThreeStepCheckFlow` + `FontModeSegmented` | 扫码 -> 清点 -> 签收三步极简节点；标准/大字/强光三档即切 |',
  ].join('\n');

  const skeleton = [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>标识助手 · 375px 现场作业移动外壳骨架</title>',
    '<style>',
    '*{box-sizing:border-box}',
    ':root{color-scheme:light dark;font:15px/1.45 "PingFang SC","HarmonyOS Sans SC","Microsoft YaHei",system-ui,sans-serif}',
    'body{margin:0;background:light-dark(#E5E9F0,#080B10);color:light-dark(#101824,#F1F5FA);display:flex;justify-content:center;padding:12px}',
    '.phone{width:100%;max-width:375px;min-height:680px;background:light-dark(#F3F5F8,#0D1219);border:1px solid light-dark(#CBD5E1,#283344);border-radius:20px;overflow:hidden;display:flex;flex-direction:column}',
    '.top{height:48px;background:light-dark(#1B3A5C,#162C46);color:#FFFFFF;padding:0 14px;display:flex;align-items:center;justify-content:space-between;font-size:16px;font-weight:650}',
    '.pill-ok{font-size:12px;padding:3px 8px;border-radius:6px;background:rgba(255,255,255,0.16);font-weight:600}',
    '.offline{background:light-dark(#FEF4E6,#2E1F0B);color:light-dark(#9A5203,#F59E0B);border-bottom:1px solid light-dark(#F3D098,#5C3E14);padding:7px 14px;font-size:12px;font-weight:600}',
    '.body{padding:12px;display:flex;flex-direction:column;gap:10px;flex:1}',
    '.card{background:light-dark(#FFFFFF,#161E29);border:1px solid light-dark(#D8DFE8,#283344);border-radius:12px;padding:14px}',
    '.card.focus{border-left:4px solid light-dark(#D97706,#F59E0B)}',
    '.tail{font:700 21px/1.2 "JetBrains Mono",monospace;padding:2px 6px;border-radius:6px;background:light-dark(#E9EEF4,#0A0E14);color:light-dark(#0F233A,#E2ECF7)}',
    '.row{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:8px;font-size:13px;color:light-dark(#334155,#B6C2D2)}',
    '.stepper{display:inline-flex;align-items:center;gap:10px}',
    '.step-btn{width:44px;height:44px;border-radius:10px;border:1px solid light-dark(#A9B6C7,#415168);background:light-dark(#F8FAFC,#1E293B);font-size:20px;font-weight:700;display:grid;place-items:center}',
    '.bar{padding:10px 12px 14px;background:light-dark(#FFFFFF,#161E29);border-top:1px solid light-dark(#CBD5E1,#2B374A);display:grid;grid-template-columns:112px minmax(0,1fr);gap:12px}',
    '.btn-sec{height:48px;border-radius:10px;border:1px solid light-dark(#A9B6C7,#415168);background:light-dark(#FFFFFF,#1E293B);color:light-dark(#101824,#F1F5FA);font-weight:600;display:grid;place-items:center;font-size:14px}',
    '.btn-pri{height:48px;border-radius:10px;background:light-dark(#1B3A5C,#4E8FD4);color:light-dark(#FFFFFF,#0A121E);font-weight:700;display:grid;place-items:center;font-size:15px}',
    '</style>',
    '</head>',
    '<body data-field-mobile-shell="true">',
    '<div class="phone">',
    '  <header class="top"><span>A3 月台收货 · 早班</span><span class="pill-ok">激光枪就绪 · 大字</span></header>',
    '  <div class="offline">车间弱网保护：本地已加密暂存 1 单（联网自动补传）</div>',
    '  <main class="body">',
    '    <section class="card focus">',
    '      <div style="display:flex;justify-content:space-between;align-items:center"><span>LB-202612-</span><span class="tail">8841</span></div>',
    '      <div style="font-weight:650;margin-top:6px">冷轧钢卷批次标识核验 · 库位 A3-02</div>',
    '      <div class="row"><span>应收 12 件 / 已扫命中</span><strong>11 / 12 件</strong></div>',
    '      <div class="row" style="color:light-dark(#9A5203,#F59E0B);font-weight:600"><span>下一步：请扫尾箱条码或点下方调减件数</span></div>',
    '    </section>',
    '    <section class="card">',
    '      <div style="font-size:13px;font-weight:600;margin-bottom:6px">实收件数（48px 手套防误触步进器）</div>',
    '      <div class="row"><div class="stepper"><span class="step-btn">-</span><strong style="font-size:20px">11 件</strong><span class="step-btn">+</span></div><span>少 1 件 · 已附 2 张照片</span></div>',
    '    </section>',
    '  </main>',
    '  <footer class="bar">',
    '    <div class="btn-sec">输后 4 位</div>',
    '    <div class="btn-pri">确认差异并签收</div>',
    '  </footer>',
    '</div>',
    '</body>',
    '</html>',
  ].join('\n');

  return {
    charter: {
      status: 'draft',
      intent: profile.charterSummary.intent,
      problems: profile.charterSummary.problems,
      nonGoals: profile.charterSummary.nonGoals,
      scope: {
        system: '标识助手移动端',
        modules: ['月台扫码收货', '批次标识核验', '75vh 差异拍照取证', '车间离线暂存队列', '同班组并发防重交接'],
      },
      owner: profile.charterSummary.owner,
      ruleSources: [
        { rule: 'R-01、R-02、R-03', from: '375px 单手拇指工程学与单号末四位防看串实践', evidence: '移动端参照规范包 V3 基线' },
        { rule: 'R-04', from: '月台户外正午强光与深浅双主题可读性实测', evidence: '深海蓝 #1B3A5C + 琥珀橙 #D97706 对比度 >= 9.8:1' },
        { rule: 'R-06、R-07、R-08', from: '冷库/电梯离线暂存与多人同扫一托 409 防重入库', evidence: '现场数字化班组验收红线' },
      ],
      moduleDiffs: [
        {
          module: '工业安卓 PDA 激光头模式',
          diff: '物理侧键扣扳机直接喂入条码流，自动收起屏幕虚拟镜头取景框',
          reason: '释放首屏纵向高度给单号尾号核对与数量步进器，省电且连扫更快。',
          decision: 'module',
        },
        {
          module: '年长班组长大字强光档',
          diff: '全阶字号 +2px 且描边加粗至 2px',
          reason: '兼顾一线年长资深仓管员与室外露天货场远距支架看屏。',
          decision: 'framework',
        },
      ],
    },
    tokens: {
      source: 'spec/tokens.json',
      colors: allColors,
      type: profile.typeScale.map((t) => ({ use: t.role, size: t.px, weight: t.weight })),
      space: profile.spacingScale,
      radius: { pill: '6px', control: '10px', card: '12px', sheet: '20px' },
      font: {
        sans: "'PingFang SC', 'HarmonyOS Sans SC', 'Microsoft YaHei', system-ui, sans-serif",
        mono: "'JetBrains Mono', ui-monospace, 'SFMono-Regular', Menlo, Consolas, monospace",
      },
      skeleton: {
        视口基准: '375x812 竖屏单列满宽，320px-430px 零横向溢出',
        工位顶栏: '48px 固定栏（库区班次 + 激光扫码枪状态 + 大字模式一键切换）',
        离线驻留条: '36px 琥珀色置顶暂存条，断网不锁屏、照片原图加密落本机',
        核验底部抽屉: '最大高度 75vh，顶圆角 20px，承载手套步进器与 3 张拍照取证格',
        拇指安全底栏: '52px + env(safe-area-inset-bottom)，右侧唯一深海蓝/琥珀主推进按钮',
      },
      profile,
    },
    rules,
    components,
    skeleton,
  };
}

function main() {
  const { base, out } = parseArgs(process.argv);
  mkdirSync(out, { recursive: true });

  const liveMap = new Map();
  if (base) {
    const raw = JSON.parse(readFileSync(base, 'utf8'));
    const items = Array.isArray(raw) ? raw : raw.items ?? [];
    for (const fw of items) {
      if (fw?.id && Array.isArray(fw.versions) && fw.versions.length > 0) {
        liveMap.set(fw.id, fw.versions[fw.versions.length - 1]);
      }
    }
  }

  const outputs = [];

  // 1) FW-CDS-UI (preserve 100% of online v3 + add tokens.build + tokens.type + tokens.space + tokens.profile)
  {
    const v3 = liveMap.get('FW-CDS-UI');
    if (base && !v3) throw new Error('base 快照中未找到 FW-CDS-UI');
    const profile = structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-CDS-UI']);
    // 线上 v3 的 skeleton 已完整内嵌 5 张实拍图（42KB），tokens.profile 保持纯结构化元数据确保 JSON < 110KB
    if (profile.livePreview?.screenshots) {
      delete profile.livePreview.screenshots;
    }
    const existingTokens = v3?.material?.tokens ?? {};
    if (Array.isArray(existingTokens?.profile?.customBoards) && existingTokens.profile.customBoards.length > 0) {
      profile.customBoards = existingTokens.profile.customBoards;
    }
    if (existingTokens?.profile?.disabledSections && typeof existingTokens.profile.disabledSections === 'object') {
      profile.disabledSections = existingTokens.profile.disabledSections;
    }
    const doc = {
      ...(v3?.charter ? { charter: cleanCharter(v3.charter) } : {}),
      tokens: {
        ...existingTokens,
        type: existingTokens.type ?? profile.typeScale.map((t) => ({ use: t.role, size: t.px, weight: t.weight })),
        space: existingTokens.space ?? profile.spacingScale,
        build: existingTokens.build ?? {
          web: 'cds/web',
          shellFile: 'src/components/layout/AppShell.tsx',
          shellMarker: 'cds-main',
        },
        profile,
      },
      ...(v3?.material?.rules ? { rules: v3.material.rules } : {}),
      ...(v3?.material?.components ? { components: v3.material.components } : {}),
      ...(v3?.material?.skeleton ? { skeleton: v3.material.skeleton } : {}),
    };
    outputs.push({ id: 'FW-CDS-UI', title: v3?.title ?? profile.displayTitle, expectedVersion: v3?.version ?? 0, doc });
  }

  // 2) FW-MAP-ADMIN (preserve 100% of online v3 including tokens.build shellMarker/lazyPlaceholders/omitAssets/starter + add tokens.profile)
  {
    const v3 = liveMap.get('FW-MAP-ADMIN');
    if (base && !v3) throw new Error('base 快照中未找到 FW-MAP-ADMIN');
    const profile = structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-MAP-ADMIN']);
    const existingTokens = v3?.material?.tokens ?? {};
    const doc = {
      ...(v3?.charter ? { charter: cleanCharter(v3.charter) } : {}),
      tokens: {
        ...existingTokens,
        profile,
      },
      ...(v3?.material?.rules ? { rules: v3.material.rules } : {}),
      ...(v3?.material?.components ? { components: v3.material.components } : {}),
      ...(v3?.material?.skeleton ? { skeleton: v3.material.skeleton } : {}),
    };
    outputs.push({ id: 'FW-MAP-ADMIN', title: v3?.title ?? profile.displayTitle, expectedVersion: v3?.version ?? 0, doc });
  }

  // 3) FW-LLMGW (v1 complete 5-artboard material)
  {
    const existing = liveMap.get('FW-LLMGW');
    const profile = structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-LLMGW']);
    const doc = buildLlmgwDocument(profile);
    outputs.push({ id: 'FW-LLMGW', title: profile.displayTitle, expectedVersion: existing?.version ?? 0, doc });
  }

  // 4) FW-FIELD-MOBILE (v1 complete 5-artboard material)
  {
    const existing = liveMap.get('FW-FIELD-MOBILE');
    const profile = structuredClone(BUILTIN_FRAMEWORK_PROFILES['FW-FIELD-MOBILE']);
    const doc = buildFieldMobileDocument(profile);
    outputs.push({ id: 'FW-FIELD-MOBILE', title: profile.displayTitle, expectedVersion: existing?.version ?? 0, doc });
  }

  for (const item of outputs) {
    const serialized = JSON.stringify(item.doc, null, 2);
    const tokensLen = JSON.stringify(item.doc.tokens).length;
    if (EMOJI_OR_CIRCLED_RE.test(serialized)) {
      const match = serialized.match(EMOJI_OR_CIRCLED_RE);
      throw new Error(`${item.id} 含禁用 Emoji 或圈号字符: U+${match[0].codePointAt(0).toString(16).toUpperCase()}`);
    }
    if (tokensLen > 115_000) {
      throw new Error(`${item.id} tokens 长度 ${tokensLen} 超过线上兼容阈值 115,000`);
    }
    const filePath = join(out, `${item.id}.json`);
    writeFileSync(filePath, serialized + '\n', 'utf8');
    console.log(
      `[exported] ${item.id} (expectedVersion=${item.expectedVersion} -> v${item.expectedVersion + 1}) | tokens=${tokensLen} chars | total=${serialized.length} chars -> ${filePath}`,
    );
  }
}

main();
