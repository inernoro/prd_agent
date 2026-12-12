/* MAP (prd-admin) · CDS (cds/web) · LLMGW (llmgw/web) 三大核心系统全量设计框架定义（V3）
 * 全部数值、外壳解剖、字体与色彩均提炼自仓库真实源码：
 *   - FW-MAP-ADMIN : .design/map-admin/rules.md + prd-admin/src/styles/tokens.css
 *   - FW-CDS-UI    : cds/CLAUDE.md + cds/web/src/index.css + AppShell.tsx
 *   - FW-LLMGW     : llmgw/AGENTS.md + llmgw/web/src/theme.css + ConsoleLayout.tsx
 *   - FW-FIELD-MOBILE : 标识助手 · 移动端现场作业规范参照全集
 */

export type GovernanceTierId = 'strict' | 'standard' | 'loose';

export interface GovernanceTierSpec {
  id: GovernanceTierId;
  order: number;
  name: string;
  tagline: string;
  summary: string;
  uncoveredPolicy: string;
  overridePolicy: string;
  multiFrameworkPolicy: string;
  gatePolicy: string;
  bestFor: string;
}

export const GOVERNANCE_TIERS: GovernanceTierSpec[] = [
  {
    id: 'strict',
    order: 1,
    name: '严格',
    tagline: '完全遵守框架 · 缺项提议不越界',
    summary: '适用于核心权限、计费结算与标准作业模块，保证跨团队与多智能体零偏差的一致体验。',
    uncoveredPolicy: '严禁私自发明，须提交「补充框架提议」获批合入框架后再用',
    overridePolicy: '禁止覆盖或微调任何框架令牌、外壳结构、组件尺寸与通用状态',
    multiFrameworkPolicy: '仅限绑定 1 套权威系统框架',
    gatePolicy: '阻断级门禁：未登记色值、套壳越界或超纲组件直接驳回',
    bestFor: '账号安全、生产发布审批、现场标准扫码验收流',
  },
  {
    id: 'standard',
    order: 2,
    name: '标准',
    tagline: '未覆盖允许增补 · 禁覆盖既有框架',
    summary: '适用于大多数常规业务模块，在守住系统外壳与令牌底线的同时，允许业务专属视图演进。',
    uncoveredPolicy: '允许在模块内增补专属组件，自动记入「模块增补清单」供审阅',
    overridePolicy: '禁止覆盖框架已定义的全局导航、顶栏、根令牌、基础组件与状态色',
    multiFrameworkPolicy: '绑定 1 套主系统框架 + 模块登记增补项',
    gatePolicy: '底线强制门禁：已覆盖外壳与令牌强制校验，新增业务块核对增补说明后放行',
    bestFor: '知识库子页、工程规划看板、请求分析与常规管理页',
  },
  {
    id: 'loose',
    order: 3,
    name: '宽松',
    tagline: '审美引导与规劝 · 支持多框架并行与局部重构',
    summary: '适用于跨系统探索、自由画布、全屏作品舞台及重构孵化期；框架扮演高审美顾问而非枷锁。',
    uncoveredPolicy: '在框架精神范围内自由设计新形态与新交互，无需前置审批',
    overridePolicy: '允许调整部分框架细节，允许局部或整页版式重构',
    multiFrameworkPolicy: '允许多个系统框架并行（如 MAP + CDS + LLMGW 跨系统联动页）',
    gatePolicy: '规劝级门禁：偏离项仅生成引导建议不阻断交付，仅保留隐私脱敏与可运行底线',
    bestFor: '设计全景画板舞台、涌现自由白板、跨系统 SSO 与嵌入式工作台',
  },
];

/* 三大系统如何「相得益彰」的生态协同矩阵 */
export interface EcosystemSynergyRow {
  dimension: string;
  mapSpec: string;
  cdsSpec: string;
  llmgwSpec: string;
  sharedInvariant: string;
}

export const ECOSYSTEM_SYNERGY_ROWS: EcosystemSynergyRow[] = [
  {
    dimension: '产品定位与气质',
    mapSpec: '温润一叠纸 · 内容占最大一块 · 面向全员知识与 Agent 创作',
    cdsSpec: '85% 精密工程台 · 2 秒定行动焦点 · 面向自动交付与设计门禁',
    llmgwSpec: '黑曜石遥测中枢 · 毫秒调用链深潜 · 面向多租户模型路由与预算审计',
    sharedInvariant: '一眼认出所属系统，绝不千篇一律套同一张后台皮',
  },
  {
    dimension: '全局导航与顶栏',
    mapSpec: '退后一层纸感目录栏 + 单行 34px 无外框 PageHeader (SegmentPills)',
    cdsSpec: '56px 极简图标轨 AppRail + 44px 位置面包屑 TopBar（到上一级为止）',
    llmgwSpec: '6 组语义可折叠侧栏（工作区/路由/开发者/组织/治理/设置）+ 租户/Trace 栏',
    sharedInvariant: '页面必须挂在各自正式 AppShell/ConsoleLayout 内，严禁页内再套第二层导航壳',
  },
  {
    dimension: '边框与表面层次',
    mapSpec: '一个面最多一圈边（R-11）；靠 --paper-lift-1..3 明度分层，浅色绝不发黄',
    cdsSpec: 'base / raised / sunken 三层表面 + 1px --hairline 发丝线，剥除灰框套娃',
    llmgwSpec: '贴边全宽日志表 + 42em 正文阅读带；零卡片阴影，详情一律走右侧深投影抽屉',
    sharedInvariant: '100% 走根主题 CSS 变量，深浅双主题正文对比度 >= 4.5:1，零硬编码十六进制色',
  },
  {
    dimension: '主色与字体分工',
    mapSpec: '暗色靛蓝 #8EA0FF / 浅色暖赤陶焦点 + 6 档同心圆角（6/9/12/16/20/24）',
    cdsSpec: '行动炽橙 hsl(24 100% 60%) + Inter 正文 / JetBrains Mono 哈希分支标识',
    llmgwSpec: '星云紫 #a78bfa + Plus Jakarta Sans 七档锁死字阶（20/17/15/14/13/12/11px）',
    sharedInvariant: '全仓严禁任何 Emoji（统一 Lucide 线性图标）；一屏最多 1 个实心主操作按钮',
  },
  {
    dimension: '给智能体的硬契约',
    mapSpec: '遵守 R-01..R-30，新页登记 navRegistry.tsx，请求走 apiRequest 判断 res.success',
    cdsSpec: '由 prototype-build.mjs 正式壳构建，必过 G-01..G-14、handoff 与 4 视口 states',
    llmgwSpec: '严守七档字号与 HTTP/Mongo/Env 不变量，上游返回必须全量脱敏审计可回溯',
    sharedInvariant: '长任务与 LLM 调用禁止 >2s 静止空白等待；错误文案先说结果与恢复动作',
  },
];

/* 画板顶部便签导读卡（复刻 Claude Design 画板「定义 / 怎么做到 / 越界代价」三段式） */
export interface ArtboardStickyBrief {
  no: '00' | '01' | '02' | '03' | '04';
  shortTitle: string;
  definition: string;
  howTo: string;
  costOfViolation: string;
}

/* 首页核心外壳与重要元素硬约定（导航 / 顶部菜单 / 视图切换 / 主内容面 / 移动壳） */
export interface ShellElementConvention {
  pin: string;
  element: string;
  selectorOrFile: string;
  spec: string;
  forbidden: string;
}

/* 智能体机器可读契约（Agent Manifest） */
export interface AgentFrameworkManifest {
  frameworkId: string;
  version: number;
  repoModule: string;
  shellComponent: string;
  shellMarker: string;
  tokensSource: string;
  rulesSource: string;
  scaffoldCli: string;
  hardGates: string[];
}

/* 实时模拟/实拍画面描述（供 MAP 与 LLMGW 渲染 1:1 高保真系统预览，CDS 直接叠加真实 WebP 实拍） */
export interface SimulatedLivePreviewSpec {
  kind: 'cds-real' | 'map-paper' | 'llmgw-telemetry' | 'mobile-field';
  capturedCommit: string;
  capturedAt: string;
  accentHex: string;
  bgDarkHex: string;
  bgLightHex: string;
  railItems: string[];
  topBarBreadcrumb: string;
  topBarPills: string[];
  primaryCta: string;
  workspaceHeadline: string;
  workspaceRows: Array<{ title: string; meta: string; status: string; tone: 'ok' | 'info' | 'warn' }>;
}

export interface PrincipleItem {
  no: string;
  title: string;
  body: string;
  ref: string;
}

export interface FlowStepItem {
  step: string;
  sub: string;
  highlight?: boolean;
}

export interface ArchColumnItem {
  zone: string;
  badge: string;
  items: string[];
  muted?: boolean;
}

export interface RuleAdjustmentRow {
  no: number;
  before: string;
  after: string;
}

export interface TermMappingRow {
  systemTerm: string;
  uiTerm: string;
  note: string;
}

export interface BaselineSpecRow {
  label: string;
  spec: string;
}

export interface WorkbenchEntryRow {
  block: string;
  rule: string;
  currentScope: string;
  nextScope: string;
}

export interface ColorSwatchSpec {
  name: string;
  cssVar: string;
  lightHex: string;
  darkHex: string;
  use: string;
  contrast: string;
  softLightHex?: string;
  softDarkHex?: string;
}

export interface StatusColorMappingRow {
  label: string;
  tone: 'info' | 'active' | 'ok' | 'danger-soft' | 'danger-solid' | 'warn' | 'muted';
  tokenName: string;
  meaning: string;
  rule: string;
}

export interface TypeScaleRow {
  role: string;
  sizeWeight: string;
  lineHeight: string;
  sample: string;
  px: number;
  weight: number;
  mono?: boolean;
  isTag?: boolean;
}

export interface CodeMapRow {
  pattern: string;
  component: string;
  rule: string;
}

export interface FrameworkRichProfile {
  id: string;
  systemKey: 'map' | 'cds' | 'llmgw' | 'mobile';
  systemName: string;
  displayTitle: string;
  canvasHeroTitle: string;
  canvasHeroThesis: string;
  humanRecognitionOneLiner: string;
  aestheticKeywords: string[];
  eyebrow00: string;
  eyebrow01: string;
  eyebrow02: string;
  subtitle: string;
  targetEnv: string;
  summary00: string;
  summary01: string;
  defaultTier: GovernanceTierId;
  pillarsReady: [boolean, boolean, boolean, boolean, boolean];
  livePreview: SimulatedLivePreviewSpec;
  shellConventions: ShellElementConvention[];
  agentManifest: AgentFrameworkManifest;
  artboardBriefs: Record<'00' | '01' | '02' | '03' | '04', ArtboardStickyBrief>;
  charterSummary: {
    intent: string;
    owner: string;
    scopeText: string;
    problems: string[];
    nonGoals: string[];
  };
  principles: PrincipleItem[];
  flowTitle: string;
  flowSteps: FlowStepItem[];
  archZones: ArchColumnItem[];
  archFootnote: string;
  adjustmentsTitle: string;
  adjustments: RuleAdjustmentRow[];
  adjustmentsFootnote: string;
  terms: TermMappingRow[];
  readability: BaselineSpecRow[];
  workbenchTitle: string;
  workbenchSubtitle: string;
  workbenchEntries: WorkbenchEntryRow[];
  reminders: Array<{ place: string; content: string; rule: string }>;
  conventionsTitle: string;
  conventions: BaselineSpecRow[];
  specialModeTitle: string;
  specialModeSubtitle: string;
  specialModeRows: BaselineSpecRow[];
  palettes: {
    primary: ColorSwatchSpec[];
    neutral: ColorSwatchSpec[];
    semantic: ColorSwatchSpec[];
    dedicated: ColorSwatchSpec[];
  };
  statusTableTitle: string;
  statusMappings: StatusColorMappingRow[];
  statusNote: string;
  brandNote: string;
  typeScale: TypeScaleRow[];
  typeFootnote: string;
  spacingScale: number[];
  spacingRule: string;
  radii: Array<{ px: string; target: string; radius: number }>;
  elevations: Array<{ name: string; spec: string; kind: 'flat' | 'sheet' | 'modal' | 'bar' }>;
  codeMapTitle: string;
  codeMappings: CodeMapRow[];
}

export const PRIMARY_SYSTEM_FRAMEWORK_IDS = ['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW'] as const;

export const FRAMEWORK_PROFILES: Record<string, FrameworkRichProfile> = {
  /* ==========================================================================
   * 1. CDS 自动交付平台框架（cds/web）
   * ========================================================================== */
  'FW-CDS-UI': {
    id: 'FW-CDS-UI',
    systemKey: 'cds',
    systemName: 'CDS 自动交付平台',
    displayTitle: 'CDS 自动交付平台',
    canvasHeroTitle: 'CDS 自动交付平台框架 · 一张实时外壳基准 + 四块全量规范画板',
    canvasHeroThesis:
      '全部数值与实拍截图同步自仓库 cds/web/src/index.css 与 AppShell.tsx（85% 标准全局尺度、56px 极简图标轨、44px 位置顶栏、Inter + JetBrains Mono 双字体分工）。人类打开首板 3 秒认出 CDS 驾驶舱骨架，智能体读取契约即可零套壳构建原型。',
    humanRecognitionOneLiner: '56px 极简左侧图标轨 + 44px 面包屑位置顶栏 + 炽橙唯一推进按钮 + 85% 高密工程尺度',
    aestheticKeywords: ['56px 极简图标轨', '85% 工程尺度', '炽橙行动焦点', '三层发丝表面'],
    eyebrow00: '站在研发与验收者现场 · 2 秒定行动焦点、全链路回执可核',
    eyebrow01: '对齐桌面控制台与移动抽屉 · 1440×900 / 375×812 · 85% 标准尺度 · index.css 单一真理源',
    eyebrow02: '项目级标准组件 · 基于 CDS AppShell & Radix 原语（14 类活标本）',
    subtitle: 'cds/web 正式壳体 · 1440×900 / 375×812 · 85% 标准全局尺度 · 深浅双主题同源令牌',
    targetEnv: 'CDS 交付控制面 + 375px 移动抽屉',
    summary00:
      'CDS 负责项目接入、分支预览、部署诊断、工程规划与设计门禁验收。任何一屏都在 2 秒内回答「当前构建/稿件卡在哪一步、下一步点哪个主动作」，严禁套娃边框、多处口径打架或前端假定提交成功。',
    summary01:
      '桌面与移动共用同一份根令牌（cds/web/src/index.css）：暖纸浅底 / 深岩蓝暗底、三层表面（base / raised / sunken）、1px 发丝线、炽橙主动作。严禁 var(--x, #darkFallback) 导致亮色模式漏黑底。',
    defaultTier: 'loose',
    pillarsReady: [true, true, true, true, true],
    livePreview: {
      kind: 'cds-real',
      capturedCommit: '20fd404f',
      capturedAt: '实时同步自 spec/skeleton.html',
      accentHex: '#F26B0D',
      bgDarkHex: '#0D0F12',
      bgLightHex: '#F9F5F0',
      railItems: ['项目', '发布', '任务', '报告', '监控', '审查', '规划', '设计'],
      topBarBreadcrumb: 'CDS / 设计 / 星图平台 / 框架',
      topBarPills: ['主用 CDS 实例', '通知铃铛'],
      primaryCta: '收到，开始做',
      workspaceHeadline: '实时画面截图（随主干构建自动刷新 · 5 张正式壳体实拍）',
      workspaceRows: [
        { title: 'main 主干环境 · commit 20fd404f', meta: '健康运行 · 14 项检查全绿', status: '已就绪', tone: 'ok' },
        { title: 'DSN-18841FB8 · 设计框架体系重塑', meta: '全屏五画板工作台 · 交接 6/6', status: '正在评审', tone: 'info' },
        { title: 'PLN-3cf06e74 · 双轨推进自迭代计划', meta: '工程规划已归档关联', status: '已采用', tone: 'ok' },
      ],
    },
    shellConventions: [
      {
        pin: '01',
        element: '左侧全局导航轨（AppRail）',
        selectorOrFile: 'AppShell.tsx · 宽 56px 固定轨',
        spec: '顶部 CdsGem 品牌标；中部按当前身份权限渲染一级模块图标+短名；底部固定深浅主题水波切换、80/85/100 尺度浮层与账号。',
        forbidden: '严禁把模块内部子页签、局部筛选塞进全局左轨；严禁在原型内手画假左轨。',
      },
      {
        pin: '02',
        element: '顶部位置栏（TopBar）',
        selectorOrFile: 'AppShell.tsx · 高 44px sticky',
        spec: '左侧面包屑只表达位置（写到上一级为止，项目切换下拉内嵌于面包屑项目段）；右侧仅放 CDS 实例切换器与全局待办铃铛。',
        forbidden: '严禁在顶栏堆放业务表单按钮或状态彩色横幅；切页签时顶栏元素位置零跳动。',
      },
      {
        pin: '03',
        element: '模块页头与视图切换条',
        selectorOrFile: '.dw-head / MonitorViewNav',
        spec: '模块主标题 H1（20px/650）居左，主推进按钮（Primary）居右且全屏最多 1 个；同级视图用分段胶囊或底线页签切换。',
        forbidden: '严禁一排并列两个实心炽橙按钮；无权限动作直接不渲染，不放点不动的灰按钮。',
      },
      {
        pin: '04',
        element: '主工作区与三层表面（.cds-main）',
        selectorOrFile: 'index.css · 1240px 标准 / 1440px 宽幅 / 100vw 画布',
        spec: '严格按 --surface-base（底）→ --surface-raised（卡/弹窗）→ --surface-sunken（输入槽/内嵌码块）分层，配 1px --hairline。',
        forbidden: '严禁五层圆角灰框套娃；严禁组件内写死 #0a0a0f 等暗色十六进制背景。',
      },
      {
        pin: '05',
        element: '移动端汉堡抽屉与 375px 契约',
        selectorOrFile: 'MobileNavContext + useFocusTrap',
        spec: '< 768px 左轨自动收进顶栏左上汉堡菜单（开启焦点陷阱，关闭后归还触发点焦点）；宽表收进局部横向滚动容器。',
        forbidden: '严禁 375px 视口出现 documentElement 整页横向滚动条或浮层向屏幕外溢出裁切。',
      },
    ],
    agentManifest: {
      frameworkId: 'FW-CDS-UI',
      version: 3,
      repoModule: 'cds/web',
      shellComponent: 'ConsoleLayout + AppShell (cds/web/src/components/layout/AppShell.tsx)',
      shellMarker: 'cds-main',
      tokensSource: 'cds/web/src/index.css ([data-theme="light"|"dark"])',
      rulesSource: 'cds/CLAUDE.md + .claude/rules/cds-theme-tokens.md',
      scaffoldCli: 'cdscli --workspace-credential design scaffold --framework FW-CDS-UI --framework-version 3 --dir design/<slug> --title "<标题>"',
      hardGates: ['G-10 正式壳构建指纹与 R-01..R-11 全过', 'G-12 交互项本地+服务端 handoff 沙箱跑通', 'G-13 四视口(1920/1440/1000/375)零裁切零叠字', 'G-08 零真实域名/邮箱/密钥字面量'],
    },
    artboardBriefs: {
      '00': {
        no: '00',
        shortTitle: '首页 · 实时截图与外壳约定',
        definition: '这张画板是框架的「身份证」：用随构建刷新的真实截图展示 CDS 长什么样，并把导航、顶栏、工作区五处外壳定死。',
        howTo: '顶部嵌入 5 张正式壳体 WebP 实拍（桌面导航、监控顶栏、稿件区、组件、手机抽屉）；下方逐项标明 01–05 外壳几何尺寸与智能体挂载点 .cds-main。',
        costOfViolation: '没有实时截图和外壳约定时，人和智能体一上来就会自造顶栏、双层套壳或把模块做成孤立网页，合并时返工重做。',
      },
      '01': {
        no: '01',
        shortTitle: '交互原则与信息架构',
        definition: '把「每屏 2 秒看懂下一步」拆成 8 条可检查的交互铁律、6 步主流程链、10 大架构与术语可读性板块。',
        howTo: '系统枚举一律翻译为人话（needs_evidence → 待补证据）；提醒只在一处出数字角标；工作台入口固定结构按服务端权限动态挂载。',
        costOfViolation: '把内部状态码直接甩上界面、四处重复挂红点，会让使用者麻木困惑，甚至在弱网下连点造成重复发布。',
      },
      '02': {
        no: '02',
        shortTitle: '视觉与令牌规范',
        definition: '单源收口全部色彩（20 色双主题）、9 态正交状态映射表、字号阶梯、间距圆角阴影、32 枚线性图标与代码映射。',
        howTo: '主动作唯一使用 --primary 炽橙；正文用 Inter，分支/SHA/时间戳用 JetBrains Mono + tabular-nums；状态胶囊由单一映射函数输出。',
        costOfViolation: '各页散写十六进制色值会导致亮色主题出现刺眼黑块，同一状态在不同页面红绿颠倒，破坏控制台信任感。',
      },
      '03': {
        no: '03',
        shortTitle: '标准组件活标本 (14)',
        definition: '14 类由真实 DOM 与根令牌驱动的可交互组件标本，覆盖按钮层级表、三态单据卡、下一步卡、选项卡片、步进器、抽屉与进度条。',
        howTo: '2–5 项业务策略分支一律平铺为带后果说明的 OptionCards 替代干瘪下拉框；破坏性分支选中变红；动作栏严格按服务端允许集渲染。',
        costOfViolation: '滥用原生下拉框藏住不可逆后果，或放一堆点不动的禁用按钮，会导致高频误操作与权限边界模糊。',
      },
      '04': {
        no: '04',
        shortTitle: '通用状态契约 (10)',
        definition: '10 个微缩屏幕一次性定死骨架屏、两种空态、零错误码重试、无权限、409 冲突弹窗、超时防重提、单按钮错误框、弱网条与 2 秒轻回执。',
        howTo: '整页态用 PageState，阻断冲突与未保存边界用带半透明暗色遮罩的居中单按钮 ErrorDialog；超时未确认时锁死原提交按钮防重单。',
        costOfViolation: '缺少 409 与超时不确定态契约时，前端要么裸露 HTTP 502/409 吓退用户，要么诱导重复点击产生脏数据。',
      },
    },
    charterSummary: {
      intent: '统一 CDS 自动交付控制面在分支预览、工程规划、设计审阅与集群监控中的外壳骨架、双主题令牌与十态异常契约。',
      owner: '平台体验与交付架构组',
      scopeText: 'CDS 全模块（项目、发布、任务、报告、监控、审查、工程规划、设计工作台）',
      problems: ['消除过往纯文字无实拍的简陋框架定义', '根治亮色模式漏黑底、多层灰框套娃与多处统计口径不一致'],
      nonGoals: ['不替代 MAP 业务创作页的纸感排版，也不替代 LLMGW 全宽日志遥测表（三套框架各司其职）'],
    },
    principles: [
      { no: '1', title: '打开就知道要做什么', body: '工作区按「待我处理 → 进行中 → 已完结」同构汇总；只展示当前身份有权限操作的项，点数字直达目标单据。', ref: '见 R-01 / A-01' },
      { no: '2', title: '每屏只有一个主按钮', body: '实心炽橙按钮（Primary）永远只留给当前最核心推进动作；其余辅助动作降为次按钮、文字链接或收进菜单。', ref: '见 R-02 / 全画面' },
      { no: '3', title: '「下一步」说人话', body: '详情页顶部的下一步卡直接回答「这张稿件/分支该做什么、为什么」，按钮与之严格同名，零状态机代号。', ref: '见 R-04 / A-04' },
      { no: '4', title: '先问场景，再给字段', body: '2–5 个策略选项一律平铺为写明后果的选项卡片（OptionCards），替代干瘪下拉框。', ref: '见 R-04 / A-09' },
      { no: '5', title: '只在需要时出现', body: '退回理由、增补清单、重构说明仅在触发对应分支时展开，默认界面克制干净，不预铺满屏空表单。', ref: '见 R-04 / A-11' },
      { no: '6', title: '不可逆操作讲清后果', body: '撤销基线、淘汰实例、作废版本统一用红色说明影响范围，按钮直接写明动作名（如「确认撤销定稿」）。', ref: '见 R-02 / A-09' },
      { no: '7', title: '每次提交都有回执', body: '提交后告知保存了什么、下一棒交给谁；超时或断连时锁死原提交按钮防重提，只认服务端回执。', ref: '见 R-11 / A-10' },
      { no: '8', title: '看得见实时进度', body: '构建、取证与沙箱复验写明阶段与「还差几项」；静止「加载中」超过 2 秒视为体验缺陷。', ref: '见 R-03 / A-03' },
    ],
    flowTitle: '主流程（设计稿与分支交付闭环）',
    flowSteps: [
      { step: '工作台总览', sub: '待我处理计数', highlight: true },
      { step: '框架与稿件库', sub: '标明所处环节' },
      { step: '正式壳构建', sub: '复用令牌与标本' },
      { step: '四视口门禁走查', sub: '还差几项待核' },
      { step: '评审与定基线', sub: '签收 / 退回修改' },
      { step: '实施交接回执', sub: '流转下一棒', highlight: true },
    ],
    archZones: [
      { zone: '左侧图标轨 AppRail', badge: '56px 固定轨', items: ['顶部 CdsGem 与项目上下文', '按权限渲染 8 大一级模块', '底部主题切换、85% 尺度与账号'] },
      { zone: '位置顶栏 TopBar', badge: '44px Sticky', items: ['面包屑到上一级为止', '项目下拉内嵌于面包屑段', '右侧仅放实例切换与通知铃铛'] },
      { zone: '模块主工作区', badge: '三层表面 · 独立滚动', items: ['单行页头 + 唯一主动作', '列表与详情双栏独立滚动', '一键展开 100vw 全景五画板'] },
      { zone: '全局通知抽屉', badge: '铃铛按需展开', muted: true, items: ['汇聚授权审批与交接点名', '知会消息仅亮圆点不弹横幅'] },
    ],
    archFootnote: '扩展边界：新接入子模块统一挂载在 AppShell 的 <Outlet /> 内，复用同一套顶栏面包屑与全局铃铛，不改外框结构。',
    adjustmentsTitle: '对现行 9 项界面规则的统一收敛',
    adjustments: [
      { no: 1, before: '框架首页只有文字没有截图，看不出是哪个系统', after: '00 首页首屏直接展示随构建同步的真实系统截图与 01–05 外壳元素解剖' },
      { no: 2, before: '全屏模式一次只露 1.5 张宽表，缺乏全局鸟瞰感', after: '升级为开放画布「全部 5 板」全景阵列，配齐每板「定义/怎么做到/越界代价」导读卡' },
      { no: 3, before: '顶栏只写「约束机制」四个字，看不出当前生效等级', after: '按钮直接明示「约束机制 · 当前【宽松】」，点击可查看规则或实时切换等级' },
      { no: 4, before: '只定义了 CDS 一套框架，MAP 与 LLMGW 缺少提炼', after: '同台提炼 FW-MAP-ADMIN、FW-CDS-UI、FW-LLMGW 三大真实系统框架，各具辨识度又相得益彰' },
      { no: 5, before: '框架只考虑人读，未给编码智能体明确机器挂载契约', after: '内置「人读 + Agent 契约」双视图，直出 shellMarker、令牌路径、CLI 与门禁清单' },
      { no: 6, before: '表格与卡片五层灰框套娃，阅读极易疲劳', after: '画板内统一采用无外框清爽水平发丝线表（.fw2-clean-table）' },
      { no: 7, before: '亮色模式混入硬编码深黑底块（#0a0a0f 等）', after: '100% 引用 data-theme 根语义令牌，亮色温润清爽，对比度 >= 4.5:1' },
      { no: 8, before: '状态标签各页各自配色，主结论与子状态互相覆盖', after: '单一状态映射表驱动 9 态胶囊，主流程结论与治理子维度正交并列' },
      { no: 9, before: '无权限操作仍渲染灰按钮，点击报错体验差', after: '动作栏严格等于服务端返回的允许动作集，无权限入口零渲染' },
    ],
    adjustmentsFootnote: '以上 9 项规则已与 G-01..G-14 门禁脚本及 CDS 交接运行器逐条对齐。',
    terms: [
      { systemTerm: 'needs_evidence', uiTerm: '待补证据', note: '程序取证尚缺对应视口实拍，用提醒橙而非绿色通过' },
      { systemTerm: 'freeze / unfreeze', uiTerm: '定为实施基线 / 撤销定稿', note: '直白表达该版本是否作为开发实现的锁定契约' },
      { systemTerm: '409 Conflict / revision mismatch', uiTerm: '内容已被他人更新', note: '弹窗引导「刷新并重新核对」，零 HTTP 状态码裸露' },
      { systemTerm: 'idempotency / request pending', uiTerm: '暂未确认是否提交成功', note: '弱网超时锁死原按钮，刷新核对服务端回执防重提' },
      { systemTerm: 'strict schema overflow', uiTerm: '补充框架提议', note: '严格约束下遇到框架缺口时的唯一合法扩充通道' },
      { systemTerm: 'ephemeral worktree', uiTerm: '分支预览环境', note: '面向产品与测试统一称分支预览，容器细节收进诊断面板' },
      { systemTerm: 'partial incremental sync', uiTerm: '还会继续同步 / 已全部同步', note: '明确区分增量流式批次与终态封板' },
    ],
    readability: [
      { label: '字号底线', spec: '正文 14px，表格字段 13–14px，辅助标签 >= 12px，核心统计数字 22–28px；严禁 < 12px 承载文字' },
      { label: '全局三档尺度', spec: '根字号驱动 80% 紧凑 / 85% 标准（默认） / 100% 宽松三档，Radix 浮层零偏移、按钮零折行' },
      { label: '双主题对比度', spec: '正文 >= 7:1，辅助说明与语义胶囊在深浅双主题下实测均 >= 4.5:1' },
      { label: '数字与度量', spec: '千分位分隔 + tabular-nums 等宽数字，单位紧跟数字不拆行' },
      { label: '时间格式', spec: '当年 MM-DD HH:mm（如 12-13 02:48），跨年补年份，列表不显示秒' },
      { label: '脱敏标识', spec: '密钥只展示前缀掩码（key_8812****3341），配 JetBrains Mono 等宽字体' },
      { label: '点击热区', spec: '桌面控件高 >= 32px，移动与画板主触控区 >= 44×44px；危险按钮与主按钮间距 >= 12px' },
      { label: '三重状态编码', spec: '语义色 + 图标几何形状 + 中文短词同步表达，色觉障碍用户无损识别' },
    ],
    workbenchTitle: '工作台：所有模块的统一入口契约',
    workbenchSubtitle: '容器骨架固定不绑死单一角色，各模块按服务端返回权限集合动态挂载待办与快捷入口。',
    workbenchEntries: [
      { block: '待我处理', rule: '后端按当前身份返回待办分类与计数，按停留时长排序；0 项显示「当前全部处理完毕」', currentScope: '设计验收、交接接手、框架提议评审', nextScope: '生产热修单次批准、工程债务到期提醒' },
      { block: '快捷主动作', rule: '固定在模块页头右侧的唯一实心主按钮，无权限时不渲染', currentScope: '全屏展开五画板 / 收到并开始做', nextScope: '每屏严格限制 1 个主动作' },
      { block: '常用视图', rule: '<= 6 个高频视图平铺，超出收进更多抽屉防折行', currentScope: '设计库、框架画册、作品展示、工程规划', nextScope: '集群拓扑、验收知识库' },
      { block: '全局命令检索', rule: 'Ctrl+K 命令面板按系统分组检索当前授权模块与分支', currentScope: '8 大一级模块全覆盖', nextScope: '多实例跨集群联邦检索' },
      { block: '权限驱动渲染', rule: '菜单、待办、动作栏均由服务端权限集合决定，前端零硬编码角色名', currentScope: '全模块强制执行', nextScope: '全模块强制执行' },
    ],
    reminders: [
      { place: '顶栏全局铃铛', content: '点名要本人批准或接手的阻塞事项', rule: '全站唯一醒目数字角标；处理后即时归零' },
      { place: '工作区待处理区', content: '按模块拆分的待办概览数', rule: '主文字色计数不用刺眼红底，点击直达对应筛选' },
      { place: '知会类动态', content: '后台构建完成、他人评论抄送', rule: '铃铛内柔和圆点，绝不弹遮挡式顶条打断手头操作' },
      { place: '页签旁规模数', content: '分类总条目数（如「14 组件」「6 绑定」）', rule: '中性灰底胶囊，仅表规模不算催办' },
      { place: '超时外部提醒', content: '交接停留超 48 小时的阻塞单', rule: '同一单据最多推一次，个人偏好可关' },
    ],
    conventionsTitle: '跨端统一交互约定（人与智能体实现时共同遵守）',
    conventions: [
      { label: '筛选栏', spec: '高频状态用分段胶囊，多条件集中于条件栏（已选值主色高亮 + 右侧独立排序按钮），有筛选必给「清除筛选」' },
      { label: '日期选择', spec: '统一用日历或快捷区间（今天 / 近 7 天 / 近 30 天），禁手输日期字符串' },
      { label: '文本检索', spec: '编号、分支名、SHA、稿件名统一走搜索框并保留最近记录，不塞进下拉框' },
      { label: '列表滚动', spec: '双栏各自独立滚动，触底显示「没有更多了」，返回列表保留原筛选与滚动位置' },
      { label: '选项卡片', spec: '2–5 个策略选项一律平铺为 OptionCards 写清后果，禁用原生 select' },
      { label: '数字步进', spec: '步进器支持直接键入，触达上下限自动置灰加减号并就近提示' },
      { label: '软键盘避让', spec: '手机端输入框获焦时动作栏自动避让，确保输入框与提交按钮同屏可见' },
      { label: '证据上传', spec: '选填注明「（选填）」，上传中可继续填表，单张失败支持原地独立重传' },
      { label: '未保存拦截', spec: '有未提交编辑内容时离开须弹窗确认，默认焦点落在「继续编辑」' },
      { label: '核验多维反馈', spec: '通过、待补证据、阻断失败三态配色与图标严格区分；归档支持 5 秒内撤销' },
      { label: '画布手势', spec: '全景画板支持空格/空白处抓手拖拽平移，同时提供显式切换按钮兼顾无鼠标场景' },
      { label: '反馈分级', spec: '成功用 2 秒自动消失轻回执；需明确未保存边界的失败用居中单按钮弹窗' },
      { label: '双受众可读', spec: '框架同时服务人类审美阅读与 Agent 自动化消费，令牌名与选择器真实可查' },
    ],
    specialModeTitle: '投屏评审与强光关怀增强档（100% 舒展尺度）',
    specialModeSubtitle: '面向会议室大屏投屏评审与户外高光巡检，一键切至 data-ui-scale="100" 舒展档，无需分叉业务代码。',
    specialModeRows: [
      { label: '字号整体上浮', spec: '根字号由 85% 切回 100%（或 110% 关怀档），正文 16px、主数字 28–32px、辅助字 >= 14px' },
      { label: '放大触控热区', spec: '主按钮高 48px，选项卡片高 >= 56px，步进器按钮 52px' },
      { label: '短句人话文案', spec: '每句不超过 15 字，直接写动宾结果（「核验通过，定为基线」）' },
      { label: '收敛次要列', spec: '列表卡片仅保留标题、核心指标、状态、下一步 4 项，技术哈希收进详情' },
      { label: '加深辅助对比', spec: '二级文字加深至 >= 7:1，彻底不用浅灰字承载业务信息' },
      { label: '单列防误触', spec: '选项卡片单列纵向排布，破坏性操作独立成段红框警示' },
      { label: '零分叉实现', spec: '根节点切换 data-ui-scale 属性，全站 rem 令牌同步缩放' },
    ],
    palettes: {
      primary: [
        { name: '主色 炽橙', cssVar: '--primary', lightHex: '#E8620A', darkHex: '#FF7A33', use: '唯一主按钮、激活页签底线、焦点环', contrast: '配白/深字 >= 7.1:1' },
        { name: '主色 按下态', cssVar: '--primary-hover', lightHex: '#CC5305', darkHex: '#FF6214', use: '主按钮悬停与按下反馈', contrast: '实测 >= 6.8:1' },
        { name: '主色 浅底', cssVar: '--primary-soft', lightHex: '#FDF0E6', darkHex: '#2E190B', use: '下一步卡左标浅底、选中微染色', contrast: '配深橙墨 >= 5.4:1' },
        { name: '强调 琥珀棕', cssVar: '--primary-ink', lightHex: '#B34806', darkHex: '#FF945C', use: '浅底可点击链接与步骤高亮号', contrast: '双主题 >= 5.2:1' },
      ],
      neutral: [
        { name: '工作区底色', cssVar: '--surface-base', lightHex: '#F4F5F8', darkHex: '#0D0F12', use: '控制台主工作区底层背景', contrast: '基准背景层' },
        { name: '抬升卡片层', cssVar: '--surface-raised', lightHex: '#FFFFFF', darkHex: '#181B20', use: '规范画板、卡片、顶栏与弹窗', contrast: '较底色提亮一档' },
        { name: '发丝分隔线', cssVar: '--hairline', lightHex: '#E3E7EE', darkHex: '#272B34', use: '卡片 1px 外边与横线表行分隔', contrast: '克制不抢正文' },
        { name: '控件强描边', cssVar: '--hairline-strong', lightHex: '#C9D1DC', darkHex: '#3A404D', use: '输入框、次按钮与步进器描边', contrast: '边界清晰' },
        { name: '文字 一级', cssVar: '--foreground', lightHex: '#16202C', darkHex: '#ECEEF2', use: '标题、正文与核心统计数字', contrast: '14.2:1 / 13.8:1' },
        { name: '文字 二级', cssVar: '--dw-muted', lightHex: '#444C57', darkHex: '#A6ACB8', use: '导语说明、表格次要列', contrast: '8.4:1 / 6.3:1' },
        { name: '文字 三级', cssVar: '--text-tertiary', lightHex: '#596370', darkHex: '#8C93A0', use: '字段标签、时间戳与规则编号', contrast: '5.9:1 / 4.8:1' },
        { name: '占位色', cssVar: '--muted-foreground', lightHex: '#8E99A8', darkHex: '#68707E', use: '仅输入框占位提示与装饰右箭头', contrast: '禁承载正文' },
      ],
      semantic: [
        { name: '成功', cssVar: '--ok', lightHex: '#2E8555', darkHex: '#3FB974', softLightHex: '#EAF5EE', softDarkHex: '#132B1E', use: '已采用、门禁全绿、已签收', contrast: '浅底深字 >= 5.6:1' },
        { name: '提醒 橙', cssVar: '--warn', lightHex: '#C4711C', darkHex: '#F09A3E', softLightHex: '#FDF3E7', softDarkHex: '#2E200F', use: '待补证据、弱网提示、规劝建议', contrast: '浅底深字 >= 5.1:1' },
        { name: '危险', cssVar: '--destructive', lightHex: '#C23A3A', darkHex: '#F06565', softLightHex: '#FBECEC', softDarkHex: '#311517', use: '退回修改、撤销定稿、阻断异常', contrast: '浅底深字 >= 5.3:1' },
        { name: '进行中', cssVar: '--info', lightHex: '#1D4A74', darkHex: '#5CA3E6', softLightHex: '#EEF4FA', softDarkHex: '#132436', use: '待评审、正在实施、交接运行中', contrast: '浅底深字 >= 6.2:1' },
      ],
      dedicated: [
        { name: '深色导航底', cssVar: '--stage-ink', lightHex: '#121A24', darkHex: '#07090C', use: '品牌标衬底、2 秒成功悬浮轻胶囊', contrast: '配白字 16.5:1' },
        { name: '凹陷内嵌层', cssVar: '--surface-sunken', lightHex: '#EFF1F5', darkHex: '#101216', use: '搜索槽、代码块、分段底座、骨架屏', contrast: '内嵌静音层' },
        { name: '弹窗遮罩', cssVar: '--overlay-scrim', lightHex: '#0F1115', darkHex: '#000000', use: '50% 半透明模态弹窗遮罩', contrast: '聚焦前景弹窗' },
        { name: '拓扑序列蓝', cssVar: '--chart-series-1', lightHex: '#3B5BDB', darkHex: '#748FFC', use: '监控趋势序列，与状态四色严格隔离', contrast: '色觉安全' },
      ],
    },
    statusTableTitle: '交付与验收状态色对照总表',
    statusMappings: [
      { label: '待评审', tone: 'info', tokenName: '进行中蓝 · 浅底', meaning: '稿件已发布，等待核验', rule: '与列表待处理筛选同源' },
      { label: '正在实施', tone: 'active', tokenName: '进行中蓝 · 描边', meaning: '已锁为基线实施中；另注「还差 N 项」', rule: '1px 细描边突出活跃态' },
      { label: '已签收', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '门禁与实拍对照全部通过', rule: '终态，子维度不覆盖它' },
      { label: '验收未通过', tone: 'danger-soft', tokenName: '危险红 · 浅底', meaning: '存在阻塞偏差退回修改', rule: '终态，须发新版重验' },
      { label: '阻断异常', tone: 'danger-solid', tokenName: '危险红 · 唯一实底', meaning: '沙箱或容器崩溃需平台介入', rule: '全站唯一实心红底标签' },
      { label: '待补证据', tone: 'warn', tokenName: '提醒橙 · 浅底', meaning: '缺少对应视口或主题实拍证据', rule: '证据子维度，与主结论并列' },
      { label: '已登记增补', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '标准模式下模块专属增补已备案', rule: '治理子维度' },
      { label: '已归档关闭', tone: 'muted', tokenName: '中性灰 · 浅底', meaning: '历史临时稿或旧问题已关闭', rule: '治理子维度，静音不抢视线' },
      { label: '交接复核中', tone: 'active', tokenName: '进行中蓝 · 描边', meaning: 'CDS 服务端沙箱正在跑交接场景', rule: '完成后自动翻转为通过或退回' },
    ],
    statusNote: '两个正交维度，互不覆盖：主版本结论固定在标题旁；证据与约束子状态仅出现在采用台账与验收明细区，由单一映射函数输出。',
    brandNote: 'CdsGem 棱镜宝石标识：深色方标（72px 登录页、44px 左轨顶）+ 圆形头像标（36px）；统一称「CDS 自动交付平台」。',
    typeScale: [
      { role: '模块与画板主标题', sizeWeight: '20 / 650', lineHeight: '行高 26', sample: 'CDS 自动交付平台规范', px: 20, weight: 650 },
      { role: '核心统计主数字', sizeWeight: '28 / 700', lineHeight: '行高 34 · 等宽数字', sample: '12,000 项', px: 28, weight: 700, mono: true },
      { role: '次级汇总数字', sizeWeight: '22 / 600', lineHeight: '行高 28 · 等宽数字', sample: '11,800', px: 22, weight: 600, mono: true },
      { role: '区块标题', sizeWeight: '16 / 650', lineHeight: '行高 22', sample: '外壳重要元素硬约定', px: 16, weight: 650 },
      { role: '正文', sizeWeight: '14 / 400', lineHeight: '行高 22', sample: '所有色彩与字阶统一收口至 index.css', px: 14, weight: 400 },
      { role: '表格与字段', sizeWeight: '13.5 / 450', lineHeight: '行高 20', sample: 'cds/web/src/components/layout/AppShell.tsx', px: 13.5, weight: 450 },
      { role: '辅助与 SHA 时间', sizeWeight: '12.5 / 400', lineHeight: '行高 18', sample: '12-13 02:48 · commit 20fd404f', px: 12.5, weight: 400 },
      { role: '状态标签', sizeWeight: '12 / 600', lineHeight: '高 22 · 圆角 4', sample: '正在实施', px: 12, weight: 600, isTag: true },
    ],
    typeFootnote: '窄屏（<= 375px）绝不缩小字号，一律自然折行；Inter 负责中英正文，JetBrains Mono 专管分支名、SHA、域名与时间戳。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '工作区外边距 16–28px · 卡片内距 16px · 同组间距 12px · 字段行距 8px · 触控热区 >= 44×44px',
    radii: [
      { px: '4px', target: '状态标签 · 行内码', radius: 4 },
      { px: '7px', target: '按钮 · 输入 · 分段项', radius: 7 },
      { px: '10px', target: '业务卡片 · 标本框', radius: 10 },
      { px: '14px', target: '规范画板 · 模态弹窗', radius: 14 },
    ],
    elevations: [
      { name: '卡片：无糊影', spec: '1px 发丝边 var(--hairline)', kind: 'flat' },
      { name: '底部抽屉', spec: '0 -8 28 · 14% 上浮影', kind: 'sheet' },
      { name: '居中模态框', spec: '0 12 32 · 18% 聚焦影', kind: 'modal' },
      { name: '固定动作底栏', spec: '顶部 1px 实线分隔', kind: 'bar' },
    ],
    codeMapTitle: 'CDS 正式代码组件对应表（cds/web）',
    codeMappings: [
      { pattern: '全局壳体', component: 'ConsoleLayout + AppShell', rule: '所有页面挂载于 <Outlet />，自动获得 56px 左轨与 44px 顶栏' },
      { pattern: '按钮体系', component: 'Button / .ep-button', rule: 'primary 每屏最多 1 个；danger 实底仅限不可逆最终确认' },
      { pattern: '状态胶囊', component: 'StatusTag (单一映射)', rule: '绑定 statusMappings，禁止散写硬编码红绿背景' },
      { pattern: '策略单选卡', component: 'OptionCards (radiogroup)', rule: '2–5 个分支平铺写清后果，替代原生下拉框' },
      { pattern: '数量步进器', component: 'QuantityStepper', rule: '高 44px，tabular-nums 等宽数字，触达上下限自动置灰' },
      { pattern: '模态与抽屉', component: 'Dialog + useFocusTrap', rule: '打开时自动隐藏宿主诊断浮标，内建键盘焦点环绕保护' },
      { pattern: '加载骨架屏', component: 'pageSkeletonForPath', rule: '按路由同构骨架占位，切换身份不闪现旧数据' },
      { pattern: '异常与防重提', component: 'PageState + ErrorDialog', rule: '10 态统一收口，409 与超时不确定态只认服务端真实回执' },
    ],
  },

  /* ==========================================================================
   * 2. MAP 产品协作平台框架（prd-admin）
   * ========================================================================== */
  'FW-MAP-ADMIN': {
    id: 'FW-MAP-ADMIN',
    systemKey: 'map',
    systemName: 'MAP 产品协作平台',
    displayTitle: 'MAP 产品协作平台',
    canvasHeroTitle: 'MAP 产品协作平台框架 · 一叠温润白纸 + 最多一圈边的全员创作工作台',
    canvasHeroThesis:
      '完整提炼自 .design/map-admin/rules.md（R-01 至 R-30）与 prd-admin/src/styles/tokens.css。判断任何 MAP 页面合不合格先看两件事：「打开后最大的一块是不是用户要用的内容」「从最外面数到内容，边框有没有超过一圈」。',
    humanRecognitionOneLiner: '一叠纸三层明度（浅色绝不发黄）+ 单行 34px 无外框 SegmentPills 页头 + 主区最多一圈边 + 手机五槽新建底栏',
    aestheticKeywords: ['一叠纸层次', '最多一圈边 R-11', '单行 34px 页头', '6 档同心圆角'],
    eyebrow00: '围绕知识、需求、缺陷、周报与百宝箱智能体的全员可追溯协作平台',
    eyebrow01: '唯一设计标准 .design/map-admin/rules.md · tokens.css 语义变量 · 6 档同心圆角（6/9/12/16/20/24）',
    eyebrow02: 'MAP 共用组件 · ListPage / PageHeader / SegmentPills / ContextMenu / MobileBottomSheet',
    subtitle: 'prd-admin 唯一后台标准 · 一叠纸明度分层 · 最多一圈边 · 电脑与手机双端原生动线',
    targetEnv: 'MAP Web 工作台 + 五槽移动工作台',
    summary00:
      'MAP 面向产品经理、研发、测试与业务成员围绕知识库、PRD 评审、缺陷收敛、周报与网页托管协同工作。界面退后一步把最大面积让给文档与作品本身：不套多余大卡片、不画杂乱网格线、不自带星空流光背景，停着不动时零动画帧消耗。',
    summary01:
      '像一叠干净的纸（R-30）：全局左导航退后一层，主页面是清爽浅灰白纸（绝不发黄），独立卡片更白，弹窗最高。层次靠明度与极轻投影（--paper-lift-1..3），未聚焦的查找框与次按钮只用一块浅底无描边（R-14），聚焦才出暖赤陶/靛蓝焦点边。',
    defaultTier: 'strict',
    pillarsReady: [true, true, true, true, true],
    livePreview: {
      kind: 'map-paper',
      capturedCommit: '20fd404f',
      capturedAt: '实时提炼自 prd-admin 正式规范',
      accentHex: '#6366F1',
      bgDarkHex: '#141418',
      bgLightHex: '#F7F8FA',
      railItems: ['首页', '知识库', '缺陷管理', '周报秘书', '网页托管', '视觉创作', '海鲜市场', '百宝箱'],
      topBarBreadcrumb: '知识库',
      topBarPills: ['全部文档', '最近更新', '已发布', '+ 新建文档'],
      primaryCta: '+ 新建',
      workspaceHeadline: '实时外壳快照（左侧退后一层纸感目录 + 单行 34px SegmentPills 页头 + 无外框铺满列表）',
      workspaceRows: [
        { title: '支付回调重试机制 PRD 与边界验收清单', meta: '正在协同 · 3/5 条缺陷已确认', status: '正在发生', tone: 'info' },
        { title: 'V2.4 产品周报汇总（自动聚合 42 笔提交）', meta: '周报秘书草稿已生成', status: '新内容', tone: 'ok' },
        { title: '标识助手原型网页托管包剪枝规范', meta: '网页托管 · 零外部依赖校验通过', status: '知识库', tone: 'ok' },
      ],
    },
    shellConventions: [
      {
        pin: '01',
        element: '全局左侧导航（AppShell + side-nav）',
        selectorOrFile: 'R-01 / R-30 · 服务端菜单驱动',
        spec: '页面挂在正式 AppShell 内，导航明度比主页面退后一层；通知、教程小书、个人账号统一放在左侧导航底部；新 Agent 先在 toolboxStore 带 wip:true 注册。',
        forbidden: '严禁页面自己另画一套全局左栏；严禁把全站通知或教程散放进页面右下角（右下角最多 1 颗当前页主操作钮 R-21）。',
      },
      {
        pin: '02',
        element: '单行 34px 页头（PageHeader + SegmentPills）',
        selectorOrFile: 'R-12 / R-15 · 控件同高 34px',
        spec: '页头只有一行：标题、SegmentPills（分区/范围/排序/视图切换）、主动作。看到内容前电脑最多两行控件，手机最多一条。',
        forbidden: '严禁给页头套外框、放彩色图标方块或重复左导航已写的页名；同一个数字或动作绝不放两处。',
      },
      {
        pin: '03',
        element: '四级操作定级与统一菜单（ContextMenu）',
        selectorOrFile: 'R-19 / R-20 · 主要/次要/偶尔/冷门',
        spec: '一直看得见的操作不超过 4 个（1 个实心主按钮 + 2~3 个浅底无描边次按钮）；重命名/置顶进「⋯」菜单，低频统计收进同一菜单的「更多」后。',
        forbidden: '严禁给菜单项涂五颜六色或加全屏重遮罩；平时正常的状态不占位置，出错才露红色图标。',
      },
      {
        pin: '04',
        element: '主内容面：最多一圈边（ListPage / Paper Surface）',
        selectorOrFile: 'R-11 / R-13 / R-18 / R-29',
        spec: '整页只有一张表或列表时直接铺在纸面上，不用大卡片包起来；内部左右分栏与正文是同一个面不画竖线；正文阅读行宽 <= 760px，圆角遵守 6/9/12/16/20/24 内小外大同心。',
        forbidden: '严禁「有边框的元素嵌套在另一个有边框的元素里」；严禁写像素圆角或自带渐变星空背景动画（R-17）。',
      },
      {
        pin: '05',
        element: '手机五槽外壳与两步新建动线',
        selectorOrFile: 'R-24..R-28 · mobileEntries.ts',
        spec: '手机顶栏仅页名+铃铛，底栏固定五槽（首页 / 浏览 / 新建+ / 知识库 / 我的）；点「+」再点一项 2 步落地直接说话或打字；选项用 MobileBottomSheet，填表用整页。',
        forbidden: '严禁把电脑居中弹窗缩小放在手机上；严禁手机界面出现「右键、悬停、双击、拖拽、快捷键」字样（R-27）。',
      },
    ],
    agentManifest: {
      frameworkId: 'FW-MAP-ADMIN',
      version: 4,
      repoModule: 'prd-admin',
      shellComponent: 'AppShell + PageHeader + ListPage (prd-admin/src/app/)',
      shellMarker: 'map-app-shell',
      tokensSource: 'prd-admin/src/styles/tokens.css (--paper-lift-1..3, --radius-*)',
      rulesSource: '.design/map-admin/rules.md (R-01..R-30) + .claude/rules/llm-gateway.md',
      scaffoldCli: 'cdscli --workspace-credential design scaffold --framework FW-MAP-ADMIN --framework-version 4 --dir design/map-<slug> --title "<标题>"',
      hardGates: ['R-11 主区有边框元素零嵌套', 'R-12 页头单行 34px 高度一致', 'R-08 LLM 调用流式/思考/阶段可视化（禁 >2s 静止加载）', 'R-06/R-27 375px 零横向溢出且零鼠标键盘专属词'],
    },
    artboardBriefs: {
      '00': {
        no: '00',
        shortTitle: '首页 · 纸感外壳与五槽移动约定',
        definition: '一眼认出 MAP 的「一叠白纸、最多一圈边」：展示桌面无框铺满列表与手机五槽「+」两步直达外壳。',
        howTo: '分层全靠 --paper-lift 明度与留白；页头严格一行 34px SegmentPills；新功能先在 toolboxStore 注册 wip:true 并给齐位置/路径/预览三行。',
        costOfViolation: '把 MAP 画成满屏深黑卡片套卡片或双层顶栏，会瞬间丧失阅读呼吸感并直接触发 R-11/R-12 门禁驳回。',
      },
      '01': {
        no: '01',
        shortTitle: '交互原则与主次定级',
        definition: '按使用频率将操作定为「主要 / 次要 / 偶尔 / 冷门」四级，一直露在面上的控件绝不超过 4 个。',
        howTo: '列表每行只放标题 + 右侧最能帮用户做决定的 1 项信息（按正在发生 > 出错 > 新内容 > 分类取首个，R-23）；LLM 长任务离开页面不中断。',
        costOfViolation: '每行都堆满相同图标、标签和时间戳，会让真正出错或正在跑的智能体任务淹没在噪音里。',
      },
      '02': {
        no: '02',
        shortTitle: '纸面令牌与六档同心圆角',
        definition: 'tokens.css 单一语义源：浅色纯净灰白不发黄，暗色深墨配靛蓝 #8EA0FF，圆角严格锁死 6/9/12/16/20/24 六档。',
        howTo: '未聚焦输入框与次按钮只铺 --bg-sunken 浅底无边框，获焦才亮 --border-focus；浮层暗色 pastel 强调字在浅色下自动压深至 700/800 档。',
        costOfViolation: '浅色档未成对压深饱和色会导致暖白纸面上对比度跌至 1.9:1 完全没法读（历史高频回归风险）。',
      },
      '03': {
        no: '03',
        shortTitle: 'MAP 共用组件活标本 (14)',
        definition: '复用 PageHeader、SegmentPills、ListPage、ContextMenu、AppIcon 与 MobileBottomSheet，禁止页面另写私件。',
        howTo: '手机应用图标统一用同一块浅底 + 自带色图形淡淡填充（R-26），不搞五颜六色渐变底配白线；接口统一走 apiRequest 判断 res.success。',
        costOfViolation: '在业务页里手搓一套搜索框、空态和右键菜单，会让整站圆角、键盘可达与深浅切换寸步难行。',
      },
      '04': {
        no: '04',
        shortTitle: 'LLM 流式状态与恢复契约 (10)',
        definition: '除常规空态与冲突态外，重点规范智能体生成过程可视化（流式输出/思考阶段/预计耗时）与局部失败可恢复文案。',
        howTo: '错误提示先说结果和怎么恢复（如「已保存草稿，可重试这一幕」R-09），内部堆栈只进脱敏日志；只有出错或点名本人动手才弹窗（R-22）。',
        costOfViolation: '把「加载中...」转圈停在那超过 2 秒，或把内部异常类名直接弹给产品经理，在 MAP 里直接判定为体验缺陷。',
      },
    },
    charterSummary: {
      intent: '守住 MAP 全站「内容占最大一块、最多一圈边、纸面温润耐读、AI 过程透明可视」的唯一设计标准。',
      owner: 'MAP 产品体验与前端架构组',
      scopeText: 'prd-admin 全部后台与工作台页面（知识库、PRD、缺陷、周报、网页托管、百宝箱、移动端）',
      problems: ['根治边框套边框、页头叠三层、浅色发黄发灰与 AI 空白盲等', '统一电脑端高效率阅读与手机端 1~2 步快进快出动线'],
      nonGoals: ['公开品牌落地页、作品广场海报与视觉自由画布保留各自创作表现力（仅守双主题对比度、无 Emoji 与错误可读底线）'],
    },
    principles: [
      { no: '1', title: '一个面，最多一圈边', body: '主区有边框的元素绝不嵌套在另一个有边框的元素里（R-11）；整页单表直接铺在纸面上。', ref: '见 R-11 / R-13' },
      { no: '2', title: '单行 34px 清爽页头', body: '标题 + SegmentPills + 主动作一行收齐；看到正文前电脑最多两行控件、手机最多一行。', ref: '见 R-12 / R-15' },
      { no: '3', title: '操作按频次四级收敛', body: '常驻可见操作 <= 4 个；偶尔用的进「⋯」ContextMenu，冷门功能收进菜单「更多」之后。', ref: '见 R-19 / R-20' },
      { no: '4', title: '列表每行只留决策信号', body: '标题 + 右侧唯一高价值状态（正在发生 > 出错 > 新内容 > 分类），每行都一样的标签和时间不画。', ref: '见 R-23' },
      { no: '5', title: '未聚焦控件不画描边', body: '查找框、下拉、次按钮平时只用一块浅底（--bg-sunken），点击聚焦时才亮焦点描边。', ref: '见 R-14' },
      { no: '6', title: 'LLM 严禁超 2 秒空白等待', body: '模型调用必须展示流式正文、思考阶段或批次进度；切走页面任务不断，回来接着看。', ref: '见 R-08 / §6' },
      { no: '7', title: '手机不是缩小的电脑', body: '五槽底栏「+」两步直达说话或打字；浮层只用底部面板或整页，文案禁提右键与快捷键。', ref: '见 R-24..R-28' },
      { no: '8', title: '错误先说已保住什么', body: '如「已保存稿件，可重试这一幕」，给明恢复按钮，原始报错堆栈只进管理员审计日志。', ref: '见 R-09' },
    ],
    flowTitle: '主流程（MAP 知识创作与智能体协作闭环）',
    flowSteps: [
      { step: '纸感工作台', sub: '1 步接着上次的活', highlight: true },
      { step: '单行页头定位', sub: 'SegmentPills 切范围' },
      { step: '发起智能体任务', sub: '流式阶段与进度可视' },
      { step: '无框正文审阅', sub: '760px 舒适阅读行宽' },
      { step: '异常原地恢复', sub: '已存草稿单幕重试' },
      { step: '沉淀入知识库', sub: '铃铛计数不弹打断框', highlight: true },
    ],
    archZones: [
      { zone: '退后一层左导航', badge: 'AppShell · R-30', items: ['服务端菜单动态下发', '底部收拢通知、教程与个人账号', '新智能体先在百宝箱 wip 试运行'] },
      { zone: '单行 34px 页头', badge: 'PageHeader · R-12', items: ['页名不与左栏重复堆砌', 'SegmentPills 统一管分区与排序', '全页唯一实心主按钮'] },
      { zone: '无框纸面主区', badge: 'ListPage · R-13', items: ['单表/单列表直接铺满不套外卡', '正文阅读限宽 760px', '静止停留 2 秒零动画重绘'] },
      { zone: '五槽移动外壳', badge: 'Mobile · R-24', muted: true, items: ['首页 / 浏览 / + / 知识库 / 我的', '点 + 两步直达录音、缺陷、写文档'] },
    ],
    archFootnote: '例外边界：作品广场、智识殿堂、藏书阁与视觉创作自由画布不套后台单表约束，但仍共享无 Emoji、双主题可读与 apiRequest 契约。',
    adjustmentsTitle: 'MAP 界面治理 9 项核心收敛（源自 rules.md）',
    adjustments: [
      { no: 1, before: '大卡片套小卡片再套带边框表格，满屏框线', after: '严守 R-11「最多一圈边」，列表直接铺在页面纸面上，靠明度与留白分层' },
      { no: 2, before: '页头放两三层横条、彩色图标块与重复标题', after: '收敛为单行 34px PageHeader + SegmentPills，两行以内必见正文' },
      { no: 3, before: '浅色主题底色偏米黄或灰蒙蒙看不清边界', after: '校准为纯净浅灰白纸面 + --paper-lift 轻投影，浅色绝不发黄（paperSkin.test 守门）' },
      { no: 4, before: '输入框与次按钮全画灰描边，未操作也很吵', after: '平时仅用一块浅底（--bg-sunken），只有获焦或报错时才出描边' },
      { no: 5, before: '列表每行塞满相同分类图标、标签与精确秒数', after: '每行仅标题 + 右侧第一优先级决策状态（正在发生/出错/新内容）' },
      { no: 6, before: '大模型调用只转一个静止「加载中...」圆圈', after: '强制展示流式内容、thinking 摘要或阶段预计耗时，>2s 静止即判缺陷' },
      { no: 7, before: '手机端直接把桌面居中弹窗等比缩小四边留缝', after: '手机只允许 MobileBottomSheet（短选项）或整页视图（填写/阅读）' },
      { no: 8, before: '手机提示词出现「右键菜单、双击编辑、按 Ctrl+K」', after: '375px 自动扫描清零鼠标键盘词，全部提供可点击触控替代（R-27）' },
      { no: 9, before: '每个手机应用图标各换一种刺眼渐变底配白线', after: '统一收口至 AppIcon：同一块浅底 + 图形自带颜色淡填一层（R-26）' },
    ],
    adjustmentsFootnote: '由 paperSkin.test、mobileEntries.test 与 navCoverage 自动守护关键条目。',
    terms: [
      { systemTerm: 'wip: true (toolboxStore)', uiTerm: '抢先体验 / 试运行', note: '新 Agent 通过 §8 全链路验收前在百宝箱试运行' },
      { systemTerm: 'LLM stream / thinking chunk', uiTerm: '正在思考与生成...', note: '实时滚动展示阶段，离开页面回来仍接续同一任务' },
      { systemTerm: 'res.error.code / stacktrace', uiTerm: '已保存当前草稿，可点击重试', note: '面向用户只讲结果与恢复动作，诊断留后台' },
      { systemTerm: 'ContextMenu rare: true', uiTerm: '更多操作', note: '双链图、访客统计、回收站等低频项收进二级更多' },
      { systemTerm: 'needsAttention === false', uiTerm: '（仅铃铛计数不弹窗）', note: '完成播报与常规统计绝不弹窗打断写作流' },
      { systemTerm: 'FormData multipart upload', uiTerm: '上传附件与原型包', note: '前端走原生 fetch + FormData，普通 JSON 走 apiRequest' },
    ],
    readability: [
      { label: '正文阅读行宽', spec: '文档、周报与 PRD 正文行宽 <= 760px；数据列表与自由画布用满工作区宽度（R-18）' },
      { label: '双主题对比度', spec: '浅色暖纸与暗色深墨下正文对比度 >= 4.5:1；pastel 强调色在浅色档压至 700/800 档' },
      { label: '六档同心圆角', spec: '标签 6、菜单行与小按钮 9、输入与按钮 12、卡片 16、大面板 20、弹窗 24（内层比外层小一档）' },
      { label: '页头高度对齐', spec: '桌面端页头内所有按钮、查找框、SegmentPills 高度统一为 34px（R-12）' },
      { label: '手机触控底线', spec: '新画可点区域 >= 44px，手机文本输入框宽度 >= 160px，375px 零整页横向溢出（R-06）' },
      { label: '零空闲重绘', spec: '页面静止停留 2 秒不持续请求 requestAnimationFrame，高频跳动数字封装进独立小组件（R-17）' },
      { label: '图标唯一规范', spec: '全站只用 lucide-react，代码、UI、文档、回复零 Emoji（R-04）' },
      { label: '单主按钮原则', spec: '主区 + 右下角合计最多 1 颗实心主要按钮，不可逆动作放次要位置并二次确认（R-05/R-21）' },
    ],
    workbenchTitle: '移动端与桌面首页：高频直达步数契约',
    workbenchSubtitle: '打开手机多半是接着做一件事或马上记一件事，所有高频入口步数由 mobileEntries.test 自动守门。',
    workbenchEntries: [
      { block: '接着上次的活', rule: '首页第一段直接呈现最近未完结的一件生成或评审任务，点「继续」1 步直达', currentScope: 'PRD 评审、缺陷收敛、周报草稿', nextScope: '最多 1 下直达现场' },
      { block: '底部「+」速记', rule: '点底部「+」再点具体类型，2 步落地直接能说话或打字，绝不停在列表页中转', currentScope: '录音、写文档、提缺陷、记日报、生图、传网页', nextScope: '严格锁定 <= 2 步' },
      { block: '常用应用宫格', rule: '首页平铺高频百宝箱图标（统一 AppIcon 浅底规范），1 步进入浏览', currentScope: '知识库、周报、缺陷、海鲜市场、网页托管', nextScope: '按个人最近使用自适应排序' },
      { block: '百宝箱注册', rule: '新智能体默认在 toolboxStore.ts BUILTIN_TOOLS 注册 wip:true，交付必附位置/路径/深链三行', currentScope: '全量内置智能体', nextScope: '验收达标后升级正式导航' },
      { block: '全站通知铃铛', rule: '仅 needsAttention 阻塞项弹窗一次；其余完成与播报统一收进左栏/首页铃铛计数', currentScope: '缺陷指派、评审点名', nextScope: '跨端已读状态实时同步' },
    ],
    reminders: [
      { place: '阻断提醒单卡', content: '执行出错或明确点名要当前用户立即拍板的事项', rule: '一次最多弹一张，配唯一实心恢复按钮（R-22）' },
      { place: '左侧/顶栏铃铛', content: '后台长任务完成、周报生成、同事动态播报', rule: '仅做角标计数，不弹浮层打断沉浸写作' },
      { place: '列表行右侧信号', content: '正在生成进度、同步失败红标、未读新内容标', rule: '平时正常态零图标占位，有事才露出来（R-19）' },
      { place: '右下角主动作位', content: '当前页面最高频的唯一新建动作（如知识库 +）', rule: '全屏最多 1 颗，不塞客服/教程悬浮球（R-21）' },
      { place: '任务离开续接条', content: '切走页面后仍在后台运行的模型生成任务', rule: '返回页面自动重连流式进度，零任务丢失（R-08）' },
    ],
    conventionsTitle: 'MAP 前后端与跨端统一约定（prd-admin）',
    conventions: [
      { label: '接口调用', spec: 'services/real/*.ts 统一走 apiRequest（body 传原始对象），以 res.success 判成败，错误读 res.error?.message' },
      { label: '文件上传', spec: 'FormData 上传走直接 fetch，不套 JSON Content-Type 头' },
      { label: '导航权威源', spec: '路由统一在 src/app/navRegistry.tsx 登记并跑过 navCoverage，不维护第二份硬编码菜单清单' },
      { label: '统一上下文菜单', spec: '右键、「⋯」和「+」共用 ContextMenu.tsx，调用方只标 rare 与 danger，顺序由组件自动排为：常用 → 更多 → 危险' },
      { label: '色彩零字面量', spec: '业务页面源码禁止出现 #hex 与 rgb() 字面量，100% 取 tokens.css 语义变量（R-02）' },
      { label: '圆角零像素值', spec: '样式写 rounded-* 或 var(--radius-*)，严禁手写 border-radius: 8px 等散乱像素值（R-29）' },
      { label: '窄屏自适应', spec: '< 1024px 双栏自动改为上下排列整页滚动，375px 零横向溢出（R-06）' },
      { label: '触控文案净化', spec: '手机视口内全面禁用「右键、拖拽、悬停、双击、快捷键」提示文案（R-27）' },
      { label: '第三方响应审计', spec: '所有外部调用持久化脱敏原始响应证据，禁止只记 HTTP 状态码（AGENTS §12）' },
      { label: '内部台账隔离', spec: '迁移详情、研发覆盖矩阵等内部交付记录严禁做成产品面板或塞进帮助浮层（§6.1）' },
      { label: '自适应双主题防漏', spec: '修改任何浅底或卡片后必查亮暗双态，防止暗色玻璃变量在浅色下失效变透明' },
      { label: '样式验证门禁', spec: '改 TS/TSX 必过 pnpm tsc --noEmit 与 pnpm lint 零新增告警；改 CSS 另跑 pnpm build' },
    ],
    specialModeTitle: '沉浸长文阅读与创作阅读面（--reading-bg）',
    specialModeSubtitle: '针对周报、知识库长文与 PRD 深度审阅场景，启用专用高稳定阅读面令牌与 760px 黄金行宽。',
    specialModeRows: [
      { label: '黄金行宽', spec: '正文段落容器锁死 <= 760px 居中排布，大屏显示器上眼球无需大幅横扫' },
      { label: '高稳定阅读底', spec: '统一采用 var(--reading-bg) 与 var(--reading-border)，严禁在编辑器内手写暗色渐变' },
      { label: '退隐次要工具', spec: '写作期间工具条采用无描边浅底，低频排版项收入「⋯」菜单保持纸面纯净' },
      { label: '衬线可选刊物感', spec: '网页托管目录与藏书阁专栏按需启用 --hosting-font-serif 宋体/衬线标题增强人文质感' },
    ],
    palettes: {
      primary: [
        { name: '主色 靛蓝', cssVar: '--hosting-accent', lightHex: '#4F46E5', darkHex: '#8EA0FF', use: '主操作实心按钮、当前激活胶囊', contrast: '双主题 >= 6.4:1' },
        { name: '焦点 暖赤陶', cssVar: '--border-focus', lightHex: '#D97757', darkHex: '#818CF8', use: '浅色纸面输入框与按钮获焦描边', contrast: '温润醒目 >= 4.8:1' },
        { name: '主色 柔和底', cssVar: '--hosting-accent-soft', lightHex: '#EEF2FF', darkHex: '#1E2550', use: '选中菜单行、AppIcon 淡淡填色层', contrast: '配主色字 >= 5.5:1' },
        { name: '高光 琥珀金', cssVar: '--accent-fg-amber', lightHex: '#B45309', darkHex: '#FBBF24', use: '收藏星标、重要批注高亮（浅色压至 700 档）', contrast: '双主题 >= 5.1:1' },
      ],
      neutral: [
        { name: '纸面底层', cssVar: '--bg-base', lightHex: '#F6F7F9', darkHex: '#141418', use: '主工作区底层纸面（清爽灰白绝不发黄）', contrast: '基准纸面层' },
        { name: '抬升白卡', cssVar: '--bg-elevated', lightHex: '#FFFFFF', darkHex: '#1E1E24', use: '独立可拿走的卡片、浮层与弹窗', contrast: '配 --paper-lift-1..3' },
        { name: '凹陷浅底槽', cssVar: '--bg-sunken', lightHex: '#ECEEF2', darkHex: '#22232A', use: '未聚焦查找框、次要按钮、SegmentPills 槽', contrast: '无描边分出层次' },
        { name: '单圈细边', cssVar: '--border-subtle', lightHex: '#E2E5EC', darkHex: '#2C2E38', use: '独立卡片唯一一圈外边（严禁嵌套）', contrast: 'R-11 单圈边界' },
        { name: '文字 一级', cssVar: '--hosting-text', lightHex: '#15181E', darkHex: '#E9ECF1', use: '文档大标题、列表主标题与正文', contrast: '14.6:1 / 13.5:1' },
        { name: '文字 二级', cssVar: '--hosting-secondary', lightHex: '#454D59', darkHex: '#B3BAC6', use: '摘要说明、元数据与次按钮文字', contrast: '8.1:1 / 6.7:1' },
        { name: '文字 三级', cssVar: '--hosting-muted', lightHex: '#636C7A', darkHex: '#8A93A1', use: '列表右侧辅助状态与时间', contrast: '5.2:1 / 4.9:1' },
        { name: '导航退后底', cssVar: '--nav-surface-bg', lightHex: '#EFF1F5', darkHex: '#101014', use: '左侧全局导航栏（较主纸面退后一层 R-30）', contrast: '眯眼可分三层' },
      ],
      semantic: [
        { name: '完成 翠绿', cssVar: '--accent-fg-success', lightHex: '#15803D', darkHex: '#22C55E', softLightHex: '#DCFCE7', softDarkHex: '#122B1D', use: '生成完成、知识已发布（浅色压 700 档）', contrast: '>= 5.4:1' },
        { name: '注意 暖橙', cssVar: '--hosting-warning', lightHex: '#B45309', darkHex: '#E5A84B', softLightHex: '#FEF3C7', softDarkHex: '#2E2414', use: '待确认草稿、wip 试运行提示', contrast: '>= 5.1:1' },
        { name: '异常 珊瑚红', cssVar: '--hosting-danger', lightHex: '#B91C1C', darkHex: '#F97066', softLightHex: '#FEE2E2', softDarkHex: '#3A1A17', use: '同步失败红标、危险删除确认', contrast: '>= 5.6:1' },
        { name: '生成中 晴空蓝', cssVar: '--accent-fg-info', lightHex: '#1D4ED8', darkHex: '#60A5FA', softLightHex: '#DBEAFE', softDarkHex: '#16243E', use: '智能体流式思考中、后台运行态', contrast: '>= 5.8:1' },
      ],
      dedicated: [
        { name: '浮层实底', cssVar: '--toast-bg-base', lightHex: '#161922', darkHex: '#080A10', use: 'Toast 轻回执自带不透明实底防透字', contrast: '15.8:1' },
        { name: '卡片内嵌浅块', cssVar: '--nested-block-bg', lightHex: '#F2F4F7', darkHex: '#25262E', use: '卡片内小块只用浅底不画第二圈边', contrast: '防白上加白' },
        { name: '模态暗遮罩', cssVar: '--hosting-scrim', lightHex: '#0C0E12', darkHex: '#000000', use: '55% 弹窗与底部面板背景遮罩', contrast: '聚焦前景' },
        { name: 'AI 专题紫', cssVar: '--accent-fg-violet', lightHex: '#6D28D9', darkHex: '#C4B5FD', use: '智能体思考块与 AI 资讯分类色', contrast: '双档成对校准' },
      ],
    },
    statusTableTitle: 'MAP 列表与智能体任务状态对照（R-23 优先级驱动）',
    statusMappings: [
      { label: '正在生成', tone: 'active', tokenName: '生成中蓝 · 流式态', meaning: '智能体正在流式输出或执行阶段任务', rule: '列表行右侧第 1 优先级展示' },
      { label: '同步失败', tone: 'danger-soft', tokenName: '珊瑚红 · 浅底', meaning: '步骤中断但草稿已保存，需用户点重试', rule: '列表行右侧第 2 优先级，平时正常不占位' },
      { label: '新产出', tone: 'info', tokenName: '靛蓝 · 浅底', meaning: '上次查看后智能体刚完成的周报或文档', rule: '列表行右侧第 3 优先级，读后消退' },
      { label: '已发布', tone: 'ok', tokenName: '翠绿 · 浅底', meaning: '文档或网页托管包已正式对外可用', rule: '常规终态' },
      { label: '抢先体验 wip', tone: 'warn', tokenName: '暖橙 · 浅底', meaning: '百宝箱试运行智能体，待全链路验收转正', rule: '仅在百宝箱卡片与页头标明' },
      { label: '需要你拍板', tone: 'danger-solid', tokenName: '珊瑚红 · 唯一强提醒', meaning: '阻塞点名事项（needsAttention=true）', rule: '允许单卡弹出提醒，仅一个实心按钮' },
      { label: '已归档', tone: 'muted', tokenName: '中性浅底', meaning: '移入回收站或历史封存版本', rule: '默认收进筛选后查看' },
    ],
    statusNote: 'R-23 列表减法原则：颜色只表达状态，严禁按标签名字各配一种彩虹色；一行右边只留最能帮用户做决定的第一项状态。',
    brandNote: 'MAP 产品平台：桌面左栏顶部简洁品牌字标，手机端应用图标统一采用 AppIcon 浅底单层淡填色规范，禁用花哨渐变方块。',
    typeScale: [
      { role: '单行页头标题', sizeWeight: '18 / 650', lineHeight: '行高 34（与胶囊同高）', sample: '知识库', px: 18, weight: 650 },
      { role: '文档正文大标题', sizeWeight: '24 / 700', lineHeight: '行高 32 · <=760px', sample: '支付回调重试机制需求规格', px: 24, weight: 700 },
      { role: '看板核心指标', sizeWeight: '22 / 650', lineHeight: '行高 28 · 等宽数字', sample: '3 / 5 已确认', px: 22, weight: 650, mono: true },
      { role: '分区标题', sizeWeight: '15 / 600', lineHeight: '行高 22', sample: '继续上次的工作', px: 15, weight: 600 },
      { role: '长文与列表正文', sizeWeight: '14 / 400', lineHeight: '行高 23（1.65）', sample: '打开后最大的一块永远是用户要用的内容', px: 14, weight: 400 },
      { role: '工具条与胶囊字', sizeWeight: '13 / 500', lineHeight: '高 34px 垂直居中', sample: '最近更新 · 全部成员', px: 13, weight: 500 },
      { role: '辅助说明', sizeWeight: '12 / 400', lineHeight: '行高 18', sample: '已保存草稿 · 2 分钟前', px: 12, weight: 400 },
      { role: '状态胶囊', sizeWeight: '12 / 600', lineHeight: '圆角 6px（R-29）', sample: '正在生成', px: 12, weight: 600, isTag: true },
    ],
    typeFootnote: '正文阅读带严格不超过 760px；列表行保持清爽单行高度，次要元数据移入悬停提示或详情页。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '页头单行高 34px · 纸面外留白 20–28px · 列表行内距 12px · 手机新画热区 >= 44px · 输入框宽 >= 160px',
    radii: [
      { px: '6px', target: '状态标签（第1档）', radius: 6 },
      { px: '9px', target: '菜单行 · 小按钮（第2档）', radius: 9 },
      { px: '12px', target: '输入框 · 主次按钮（第3档）', radius: 12 },
      { px: '16–24px', target: '卡片16 / 面板20 / 弹窗24', radius: 16 },
    ],
    elevations: [
      { name: '主纸面：零边框', spec: '直接铺内容 var(--bg-base)', kind: 'flat' },
      { name: '纸面轻抬升 1', spec: '--paper-lift-1 极轻明度差', kind: 'bar' },
      { name: '独立卡片抬升 2', spec: '--paper-lift-2 最多一圈边', kind: 'sheet' },
      { name: '模态/底部面板 3', spec: '--paper-lift-3 最高纸层', kind: 'modal' },
    ],
    codeMapTitle: 'MAP 共用组件与契约对应表（prd-admin）',
    codeMappings: [
      { pattern: '单行页头与分区', component: 'PageHeader + SegmentPills', rule: '统一 34px 高，无外框，管齐分区/范围/排序/视图切换（R-12）' },
      { pattern: '铺满列表与空态', component: 'ListPage (查找/行/空态/翻页)', rule: '不在业务页重复手写列表骨架与空状态（R-16）' },
      { pattern: '右键与更多菜单', component: 'ContextMenu.tsx', rule: '只传 rare 与 danger 标记，自动按 常用 → 更多 → 危险 排序（R-20）' },
      { pattern: '手机底部选项板', component: 'MobileBottomSheet', rule: '手机端几个选项一律用底部面板，禁用缩小版桌面弹窗（R-28）' },
      { pattern: '手机应用图标', component: 'components/mobile/AppIcon', rule: '统一浅底 + 自带色淡填图形，首页/+面板/继续上次共用同一套（R-26）' },
      { pattern: 'API 数据请求', component: 'services/real/apiClient.ts', rule: 'apiRequest 传原始对象，判断 res.success，错误读 res.error?.message' },
    ],
  },

  /* ==========================================================================
   * 3. LLMGW 统一模型网关框架（llmgw/web）
   * ========================================================================== */
  'FW-LLMGW': {
    id: 'FW-LLMGW',
    systemKey: 'llmgw',
    systemName: 'LLMGW 统一模型网关',
    displayTitle: 'LLMGW 统一模型网关',
    canvasHeroTitle: 'LLMGW 统一模型网关框架 · 七档锁死字阶 + 贴边全宽遥测表与 42em 阅读带',
    canvasHeroThesis:
      '完整提炼自 llmgw/web/src/theme.css 与 ConsoleLayout.tsx。以「请求记录」页为全站唯一字阶基准（锁死 20/17/15/14/13/12/11 七档字号，严禁一次性字号），6 组语义侧栏收敛路由心智，页面贴边全宽撑满日志表、说明文字限宽 42em。',
    humanRecognitionOneLiner: '黑曜石深底 #03080a + 星云紫强调 #a78bfa + 6 组可折叠导航 + 贴边全宽请求追踪表配右侧深影抽屉',
    aestheticKeywords: ['黑曜石遥测底', '星云紫 #a78bfa', '七档锁死字阶', '全宽表 + 42em 正文'],
    eyebrow00: '全仓模型调用唯一枢纽 · 调用方能点名什么（公开模型）× 算力从哪来（上游）',
    eyebrow01: '基准页 = 请求记录（LogsPage）· Plus Jakarta Sans + 等宽 Trace ID · 零卡片阴影',
    eyebrow02: 'LLMGW 核心原语 · LogsView / CallTraceFlow / GenerationDetailsDrawer / MiniBarChart',
    subtitle: 'llmgw/web 遥测控制台 · 七档锁死字阶 SSOT · 6 组收敛导航 · 多租户配额与上游原始审计',
    targetEnv: 'LLMGW Web 控制台 + <=860px 响应式抽屉',
    summary00:
      'LLMGW 承接 MAP、CDS 与外部接入方的全部大模型与生图流量。信息架构将曾散乱的五条路由入口严格收敛为两个直白问题：「调用方能点名什么（公开模型）」与「东西从哪来（上游）」；把「服务网关设置」排在个人设置之前，成为排查 401/路由故障的第一自救入口。',
    summary01:
      '暗色优先的可观测遥测美学（默认 #03080a 黑曜石底，同时完整支持 [data-theme="light"] 浅色模式）：卡片一律零阴影（--shadow-card: none）靠 1px 细边分割；所有复杂报文、上下游交换明细与计费拆解统一在右侧深影抽屉（--shadow-drawer）展开，绝不跳离当前日志列表上下文。',
    defaultTier: 'standard',
    pillarsReady: [true, true, true, true, true],
    livePreview: {
      kind: 'llmgw-telemetry',
      capturedCommit: '20fd404f',
      capturedAt: '实时提炼自 llmgw/web 正式规范',
      accentHex: '#A78BFA',
      bgDarkHex: '#03080A',
      bgLightHex: '#F5F6FA',
      railItems: ['工作区 · 请求记录', '工作区 · 调用方', '路由 · 公开模型', '路由 · 上游', '开发者 · 接入密钥', '治理 · 预算与审计'],
      topBarBreadcrumb: '主租户 (MAP Production) / 请求记录',
      topBarPills: ['搜 Request ID / AppCaller', '2xx 99.4%', 'P95 1.18s'],
      primaryCta: '测试模型连通性',
      workspaceHeadline: '实时外壳快照（6 组可折叠侧栏 + 贴边全宽请求记录表 + 右侧 CallTrace 报文审计抽屉）',
      workspaceRows: [
        { title: 'req_9f31c8a2 · prd-admin.weekly-report → claude-sonnet-4', meta: '200 OK · 1,840 tok · 首字 380ms', status: '命中主路由', tone: 'ok' },
        { title: 'req_9f31c7f0 · cds.acceptance-judge → gemini-2.5-pro', meta: '200 OK · 4,120 tok · 含流式思考块', status: '已审计落盘', tone: 'info' },
        { title: 'req_9f31c619 · map.visual-gen → upstream-backup-02', meta: '429 自动故障转移至备池 · 耗时 1.4s', status: '降级成功', tone: 'warn' },
      ],
    },
    shellConventions: [
      {
        pin: '01',
        element: '六组可折叠左侧导航（ConsoleLayout）',
        selectorOrFile: 'ConsoleLayout.tsx · <=860px 自动 inert 抽屉',
        spec: '固定 6 组语义分组：工作区（对话/概览/请求记录/调用方）、路由（公开模型/上游）、开发者（接入密钥/学习中心）、组织、治理（预算与用量/审计/系统运维）、设置（服务网关设置排第一）。',
        forbidden: '严禁把已退场的旧概念（如独立模型池/物理模型平级入口）重新塞回一级导航；物理模型与 Exchange 一律收进上游详情内展开。',
      },
      {
        pin: '02',
        element: '顶部多租户切换与 Request ID 直达栏',
        selectorOrFile: 'ConsoleLayout.tsx + buildLogRequestHref',
        spec: '顶栏承载当前组织/租户切换、按 Request ID 一键跳请求记录定位、以及「返回 MAP 平台」SSO 跨系统联动链接；路由切换自动收起已打开的 details 菜单并归还焦点。',
        forbidden: '严禁跨租户混显缓存指标；切租户时未就绪区块必须显示骨架态而非上一租户残留数字。',
      },
      {
        pin: '03',
        element: '七档锁死字阶（SSOT = 请求记录页）',
        selectorOrFile: 'theme.css · --fs-title 至 --fs-micro',
        spec: '全站只允许 7 个字号：20px（页 H1）/ 17px（指标大数与抽屉标题）/ 15px（分区标题）/ 14px（正文与表格）/ 13px（工具条与 mono ID）/ 12px（角标）/ 11px（指标底限）。',
        forbidden: '严禁在控制台内新写 9/10/16/18/19/22/24px 等一次性字号（忽大忽小的根源）；--fs-display 仅限未登录欢迎页使用。',
      },
      {
        pin: '04',
        element: '贴边全宽表格 × 42em 正文阅读带',
        selectorOrFile: 'PageShell.tsx · --measure: 42em',
        spec: '页面容器贴边全宽，让高密度请求记录、上游吞吐与密钥表格充分利用大屏宽度；成句说明文字单独加 max-width: var(--measure)（约 40 汉字宽）。',
        forbidden: '严禁给整页套窄宽居中盒子把日志表挤成细条；也严禁让说明长句横跨 1600px 迫使眼球来回大幅摆动。',
      },
      {
        pin: '05',
        element: '右侧深影详情抽屉（Entity / Generation Drawer）',
        selectorOrFile: 'GenerationDetailsDrawer + useDialogFocus',
        spec: '点击任意请求行、调用方或模型定价，统一从右侧滑出抽屉（--shadow-drawer）查看 CallTrace 拓扑、脱敏上游原始报文与计费明细；关闭后恢复列表焦点与原滚动位置。',
        forbidden: '严禁点一条日志就整页跳走丢掉筛选上下文；严禁只记归一化错误而不展示上游真实返回证据（AGENTS §12）。',
      },
    ],
    agentManifest: {
      frameworkId: 'FW-LLMGW',
      version: 2,
      repoModule: 'llmgw/web',
      shellComponent: 'ConsoleLayout + PageShell (llmgw/web/src/components/)',
      shellMarker: 'lg-console-shell',
      tokensSource: 'llmgw/web/src/theme.css (:root dark + [data-theme="light"])',
      rulesSource: 'llmgw/AGENTS.md + .claude/rules/external-response-audit.md',
      scaffoldCli: 'cdscli --workspace-credential design scaffold --framework FW-LLMGW --framework-version 2 --dir design/llmgw-<slug> --title "<标题>"',
      hardGates: ['七档字号 SSOT 零违规字面量', 'HTTP 路径 / Mongo 集合 / 环境变量零破坏性重命名', 'pnpm --dir llmgw/web build 与网关 xUnit 回归全绿', '上游第三方响应 100% 脱敏落盘可从抽屉回查'],
    },
    artboardBriefs: {
      '00': {
        no: '00',
        shortTitle: '首页 · 遥测外壳与六组导航约定',
        definition: '一眼认出 LLMGW 的「黑曜石底 + 星云紫 + 贴边日志流」基础设施气质，明确与 MAP 创作纸面、CDS 交付台的分工边界。',
        howTo: '侧栏固定 6 组语义目录；服务网关设置优先于个人设置；页面贴边全宽撑开表格，说明段落锁在 42em 阅读带内。',
        costOfViolation: '把网关后台排成窄版卡片墙或把路由拆回 5 个同义菜单，会让运维排查线上 401/429 故障时迷失方向。',
      },
      '01': {
        no: '01',
        shortTitle: '可观测原则与路由心智收敛',
        definition: '所有模型配置只回答「调用方点名什么」与「算力从哪来」；每一笔请求从入口意图到上游原始返回全程可追溯。',
        howTo: '列表 -> 右侧抽屉保持现场不跳页（logListResume）；密钥只支持签发时单次复制，平时全掩码展示生命周期状态。',
        costOfViolation: '缺少上游原始响应审计或跳页丢失筛选条件，会让「前端选 A 模型实际跑了 B」类链路问题无法定位。',
      },
      '02': {
        no: '02',
        shortTitle: '七档锁死字阶与黑曜石双主题令牌',
        definition: '以「请求记录」页为全站唯一字阶标尺，锁死 20/17/15/14/13/12/11 七个字号档位与星云紫 #a78bfa 强调体系。',
        howTo: 'Plus Jakarta Sans 排正文与表头（字重 450/500/650/700），ui-monospace 排 Request ID 与模型代号；卡片零阴影靠细边分界。',
        costOfViolation: '随意引入 16px、18px、22px 一次性字号会立刻打破高密度遥测表的水平视线对齐，造成页面忽大忽小。',
      },
      '03': {
        no: '03',
        shortTitle: '网关遥测组件活标本 (14)',
        definition: '涵盖请求记录表、CallTrace 调用链节点、接入代码片段条、密钥签发单次揭示框、预算阈值告警与右侧报文抽屉。',
        howTo: '破坏性轮换或吊销密钥必须展示当前活跃调用方影响数；模型连通性测试面板原地流式输出首字耗时与实际命中上游。',
        costOfViolation: '盲目吊销仍有流量在跑的接入密钥而无活跃流量预警，会直接导致生产环境智能体大面积断流。',
      },
      '04': {
        no: '04',
        shortTitle: '网关异常、限流降级与审计状态 (10)',
        definition: '完整覆盖多租户空态、上游 429 自动故障转移提示、配额耗尽阻断、401 自救引导及写会话超时防重复签发契约。',
        howTo: '遇到网关鉴权或上游超时，界面直指「服务网关设置」自救路径并附上可一键展开的脱敏上游返回摘要，零原始密钥泄露。',
        costOfViolation: '只报一个笼统的「500 模型调用失败」而不区分是本方配额耗尽、上游 429 还是密钥过期，会让排障耗时翻十倍。',
      },
    },
    charterSummary: {
      intent: '为统一模型网关提供高密度、零字阶漂移、全链路可审计的双主题遥测控制台规范，与 MAP 业务端和 CDS 交付端无缝协同。',
      owner: 'LLM Gateway 基础设施组',
      scopeText: 'llmgw/web 全部控制台页面（对话快测、概览、请求记录、调用方、公开模型、上游、密钥、预算审计、网关设置）',
      problems: ['收敛曾散乱重叠的模型池/白名单/物理模型路由心智', '锁死七档字号消除各页排版忽大忽小，保障每次上游响应可审计回查'],
      nonGoals: ['不在控制台内直接承载终端业务产品文档编辑（通过 MAP SSO 跳回 MAP 工作台完成）'],
    },
    principles: [
      { no: '1', title: '路由只答两个核心问题', body: '调用方能点名什么归「公开模型」，算力从哪来归「上游」；物理模型与 Exchange 收进上游详情内展开。', ref: '见 ConsoleLayout' },
      { no: '2', title: '七档字号铁律零例外', body: '全站严格对齐「请求记录」页的 20/17/15/14/13/12/11 七档字号，禁止发明任何一次性字号。', ref: '见 theme.css SSOT' },
      { no: '3', title: '全宽撑表 × 42em 限文', body: '容器贴边全宽让请求日志表充分舒展，成段解释文字用 --measure: 42em 限制每行约 40 汉字。', ref: '见 PageShell' },
      { no: '4', title: '抽屉深潜不丢列表现场', body: '点查请求报文、调用链路与定价一律右侧滑出深影抽屉，关抽屉瞬间回到原筛选行与原滚动位。', ref: '见 logListResume' },
      { no: '5', title: '上游原始返回必可回查', body: '每次第三方模型调用无论成败或解析异常，均须落盘脱敏响应证据并在追踪抽屉可核对。', ref: '见 AGENTS §12' },
      { no: '6', title: '自救入口排在最前', body: '「服务网关设置」排在个人偏好之前，401 或默认调度异常时在错误卡直接给出跳转自救链接。', ref: '见 NAV_GROUPS' },
      { no: '7', title: '密钥签发单次可见', body: '接入密钥仅在创建成功当刻展示完整明文供一键复制，离开后永久只显前缀与活跃调用心跳。', ref: '见 serviceKeyIssuance' },
      { no: '8', title: '吊销前必报活跃流量', body: '停用上游渠道或吊销密钥前，确认框必须列出最近 24h 仍在调用的 AppCaller 数量与降级预案。', ref: '见 serviceKeyLifecycle' },
    ],
    flowTitle: '主流程（模型接入、路由配置与调用链排障闭环）',
    flowSteps: [
      { step: '配置上游凭据', sub: '连通性与物理模型同步', highlight: true },
      { step: '发布公开模型', sub: '绑定主备故障转移路由' },
      { step: '签发接入密钥', sub: '关联 AppCaller 与预算' },
      { step: '对话快测验证', sub: '原地测首字耗时与命中' },
      { step: '请求记录追踪', sub: '贴边全宽表毫秒检索' },
      { step: '抽屉审计报文', sub: '核对上游脱敏原始返回', highlight: true },
    ],
    archZones: [
      { zone: '六组折叠侧栏', badge: 'ConsoleLayout', items: ['工作区 / 路由 / 开发者 / 组织 / 治理 / 设置', '<=860px 自动切换 inert 焦点保护抽屉', '支持一键折叠释放更宽日志表横向空间'] },
      { zone: '租户与检索顶栏', badge: 'Top Header', items: ['多组织/多租户即时切换', '输入 Request ID 一键直达该笔调用抽屉', 'MAP 平台 SSO 双向跳转入口'] },
      { zone: '全宽遥测主表区', badge: 'Full-Bleed Table', items: ['零卡片阴影（1px 细边分割）', '支持自定义列显隐（LogTableSettings）', '实体悬停速览卡（LogEntityHoverCard）'] },
      { zone: '右侧调用链抽屉', badge: 'CallTrace Drawer', muted: true, items: ['CallTraceFlow 可视化路由跳转与重试', '请求意图 vs 实际发往上游 body.model 对照'] },
    ],
    archFootnote: '不变量契约：任何界面重构不得通过目录迁移改写既有 HTTP 路由路径、Mongo 集合名或环境变量名（llmgw/AGENTS.md）。',
    adjustmentsTitle: 'LLMGW 控制台 9 项体验与架构收敛',
    adjustments: [
      { no: 1, before: '模型白名单、模型池、Provider、物理模型、Exchange 五个平级菜单绕晕用户', after: '收敛为「公开模型」与「上游」两项，旧 /pools 路由平滑重定向不死链' },
      { no: 2, before: '各页面各自写 16px/18px/22px，切页时字体忽大忽小', after: '以「请求记录」页定死 7 档字号变量，新样式只能七选一' },
      { no: 3, before: '宽屏上说明文字横跨 1600px，或者窄容器把日志表挤出横向滚动条', after: '页面贴边全宽撑开表格，仅在说明文字上加 --measure: 42em 阅读带' },
      { no: 4, before: '中文行宽用 ch 单位，换个系统字体每行字数就悄悄跑偏', after: '改用 42em（14px 下约 588px ≈ 40 汉字），跨平台排版恒定' },
      { no: 5, before: '点一条请求跳去新页面，返回时筛选条件和页码全丢了', after: '统一改为右侧滑出 GenerationDetailsDrawer，并由 logListResume 守护现场' },
      { no: 6, before: '遇到 401 网关自身调不通模型时找不到去哪配密钥', after: '将「服务网关设置」提至设置组第一位，并在报错提示内直连该页' },
      { no: 7, before: '只记录「调用上游失败 500」，查不出上游究竟回了什么限流体', after: '全量持久化脱敏上游响应体，抽屉内并排对照本地判定与上游原话' },
      { no: 8, before: '未登录页只摆一个账号密码框，不知道这是哪个环境的服务', after: '双栏登录壳（980px）：左栏清晰说明当前网关服务、数据边界与接入指引' },
      { no: 9, before: '窄屏收起侧栏后键盘 Tab 仍会误聚焦到隐藏在屏幕外的侧栏链接', after: '窄屏收起时自动设置 sidebar.inert = true，开关抽屉严格管理焦点闭环' },
    ],
    adjustmentsFootnote: '每次变更须通过 pnpm --dir llmgw/web build 及网关非集成 xUnit 回归套件。',
    terms: [
      { systemTerm: 'LogicalModel / Offering', uiTerm: '公开模型', note: '调用方代码里点名的逻辑模型标识（如 claude-sonnet-4）' },
      { systemTerm: 'Platform / Upstream / Exchange', uiTerm: '上游', note: '实际提供算力的供应商渠道与协议转换器统称上游' },
      { systemTerm: 'AppCaller', uiTerm: '调用方', note: '发起调用的业务应用或智能体身份（如 prd-admin.defect-agent）' },
      { systemTerm: 'ServiceKey', uiTerm: '接入密钥', note: '签发给调用方的访问凭据，仅创建时单次展示明文' },
      { systemTerm: 'fallback / circuit-break', uiTerm: '自动故障转移', note: '主上游 429/超时后按路由策略切往备选上游并记入 CallTrace' },
      { systemTerm: 'body.model audit diff', uiTerm: '请求模型 vs 实际执行模型', note: '用于排查调度覆盖问题的核心对照字段' },
    ],
    readability: [
      { label: '七档字号铁律', spec: '20 / 17 / 15 / 14 / 13 / 12 / 11px 共七档，11px 仅限指标微标底限，严禁 < 11px' },
      { label: '字重四档对齐', spec: '正文 450 / 表头与中等强调 500 / 区块强标 650 / 页面主标题 700' },
      { label: '42em 正文阅读带', spec: '所有解释性文字限宽 42em（约 40 汉字），表格与拓扑图 100% 贴边全宽' },
      { label: '双主题高对比', spec: '黑曜石默认暗色（#fcfcfe / #03080a > 18:1）与浅色模式正文均远超 4.5:1' },
      { label: '等宽标识对齐', spec: 'Request ID、AppCaller 编码、模型 ID、耗时与 Token 数一律等宽对齐' },
      { label: '零卡片阴影', spec: '主区卡片 --shadow-card: none，仅右侧浮动抽屉使用深景深投影与主表剥离' },
      { label: '焦点可达与 inert', spec: '抽屉与菜单遵循 useDialogFocus / useDismissableMenus，隐藏侧栏强制 inert' },
      { label: '到达动效克制', spec: '非快测引导页自动调用 finishEntryArrival() 静默进入，零无谓动画干扰排障' },
    ],
    workbenchTitle: '概览与快测台：多租户可观测统一入口',
    workbenchSubtitle: '登录后按租户角色呈现健康度、配额余量、快速接入代码片段（AccessSnippetBar）与异常告警。',
    workbenchEntries: [
      { block: '接入指引清单', rule: '新租户首屏展示 OnboardingChecklist（建上游 → 发公开模型 → 签密钥 → 跑快测 4 步闭环）', currentScope: '已接入：概览页与快测台', nextScope: '一键生成对应语言 curl/SDK 验证脚本' },
      { block: '异常消费告警', rule: 'ConsumptionAlertsPanel 实时突出预算超阈值、429 激增或旧密钥即将停用告警', currentScope: '预算与用量、概览顶区', nextScope: 'Webhook 自动推送至团队值班群' },
      { block: '请求记录主表', rule: '支持按调用方、公开模型、上游、HTTP 状态与耗时区间组合过滤，点击行滑出抽屉', currentScope: '全量文本、流式与生图请求', nextScope: '跨请求会话级 Session 瀑布流聚合' },
      { block: '对话与连通快测', rule: '在控制台内直接点名公开模型做真实流式测试，实时回显命中上游与首字延迟', currentScope: 'Quickstart 与模型测试抽屉', nextScope: '多上游并排盲测延迟对比' },
      { block: 'MAP 平台联动', rule: '通过 MapSsoPage 与顶栏返回链接无缝在业务端（MAP）与网关控制台之间切换身份', currentScope: 'SSO 已打通', nextScope: '从 MAP 报错日志一键深链跳至对应网关 Trace 抽屉' },
    ],
    reminders: [
      { place: '概览预算告警条', content: '租户月度预算逼近 80%/100% 或上游连续熔断', rule: '仅在触发阈值时置顶显示，恢复后自动收起' },
      { place: '旧密钥策略提示', content: '仍在使用历史兼容策略的旧格式密钥提醒轮换', rule: '在接入密钥页温和提示剩余宽限期与活跃调用方' },
      { place: '请求行降级标记', content: '发生过重试或主备切换才成功的请求', rule: '琥珀色「降级成功」微标，点开 CallTrace 看哪一跳失败' },
      { place: '写会话保护提示', content: '修改上游关键路由或密钥轮换的二次确认会话态', rule: '明确展示变更影响面，防止误触切断线上流量' },
      { place: '操作完成轻回执', content: '复制接入代码、更新路由权重、保存列设置', rule: '2 秒自动消失轻提示，不遮挡右侧抽屉与表格行' },
    ],
    conventionsTitle: 'LLMGW 研发与界面统一交互约定（llmgw/web）',
    conventions: [
      { label: '字号选用', spec: 'CSS 只准引用 var(--fs-title|--fs-metric|--fs-heading|--fs-body|--fs-secondary|--fs-caption|--fs-micro)' },
      { label: '请求现场恢复', spec: '从日志列表进任意关联实体再返回，必须由 logListResume 完整恢复筛选词、时间窗与页码' },
      { label: '实体悬停预览', spec: '日志行内的调用方、公开模型、上游统一挂 LogEntityHoverCard，免跳转速览关键配置' },
      { label: '自定义表格列', spec: '高密度表提供 LogTableSettings 按个人偏好勾选列，默认只露最关键 7 列防挤压' },
      { label: '一键接入代码', spec: '模型与密钥页统一挂载 AccessSnippetBar，示例域名与密钥自动脱敏占位' },
      { label: '菜单自动收拢', spec: '顶栏与行操作菜单用 useDismissableMenus，路由变化或按 Esc 立即干净收起' },
      { label: '时间统一口径', spec: '全部时间戳走 platformTime.ts 格式化，悬浮展示毫秒级精确请求时刻与时区' },
      { label: '写操作结果契约', spec: '变更请求走 mutationOutcome.ts 统一判定，超时不确定时锁定提交防重复建密钥' },
      { label: '多租户权限裁剪', spec: '侧栏与页内写按钮统一经 canAccessPage / canUseCapability 校验，无权项不渲染' },
      { label: '生图契约展示', spec: '图像生成模型在 ImageGenContractsSection 显式列出支持的尺寸、参考图张数与参数映射' },
      { label: '双主题完整适配', spec: '虽以黑曜石暗色为默认，所有新增组件必须在 [data-theme="light"] 下同步核对对比度 >= 4.5:1' },
      { label: '构建与回归门禁', spec: '提交前必跑 pnpm --dir llmgw/web build + console-api / serving dotnet build + Gateway xUnit' },
    ],
    specialModeTitle: '线上故障排障直通模式（Request ID → CallTrace 抽屉）',
    specialModeSubtitle: '当业务端出现「选 A 模型跑出 B 模型」或偶发超时时，按 llm-call-trace 方法论 3 步闭环核查。',
    specialModeRows: [
      { label: '第 1 步 精准定位', spec: '复制业务回执里的 Request ID 粘贴至网关顶栏搜索框，1 秒直达该笔请求并自动滑开右侧抽屉' },
      { label: '第 2 步 拓扑核对', spec: '在 CallTraceFlow 查看每一次路由决议、重试跳数、每跳耗时与熔断原因' },
      { label: '第 3 步 报文铁证', spec: '并排比对「调用方传入意图模型」与「实际发往上游的脱敏 body.model 及上游原始响应体」' },
    ],
    palettes: {
      primary: [
        { name: '主色 星云紫', cssVar: '--accent', lightHex: '#6D28D9', darkHex: '#A78BFA', use: '主按钮、当前导航指示、CallTrace 激活节点', contrast: '配深黑字 #09090b >= 8.2:1' },
        { name: '星云紫 柔和底', cssVar: '--accent-soft', lightHex: '#F3E8FF', darkHex: '#231D38', use: '当前选中导航行、公开模型胶囊微底', contrast: '配主色字 >= 5.6:1' },
        { name: '遥测 晴空青', cssVar: '--info', lightHex: '#0284C7', darkHex: '#38BDF8', use: '流式传输标记、上游节点连通指示', contrast: '>= 5.4:1' },
        { name: '吞吐 柱图紫', cssVar: '--chart-accent', lightHex: '#7C3AED', darkHex: '#8B5CF6', use: 'MiniBarChart 时序请求量与 Token 柱状图', contrast: '清晰不刺眼' },
      ],
      neutral: [
        { name: '黑曜石页面底', cssVar: '--bg-page', lightHex: '#F4F6F9', darkHex: '#03080A', use: '网关控制台全局底层背景', contrast: '极高对比度底座' },
        { name: '表面容器层', cssVar: '--bg-surface', lightHex: '#FFFFFF', darkHex: '#0C1114', use: '侧栏、表格主承载面（零阴影）', contrast: '1px 细边分割' },
        { name: '抬升抽屉层', cssVar: '--bg-elevated', lightHex: '#F9FAFB', darkHex: '#11181D', use: '右侧详情抽屉、悬浮预览卡与菜单', contrast: '配 --shadow-drawer' },
        { name: '输入凹陷槽', cssVar: '--bg-input', lightHex: '#EDF0F5', darkHex: '#091014', use: 'Request ID 检索框、过滤条件输入槽', contrast: '清晰内凹' },
        { name: '微细分隔线', cssVar: '--border-subtle', lightHex: '#E2E8F0', darkHex: '#1F272D', use: '高密度日志表水平行线与面板边界', contrast: 'rgba(255,255,255,0.1)' },
        { name: '文字 一级', cssVar: '--text-primary', lightHex: '#0F172A', darkHex: '#FCFCFE', use: '模型名、请求摘要、核心指标大数', contrast: '18.5:1 极清可读' },
        { name: '文字 二级', cssVar: '--text-secondary', lightHex: '#334155', darkHex: '#C4C4CC', use: '调用方路径、表头与配置说明', contrast: '10.4:1' },
        { name: '文字 三级', cssVar: '--text-muted', lightHex: '#52525B', darkHex: '#A1A1AA', use: '毫秒耗时单位、时间戳与辅助列', contrast: '7.1:1' },
      ],
      semantic: [
        { name: '2xx 健康绿', cssVar: '--ok', lightHex: '#15803D', darkHex: '#22C55E', softLightHex: '#DCFCE7', softDarkHex: '#0D2818', use: '200 成功响应、上游探活在线', contrast: '>= 5.5:1' },
        { name: '降级 琥珀黄', cssVar: '--warn', lightHex: '#A16207', darkHex: '#EAB308', softLightHex: '#FEF9C3', softDarkHex: '#2A220A', use: '429 重试降级成功、预算逼近阈值', contrast: '>= 5.1:1' },
        { name: '阻断 告警红', cssVar: '--err', lightHex: '#B91C1C', darkHex: '#EF4444', softLightHex: '#FEE2E2', softDarkHex: '#2D1215', use: '5xx 全部上游失败、401 鉴权阻断、配额耗尽', contrast: '>= 5.4:1' },
        { name: '流式 天空蓝', cssVar: '--info', lightHex: '#0369A1', darkHex: '#38BDF8', softLightHex: '#E0F2FE', softDarkHex: '#0C2536', use: 'SSE 流式连接中、异步生图轮询中', contrast: '>= 5.6:1' },
      ],
      dedicated: [
        { name: '抽屉深景深遮罩', cssVar: '--drawer-backdrop', lightHex: '#0F172A', darkHex: '#000000', use: '32% 轻量遮罩，保留左侧日志行对照可见', contrast: '不完全遮死主表' },
        { name: '行悬停微亮', cssVar: '--bg-hover', lightHex: '#F1F5F9', darkHex: '#172026', use: '请求记录行指针悬停反馈', contrast: '顺滑定位当前行' },
        { name: '强边界描边', cssVar: '--border-strong', lightHex: '#CBD5E1', darkHex: '#2E3840', use: '激活输入框与抽屉左边界线', contrast: 'rgba(255,255,255,0.16)' },
        { name: '代码块墨底', cssVar: '--bg-base', lightHex: '#EEF2F6', darkHex: '#030608', use: 'AccessSnippetBar 与脱敏 JSON 报文底色', contrast: '等宽代码高可读' },
      ],
    },
    statusTableTitle: '网关请求与上游健康状态色对照总表',
    statusMappings: [
      { label: '200 命中主路由', tone: 'ok', tokenName: '健康绿 · 浅底', meaning: '一次命中首选上游并正常返回', rule: '日志主表状态列' },
      { label: '降级重试成功', tone: 'warn', tokenName: '琥珀黄 · 浅底', meaning: '首跳 429/超时，自动故障转移备选上游成功', rule: '点开 CallTrace 查看重试跳' },
      { label: 'SSE 流式输出中', tone: 'active', tokenName: '晴空蓝 · 描边', meaning: '长连接正在持续吐出 Token', rule: '实时显示首字延迟 TTFT' },
      { label: '401 鉴权未通过', tone: 'danger-soft', tokenName: '告警红 · 浅底', meaning: '接入密钥无效或网关自身凭据未配', rule: '附「服务网关设置」自救入口' },
      { label: '配额预算已满', tone: 'danger-soft', tokenName: '告警红 · 浅底', meaning: '达到调用方或租户周期预算上限被拦截', rule: '引导前往预算与用量页调额' },
      { label: '全上游熔断异常', tone: 'danger-solid', tokenName: '告警红 · 唯一实底', meaning: '主备上游全部不可达，需立即介入', rule: '全站唯一实底红告警' },
      { label: '已脱敏落盘', tone: 'info', tokenName: '晴空蓝 · 浅底', meaning: '第三方原始返回体已脱敏写入审计集合', rule: '审计子维度标签' },
      { label: '密钥已吊销', tone: 'muted', tokenName: '中性灰 · 浅底', meaning: '历史密钥已停用归档，拒绝新流量', rule: '生命周期终态' },
    ],
    statusNote: '请求结果（200 / 降级成功 / 401 / 全熔断）与审计落盘状态（已脱敏落盘 / 待归档）分列展示；绝不把上游 429 但本网关已成功降级的请求误标为红色失败。',
    brandNote: 'LLM Gateway 标识：深邃黑曜石底座配星云紫脉冲几何标，顶栏显式标注当前租户环境（Production / Staging），支持一键跳回 MAP。',
    typeScale: [
      { role: '页面主标题 --fs-title', sizeWeight: '20 / 700', lineHeight: '行高 1.8 · -0.02em', sample: '请求记录', px: 20, weight: 700 },
      { role: '指标大数/抽屉标 --fs-metric', sizeWeight: '17 / 650', lineHeight: '等宽数字对齐', sample: '99.42% · 1,284,900 tok', px: 17, weight: 650, mono: true },
      { role: '卡片与分区标题 --fs-heading', sizeWeight: '15 / 650', lineHeight: '行高 22', sample: '上游渠道健康与故障转移', px: 15, weight: 650 },
      { role: '正文与表格单元 --fs-body', sizeWeight: '14 / 450', lineHeight: '行高 1.625 · 42em 限宽', sample: '调用方能点名什么（公开模型）× 东西从哪来（上游）', px: 14, weight: 450 },
      { role: '工具条与请求ID --fs-secondary', sizeWeight: '13 / 500', lineHeight: 'ui-monospace 等宽', sample: 'req_9f31c8a2 · prd-admin.defect', px: 13, weight: 500, mono: true },
      { role: '角标与辅助标签 --fs-caption', sizeWeight: '12 / 500', lineHeight: '高 20–22px', sample: '降级重试成功', px: 12, weight: 500, isTag: true },
      { role: '指标微标底限 --fs-micro', sizeWeight: '12 / 500 (画板底限)', lineHeight: '严禁更小字号', sample: 'TTFT 380ms · P95', px: 12, weight: 500, mono: true },
    ],
    typeFootnote: '铁律：控制台内全部可用字号锁死为 theme.css 定义的七个档位，严禁手写 16/18/19/22/24px 破坏请求记录基准节奏。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '表格贴边全宽 · 正文限宽 42em · 表格行高紧凑一致 · 右侧抽屉宽 560–680px 独立滚动',
    radii: [
      { px: '6px', target: '标签 · 小按钮 (--radius-sm)', radius: 6 },
      { px: '8px', target: '面板 · 输入 · 卡片 (--radius)', radius: 8 },
      { px: '12px', target: '抽屉内报文块 · 弹窗', radius: 12 },
      { px: '14px', target: '双栏登录页外壳', radius: 14 },
    ],
    elevations: [
      { name: '主表与卡片：零阴影', spec: '--shadow-card: none + 1px 细边', kind: 'flat' },
      { name: '悬停实体速览卡', spec: '1px --border-strong 清晰浮起', kind: 'sheet' },
      { name: '右侧报文审计抽屉', spec: '-18px 0 48px 50% 深景深侧影', kind: 'modal' },
      { name: '接入代码固定顶条', spec: '底部 1px 细分隔线', kind: 'bar' },
    ],
    codeMapTitle: 'LLMGW 核心代码组件对应表（llmgw/web）',
    codeMappings: [
      { pattern: '全局六组控制台壳', component: 'ConsoleLayout + PageShell', rule: '贴边全宽布局，窄屏 <=860px 侧栏自动切 inert 抽屉' },
      { pattern: '高密度请求主表', component: 'LogsView + LogTableSettings', rule: '支持列显隐定制、悬停实体卡与 logListResume 现场恢复' },
      { pattern: '调用链可视化抽屉', component: 'GenerationDetailsDrawer + CallTraceFlow', rule: '右侧滑出展示多跳路由、首字耗时与脱敏上游原始响应体' },
      { pattern: '接入代码一键复制', component: 'AccessSnippetBar', rule: '自动代入公开模型标识与脱敏密钥占位生成标准调用片段' },
      { pattern: '集合分页列表', component: 'CollectionView', rule: '公开模型、调用方、上游列表统一复用分页与空态容器' },
      { pattern: '时序吞吐微图', component: 'MiniBarChart', rule: '轻量原生渲染请求量与延迟分布，静止时零持续重绘消耗' },
    ],
  },

  /* ==========================================================================
   * 4. 标识助手 · 移动端现场作业框架（用户上传四张原图 1:1 参照基线保留）
   * ========================================================================== */
  'FW-FIELD-MOBILE': {
    id: 'FW-FIELD-MOBILE',
    systemKey: 'mobile',
    systemName: '现场作业移动端（参照基线）',
    displayTitle: '标识助手 · 移动端',
    canvasHeroTitle: '标识助手 · 移动端现场作业框架（四张参照原图 1:1 完整保留基线）',
    canvasHeroThesis:
      '完整收录你提供的《标识助手 · 规范与交互原则》四张设计原稿全部条目（单手现场扫码、深海蓝 #1D4A74 + 点缀橙 #C97729、工厂中老年大字关怀档、13+1 类现场组件与 10 态异常契约），供随时横向对照。',
    humanRecognitionOneLiner: '390×844 单手拇指区主按钮 + 深海蓝配点缀橙 + 现场人话对照 + 工厂中老年 elder 大字关怀档',
    aestheticKeywords: ['390×844 单手触控', '深海蓝 #1D4A74', '现场口语人话', '中老年关怀大字档'],
    eyebrow00: '站在使用者角度 · 碎片时间、单手、常在现场',
    eyebrow01: '对齐 PC「标识中台」视觉 · 390×844 · 移动端 / 小程序 · 自定义导航栏',
    eyebrow02: '项目级组件 · 14 类现场扫码与验收活体标本',
    subtitle: '390×844 单手现场作业 · 深海蓝主色 + 橙色点缀 · 户外强光 >= 4.5:1 高对比度',
    targetEnv: '移动端 H5 / 小程序现场作业',
    summary00:
      '标识助手面向仓库与工厂现场一线角色，只承载手机上必须立刻做的核心任务（包材扫码验收、发码单审批、采购订单审批）。一只手拿手机、另一只手搬货，任何一屏都能一眼看懂「现在该点哪个按钮」。',
    summary01:
      '与 PC 品牌后台同一套视觉：浅灰底 #F4F6F9、白卡片 1px 描边、深海蓝主色 #1D4A74、橙色点缀 #C97729、区块标题前加竖条，全部收口至一份主题变量。',
    defaultTier: 'strict',
    pillarsReady: [true, true, true, true, true],
    livePreview: {
      kind: 'mobile-field',
      capturedCommit: '参照原稿全集',
      capturedAt: '1:1 完整对齐四张上传规范图',
      accentHex: '#1D4A74',
      bgDarkHex: '#121A24',
      bgLightHex: '#F4F6F9',
      railItems: ['工作台 (Tab 1)', '待办 · 带唯一红角标 (Tab 2)', '我的 · 音震与企业切换 (Tab 3)'],
      topBarBreadcrumb: '验收单详情 · YS202612090010',
      topBarPills: ['待验收', '计划 12,000 张', '已回传 11,800 张'],
      primaryCta: '扫码抽检',
      workspaceHeadline: '现场单手作业外壳快照（顶部下一步卡 + 并排数量摘要 + 固定拇指区主动作底栏）',
      workspaceRows: [
        { title: '500ml 瓶标（正标）· 苏州恒印包装', meta: '12,000 张 · 未抽检', status: '待验收', tone: 'info' },
        { title: '礼盒外箱（大号双层瓦楞含烫金防伪贴标）', meta: '8,000 张 · 还差 3 件待扫', status: '验收中', tone: 'warn' },
        { title: '酒瓶瓶盖 · 南粤包装有限公司', meta: '实收 11,900 张 · 已调减签收', status: '已验收', tone: 'ok' },
      ],
    },
    shellConventions: [
      { pin: '01', element: '三页签底部导航（Tabbar）', selectorOrFile: '工作台 / 待办 / 我的', spec: '固定三项，全应用仅「待办」挂唯一红色数字角标；知会消息从工作台右上角铃铛进，不占底栏。', forbidden: '严禁在底栏塞第 4、第 5 个低频配置页。' },
      { pin: '02', element: '详情顶部「下一步」行动卡', selectorOrFile: 'NextStepCard · 橙色左竖标', spec: '直接用人话写明「下一步：扫码抽检（至少扫 5 件）」，标题与底部主按钮严格同名。', forbidden: '严禁顶部无指引让工人自己猜底部一排按钮先点谁。' },
      { pin: '03', element: '服务端驱动固定底栏（ActionBar）', selectorOrFile: '高 48px + 34px 安全区', spec: '按钮集合严格等于服务端 actions 允许集；为空时整条底栏不渲染。', forbidden: '严禁前端写死角色判断或展示点不动的空按钮。' },
      { pin: '04', element: '选项卡片替代滚轮下拉', selectorOrFile: 'OptionCards · 2–5 项平铺', spec: '写成「不会，抽完还能用 / 会拆坏，抽完不能再用（红色警示）」现场问句。', forbidden: '严禁在户外现场弹出细小滚轮 picker 让单手误滑。' },
      { pin: '05', element: '工厂中老年 elder 关怀档', selectorOrFile: '根节点挂载 .elder 样式类', spec: '正文放大至 17px、主按钮高 52–56px、步进器 60px、每句不超 15 字。', forbidden: '严禁逐页零散硬改字号或用浅灰字承载单据信息。' },
    ],
    agentManifest: {
      frameworkId: 'FW-FIELD-MOBILE',
      version: 2,
      repoModule: 'mobile-field-reference',
      shellComponent: 'MobileTabShell + FixedActionBar (390×844)',
      shellMarker: 'field-mobile-shell',
      tokensSource: 'tokens.scss (--wot-color-theme: #1D4A74)',
      rulesSource: '标识助手 · 规范与交互原则（00–03 四画板全集）',
      scaffoldCli: 'cdscli --workspace-credential design scaffold --framework FW-FIELD-MOBILE --framework-version 2 --dir design/field-<slug> --title "<标题>"',
      hardGates: ['户外强光对比度 >= 4.5:1', '触控热区 >= 44×44px（关怀档 52px+）', '零系统术语与零 HTTP 错误码上界面', '409 冲突与超时不确定态锁死重复提交'],
    },
    artboardBriefs: {
      '00': { no: '00', shortTitle: '首页 · 现场单手外壳约定', definition: '390×844 手机单手握持外壳：工作台/待办/我的三槽底栏 + 顶部下一步卡 + 底部拇指主动作栏。', howTo: '待办只在底栏挂唯一红角标；扫码统计固定在取景器上方，明细收进底部抽屉。', costOfViolation: '多处挂红点或把按钮放在单手够不到的顶角，会让现场搬货扫码效率骤降。' },
      '01': { no: '01', shortTitle: '交互原则与中老年关怀档', definition: '完整收录原稿 8 大原则、包材验收 6 步流、9 项规则调整、术语人话表、统一工作台与 elder 大字档。', howTo: '「仅外码 → 只扫外码」「作废码 → 会拆坏，抽完不能再用」；关怀档根节点统一加 elder 类放大。', costOfViolation: '把「内外码配对抽检 / 幂等冲突」直接写上屏幕，一线验收员根本看不懂极易误判。' },
      '02': { no: '02', shortTitle: '深海蓝视觉规范与 32 图标', definition: '深海蓝 #1D4A74 主色 + 点缀橙 #C97729 + 9 态正交验收/差异状态表 + 32 枚 1.8px 线性图标。', howTo: '验收主结论（待验收/已验收/验收异常）固定在标题旁，差异子状态只出现在差异区，互不覆盖。', costOfViolation: '用差异状态覆盖掉主验收结论，会导致仓库误以为整单尚未签收。' },
      '03': { no: '03', shortTitle: '现场组件活标本 (14)', definition: '1:1 覆盖按钮用途表、三态验收单卡、摘要+下一步卡、字段行、状态签、选项卡片、步进器、抽屉、上传与进度条。', howTo: '长包材名最多 2 行折行，超长供应商名完整换行绝不右对齐截断；破坏性选项选中亮红框。', costOfViolation: '单行截断供应商分厂名会让同名不同厂的包材张冠李戴签错单。' },
      '04': { no: '04', shortTitle: '十态页面与防重提契约 (10)', definition: '完整还原骨架屏、无数据、筛选空、重试、无权限、409 已更新遮罩框、超时锁死提交、单按钮错误框、弱网条与 2 秒回执。', howTo: '照片上传失败明确写清「照片未保存，验收单原有内容没有变化」，且仅留一个「知道了」按钮。', costOfViolation: '报错边界不清会吓得工人以为刚扫完的几百件条码全丢了而重新返工。' },
    },
    charterSummary: {
      intent: '完整保留用户上传的四张现场移动端设计规范原稿作为高质量基线样板，并与桌面控制台框架形成跨端呼应。',
      owner: '移动端现场体验组',
      scopeText: '标识助手移动端（工作台、包材扫码验收、差异处理、发码与采购审批）',
      problems: ['解决现场单手操作、户外强光可读与工厂中老年员工零门槛理解'],
      nonGoals: ['不承载复杂的多租户路由表格与代码级配置后台'],
    },
    principles: [
      { no: '1', title: '打开就知道要做什么', body: '工作台「待处理」汇总各应用有权限的待办计数，点数字直达。', ref: '见 A03' },
      { no: '2', title: '每屏只有一个主按钮', body: '主按钮永远是「现在最该做的事」；其余动作降为次按钮或收进决定页。', ref: '见 全部' },
      { no: '3', title: '「下一步」说人话', body: '详情顶部下一步卡回答「这张单该做什么、为什么」，按钮与之同名。', ref: '见 A09 / A17' },
      { no: '4', title: '先问问题，再给字段', body: '用「实际到货多少张？」「抽检会把包材拆坏吗？」替代系统枚举。', ref: '见 A10 / A18' },
      { no: '5', title: '只在需要时出现', body: '差异原因只在数量不一致时出现；默认选好最常用项。', ref: '见 A10' },
      { no: '6', title: '不可逆操作讲清后果', body: '作废、拒绝用红色说明 + 显式确认，按钮直接写动作名。', ref: '见 A18 / A20' },
      { no: '7', title: '每次提交都有回执', body: '提交后告知保存了什么、差异去了哪、下一张单在哪。', ref: '见 A18b' },
      { no: '8', title: '看得见进度', body: '扫码页实时显示「还差几件」；未完结单在「验收中」标明余量。', ref: '见 A12' },
    ],
    flowTitle: '主流程（包材扫码验收）',
    flowSteps: [
      { step: '工作台', sub: '待处理计数', highlight: true },
      { step: '待验收列表', sub: '标出卡在哪一步' },
      { step: '验收单详情', sub: '下一步：扫码抽检' },
      { step: '扫码抽检', sub: '还差几件' },
      { step: '作出验收决定', sub: '确认 / 调减 / 拒绝' },
      { step: '提交回执', sub: '接续下一张', highlight: true },
    ],
    archZones: [
      { zone: '工作台', badge: 'Tab 1', items: ['问候语与当前企业', '底部固定「扫码验收」主按钮', '待处理分类计数与常用功能'] },
      { zone: '待办', badge: 'Tab 2 · 唯一角标', items: ['待办 / 已办切换', '要你动手的事只列这一处'] },
      { zone: '我的', badge: 'Tab 3', items: ['身份与企业切换', '扫码音/震动开关与关怀档'] },
      { zone: '知会消息', badge: '铃铛进入', muted: true, items: ['只放处理结果知会，不进底栏'] },
    ],
    archFootnote: '后续接入采购与发码审批时，统一汇入「待办」页签，底部三槽结构零变化。',
    adjustmentsTitle: '对交接包 9 项现行规则的调整',
    adjustments: [
      { no: 1, before: '首页不显示问候语和待办数量', after: '工作台显示问候与「待处理」计数，与 PC 同构' },
      { no: 2, before: '「我的」只显示身份卡需二次跳转', after: '合并为一页，少一次跳转' },
      { no: 3, before: 'Tabbar 只有首页 / 我的', after: '升级为「工作台 / 待办 / 我的」，待办带唯一红角标' },
      { no: 4, before: '抽检保存后没有继续抽检入口', after: '已抽检待决定时随时可点「继续抽检」' },
      { no: 5, before: '详情无操作历史、无「下一步」', after: '顶部固定「下一步」卡；终态展示关键操作记录' },
      { no: 6, before: '确认 / 拒绝 / 差异全塞底部小弹窗', after: '确认、调减、拒绝改为独立决定页；仅简短差异用底弹窗' },
      { no: 7, before: '扫码结果左记录右统计拥挤', after: '统计在取景器上方，记录收进底部抽屉' },
      { no: 8, before: '暖白、灰蓝、砖红、金色混杂', after: '对齐 PC 浅灰底、深海蓝主色、橙色点缀，去掉金色' },
      { no: 9, before: '技术支持入口点击提示不可用', after: '无可用渠道时不显示空入口' },
    ],
    adjustmentsFootnote: '完整对齐《07-前端用户体验规范》§8.15.1。',
    terms: [
      { systemTerm: '仅外码', uiTerm: '只扫外码', note: '扫包装外侧的码，1 个码算 1 件' },
      { systemTerm: '内外码配对抽检', uiTerm: '外码 + 内码配对', note: '先扫外侧码再扫内码，1 组算 1 件' },
      { systemTerm: '保留码', uiTerm: '不会拆坏，抽完还能用', note: '码保留，可继续正常使用' },
      { systemTerm: '作废码 / 破坏性抽检', uiTerm: '会拆坏，抽完不能再用', note: '抽检过的码自动作废不可恢复' },
      { systemTerm: '本订单已全部到货', uiTerm: '不会了，已全部送完', note: '剩余未回传的码会被作废' },
      { systemTerm: '本批到货', uiTerm: '还会继续送', note: '只是这批先到，剩下的后面送来' },
    ],
    readability: [
      { label: '字号', spec: '正文 >= 15px，字段 14px，辅助 >= 13px，主数字 >= 22px；严禁 < 12px' },
      { label: '字体放大 1.3x', spec: '系统字体放大 1.3 倍不截断不重叠，卡片自适应增高' },
      { label: '户外对比度', spec: '正文与字段 >= 4.5:1，三级文字统一 #5D6673' },
      { label: '数字与脱敏码', spec: '千分位单位紧跟；条码只显脱敏码（8812****3341）配等宽字体' },
    ],
    workbenchTitle: '工作台：所有现场应用的统一入口',
    workbenchSubtitle: '结构固定，后续新审批接入不改布局骨架。',
    workbenchEntries: [
      { block: '待处理', rule: '后端按权限返回分类与计数，0 项隐藏', currentScope: '待验收包材、差异待处理', nextScope: '采购单与发码单审批' },
      { block: '快捷主按钮', rule: '底部拇指区固定大按钮，有权限才渲染', currentScope: '扫码验收', nextScope: '固定最多 1 个主动作' },
      { block: '常用功能', rule: '<= 7 项平铺，超出展示「全部功能」', currentScope: '包材验收、数量差异', nextScope: '审批与数据查看' },
    ],
    reminders: [
      { place: '底部「待办」', content: '所有要本人处理的验收与差异', rule: '全应用唯一数字红角标' },
      { place: '列表页签计数', content: '待验收 9、验收中 3', rule: '灰底规模数字，不算催办提醒' },
    ],
    conventionsTitle: '移动端开发统一交互约定',
    conventions: [
      { label: '筛选与文本搜索', spec: '条件栏展示已选值从底部弹出；单号与包材名统一走搜索框' },
      { label: '多维扫码反馈', spec: '合格、不合格、重扫分别配不同颜色、提示音与震动' },
      { label: '照片重传', spec: '上传中可继续填表，单张失败支持独立重传' },
    ],
    specialModeTitle: '包材验收页：面向工厂中老年用户关怀档',
    specialModeSubtitle: '根节点统一挂载 elder 样式档：字更大、词更短、热区更大。',
    specialModeRows: [
      { label: '字号与热区', spec: '正文 17px、主按钮文字 19px、按钮高 52–56px、步进器 60px' },
      { label: '口语短句', spec: '一句话说一件事不超 15 字，辅助字加深至 #444C57' },
    ],
    palettes: {
      primary: [
        { name: '主色 深海蓝', cssVar: '--field-primary', lightHex: '#1D4A74', darkHex: '#4D94D4', use: '主按钮、主数字、选中框', contrast: '白字 9.1:1' },
        { name: '主色 按下', cssVar: '--field-press', lightHex: '#163A5C', darkHex: '#3A7BB8', use: '按下态', contrast: '11.2:1' },
        { name: '主色 浅底', cssVar: '--field-soft', lightHex: '#EEF4FA', darkHex: '#152638', use: '下一步卡与选中底', contrast: '>= 7.2:1' },
        { name: '点缀 橙', cssVar: '--field-accent', lightHex: '#C97729', darkHex: '#F09B46', use: '下一步竖条与页签点缀', contrast: '>= 4.7:1' },
      ],
      neutral: [
        { name: '页面底', cssVar: '--field-bg', lightHex: '#F4F6F9', darkHex: '#0D1014', use: '全局页面背景', contrast: '基准浅灰' },
        { name: '卡片白', cssVar: '--field-card', lightHex: '#FFFFFF', darkHex: '#181C22', use: '卡片与动作底栏', contrast: '纯白抬升' },
        { name: '描边', cssVar: '--field-border', lightHex: '#E4E8EE', darkHex: '#282E38', use: '卡片 1px 描边', contrast: '清爽边界' },
        { name: '文字 一级', cssVar: '--field-ink-1', lightHex: '#16202C', darkHex: '#EEF1F6', use: '标题与核心正文', contrast: '14.8:1' },
      ],
      semantic: [
        { name: '成功', cssVar: '--field-ok', lightHex: '#408A5C', darkHex: '#52B778', softLightHex: '#EAF4EE', softDarkHex: '#142B1E', use: '已验收、合格', contrast: '>= 5.1:1' },
        { name: '提醒 橙', cssVar: '--field-warn', lightHex: '#C97729', darkHex: '#EDA04C', softLightHex: '#FDF3E7', softDarkHex: '#2E2010', use: '差异待处理', contrast: '>= 5.3:1' },
        { name: '危险', cssVar: '--field-danger', lightHex: '#C2413A', darkHex: '#EE6B64', softLightHex: '#FBECEA', softDarkHex: '#321616', use: '拒绝验收、作废码', contrast: '>= 5.4:1' },
        { name: '进行中', cssVar: '--field-info', lightHex: '#1D4A74', darkHex: '#5DA3E8', softLightHex: '#EEF4FA', softDarkHex: '#142538', use: '待验收、抽检中', contrast: '>= 7.2:1' },
      ],
      dedicated: [
        { name: '深色扫码底', cssVar: '--field-dark', lightHex: '#121A24', darkHex: '#06080B', use: '扫码页与品牌标深底', contrast: '16.5:1' },
        { name: '弹窗遮罩', cssVar: '--field-mask', lightHex: '#0F1115', darkHex: '#000000', use: '50% 弹窗遮罩', contrast: '聚焦前景' },
      ],
    },
    statusTableTitle: '验收与差异双维度状态对照',
    statusMappings: [
      { label: '待验收', tone: 'info', tokenName: '深海蓝 · 浅底', meaning: '尚未开始抽检', rule: '主结论维度' },
      { label: '验收中', tone: 'active', tokenName: '深海蓝 · 描边', meaning: '已抽检未决定，注还差 N 件', rule: '主结论维度' },
      { label: '已验收', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '已确认签收', rule: '终态' },
      { label: '验收异常', tone: 'danger-solid', tokenName: '危险红 · 唯一实底', meaning: '服务端异常需介入', rule: '唯一实底红' },
      { label: '差异待处理', tone: 'warn', tokenName: '提醒橙 · 浅底', meaning: '存在未决数量差异', rule: '差异子维度并列' },
    ],
    statusNote: '主验收结论与差异处理子状态分属两套正交维度，互不覆盖。',
    brandNote: '白色圆角菱形 + 橙色角标，置于 #121A24 深色衬底之上。',
    typeScale: [
      { role: '导航标题', sizeWeight: '17 / 600', lineHeight: '行高 24', sample: '验收单详情', px: 17, weight: 600 },
      { role: '页面主数字', sizeWeight: '28 / 600', lineHeight: '等宽数字', sample: '12,000 张', px: 28, weight: 600, mono: true },
      { role: '正文', sizeWeight: '15 / 400', lineHeight: '行高 22', sample: '请核对实物到货数量', px: 15, weight: 400 },
      { role: '状态标签', sizeWeight: '12 / 500', lineHeight: '高 24', sample: '待验收', px: 12, weight: 500, isTag: true },
    ],
    typeFootnote: '窄屏不缩字号改自然折行；数量单位由后端动态下发。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '页面左右 16 · 卡片内距 16 · 卡片间距 12 · 热区 >= 44×44',
    radii: [
      { px: '4px', target: '标签', radius: 4 },
      { px: '6px', target: '按钮 · 选项', radius: 6 },
      { px: '10px', target: '卡片', radius: 10 },
      { px: '14px', target: '底部弹窗', radius: 14 },
    ],
    elevations: [
      { name: '卡片：无阴影', spec: '1px 描边 #E4E8EE', kind: 'flat' },
      { name: '底部弹窗', spec: '0 -8 28 · 14%', kind: 'sheet' },
      { name: '居中弹窗', spec: '0 12 32 · 18%', kind: 'modal' },
      { name: '底部动作栏', spec: '顶部 1px 分隔', kind: 'bar' },
    ],
    codeMapTitle: '移动端组件库映射',
    codeMappings: [
      { pattern: '按钮与状态', component: 'wd-button / wd-tag', rule: '绑定主题主色 #1D4A74 与单一状态映射表' },
      { pattern: '平铺单选卡', component: 'wd-radio-group cell', rule: '2–5 项平铺替代滚轮下拉' },
      { pattern: '页面异常态', component: 'PageState + ErrorDialog', rule: '10 态统一收口，锁死超时重复提交' },
    ],
  },
};
