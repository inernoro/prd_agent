/* CDS 统一五画板设计框架结构化协议与特殊框架弹性扩展契约（前后端共享）
 * 挂载于 DesignMaterial.tokens.profile，兼容 designMaterialKeys = ['tokens', 'rules', 'components', 'skeleton']
 * 与 cdscli framework publish，同时随 GET /api/projects/:id/design 直接下发前端。
 */
import type { DesignFramework, DesignFrameworkCharter, DesignMaterial, FrameworkRevision } from './design-workspace.js';
import type { LiveSystemShot } from './cds-live-shots.js';
import { BUILTIN_FRAMEWORK_PROFILES } from './builtin-framework-profiles.js';

export type { LiveSystemShot } from './cds-live-shots.js';
export { BUILTIN_FRAMEWORK_PROFILES } from './builtin-framework-profiles.js';

export type GovernanceTierId = 'strict' | 'standard' | 'loose';

export interface GovernanceTierSpec {
  id: GovernanceTierId;
  order: number;
  name: string;
  tagline: string;
  scopeBadge: string;
  coverageSummary: string;
  summary: string;
  uncoveredPolicy: string;
  overridePolicy: string;
  multiFrameworkPolicy: string;
  gatePolicy: string;
  bestFor: string;
}

export const DEFAULT_ACTIVE_GOVERNANCE_TIER: GovernanceTierId = 'loose';

export const GOVERNANCE_TIERS: GovernanceTierSpec[] = [
  {
    id: 'strict',
    order: 1,
    name: '严格',
    tagline: '对标售卖级 UI 组件库 · 36 项全量组件枚举 · 缺项提议不越界',
    scopeBadge: '6 大类 36 项全量 UI 组件 + 全令牌 + 10 态',
    coverageSummary:
      '按商业售卖级前端组件库标准，完整列举通用动作（6）、导航外壳（6）、表单录入（8）、数据展示（7）、筛选命令（3）、反馈浮层（6）共 36 项活体 UI 组件及全套色彩字阶令牌。',
    summary: '适用于核心权限、计费结算与高一致性标准产品线，执行与商业售卖级 UI 组件库同等的全量组件枚举与零越界标准。',
    uncoveredPolicy: '严禁私自发明未列举组件，须提交「补充框架提议」入库后再用',
    overridePolicy: '禁止覆盖或微调任何框架色彩令牌、外壳结构、36 项组件尺寸与 10 态契约',
    multiFrameworkPolicy: '仅限绑定 1 套权威系统框架',
    gatePolicy: '阻断级门禁：未登记色值、套壳越界或 36 项目录外私造组件直接驳回',
    bestFor: '核心控制台主流程、账号计费安全、标准工业现场扫码验收终端',
  },
  {
    id: 'standard',
    order: 2,
    name: '标准',
    tagline: '定义色彩体系与参照包标准 · 未覆盖允许增补 · 禁覆盖既有规范',
    scopeBadge: '完整色彩体系 + 参照规范包五画板（14 核心组件）',
    coverageSummary:
      '锁定我们定义的公共视觉标准：完整色彩体系（主色/中性表面/语义色/业务状态色对照）+ 参照规范包五画板基准（外壳五要素、8 大交互原则、字阶间距、14 类核心业务组件、10 态异常恢复）。',
    summary: '适用于绝大多数常规业务模块——我们定义色彩体系与核心规范标准并要求团队共同遵守，未覆盖的专属业务块允许登记增补。',
    uncoveredPolicy: '框架未覆盖的业务组合块允许在模块内增补，自动记入「模块增补清单」',
    overridePolicy: '禁止覆盖框架已定义的色彩体系、全局外壳、根字阶、14 类基础组件与状态色',
    multiFrameworkPolicy: '绑定 1 套主系统框架 + 模块登记增补项',
    gatePolicy: '底线强制门禁：色彩体系、外壳与已覆盖组件强制校验，新增业务块核对说明后放行',
    bestFor: '知识库、缺陷协作、工程规划看板、模型路由日志与常规管理模块',
  },
  {
    id: 'loose',
    order: 3,
    name: '宽松',
    tagline: '极简品牌气质与主色引导 · 支持自由创新、多框架并行与局部重构',
    scopeBadge: '极简三要素（实景灵魂 + 核心色卡 + 3 条底线）',
    coverageSummary:
      '褪去繁重组件目录与长表约束，仅保留 1 组系统实景气质样机、1 条核心品牌色卡基因带与 3 条可读性/人话防呆底线；组件仅展示 6 项基础种子作灵感启发。',
    summary: '适用于探索画板、新产品孵化、跨系统融合页及大改版重构期；框架扮演高审美风向标而非限制枷锁。',
    uncoveredPolicy: '在品牌精神范围内自由设计新组件形态与新交互，无需前置审批',
    overridePolicy: '允许调整框架局部细节，允许局部或整页版式重构',
    multiFrameworkPolicy: '允许多个系统框架并行（如 MAP + CDS + LLMGW 跨系统联动页）',
    gatePolicy: '规劝级门禁：偏离项仅生成引导建议不阻断交付，仅守住双主题对比度与人话报错底线',
    bestFor: '2D 自由探索画板、全屏演示舞台、新业务原型孵化与跨端重构实验',
  },
];

/* 九维「三大系统如何相得益彰」协同分工矩阵 */
export interface EcosystemSynergyRow {
  dimension: string;
  mapSpec: string;
  cdsSpec: string;
  llmgwSpec: string;
  sharedInvariant: string;
}

export const ECOSYSTEM_SYNERGY_ROWS: EcosystemSynergyRow[] = [
  {
    dimension: '01 产品定位与气质',
    mapSpec: '温润一叠纸 · 内容占最大一块 · 面向全员知识与 Agent 创作',
    cdsSpec: '85% 精密工程台 · 2 秒定行动焦点 · 面向自动交付与设计门禁',
    llmgwSpec: '高对比遥测中枢 · 毫秒调用链深潜 · 面向多租户模型路由与预算审计',
    sharedInvariant: '一眼认出所属系统，绝不千篇一律套同一张后台皮',
  },
  {
    dimension: '02 全局导航与顶栏',
    mapSpec: '退后一层纸感目录栏（无竖线，M 地图折标 + 首页置顶）+ 单行 34px 无外框 PageHeader',
    cdsSpec: '横贯全宽黑洞星环顶栏 TopBar + 4.5rem 极简图标轨 AppRail（85% 尺度实测 61px，左 3px 竖条激活）',
    llmgwSpec: '全宽 56px 租户与 RequestID 检索顶栏 + 224px 六组语义侧栏（常驻提交缺陷底栏）',
    sharedInvariant: '页面必须挂在各自正式 AppShell/ConsoleLayout 内，严禁页内再套第二层导航壳',
  },
  {
    dimension: '03 边框与表面层次',
    mapSpec: '一个面最多一圈边（R-11）；靠 --paper-lift-1..3 明度分层，浅色绝不发黄',
    cdsSpec: 'base / raised / sunken 三层暖石与石墨表面 + 同面无横竖分割线、toolbar-fill 浅底无框控件与无腰斩抬升卡',
    llmgwSpec: '贴边全宽日志表 + 42em 正文阅读带；零卡片阴影，详情一律走右侧深投影抽屉',
    sharedInvariant: '100% 走根主题 CSS 变量，白天主题严禁暗色背景，双主题正文对比度 >= 4.5:1',
  },
  {
    dimension: '04 主色与字体分工',
    mapSpec: '靛蓝主动作 / 浅色暖赤陶焦点 + 6 档同心圆角（6/9/12/16/20/24）',
    cdsSpec: '行动炽橙 hsl(var(--primary)) + Inter 正文 / JetBrains Mono 哈希分支标识',
    llmgwSpec: '星云紫强调色 + Plus Jakarta Sans 七档锁死字阶（20/17/15/14/13/12/11）',
    sharedInvariant: '全仓严禁任何 Emoji（统一 Lucide 线性图标）；一屏最多 1 个实心主操作按钮',
  },
  {
    dimension: '05 数据请求与错误契约',
    mapSpec: 'services/real 走 apiRequest 判 res.success；报错先说已保住草稿与恢复动作',
    cdsSpec: '命令走带幂等 requestId 的 /commands；409 冲突与超时不确定态只认服务端回执',
    llmgwSpec: 'mutationOutcome 锁定写会话防重复建密钥；401 直指服务网关设置自救入口',
    sharedInvariant: '界面严禁裸露 HTTP 状态码、堆栈类名或英文内部枚举',
  },
  {
    dimension: '06 长任务与 LLM 可视化',
    mapSpec: '模型调用展示流式正文、思考阶段与预计耗时；切走页面任务不断连',
    cdsSpec: '构建、门禁与沙箱走查实时展示阶段进度与剩余待核项数',
    llmgwSpec: '对话快测原地回显首字延迟 TTFT 与命中上游；CallTrace 还原多跳重试',
    sharedInvariant: '静止「加载中」超过 2 秒一律判定为体验缺陷',
  },
  {
    dimension: '07 移动端与窄屏可达',
    mapSpec: '五槽底栏点「+」两步直达说话或打字；短选项走 MobileBottomSheet 禁缩小桌面框',
    cdsSpec: '< 768px 左轨收进焦点陷阱汉堡抽屉；宽表收进局部横向滚动容器',
    llmgwSpec: '<= 860px 侧栏自动切 inert 抽屉保护键盘焦点；日志列按优先级自适应收敛',
    sharedInvariant: '375px 手机视口 documentElement 零横向溢出，触控主热区 >= 44px',
  },
  {
    dimension: '08 跨系统联动与审计',
    mapSpec: '所有第三方与模型调用带 AppCaller 标识，管理员可联查网关请求回执',
    cdsSpec: '设计定稿、分支预览与正式发布全链路绑定 Git Commit SHA 留痕可核',
    llmgwSpec: '顶栏内置 MAP SSO 双向跳转；每次上游原始返回体 100% 脱敏持久化落盘',
    sharedInvariant: '上游第三方返回无论成败或超时均须脱敏落盘可追溯（AGENTS §12）',
  },
  {
    dimension: '09 给智能体的硬契约',
    mapSpec: '遵守 R-01..R-30，新页登记 navRegistry.tsx，百宝箱新智能体先标 wip:true',
    cdsSpec: '基于 data-app-shell 正式壳构建，必过 G-01..G-14、handoff 与四视口检查',
    llmgwSpec: '严守七档字阶 SSOT 与 HTTP/Mongo/Env 零破坏性重命名铁律',
    sharedInvariant: '交付前至少跑通一条真实自测路径，零新增类型错误与告警',
  },
];

export const PRIMARY_SYSTEM_FRAMEWORK_IDS = ['FW-CDS-UI', 'FW-MAP-ADMIN', 'FW-LLMGW'] as const;

export interface ArtboardStickyBrief {
  no: string;
  shortTitle: string;
  definition: string;
  howTo: string;
  costOfViolation: string;
}

export interface ShellElementConvention {
  pin: string;
  element: string;
  selectorOrFile: string;
  spec: string;
  forbidden: string;
}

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
  customRules?: string[];
}

export interface SimulatedLivePreviewSpec {
  kind: 'cds-real' | 'map-paper' | 'llmgw-telemetry' | 'mobile-field' | 'custom-shell';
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
  screenshots?: LiveSystemShot[];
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

export type StatusTone = 'info' | 'active' | 'ok' | 'danger-soft' | 'danger-solid' | 'warn' | 'muted';

export interface StatusColorMappingRow {
  label: string;
  tone: StatusTone;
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

/* ============================================================================
 * 03 组件规范：按框架独立结构化的 14 类活体组件标本 Schema
 * ============================================================================ */
export type ComponentSpecimenCategory = 'action' | 'card' | 'form' | 'feedback';

export type ComponentSpecimenKind =
  | 'button'
  | 'object-card'
  | 'next-step-card'
  | 'field-row'
  | 'status-tag'
  | 'notice-bar'
  | 'option-cards'
  | 'quantity-stepper'
  | 'action-bar'
  | 'sheet-dialog'
  | 'filter-bar'
  | 'evidence-uploader'
  | 'step-progress'
  | 'segmented-control';

export interface ComponentSpecimenSpec {
  id: string;
  kind: ComponentSpecimenKind;
  category: ComponentSpecimenCategory;
  title: string;
  codeRef: string;
  subtitle: string;
  rule: string;
  buttonData?: {
    primaryLabel: string;
    secondaryLabel: string;
    dangerSolidLabel: string;
    dangerOutlineLabel: string;
    disabledLabel: string;
    linkLabel: string;
    hierarchyRows: Array<{ role: string; desc: string }>;
  };
  objectCards?: Array<{
    title: string;
    status: string;
    tone: StatusTone;
    metric: string;
    progressHint: string;
  }>;
  nextStepData?: {
    statusLabel: string;
    codeId: string;
    cardTitle: string;
    metricLeftLabel: string;
    metricLeftValue: string;
    metricRightLabel: string;
    metricRightValue: string;
    nextActionTitle: string;
    nextActionReason: string;
  };
  fieldRows?: Array<{ label: string; value: string; mono?: boolean }>;
  statusTagGroups?: {
    primary: Array<{ label: string; tone: StatusTone }>;
    secondary: Array<{ label: string; tone: StatusTone }>;
  };
  notices?: {
    info: string;
    warn: string;
    danger: string;
  };
  optionCardsData?: {
    modeChoices: [{ title: string; desc: string }, { title: string; desc: string }];
    consequenceChoices: [{ title: string; desc: string }, { title: string; desc: string }];
  };
  stepperData?: {
    initial: number;
    min: number;
    max: number;
    step: number;
    unitSuffix?: string;
  };
  actionBarData?: {
    singlePrimary: string;
    pairSecondary: string;
    pairPrimary: string;
    summaryHint: string;
    summaryMetric: string;
    confirmPrimary: string;
  };
  sheetDialogData?: {
    sheetTitle: string;
    scrollHint: string;
    confirmLabel: string;
    danger?: boolean;
  };
  filterBarData?: {
    activeLabel: string;
    allLabel: string;
    secondDimension: string;
    chipPrefix: string;
  };
  uploaderData?: {
    initialItems: string[];
    itemPrefix: string;
    maxCount: number;
    addLabel: string;
  };
  stepProgressData?: {
    steps: [string, string, string];
  };
  segmentedData?: {
    options: [
      { id: 'compact'; label: string; desc: string },
      { id: 'standard'; label: string; desc: string },
      { id: 'loose'; label: string; desc: string },
    ];
  };
}

/* ============================================================================
 * 04 通用状态：按框架独立结构化的 10 种页面与异常恢复状态 Schema
 * ============================================================================ */
export type StateSpecimenKind =
  | 'loading'
  | 'empty'
  | 'filter-empty'
  | 'load-error'
  | 'forbidden'
  | 'conflict-409'
  | 'uncertain-timeout'
  | 'single-btn-error'
  | 'weak-network'
  | 'toast-receipt';

export interface StateSpecimenSpec {
  no: number;
  kind: StateSpecimenKind;
  captionTitle: string;
  captionNote: string;
  headline: string;
  description: string;
  actionLabel?: string;
  secondaryLabel?: string;
  toastText?: string;
  ruleContract: string;
}

/* ============================================================================
 * 特殊框架自定义权限协议（customPermission / disabledSections / customBoards）
 * ============================================================================ */
export interface CustomFrameworkSection {
  id: string;
  kind: 'cards' | 'table' | 'kv' | 'code' | 'sandbox';
  title: string;
  subtitle?: string;
  cards?: Array<{ badge?: string; title: string; body: string; rule?: string }>;
  columns?: string[];
  rows?: string[][];
  items?: Array<{ label: string; value: string }>;
  codeLanguage?: string;
  codeSample?: string;
  sandboxPrompt?: string;
  ruleNote?: string;
}

export interface CustomFrameworkBoard {
  no: string;
  shortTitle: string;
  eyebrow?: string;
  headline?: string;
  lead?: string;
  brief: {
    definition: string;
    howTo: string;
    costOfViolation: string;
  };
  sections: CustomFrameworkSection[];
}

export interface CustomPermissionSpec {
  allowCustomBoards: boolean;
  allowSectionExemption: boolean;
  customScopeNote?: string;
}

/* ============================================================================
 * 完整五画板 + 特殊扩展框架定义（DesignFrameworkProfile）
 * ============================================================================ */
export interface DesignFrameworkProfile {
  id: string;
  systemKey: 'map' | 'cds' | 'llmgw' | 'mobile' | 'custom';
  systemName: string;
  displayTitle: string;
  canvasHeroTitle: string;
  canvasHeroThesis: string;
  humanRecognitionOneLiner: string;
  aestheticKeywords: string[];
  eyebrow00: string;
  eyebrow01: string;
  eyebrow02: string;
  eyebrow03: string;
  eyebrow04: string;
  subtitle: string;
  targetEnv: string;
  summary00: string;
  summary01: string;
  summary03: string;
  summary04: string;
  defaultTier: GovernanceTierId;
  pillarsReady: [boolean, boolean, boolean, boolean, boolean];
  /* 00 首页 */
  livePreview: SimulatedLivePreviewSpec;
  shellConventions: ShellElementConvention[];
  agentManifest: AgentFrameworkManifest;
  charterSummary: {
    intent: string;
    owner: string;
    scopeText: string;
    problems: string[];
    nonGoals: string[];
  };
  /* 画板导读便签（00..04） */
  artboardBriefs: Record<'00' | '01' | '02' | '03' | '04', ArtboardStickyBrief>;
  /* 01 交互原则与信息架构（10 板块全集） */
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
  /* 02 设计规范 */
  primaryColors: ColorSwatchSpec[];
  neutralColors: ColorSwatchSpec[];
  semanticColors: ColorSwatchSpec[];
  specialColors: ColorSwatchSpec[];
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
  iconSetNote: string;
  codeMapTitle: string;
  codeMappings: CodeMapRow[];
  /* 03 组件规范（14 类按框架结构化标本） */
  componentSpecimens: ComponentSpecimenSpec[];
  /* 04 通用状态（10 态按框架结构化契约） */
  stateSpecimens: StateSpecimenSpec[];
  /* 特殊框架自定义权限与扩展 */
  customPermission?: CustomPermissionSpec;
  disabledSections?: Record<string, string>;
  customBoards?: CustomFrameworkBoard[];
}

export type FrameworkRichProfile = DesignFrameworkProfile;

/* ============================================================================
 * 项目级外层约束治理状态（持久化于 DesignWorkspace.frameworkGovernance）
 * ============================================================================ */
export interface ModuleGovernanceBinding {
  id: string;
  targetType: '模块' | '稿件';
  systemLabel: string;
  moduleName: string;
  title: string;
  designId?: string;
  versionLabel: string;
  tier: GovernanceTierId;
  primaryFramework: string;
  primaryVersion: number;
  parallelFrameworks: string[];
  supplements: string[];
  refactorScope?: string;
  gateSummary: string;
  updatedAt: string;
  owner: string;
}

export interface FrameworkProposalItem {
  id: string;
  frameworkId: string;
  pillar: string;
  title: string;
  fromDesign: string;
  fromTier: GovernanceTierId;
  author: string;
  createdAt: string;
  status: 'pending' | 'accepted' | 'merged';
  targetVersion: string;
  summary: string;
  customBoard?: CustomFrameworkBoard;
}

export interface DesignFrameworkGovernance {
  activeTier: GovernanceTierId;
  bindings: ModuleGovernanceBinding[];
  proposals: FrameworkProposalItem[];
}

export const INITIAL_GOVERNANCE_BINDINGS: ModuleGovernanceBinding[] = [
  {
    id: 'bind-framework-studio',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 设计框架全景工作台（当前模块）',
    title: 'MAP · CDS · LLMGW 三大系统框架全景五画板工作台',
    designId: 'DSN-18841FB8',
    versionLabel: 'V3 · 当前生效',
    tier: 'loose',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 4,
    parallelFrameworks: ['FW-MAP-ADMIN', 'FW-LLMGW'],
    supplements: ['三框架并行同台陈列：同时挂载 CDS 工程台、MAP 纸感标准与 LLMGW 遥测规范'],
    refactorScope: '重构常规单页签局促容器为 100vw 开放无限画板（全部 5 板全景阵列 + 便签导读卡）',
    gateSummary: '当前【宽松】规劝模式 · 框架作为高审美引导不作硬阻断，双主题可读性与四视口零裁切通过',
    updatedAt: '刚刚',
    owner: '林岚',
  },
  {
    id: 'bind-map-kb',
    targetType: '模块',
    systemLabel: 'MAP',
    moduleName: 'MAP / 知识库与周报秘书',
    title: '无框纸面文档列表、单行 34px 页头与流式生成进度',
    designId: 'DSN-MAP04',
    versionLabel: 'V4 · 实施基线',
    tier: 'strict',
    primaryFramework: 'FW-MAP-ADMIN',
    primaryVersion: 4,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（R-01..R-30 全绿）· 主区最多一圈边、浅色纸面零发黄、LLM 流式零盲等',
    updatedAt: '12-13 01:20',
    owner: '苏航',
  },
  {
    id: 'bind-llmgw-logs',
    targetType: '模块',
    systemLabel: 'LLMGW',
    moduleName: 'LLMGW / 请求记录与调用链抽屉',
    title: '七档锁死字阶全宽遥测表与右侧 CallTrace 报文审计抽屉',
    designId: 'DSN-GW02',
    versionLabel: 'V1 · 实施基线',
    tier: 'strict',
    primaryFramework: 'FW-LLMGW',
    primaryVersion: 1,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过 · 七档字号零漂移、42em 阅读带与上游第三方响应脱敏落盘 100% 达标',
    updatedAt: '12-13 00:40',
    owner: '陈默',
  },
  {
    id: 'bind-planning',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 工程规划',
    title: '工程规划时间线与债务提案采纳看板',
    designId: 'DSN-19B74',
    versionLabel: 'V2 · 正在实施',
    tier: 'standard',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 4,
    parallelFrameworks: [],
    supplements: ['时间线里程碑甘特横条（框架未覆盖，模块专属增补）', '提案影响面对比折叠卡'],
    gateSummary: '标准门禁通过 · 56px 左轨与根令牌零覆盖，已登记 2 项模块专属增补组件',
    updatedAt: '12-12 21:40',
    owner: '陈默',
  },
  {
    id: 'bind-llmgw-sso',
    targetType: '模块',
    systemLabel: 'LLMGW',
    moduleName: 'MAP × LLMGW / 跨系统模型诊断嵌入式面板',
    title: '从 MAP 缺陷页一键展开对应请求网关 CallTrace 联动视图',
    designId: 'DSN-SSO09',
    versionLabel: 'V1 · 联调探索',
    tier: 'loose',
    primaryFramework: 'FW-MAP-ADMIN',
    primaryVersion: 4,
    parallelFrameworks: ['FW-LLMGW'],
    supplements: ['双系统并行：宿主沿用 MAP 温润纸面，抽屉内嵌 LLMGW 星云紫调用链拓扑组件'],
    refactorScope: '允许抽屉内局部切换高对比遥测代码块以对齐网关日志视觉记忆',
    gateSummary: '宽松规劝模式 · 双框架样式作用域隔离无串色，SSO 权限与脱敏审计通过',
    updatedAt: '12-12 23:10',
    owner: '陆遥',
  },
  {
    id: 'bind-account',
    targetType: '稿件',
    systemLabel: 'CDS',
    moduleName: 'CDS / 账号与多身份鉴权',
    title: '通行密钥绑定与高风险权限变更确认',
    designId: 'DSN-AC303',
    versionLabel: 'V2 · 已签收',
    tier: 'strict',
    primaryFramework: 'FW-CDS-UI',
    primaryVersion: 4,
    parallelFrameworks: [],
    supplements: [],
    gateSummary: '严格门禁通过（52/52 项）· 409 冲突态已通过 FWP-018 合入公共框架',
    updatedAt: '12-12 18:20',
    owner: '周牧',
  },
];

export const INITIAL_FRAMEWORK_PROPOSALS: FrameworkProposalItem[] = [
  {
    id: 'FWP-021',
    frameworkId: 'FW-CDS-UI',
    pillar: '00 外壳与截图',
    title: '为每套框架 00 首页增加主干 CI 自动重拍实时基准截图流水线',
    fromDesign: 'DSN-18841FB8（框架工作台）',
    fromTier: 'strict',
    author: '林岚',
    createdAt: '12-13 02:30',
    status: 'pending',
    targetVersion: 'v5 候选',
    summary: '确保 MAP、CDS、LLMGW 每次修改公共导航或顶栏后，框架首页的实时截图与 DOM 解剖尺寸自动同步刷新，永不过期。',
  },
  {
    id: 'FWP-020',
    frameworkId: 'FW-MAP-ADMIN',
    pillar: '04 通用状态',
    title: '统一 MAP 与 CDS 的「超时结果不确定（锁死防重提）」共享组件契约',
    fromDesign: 'DSN-MAP04（严格模式）',
    fromTier: 'strict',
    author: '苏航',
    createdAt: '12-12 17:40',
    status: 'accepted',
    targetVersion: 'v5 候选',
    summary: '弱网或网关长耗时抖动时锁死原提交按钮并引导刷新核对服务端回执，跨三大系统共享同一套幂等交互语义。',
  },
  {
    id: 'FWP-018',
    frameworkId: 'FW-LLMGW',
    pillar: '03 组件规范',
    title: '沉淀 CallTraceFlow 上游故障转移拓扑块为跨系统可嵌入诊断原语',
    fromDesign: 'DSN-GW02（严格模式）',
    fromTier: 'strict',
    author: '陈默',
    createdAt: '12-10 11:20',
    status: 'merged',
    targetVersion: '已合入 v1',
    summary: '支持在 LLMGW 抽屉与 MAP 管理员排障面板中复用同一套脱敏上游响应对照视图。',
  },
];

export function defaultFrameworkGovernance(): DesignFrameworkGovernance {
  return {
    activeTier: DEFAULT_ACTIVE_GOVERNANCE_TIER,
    bindings: [],
    proposals: [],
  };
}

/* ============================================================================
 * 自适应框架 Profile 解析器：
 * 1. 优先读取 revision.material.tokens.profile（支持线上升级与特殊框架完整五画板）
 * 2. 内置四套权威框架（FW-CDS-UI / FW-MAP-ADMIN / FW-LLMGW / FW-FIELD-MOBILE）精确对齐版本与 Charter
 * 3. 任意未知/测试/自定义特殊框架（如单测 FW-fixture 或用户新建 FW-VIDEO-STUDIO）从 material + charter 动态合成完整五画板！
 * ============================================================================ */
function extractColorsFromMaterial(material: DesignMaterial): ColorSwatchSpec[] {
  const raw = material.tokens?.colors;
  if (Array.isArray(raw)) {
    return raw
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item, idx) => {
        const rawUse =
          typeof item.use === 'string'
            ? item.use.trim()
            : typeof item.usage === 'string'
              ? item.usage.trim()
              : '';
        const varFromUse = /^(--[\w-]+)(?:\s*[·:：\-–—]\s*(.*))?$/.exec(rawUse);
        const cssVar =
          typeof item.cssVar === 'string' && item.cssVar.trim()
            ? item.cssVar.trim()
            : varFromUse
              ? varFromUse[1]
              : `--token-color-${idx + 1}`;
        const cleanUse = varFromUse ? (varFromUse[2]?.trim() || rawUse) : rawUse || '框架登记色彩令牌';
        const fallbackVal = typeof item.value === 'string' ? item.value : undefined;
        return {
          name: typeof item.name === 'string' ? item.name : `色彩 ${idx + 1}`,
          cssVar,
          lightHex:
            typeof item.light === 'string'
              ? item.light
              : typeof item.lightHex === 'string'
                ? item.lightHex
                : fallbackVal ?? '#E8620A',
          darkHex:
            typeof item.dark === 'string'
              ? item.dark
              : typeof item.darkHex === 'string'
                ? item.darkHex
                : fallbackVal ?? '#FF7A33',
          use: cleanUse,
          contrast: typeof item.contrast === 'string' ? item.contrast : '双主题 >= 4.5:1',
        };
      });
  }
  if (raw && typeof raw === 'object') {
    return Object.entries(raw as Record<string, unknown>)
      .filter(([, val]) => typeof val === 'string')
      .map(([key, val]) => ({
        name: key,
        cssVar: `--${key}`,
        lightHex: String(val),
        darkHex: String(val),
        use: `${key} 语义令牌`,
        contrast: '双主题可读',
      }));
  }
  return [];
}

function bucketExtractedColors(colors: ColorSwatchSpec[]): {
  primary: ColorSwatchSpec[];
  neutral: ColorSwatchSpec[];
  semantic: ColorSwatchSpec[];
  special: ColorSwatchSpec[];
} {
  const primary: ColorSwatchSpec[] = [];
  const neutral: ColorSwatchSpec[] = [];
  const semantic: ColorSwatchSpec[] = [];
  const special: ColorSwatchSpec[] = [];

  for (const sw of colors) {
    const v = sw.cssVar.toLowerCase();
    const hasRealVar = v.startsWith('--') && !v.startsWith('--token-color-');
    if (hasRealVar) {
      if (/^--(?:series|chart)/.test(v)) {
        special.push(sw);
      } else if (/^--(?:ok|warn|bad|danger|error|info|status)/.test(v)) {
        semantic.push(sw);
      } else if (/^--(?:primary-foreground|surface|bg|hairline|border|foreground|muted|text)/.test(v)) {
        neutral.push(sw);
      } else if (/^--(?:primary|brand|accent)/.test(v)) {
        primary.push(sw);
      } else {
        primary.push(sw);
      }
      continue;
    }

    const key = `${sw.name} ${sw.use}`.toLowerCase();
    if (/图表|数据系列|专用/.test(key)) {
      special.push(sw);
    } else if (/主操作文字|背景|卡片|弹层|输入|内嵌|分隔|边框|正文|辅助文字|灰/.test(key)) {
      neutral.push(sw);
    } else if (/正常|成功|待确认|警告|异常|错误|状态前景|信息状态/.test(key) || sw.name.trim() === '信息') {
      semantic.push(sw);
    } else {
      primary.push(sw);
    }
  }

  return { primary, neutral, semantic, special };
}

function extractTypeFromMaterial(material: DesignMaterial): TypeScaleRow[] {
  const raw = material.tokens?.type ?? material.tokens?.typography;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object' && typeof row.use === 'string'))
    .map(row => {
      const px = typeof row.size === 'number' && Number.isFinite(row.size) ? row.size : 14;
      const weight = typeof row.weight === 'number' && Number.isFinite(row.weight) ? row.weight : 500;
      return {
        role: String(row.use),
        sizeWeight: `${px} / ${weight}`,
        lineHeight: `行高 ${Math.round(px * 1.45)}`,
        sample: `${row.use}排版示例`,
        px,
        weight,
      };
    });
}

function applyMaterialOverlays(
  base: DesignFrameworkProfile,
  frameworkId: string,
  revision?: FrameworkRevision,
): DesignFrameworkProfile {
  const version = revision?.version ?? base.agentManifest.version;
  const charter: DesignFrameworkCharter | undefined = revision?.charter;
  const tokens = (revision?.material?.tokens ?? {}) as Record<string, unknown>;
  const build = tokens.build && typeof tokens.build === 'object' ? (tokens.build as Record<string, unknown>) : undefined;
  const extraBoards = Array.isArray(tokens.customBoards) ? (tokens.customBoards as CustomFrameworkBoard[]) : undefined;
  const extraDisabled =
    tokens.disabledSections && typeof tokens.disabledSections === 'object' && !Array.isArray(tokens.disabledSections)
      ? (tokens.disabledSections as Record<string, string>)
      : undefined;

  const mergedBoards = extraBoards ?? base.customBoards;
  const mergedDisabled = extraDisabled ?? base.disabledSections;
  const scopeText = charter
    ? [charter.scope.system, charter.scope.modules.join('、')].filter(Boolean).join(' · ')
    : base.charterSummary.scopeText;

  return {
    ...base,
    id: frameworkId,
    agentManifest: {
      ...base.agentManifest,
      frameworkId,
      version,
      shellMarker: typeof build?.shellMarker === 'string' ? build.shellMarker : base.agentManifest.shellMarker,
      repoModule: typeof build?.web === 'string' ? build.web : base.agentManifest.repoModule,
      scaffoldCli: `cdscli --workspace-credential design scaffold --framework ${frameworkId} --framework-version ${version} --dir design/new-draft --title "<标题>"`,
    },
    charterSummary: charter
      ? {
          intent: charter.intent || base.charterSummary.intent,
          owner: charter.owner || base.charterSummary.owner,
          scopeText: scopeText || base.charterSummary.scopeText,
          problems: charter.problems.length ? charter.problems : base.charterSummary.problems,
          nonGoals: charter.nonGoals.length ? charter.nonGoals : base.charterSummary.nonGoals,
        }
      : base.charterSummary,
    customBoards: mergedBoards?.length ? mergedBoards : undefined,
    disabledSections: mergedDisabled && Object.keys(mergedDisabled).length ? mergedDisabled : undefined,
  };
}

function asObj(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function asArr<T>(value: unknown, fallback: T[]): T[] {
  return Array.isArray(value) ? (value as T[]) : fallback;
}

function asNonEmptyArr<T>(value: unknown, fallback: T[]): T[] {
  return Array.isArray(value) && value.length > 0 ? (value as T[]) : fallback;
}

function asStr(value: unknown, fallback: string): string {
  return typeof value === 'string' ? value : fallback;
}

function normalizeStoredProfile(raw: Record<string, unknown>, fallback: DesignFrameworkProfile): DesignFrameworkProfile {
  const rawPalettes = asObj(raw.palettes);
  const primaryColors = Array.isArray(raw.primaryColors)
    ? (raw.primaryColors as ColorSwatchSpec[])
    : Array.isArray(rawPalettes?.primary)
      ? (rawPalettes.primary as ColorSwatchSpec[])
      : fallback.primaryColors;
  const neutralColors = Array.isArray(raw.neutralColors)
    ? (raw.neutralColors as ColorSwatchSpec[])
    : Array.isArray(rawPalettes?.neutral)
      ? (rawPalettes.neutral as ColorSwatchSpec[])
      : fallback.neutralColors;
  const semanticColors = Array.isArray(raw.semanticColors)
    ? (raw.semanticColors as ColorSwatchSpec[])
    : Array.isArray(rawPalettes?.semantic)
      ? (rawPalettes.semantic as ColorSwatchSpec[])
      : fallback.semanticColors;
  const specialColors = Array.isArray(raw.specialColors)
    ? (raw.specialColors as ColorSwatchSpec[])
    : Array.isArray(rawPalettes?.dedicated)
      ? (rawPalettes.dedicated as ColorSwatchSpec[])
      : fallback.specialColors;

  const rawLive = asObj(raw.livePreview);
  const rawShots = Array.isArray(rawLive?.screenshots) ? (rawLive.screenshots as LiveSystemShot[]) : undefined;
  const livePreview: SimulatedLivePreviewSpec = {
    ...fallback.livePreview,
    ...(rawLive as Partial<SimulatedLivePreviewSpec>),
    railItems: asArr(rawLive?.railItems, fallback.livePreview.railItems),
    topBarPills: asArr(rawLive?.topBarPills, fallback.livePreview.topBarPills),
    workspaceRows: asArr(rawLive?.workspaceRows, fallback.livePreview.workspaceRows),
    screenshots:
      rawShots && rawShots.length > 0
        ? rawShots
        : rawLive && 'screenshots' in rawLive && rawLive.screenshots === null
          ? undefined
          : fallback.livePreview.screenshots,
  };

  const rawManifest = asObj(raw.agentManifest);
  const agentManifest: AgentFrameworkManifest = {
    ...fallback.agentManifest,
    ...(rawManifest as Partial<AgentFrameworkManifest>),
    hardGates: asArr(rawManifest?.hardGates, fallback.agentManifest.hardGates),
    ...(Array.isArray(rawManifest?.customRules)
      ? { customRules: rawManifest.customRules as string[] }
      : fallback.agentManifest.customRules
        ? { customRules: fallback.agentManifest.customRules }
        : {}),
  };

  const rawCharter = asObj(raw.charterSummary);
  const charterSummary = {
    ...fallback.charterSummary,
    ...(rawCharter as Partial<DesignFrameworkProfile['charterSummary']>),
    intent: asStr(rawCharter?.intent, fallback.charterSummary.intent),
    owner: asStr(rawCharter?.owner, fallback.charterSummary.owner),
    scopeText: asStr(rawCharter?.scopeText, fallback.charterSummary.scopeText),
    problems: asArr(rawCharter?.problems, fallback.charterSummary.problems),
    nonGoals: asArr(rawCharter?.nonGoals, fallback.charterSummary.nonGoals),
  };

  const rawBriefs = asObj(raw.artboardBriefs);
  const mergeBrief = (no: '00' | '01' | '02' | '03' | '04'): ArtboardStickyBrief => {
    const item = asObj(rawBriefs?.[no]);
    const baseBrief = fallback.artboardBriefs[no];
    return {
      no,
      shortTitle: asStr(item?.shortTitle, baseBrief.shortTitle),
      definition: asStr(item?.definition, baseBrief.definition),
      howTo: asStr(item?.howTo, baseBrief.howTo),
      costOfViolation: asStr(item?.costOfViolation, baseBrief.costOfViolation),
    };
  };
  const artboardBriefs: DesignFrameworkProfile['artboardBriefs'] = {
    '00': mergeBrief('00'),
    '01': mergeBrief('01'),
    '02': mergeBrief('02'),
    '03': mergeBrief('03'),
    '04': mergeBrief('04'),
  };

  const rawCustomPerm = asObj(raw.customPermission);
  const customPermission: CustomPermissionSpec | undefined = rawCustomPerm
    ? {
        allowCustomBoards:
          typeof rawCustomPerm.allowCustomBoards === 'boolean'
            ? rawCustomPerm.allowCustomBoards
            : (fallback.customPermission?.allowCustomBoards ?? true),
        allowSectionExemption:
          typeof rawCustomPerm.allowSectionExemption === 'boolean'
            ? rawCustomPerm.allowSectionExemption
            : (fallback.customPermission?.allowSectionExemption ?? true),
        ...(typeof rawCustomPerm.customScopeNote === 'string'
          ? { customScopeNote: rawCustomPerm.customScopeNote }
          : fallback.customPermission?.customScopeNote
            ? { customScopeNote: fallback.customPermission.customScopeNote }
            : {}),
      }
    : fallback.customPermission;

  const rawArchZones = asArr<ArchColumnItem>(raw.archZones, fallback.archZones).map(zone => ({
    ...zone,
    items: Array.isArray(zone?.items) ? zone.items : [],
  }));

  const rawCustomBoards = Array.isArray(raw.customBoards)
    ? (raw.customBoards as CustomFrameworkBoard[])
        .filter(board => Boolean(board && typeof board === 'object'))
        .map(board => {
          const brief = asObj(board.brief);
          return {
            ...board,
            no: asStr(board.no, '05'),
            shortTitle: asStr(board.shortTitle, '扩展画板'),
            brief: {
              definition: asStr(brief?.definition, ''),
              howTo: asStr(brief?.howTo, ''),
              costOfViolation: asStr(brief?.costOfViolation, ''),
            },
            sections: Array.isArray(board.sections) ? board.sections : [],
          };
        })
    : fallback.customBoards;

  const rawDisabled = asObj(raw.disabledSections);
  const disabledSections =
    raw.disabledSections !== undefined
      ? rawDisabled
        ? Object.fromEntries(
            Object.entries(rawDisabled).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
          )
        : undefined
      : fallback.disabledSections;

  return {
    ...fallback,
    ...(raw as Partial<DesignFrameworkProfile>),
    id: asStr(raw.id, fallback.id),
    systemName: asStr(raw.systemName, fallback.systemName),
    displayTitle: asStr(raw.displayTitle, fallback.displayTitle),
    canvasHeroTitle: asStr(raw.canvasHeroTitle, fallback.canvasHeroTitle),
    canvasHeroThesis: asStr(raw.canvasHeroThesis, fallback.canvasHeroThesis),
    humanRecognitionOneLiner: asStr(raw.humanRecognitionOneLiner, fallback.humanRecognitionOneLiner),
    aestheticKeywords: asArr(raw.aestheticKeywords, fallback.aestheticKeywords),
    eyebrow00: asStr(raw.eyebrow00, fallback.eyebrow00),
    eyebrow01: asStr(raw.eyebrow01, fallback.eyebrow01),
    eyebrow02: asStr(raw.eyebrow02, fallback.eyebrow02),
    eyebrow03: asStr(raw.eyebrow03, fallback.eyebrow03),
    eyebrow04: asStr(raw.eyebrow04, fallback.eyebrow04),
    subtitle: asStr(raw.subtitle, fallback.subtitle),
    targetEnv: asStr(raw.targetEnv, fallback.targetEnv),
    summary00: asStr(raw.summary00, fallback.summary00),
    summary01: asStr(raw.summary01, fallback.summary01),
    summary03: asStr(raw.summary03, fallback.summary03),
    summary04: asStr(raw.summary04, fallback.summary04),
    pillarsReady:
      Array.isArray(raw.pillarsReady) && raw.pillarsReady.length === 5
        ? (raw.pillarsReady as [boolean, boolean, boolean, boolean, boolean])
        : fallback.pillarsReady,
    livePreview,
    shellConventions: asArr(raw.shellConventions, fallback.shellConventions),
    agentManifest,
    charterSummary,
    artboardBriefs,
    principles: asArr(raw.principles, fallback.principles),
    flowTitle: asStr(raw.flowTitle, fallback.flowTitle),
    flowSteps: asArr(raw.flowSteps, fallback.flowSteps),
    archZones: rawArchZones,
    archFootnote: asStr(raw.archFootnote, fallback.archFootnote),
    adjustmentsTitle: asStr(raw.adjustmentsTitle, fallback.adjustmentsTitle),
    adjustments: asArr(raw.adjustments, fallback.adjustments),
    adjustmentsFootnote: asStr(raw.adjustmentsFootnote, fallback.adjustmentsFootnote),
    terms: asArr(raw.terms, fallback.terms),
    readability: asArr(raw.readability, fallback.readability),
    workbenchTitle: asStr(raw.workbenchTitle, fallback.workbenchTitle),
    workbenchSubtitle: asStr(raw.workbenchSubtitle, fallback.workbenchSubtitle),
    workbenchEntries: asArr(raw.workbenchEntries, fallback.workbenchEntries),
    reminders: asArr(raw.reminders, fallback.reminders),
    conventionsTitle: asStr(raw.conventionsTitle, fallback.conventionsTitle),
    conventions: asArr(raw.conventions, fallback.conventions),
    specialModeTitle: asStr(raw.specialModeTitle, fallback.specialModeTitle),
    specialModeSubtitle: asStr(raw.specialModeSubtitle, fallback.specialModeSubtitle),
    specialModeRows: asArr(raw.specialModeRows, fallback.specialModeRows),
    primaryColors,
    neutralColors,
    semanticColors,
    specialColors,
    palettes: {
      primary: primaryColors,
      neutral: neutralColors,
      semantic: semanticColors,
      dedicated: specialColors,
    },
    statusTableTitle: asStr(raw.statusTableTitle, fallback.statusTableTitle),
    statusMappings: asArr(raw.statusMappings, fallback.statusMappings),
    statusNote: asStr(raw.statusNote, fallback.statusNote),
    brandNote: asStr(raw.brandNote, fallback.brandNote),
    typeScale: asArr(raw.typeScale, fallback.typeScale),
    typeFootnote: asStr(raw.typeFootnote, fallback.typeFootnote),
    spacingScale: asArr(raw.spacingScale, fallback.spacingScale),
    spacingRule: asStr(raw.spacingRule, fallback.spacingRule),
    radii: asArr(raw.radii, fallback.radii),
    elevations: asArr(raw.elevations, fallback.elevations),
    iconSetNote: asStr(raw.iconSetNote, fallback.iconSetNote),
    codeMapTitle: asStr(raw.codeMapTitle, fallback.codeMapTitle),
    codeMappings: asArr(raw.codeMappings, fallback.codeMappings),
    componentSpecimens: asNonEmptyArr(raw.componentSpecimens, fallback.componentSpecimens),
    stateSpecimens: asNonEmptyArr(raw.stateSpecimens, fallback.stateSpecimens),
    customPermission,
    disabledSections,
    customBoards: rawCustomBoards,
  };
}

function synthesizeCustomFrameworkProfile(framework: DesignFramework, revision?: FrameworkRevision): DesignFrameworkProfile {
  const current = revision ?? framework.versions.at(-1);
  const version = current?.version ?? 1;
  const title = current?.title || framework.id;
  const charter = current?.charter;
  const material = current?.material ?? {};
  const template = BUILTIN_FRAMEWORK_PROFILES['FW-CDS-UI'];

  const extractedColors = extractColorsFromMaterial(material);
  const extractedTypes = extractTypeFromMaterial(material);
  const ruleSections: Array<{ title: string; lines: string[] }> = [];
  for (const rawLine of (material.rules ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (/^#{1,4}\s+/.test(line)) {
      ruleSections.push({ title: line.replace(/^#{1,4}\s+/, ''), lines: [] });
    } else if (line && ruleSections.length) {
      ruleSections[ruleSections.length - 1].lines.push(line);
    }
  }
  const ruleLines = ruleSections.map((sec, idx) => ({
    no: String(idx + 1),
    title: sec.title,
    body: sec.lines.join(' ') || '遵循该框架登记的正式规则条目。',
    ref: `${framework.id} v${version}`,
  }));

  const scopeText = charter
    ? [charter.scope.system, charter.scope.modules.join('、')].filter(Boolean).join(' · ')
    : `${title} 适用模块`;

  const rawMaterialPresent = hasRegisteredRawMaterial(material);
  const bucketed = extractedColors.length ? bucketExtractedColors(extractedColors) : null;
  const primaryColors = bucketed ? bucketed.primary : rawMaterialPresent ? [] : template.primaryColors;
  const neutralColors = bucketed ? bucketed.neutral : rawMaterialPresent ? [] : template.neutralColors;
  const semanticColors = bucketed ? bucketed.semantic : rawMaterialPresent ? [] : template.semanticColors;
  const specialColors = bucketed ? bucketed.special : rawMaterialPresent ? [] : template.specialColors;

  const synthesized: DesignFrameworkProfile = {
    ...template,
    id: framework.id,
    systemKey: 'custom',
    systemName: charter?.scope.system || title,
    displayTitle: title,
    canvasHeroTitle: `${title} (${framework.id}) · 五画板结构化规范与自定义扩展工作台`,
    canvasHeroThesis:
      charter?.intent ||
      current?.note ||
      `由 ${framework.id} v${version} 框架材料（令牌、规则、组件与骨架）动态合成的五画板全景规范，支持特殊框架豁免标准块或追加 05+ 自定义专属画板。`,
    humanRecognitionOneLiner: charter?.intent || current?.note || `${title} 共享控件、双主题令牌与验收规则契约`,
    aestheticKeywords: [framework.id, `v${version}`, charter?.scope.system || '自定义系统框架', '支持扩展画板'],
    eyebrow00: `${title} · 框架外壳与适用范围约定`,
    eyebrow01: `${title} · 交互原则与模块架构`,
    eyebrow02: `${title} · 令牌与组件契约`,
    eyebrow03: `${title} · 标准组件标本`,
    eyebrow04: `${title} · 通用状态与异常契约`,
    subtitle: `${framework.id} v${version} · ${scopeText}`,
    targetEnv: charter?.scope.system || '跨端 Web / 自定义宿主环境',
    summary00: charter?.intent || current?.note || `${title} 统一规定模块公共壳、设计令牌与门禁标准。`,
    summary01: `全部颜色与字阶提取自 ${framework.id} v${version} 登记材料，支持双主题高对比与特殊框架自定义权限扩展。`,
    summary03: `${title} 核心可交互组件标本，点击可直接验证单选、步进、筛选与上传状态。`,
    summary04: `${title} 统一十态异常与恢复契约，零裸露错误码，防并发覆盖与超时重复提交。`,
    defaultTier: 'standard',
    livePreview: {
      kind: 'custom-shell',
      capturedCommit: (current?.sourceCommit ?? 'declared').slice(0, 8),
      capturedAt: '同步自框架登记版本',
      accentHex: primaryColors[0]?.lightHex.startsWith('#') ? primaryColors[0].lightHex : '#E8620A',
      bgDarkHex: '#12161F',
      bgLightHex: '#F6F7FA',
      railItems: charter?.scope.modules.length ? charter.scope.modules : ['概览', '核心业务', '组件库', '验收规则'],
      topBarBreadcrumb: `${charter?.scope.system || title} / 主工作区`,
      topBarPills: [`${framework.id} v${version}`, '双主题就绪'],
      primaryCta: '新建稿件',
      workspaceHeadline: `${title} 外壳结构预览（支持通过 customBoards 扩展专属画板）`,
      workspaceRows: [
        { title: `${title} · 主业务视图骨架`, meta: `绑定 ${framework.id} v${version}`, status: '已就绪', tone: 'ok' },
        { title: '设计令牌与规则一致性校验', meta: current?.note || '双主题对比度 >= 4.5:1', status: '受控中', tone: 'info' },
      ],
    },
    agentManifest: {
      frameworkId: framework.id,
      version,
      repoModule: charter?.scope.system || framework.id,
      shellComponent: 'FrameworkHostShell',
      shellMarker: `data-framework-${framework.id.toLowerCase()}`,
      tokensSource: `${framework.id}/spec/tokens.json`,
      rulesSource: `${framework.id}/spec/rules.md`,
      scaffoldCli: `cdscli --workspace-credential design scaffold --framework ${framework.id} --framework-version ${version} --dir design/new-draft --title "<标题>"`,
      hardGates: ['双主题根令牌零暗色亮模硬编码', '全站承载文字 >= 12px 且零 Emoji', '375px 手机视口零横向溢出'],
    },
    charterSummary: {
      intent: charter?.intent || current?.note || `维护 ${title} 的共享控件与界面一致性。`,
      owner: charter?.owner || current?.by || '项目维护者',
      scopeText,
      problems: charter?.problems.length ? charter.problems : ['统一跨模块组件、令牌与状态反馈一致性'],
      nonGoals: charter?.nonGoals.length ? charter.nonGoals : ['具体业务领域逻辑由各子模块独立维护'],
    },
    principles: ruleLines.length > 0 ? ruleLines : template.principles,
    primaryColors,
    neutralColors,
    semanticColors,
    specialColors,
    palettes: {
      primary: primaryColors,
      neutral: neutralColors,
      semantic: semanticColors,
      dedicated: specialColors,
    },
    typeScale: extractedTypes.length ? extractedTypes : rawMaterialPresent ? [] : template.typeScale,
    customPermission: {
      allowCustomBoards: true,
      allowSectionExemption: true,
      customScopeNote: '特殊框架支持通过 disabledSections 豁免不适用标准小节，并通过 customBoards 追加 05+ 专属画板。',
    },
  };

  return applyMaterialOverlays(synthesized, framework.id, current);
}

function hasRegisteredRawMaterial(material?: DesignMaterial): boolean {
  if (!material) return false;
  if (typeof material.rules === 'string' && material.rules.trim()) return true;
  if (typeof material.components === 'string' && material.components.trim()) return true;
  if (typeof material.skeleton === 'string' && material.skeleton.trim()) return true;
  if (material.tokens && Object.keys(material.tokens).some(k => k !== 'profile')) return true;
  return false;
}

// MAP 第 6 版只在 profile 里登记画板说明，色值和字号仍在同版的 colors 和 type 中。
// 画板和代码模板会按位置取品牌色、分隔线和状态背景。它们与色板展示顺序不同。
function mapMaterialDefaults(base: DesignFrameworkProfile, material: DesignMaterial): DesignFrameworkProfile {
  const colors = new Map<string, ColorSwatchSpec>();
  for (const color of extractColorsFromMaterial(material)) {
    // 早期生成器把变量名放在用途开头（"--bg-base · 工作区底色"）。
    const cssVar = color.cssVar.startsWith('--token-color-')
      ? /^(--[\w-]+) · /.exec(color.use)?.[1] : color.cssVar;
    if (cssVar) colors.set(cssVar, { ...color, cssVar, contrast: '按实际前景与背景组合检查（R-03）' });
  }
  const typeScale = extractTypeFromMaterial(material);
  const defaults = { ...base, typeScale: typeScale.length ? typeScale : base.typeScale };
  if (!colors.size) return defaults;

  const take = (slots: ColorSwatchSpec[], names: string[]) => names.map((name, index) => {
    const fallback = slots[index];
    const color = colors.get(name);
    if (!color) return fallback;
    colors.delete(name);
    // 保留随框架登记的语义浅底和深底。材料只给出了状态文字的颜色。
    return { ...fallback, ...color };
  });
  const primaryColors = take(base.primaryColors, ['--button-primary-bg', '--accent-primary']);
  const neutralColors = take(base.neutralColors, [
    '--bg-base', '--bg-card', '--border-faint', '--border-subtle',
    '--text-primary', '--text-secondary', '--text-muted',
  ]);
  const semanticColors = take(base.semanticColors, base.semanticColors.map(slot => slot.cssVar));
  const specialColors = [...colors.values()];
  return { ...defaults, primaryColors, neutralColors, semanticColors, specialColors };
}

export function resolveFrameworkProfile(framework: DesignFramework, revision?: FrameworkRevision): DesignFrameworkProfile {
  const current = revision ?? framework.versions.at(-1);
  const builtin = BUILTIN_FRAMEWORK_PROFILES[framework.id];
  const storedRaw = current?.material?.tokens?.profile;

  if (storedRaw && typeof storedRaw === 'object' && !Array.isArray(storedRaw)) {
    const base = builtin && framework.id === 'FW-MAP-ADMIN' && current?.material.tokens?.source === 'prd-admin/src/styles/tokens.css'
      ? mapMaterialDefaults(builtin, current.material)
      : builtin ?? synthesizeCustomFrameworkProfile(framework, current);
    const normalized = normalizeStoredProfile(storedRaw as Record<string, unknown>, base);
    return applyMaterialOverlays(normalized, framework.id, current);
  }

  if (hasRegisteredRawMaterial(current?.material)) {
    return synthesizeCustomFrameworkProfile(framework, current);
  }

  if (builtin) {
    return applyMaterialOverlays(builtin, framework.id, current);
  }

  return synthesizeCustomFrameworkProfile(framework, current);
}

export function resolveFrameworkProfileById(
  frameworkId: string,
  frameworks?: readonly DesignFramework[],
  revision?: FrameworkRevision,
): DesignFrameworkProfile {
  const found = frameworks?.find(item => item.id === frameworkId);
  if (found) return resolveFrameworkProfile(found, revision);
  if (BUILTIN_FRAMEWORK_PROFILES[frameworkId]) return BUILTIN_FRAMEWORK_PROFILES[frameworkId];
  return synthesizeCustomFrameworkProfile(
    {
      id: frameworkId,
      projectId: 'default',
      versions: revision
        ? [revision]
        : [
            {
              version: 1,
              title: frameworkId,
              sourceCommit: '0'.repeat(40),
              at: '2026-12-13T00:00:00.000Z',
              by: 'system',
              material: {},
            },
          ],
    },
    revision,
  );
}
