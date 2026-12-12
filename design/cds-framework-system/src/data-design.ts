/* CDS 设计框架全量四画板规范定义（00 交互原则与信息架构 / 01 设计规范 / 02 组件 / 03 通用状态）
 * 严格覆盖并超越参考画册全部板块与细项；外层三级约束（严格 / 标准 / 宽松）作为系统级元机制独立定义、默认收起。 */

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
    summary: '适用于核心控制台、权限与计费底座及多人协作标准模块，保证跨团队零偏差的一致体验。',
    uncoveredPolicy: '严禁私自发明，须提交「补充框架提议」获批合入后再用',
    overridePolicy: '禁止覆盖或微调任何框架令牌、组件尺寸与通用状态',
    multiFrameworkPolicy: '仅限绑定 1 套权威框架',
    gatePolicy: '阻断级门禁：未登记色值、私有覆盖或超纲组件直接驳回',
    bestFor: '核心交易与审批、账号权限、现场标准作业流',
  },
  {
    id: 'standard',
    order: 2,
    name: '标准',
    tagline: '未覆盖允许增补 · 禁覆盖既有框架',
    summary: '适用于绝大多数常规业务模块，在守住系统统一底线的同时，不阻塞业务特有的专业视图演进。',
    uncoveredPolicy: '允许在模块内增补专属组件，自动记入「模块增补清单」',
    overridePolicy: '禁止覆盖框架已定义的公共壳、根令牌、基础组件与状态色',
    multiFrameworkPolicy: '绑定 1 套主框架 + 模块登记增补项',
    gatePolicy: '底线强制门禁：框架已覆盖部分强制校验，新增业务块核对增补说明后放行',
    bestFor: '工程规划、报告分析、监控视图、常规业务子模块',
  },
  {
    id: 'loose',
    order: 3,
    name: '宽松',
    tagline: '引导与规劝 · 支持多框架并行与局部重构',
    summary: '适用于创新孵化工作台、作品展示、跨端新体验探索及老模块重构期，框架扮演高审美顾问而非枷锁。',
    uncoveredPolicy: '自由设计新形态与新交互，无需前置审批',
    overridePolicy: '允许根据场景调整部分框架细节，允许局部或整页重构',
    multiFrameworkPolicy: '允许多个框架并行绑定（主框架 + 扩展画布/跨端框架）',
    gatePolicy: '规劝级门禁：框架偏离仅生成引导建议不阻断交付，仅保留安全隐私与可运行底线',
    bestFor: '涌现自由画布、沉浸式作品舞台、跨端融合实验页',
  },
];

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
  displayTitle: string;
  eyebrow00: string;
  eyebrow01: string;
  eyebrow02: string;
  subtitle: string;
  targetEnv: string;
  summary00: string;
  summary01: string;
  defaultTier: GovernanceTierId;
  pillarsReady: [boolean, boolean, boolean, boolean];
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

export const FRAMEWORK_PROFILES: Record<string, FrameworkRichProfile> = {
  'FW-CDS-UI': {
    id: 'FW-CDS-UI',
    displayTitle: 'CDS 公共界面',
    eyebrow00: '站在使用者角度 · 碎片时间、一眼定焦点、跨端随时可办',
    eyebrow01: '对齐桌面控制台与移动抽屉视觉 · 1440×900 / 375×812 · 85% 标准尺度 · 根主题变量下发',
    eyebrow02: '项目级标准组件 · 基于 CDS AppShell & Radix 原语（14 类活标本）',
    subtitle: '对齐桌面控制台与移动抽屉双端体验 · 1440×900 / 375×812 · 85% 标准全局尺度 · 深浅双主题同源令牌',
    targetEnv: 'Web 控制台 + 移动响应式',
    summary00:
      'CDS 工作台面向研发、设计、测试与项目负责人同台协作，只承载当前角色立即要推进的核心任务（分支预览、设计验收、工程规划与线上发布）。设计目标只有一个：任何一屏都能在 2 秒内回答「我现在该做什么」，并且只给一个最该点的主按钮。',
    summary01:
      '桌面与移动共用同一套视觉契约：暖纸感浅底（暗色深岩蓝）、白卡片 1px 发丝描边、炽橙主动作点缀、区块标题前加主题竖条。所有颜色、字号、圆角统一收口至一份根令牌（index.css），通过 data-theme 主题变量下发，严禁组件内硬编码色值或 !important 覆盖皮肤。',
    defaultTier: 'standard',
    pillarsReady: [true, true, true, true],
    principles: [
      {
        no: '1',
        title: '打开就知道要做什么',
        body: '工作台按「待我处理 → 进行中 → 已完结」同构汇总各模块待办计数；只展示当前身份有权限操作的项，点击计数直达目标单据。',
        ref: '见 R-01 / A-01',
      },
      {
        no: '2',
        title: '每屏只有一个主按钮',
        body: '实心主色按钮（Primary）永远只留给「现在最该做的事」；其余辅助动作降为描边次按钮、文字按钮或收进决定弹窗。',
        ref: '见 R-02 / 全部画面',
      },
      {
        no: '3',
        title: '「下一步」说人话',
        body: '详情页顶部的下一步卡直接回答「这张稿件/分支我该做什么、为什么」，按钮与卡片标题严格同名，绝不暴露状态机枚举。',
        ref: '见 R-04 / A-04',
      },
      {
        no: '4',
        title: '先问问题，再给字段',
        body: '用现场能对上号的直白问句与选项卡片替代抽象术语下拉框：「遇到未覆盖场景怎么办？」「撤销后历史关联运行如何处理？」',
        ref: '见 R-04 / A-09',
      },
      {
        no: '5',
        title: '只在需要时出现',
        body: '退回原因、增补说明、重构边界仅在触发对应分支时展开；默认界面保持克制，不预铺满屏空表单，常用项给出合理默认选中。',
        ref: '见 R-04 / A-11',
      },
      {
        no: '6',
        title: '不可逆操作讲清后果',
        body: '撤销定稿、作废版本、淘汰实例统一用红色说明 + 显式确认，按钮直接写明动作本身（如「确认撤销定稿」），不用含糊的「确定」。',
        ref: '见 R-02 / A-09',
      },
      {
        no: '7',
        title: '每次提交都有回执',
        body: '提交后明确告知保存了什么、差异记在哪里、下一棒交给谁；超时或断连时锁死原按钮防重提，只按服务端回执核对。',
        ref: '见 R-11 / A-10',
      },
      {
        no: '8',
        title: '看得见进度',
        body: '门禁检查、验收取证与部署运行写明「还差几项」；进行中事项在页签标明剩余数，静止「加载中」超过 2 秒视为体验缺陷。',
        ref: '见 R-03 / A-03',
      },
    ],
    flowTitle: '主流程（设计稿件交付与验收闭环）',
    flowSteps: [
      { step: '工作台总览', sub: '待处理计数', highlight: true },
      { step: '稿件与框架库', sub: '卡片标出卡在哪一步' },
      { step: '稿件详情页', sub: '下一步：门禁与交接' },
      { step: '四视口状态走查', sub: '还差几项待核' },
      { step: '作出评审决定', sub: '签收 / 退回 / 定基线' },
      { step: '提交回执', sub: '流转下一棒', highlight: true },
    ],
    archZones: [
      {
        zone: '主导航轨 AppRail',
        badge: '固定轨 · Tab 1',
        items: [
          '顶部项目与实例上下文切换',
          '按当前账号权限渲染一级模块入口',
          '底部固定深浅主题切换、全局尺度与账号',
          '右上角唯一全局待审批/交接铃铛',
        ],
      },
      {
        zone: '待办与工作区',
        badge: '主舞台 · Tab 2',
        items: [
          '待我处理 / 进行中 / 历史完结切换',
          '要你动手的事只在一处集中列出',
          '已提交单据随时回看走到了哪一步',
          '列表与详情双栏各自独立滚动',
        ],
      },
      {
        zone: '框架与全屏画册',
        badge: '规范源 · Tab 3',
        items: [
          '框架总览与已采用版本核验',
          '一键进入「全屏规范画布」四板同览',
          '补充框架提议队列与 Git 来源追踪',
          '外层约束机制默认收起、按需点开',
        ],
      },
      {
        zone: '跨项目通知中心',
        badge: '下一阶段 · 铃铛进入',
        muted: true,
        items: [
          '只放知会类：构建完成、他人评论摘要',
          '不抢占主导航槽位、不打断当前手头操作',
          '小红点提示不弹遮挡式横幅',
        ],
      },
    ],
    archFootnote:
      '架构演进边界：后续接入更多子系统规范或自动化巡检报告时，统一通过工作台卡片与顶部铃铛汇入，主导航轨与全屏规范画布的骨架保持零结构改动。',
    adjustmentsTitle: '对现行 9 项界面规则的统一调整',
    adjustments: [
      { no: 1, before: '框架只存几块 JSON 色值与纯文本说明，缺交互与状态', after: '每套框架强制交付「00 原则架构、01 设计规范、02 组件、03 通用状态」四张完整画板' },
      { no: 2, before: '规范散落在六个页签里，每次只能点开一小块来回翻找', after: '新增「全屏规范画布」，支持四张大画板全景并排总览与通栏长卷一屏连读' },
      { no: 3, before: '外层三级约束大卡片平铺在主屏首屏，喧宾夺主抢占视线', after: '三级约束（框架的框架）作为系统集成机制默认隐藏，点击顶栏「约束机制」按需查看' },
      { no: 4, before: '所有模块一刀切套死同一门禁，创新画布被卡死、底座却越界', after: '外层按模块绑定严格（零越界提议）、标准（可增补禁覆盖）、宽松（多框架并行）' },
      { no: 5, before: '表格与卡片五层圆角灰框套娃，有效阅读面积被框线吃掉', after: '画板内表格改为清爽横线分隔无外框套娃，三层表面配 1px 发丝线' },
      { no: 6, before: '详情页无操作历史或无明确「下一步」，按钮命名随意', after: '顶部固定「下一步卡」并与主按钮同名；终态完整展示关键审计操作记录' },
      { no: 7, before: '亮色模式残留深色硬编码底块（#0a0a0f 等），切换刺眼', after: '全量走根主题语义变量：亮色暖白纸感画板 + 深海墨字，实测对比度 >= 4.5:1' },
      { no: 8, before: '列表状态徽章各页面自造颜色，同一词在不同页颜色不同', after: '收口至单一状态色对照表输出，主结论与差异子状态双维度正交并列' },
      { no: 9, before: '无权限或未配置渠道的功能仍放灰按钮，点击报错不可用', after: '动作集合严格由服务端权限字段驱动；无可用渠道或无权限时不渲染空入口' },
    ],
    adjustmentsFootnote: '以上 9 项调整同步回写至项目前端体验总纲与自动化门禁 G-01 至 G-14 判据。',
    terms: [
      { systemTerm: 'needs_evidence', uiTerm: '待补证据', note: '程序取证尚缺对应视口或主题实拍，用提醒色而非绿色通过' },
      { systemTerm: 'freeze / unfreeze baseline', uiTerm: '定为实施基线 / 撤销定稿', note: '直接说明该版本是否作为开发落代码的锁定依据' },
      { systemTerm: '409 Conflict / revision mismatch', uiTerm: '内容已被他人更新', note: '弹窗引导「刷新并重新核对」，严禁把 HTTP 409 抛给用户' },
      { systemTerm: 'idempotency / request pending', uiTerm: '暂未确认是否提交成功', note: '弱网超时锁死原提交按钮，刷新核对服务端回执防重复建单' },
      { systemTerm: 'strict schema overflow', uiTerm: '补充框架提议', note: '严格约束下遇到框架缺口时的唯一合法扩充通道' },
      { systemTerm: 'ephemeral preview worktree', uiTerm: '分支预览环境', note: '面向验收统一称分支预览，容器与工作树细节收进诊断抽屉' },
      { systemTerm: 'partial batch / incremental sync', uiTerm: '还会继续同步 / 已全部同步', note: '明确区分增量批次与终态封板，避免误判遗漏' },
    ],
    readability: [
      { label: '字号', spec: '正文 >= 14px，表格字段 13px–14px，辅助说明 >= 12px，核心数字 >= 22px；严禁使用 12px 以下字号承载信息' },
      { label: '全局界面尺度', spec: '支持 80% 紧凑 / 85% 标准 / 100% 宽松及系统字体放大 1.3 倍不截断、不重叠；卡片高度自适应，按钮不折行' },
      { label: '对比度', spec: '正文与背景 >= 7:1，三级辅助文字 >= 4.5:1（强光/户外可读）；占位色仅用于输入框提示与装饰箭头' },
      { label: '数字', spec: '千分位分隔、等宽数字（tabular-nums），单位紧跟数字不拆行；同一屏对比数字右对齐或同列等宽对齐' },
      { label: '时间', spec: '今天 15:32 / 昨天 16:05 / 当年 12-13 01:35，跨年补年份；常规业务列表不显示秒数' },
      { label: '码值与标识', spec: '密钥与编号只显示脱敏码（如 key_8812****3341），统一用 JetBrains Mono 等宽字体便于逐位核对' },
      { label: '点击区域', spec: '桌面控件高 >= 32px，触控与画板主操作区 >= 44 × 44px；破坏性按钮与主按钮之间至少隔一个次按钮或 12px' },
      { label: '多维状态反馈', spec: '关键核验结果同时用「语义色 + 图标形状 + 中文词」三重编码表达，不单靠红绿颜色区分成败' },
    ],
    workbenchTitle: '工作台：所有应用与模块的统一入口',
    workbenchSubtitle: '工作台不绑定单一角色或单一业务模块，容器骨架固定，内容由各模块按服务端返回权限动态接入，新增业务时不改主结构。',
    workbenchEntries: [
      {
        block: '待我处理',
        rule: '待办类型与计数由后端按当前登录身份一次返回，按紧急度排列（标题、模块、停留时长）；0 项时显示「当前全部处理完毕」',
        currentScope: '已接入：设计稿验收复核、控制权交接、补充框架提议评审',
        nextScope: '下一阶段：生产热修单次批准、跨项目工程债务到期提醒',
      },
      {
        block: '快捷主操作',
        rule: '固定在模块页头右侧或移动底栏拇指区的唯一高频主按钮，随滚动保持可达，无权限时不渲染，不与普通筛选混排',
        currentScope: '全屏展开规范画布 / 收到并开始实施',
        nextScope: '全屏阶段最多保留 1 个主动作',
      },
      {
        block: '常用视图',
        rule: '不超过 6 个高频入口平铺直达；超过 6 个时展示前 5 个 +「全部视图」抽屉，避免顶栏页签无限折行',
        currentScope: '设计库、框架画册、作品展示、工程规划',
        nextScope: '运行监控拓扑、线上发布流水线、自动验收归档库',
      },
      {
        block: '全部模块检索',
        rule: '按系统与业务域分组，只列出当前身份可见且已启用的模块；支持拼音/关键字即时搜索（Ctrl+K 命令面板同源）',
        currentScope: '项目、发布、任务、报告、监控、审查、规划、设计',
        nextScope: '多实例联邦检索、跨端移动巡检子应用',
      },
      {
        block: '权限显示规则',
        rule: '模块入口、待办分类、底部动作栏按钮全部由服务端返回的权限集合驱动；前端零硬编码角色名判断',
        currentScope: '全模块统一遵循',
        nextScope: '全模块统一遵循',
      },
    ],
    reminders: [
      { place: '主导航 / 顶栏铃铛', content: '所有必须由你本人拍板或接手的事项（审批、交接、退回）', rule: '全站唯一醒目数字角标；办完或接手后即时归零移入已办' },
      { place: '工作区「待处理」汇总', content: '按待办类别拆开的分类数量（待复核、待补证据）', rule: '仅作概览引导，数字用主文字色不用刺眼红底；点哪类直达哪类筛选' },
      { place: '知会消息（铃铛内）', content: '他人评论抄送、后台构建完成、周报生成通知', rule: '仅亮柔和圆点不挂数字角标；绝不弹出打断当前编辑的横幅' },
      { place: '列表与页签旁计数', content: '当前分类下的条目总数（如「14 类组件」「6 项绑定」）', rule: '中性浅灰胶囊，仅表达规模体量，不算待办催促' },
      { place: '外部推送通知', content: '分配给本人且停留超过 48 小时的阻塞交接项', rule: '由个人偏好开关控制；同一阻塞单据最多推送一次，绝不连环轰炸' },
    ],
    conventionsTitle: '跨端统一交互约定（开发实现时统一遵守）',
    conventions: [
      { label: '筛选', spec: '高频状态用单行分段项（3–4 类），多维条件统一放在条件栏（选中后标题变为主色选中值，最右独立排序图标）；超过 4 个条件收进「更多筛选」，有条件时显式提供「清除筛选」' },
      { label: '日期', spec: '一律使用日历面板或快捷区间胶囊（今天 / 近 7 天 / 近 30 天），禁止手输日期格式字符串；不可选日期置灰' },
      { label: '文本条件', spec: '编号、分支名、稿件名、提交哈希不放进下拉框，统一走搜索框并保留最近搜索记录' },
      { label: '列表', spec: '支持局部刷新与触底加载，到底明确显示「没有更多了」；从详情返回列表时完整保留原筛选条件与滚动位置' },
      { label: '弹窗与选项选择', spec: '2–5 个业务策略选项一律平铺为「选项卡片（OptionCards）」写明后果；更多选项用可搜索列表，禁用原生生硬下拉框' },
      { label: '数字输入', spec: '步进器中间数值支持直接键入并弹出数字键盘；超出上下限时就近行内提示并置灰加减号，不弹打断式警告窗' },
      { label: '键盘与焦点', spec: '手机端输入框获焦时底部动作栏自动上移或收起，正在输入的框与相邻提交按钮绝不被软键盘遮挡' },
      { label: '截图与附件', spec: '支持拖拽或选文件上传；选填项标题后注明「（选填）」，上传中显示进度，单张失败支持原地「重新上传」不影响已填表单' },
      { label: '离开拦截', spec: '表单编辑或评论输入有未保存内容时，切换路由或关闭抽屉弹窗确认，默认焦点落在「继续编辑」' },
      { label: '多维核验反馈', spec: '门禁通过、待补证据、阻断失败分别采用不同语义色、图标与文案提示；误操作归档支持 5 秒内一键撤销' },
      { label: '局部悬浮入口', spec: '全屏画布缩放栏与快速定位锚点贴边克制排布，绝不遮挡正文卡片标题与表格操作列' },
      { label: '反馈分级', spec: '常规保存成功用 2 秒自动消失轻提示（写明结果与剩余待办数）；需用户知晓未保存边界的错误用居中单按钮弹窗；不可逆操作用红色写明后果' },
      { label: '全屏与画布阅读', spec: '长篇规范与多图对照必须提供「全屏画布」入口，支持多画板全景横向并排与单列通栏长卷一键切换' },
    ],
    specialModeTitle: '特定场景关怀档：面向大屏投屏评审 / 强光现场 / 视力友好模式',
    specialModeSubtitle: '在常规可读性底线之上再加一档高舒展模式：字更大、词更短、热区更宽、对比更实，通过根节点样式档统一放大，不逐页硬改组件。',
    specialModeRows: [
      { label: '字号上调一档', spec: '正文 16–17px，辅助说明不小于 14px，关键统计数字 24–32px，区块标题 19px，主按钮文字 17–18px' },
      { label: '放大点击热区', spec: '主操作按钮高 48–54px，选项卡片高 >= 56px，单选圆点与勾选框放大至 22–24px，步进器按钮 56px' },
      { label: '极简人话文案', spec: '一句话只说一件事，每句不超过 15 个字；用口语动宾短语（「数量对得上，签收」），能用一个词绝不用长句' },
      { label: '收敛同屏信息量', spec: '列表卡片只留做出当前决定必需的 4 项信息（标题、核心数量、归属、状态）；次要技术哈希收进「详情说明」' },
      { label: '强化辅助字对比', spec: '二级与三级辅助文字统一加深一档（亮色 #3E352F / 暗色 #C8CBD4），彻底禁用浅灰承载任何业务信息' },
      { label: '单列防误触排布', spec: '每屏严格只留一个主按钮；选项卡片全部单列纵向排布避免并排折行；破坏性动作独立成段并用红框标明后果' },
      { label: '统一实现机制', spec: '在工作区根节点挂载 data-ui-scale="100" 或 elder 关怀样式类，由根令牌统一放大字阶与行高，零业务代码分叉' },
    ],
    palettes: {
      primary: [
        { name: '主色 炽橙', cssVar: '--primary', lightHex: '#E8620A', darkHex: '#FF7A33', use: '唯一主按钮、当前页签指示条、选中框', contrast: '配深/白字 >= 7.1:1' },
        { name: '主色 按下态', cssVar: '--primary-hover', lightHex: '#CC5305', darkHex: '#FF6214', use: '主按钮悬停与按下反馈态', contrast: '实测 >= 6.8:1' },
        { name: '主色 浅底', cssVar: '--primary-soft', lightHex: '#FDF0E6', darkHex: '#2E190B', use: '下一步卡左标浅底、选中项微染色背景', contrast: '配主色深墨 >= 5.4:1' },
        { name: '强调 琥珀棕', cssVar: '--primary-ink', lightHex: '#B34806', darkHex: '#FF945C', use: '浅底上的可点击文字链接与步骤高亮号', contrast: '双主题 >= 5.2:1' },
      ],
      neutral: [
        { name: '页面底', cssVar: '--surface-base', lightHex: '#F4F5F8', darkHex: '#0D0F12', use: '所有工作区与画布底层背景', contrast: '基准背景层' },
        { name: '卡片白底', cssVar: '--surface-raised', lightHex: '#FFFFFF', darkHex: '#181B20', use: '规范画板、业务卡片、顶栏与弹窗底色', contrast: '较底色提亮一档' },
        { name: '描边', cssVar: '--hairline', lightHex: '#E3E7EE', darkHex: '#272B34', use: '卡片 1px 外描边与表格水平分隔线', contrast: '克制不抢正文' },
        { name: '控件描边', cssVar: '--hairline-strong', lightHex: '#C9D1DC', darkHex: '#3A404D', use: '输入框、次按钮与未选中选项卡片描边', contrast: '控件边界清晰' },
        { name: '文字 一级', cssVar: '--foreground', lightHex: '#16202C', darkHex: '#ECEEF2', use: '画板大标题、卡片名、正文与核心数字', contrast: '14.2:1 / 13.8:1' },
        { name: '文字 二级', cssVar: '--dw-muted', lightHex: '#444C57', darkHex: '#A6ACB8', use: '导语说明、表格次要列、规则解释', contrast: '8.4:1 / 6.3:1' },
        { name: '文字 三级', cssVar: '--text-tertiary', lightHex: '#596370', darkHex: '#8C93A0', use: '字段名标签、时间戳与底部规则索引号', contrast: '5.9:1 / 4.8:1' },
        { name: '占位色', cssVar: '--muted-foreground', lightHex: '#8E99A8', darkHex: '#68707E', use: '仅限输入框占位提示与右向装饰小箭头', contrast: '不承载业务正文' },
      ],
      semantic: [
        { name: '成功', cssVar: '--ok', lightHex: '#2E8555', darkHex: '#3FB974', softLightHex: '#EAF5EE', softDarkHex: '#132B1E', use: '已采用、门禁通过、已签收完成态', contrast: '浅底深字 >= 5.6:1' },
        { name: '提醒 橙', cssVar: '--warn', lightHex: '#C4711C', darkHex: '#F09A3E', softLightHex: '#FDF3E7', softDarkHex: '#2E200F', use: '待补证据、存在差异待处理、弱网提示', contrast: '浅底深字 >= 5.1:1' },
        { name: '危险', cssVar: '--destructive', lightHex: '#C23A3A', darkHex: '#F06565', softLightHex: '#FBECEC', softDarkHex: '#311517', use: '退回修改、作废版本、阻断异常', contrast: '浅底深字 >= 5.3:1' },
        { name: '进行中', cssVar: '--info', lightHex: '#1D4A74', darkHex: '#5CA3E6', softLightHex: '#EEF4FA', softDarkHex: '#132436', use: '待评审、正在实施、交接检查运行中', contrast: '浅底深字 >= 6.2:1' },
      ],
      dedicated: [
        { name: '深色舞台底', cssVar: '--stage-ink', lightHex: '#121A24', darkHex: '#07090C', use: '品牌标深底衬托、全屏悬浮成功轻回执胶囊', contrast: '配白字 16.5:1' },
        { name: '中性浅底', cssVar: '--surface-sunken', lightHex: '#EFF1F5', darkHex: '#101216', use: '已关闭标签、代码槽、骨架屏与分段器底座', contrast: '内嵌静音层' },
        { name: '弹窗遮罩', cssVar: '--overlay-scrim', lightHex: '#0F1115', darkHex: '#000000', use: '50% 不透明度模态弹窗与底部抽屉遮罩层', contrast: '聚焦前景弹窗' },
        { name: '图表序列蓝紫', cssVar: '--chart-series-1', lightHex: '#3B5BDB', darkHex: '#748FFC', use: '吞吐趋势与覆盖率专用色，不与状态四色混用', contrast: '色觉安全序列' },
      ],
    },
    statusTableTitle: '业务与验收状态色对照总表',
    statusMappings: [
      { label: '待评审', tone: 'info', tokenName: '进行中蓝 · 浅底', meaning: '稿件或单据已发布，尚未开始核验', rule: '与列表待处理筛选同源' },
      { label: '正在实施', tone: 'active', tokenName: '进行中蓝 · 描边', meaning: '已锁为实施基线推进中；卡片另注「还差 N 项」', rule: '带 1px 蓝色细描边突出活跃态' },
      { label: '已签收', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '全部门禁与对照验收通过并正式签收', rule: '终态，局部增补记录不覆盖主结论' },
      { label: '验收未通过', tone: 'danger-soft', tokenName: '危险红 · 浅底', meaning: '存在阻塞偏差已退回修订', rule: '终态，须发新版重新走查' },
      { label: '阻断异常', tone: 'danger-solid', tokenName: '危险红 · 唯一实底', meaning: '沙箱崩溃或服务端异常，需平台介入排查', rule: '全站唯一实心红底白字标签' },
      { label: '待补证据', tone: 'warn', tokenName: '提醒橙 · 浅底', meaning: '存在尚未补齐的实拍对照或增补说明', rule: '与主版本状态并列显示，互不覆盖' },
      { label: '已登记增补', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '标准模式下模块专属增补项已核验备案', rule: '治理子维度标签' },
      { label: '已归档关闭', tone: 'muted', tokenName: '中性灰 · 浅底', meaning: '历史草稿或差异项已关闭（附原因与时间）', rule: '治理子维度标签，弱化不抢视线' },
      { label: '门禁复核中', tone: 'active', tokenName: '进行中蓝 · 描边', meaning: 'CDS 服务端正在排队执行交接沙箱复验', rule: '完成后自动翻转为已签收或未通过' },
    ],
    statusNote:
      '两个正交维度，互不覆盖：主流程结论（待评审 / 正在实施 / 已签收 / 验收未通过 / 阻断异常）固定在标题右侧；治理与证据子状态（待补证据 / 已登记增补 / 已归档关闭）只出现在采用台账与验收明细区。全部文案与色值由单一映射函数输出。',
    brandNote:
      '桌面控制台、全屏规范画布与移动抽屉共用同一枚几何层叠标识：亮色/深色反差方标（72px 登录页、44px 导航栏）与圆形裁切头像标（36px）；产品统一名写「CDS 设计工作台」，不加冗余修饰词。',
    typeScale: [
      { role: '画板与导航主标题', sizeWeight: '20 / 650', lineHeight: '行高 26', sample: '设计框架与四支柱规范', px: 20, weight: 650 },
      { role: '页面主数字', sizeWeight: '28 / 700', lineHeight: '行高 34 · 等宽数字', sample: '12,000 项', px: 28, weight: 700, mono: true },
      { role: '次级统计数字', sizeWeight: '22 / 600', lineHeight: '行高 28 · 等宽数字', sample: '11,800', px: 22, weight: 600, mono: true },
      { role: '区块标题', sizeWeight: '16 / 650', lineHeight: '行高 22', sample: '核心交互原则与主流程', px: 16, weight: 650 },
      { role: '正文', sizeWeight: '14 / 400', lineHeight: '行高 22', sample: '请核对双主题令牌与实拍证据一致性', px: 14, weight: 400 },
      { role: '表格与字段', sizeWeight: '13.5 / 450', lineHeight: '行高 20', sample: 'CDS 交付平台 / 设计工作台模块', px: 13.5, weight: 450 },
      { role: '辅助与时间戳', sizeWeight: '12.5 / 400', lineHeight: '行高 18', sample: '最后核验 12-13 01:35 · 20fd404f', px: 12.5, weight: 400 },
      { role: '状态标签', sizeWeight: '12 / 600', lineHeight: '高 22 · 圆角 4', sample: '正在实施', px: 12, weight: 600, isTag: true },
    ],
    typeFootnote:
      '窄屏（<= 375px）绝不缩小字号，一律改为自然折行；卡片标题最多 2 行、归属路径与长字段完整折行显示。度量单位由接口动态返回，紧跟数字不拆行。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '画板与页面左右 16–28px · 卡片内距 16px · 同组卡片间距 12px · 字段行间距 8px · 触控热区 >= 44 × 44px',
    radii: [
      { px: '4px', target: '状态标签 · 代码块', radius: 4 },
      { px: '6px', target: '按钮 · 输入 · 选项', radius: 6 },
      { px: '10px', target: '业务卡片 · 标本框', radius: 10 },
      { px: '14px', target: '规范大画板 · 弹窗', radius: 14 },
    ],
    elevations: [
      { name: '卡片：无阴影', spec: '1px 描边 var(--hairline)', kind: 'flat' },
      { name: '底部抽屉弹窗', spec: '0 -8 28 · 14% 柔和上浮影', kind: 'sheet' },
      { name: '居中模态弹窗', spec: '0 12 32 · 18% 聚焦投影', kind: 'modal' },
      { name: '底部固定动作栏', spec: '顶部 1px 实线分隔无糊影', kind: 'bar' },
    ],
    codeMapTitle: '正式前端组件与令牌对应表（cds/web）',
    codeMappings: [
      { pattern: '按钮体系', component: 'Button / .ep-button', rule: 'primary 主动作每屏最多 1 个；danger 实底仅用于不可逆确认；无权限动作不渲染' },
      { pattern: '状态标签', component: 'StatusTag (单一映射表)', rule: '严格绑定 statusMappings 语义色对，禁止页面内手写红绿背景类名' },
      { pattern: '选项卡片', component: 'OptionCards (radiogroup)', rule: '2–5 个业务分支平铺为带后果说明的单选卡片，替代原生 select 下拉框' },
      { pattern: '数量步进器', component: 'QuantityStepper', rule: '高 44–48px，tabular-nums 等宽数字，支持直接输入与上下限自动置灰' },
      { pattern: '抽屉与模态框', component: 'Dialog / BottomSheet', rule: '含安全区留白；标题栏与底栏固定，中间内容区独立纵向滚动，内建焦点环保护' },
      { pattern: '筛选与搜索栏', component: 'FilterBar + SearchInput', rule: '条件栏高亮已选值，右侧独立排序按钮；文本编号条件统一走搜索框' },
      { pattern: '页签与角标', component: 'Tabs / .fw2-tabs', rule: '待办角标仅在需本人动手时出现；分类总数用中性灰胶囊' },
      { pattern: '页面状态与异常', component: 'PageState + ErrorDialog', rule: '10 种标准状态统一收口，409 冲突与超时不确定态只认服务端真实回执' },
    ],
  },

  'FW-FIELD-MOBILE': {
    id: 'FW-FIELD-MOBILE',
    displayTitle: '标识助手 · 移动端',
    eyebrow00: '站在使用者角度 · 碎片时间、单手、常在现场',
    eyebrow01: '对齐 PC「标识中台」视觉 · 390×844 · 移动端 / 小程序 · 自定义导航栏',
    eyebrow02: '项目级组件 · 基于移动端统一组件底座（14 类现场作业标本）',
    subtitle: '对齐 PC「标识中台」视觉 · 390×844 · 单手触控优先 · 户外强光高对比度令牌',
    targetEnv: '移动端 H5 / 小程序现场作业',
    summary00:
      '标识助手是「标识中台」的移动端精简版，面向平台所有角色，只承载手机上要做的核心任务（包材验收、发码单审批、采购订单审批）和数据查看。使用时间零碎、常在现场、一只手拿手机。设计目标只有一个：任何一屏都能回答「我现在该做什么」，并且只给一个最该点的按钮。',
    summary01:
      '与 PC 品牌后台同一套视觉：浅灰底、白卡片 1px 描边、深海蓝主色、橙色点缀、区块标题前加竖条。所有颜色、字号、圆角收口为一份令牌（tokens.scss），通过主题变量下发，不再用 !important 覆盖组件皮肤。',
    defaultTier: 'strict',
    pillarsReady: [true, true, true, true],
    principles: [
      { no: '1', title: '打开就知道要做什么', body: '工作台与 PC 同构：「待处理」汇总各应用的待办计数，只显示你有权限的项，点数字直达。', ref: '见 A03' },
      { no: '2', title: '每屏只有一个主按钮', body: '主按钮永远是「现在最该做的事」；其余动作降为次按钮或收进决定页。', ref: '见 全部' },
      { no: '3', title: '「下一步」说人话', body: '详情顶部的下一步卡回答「这张单我该做什么、为什么」，按钮与之同名。', ref: '见 A09 / A17 / A23' },
      { no: '4', title: '先问问题，再给字段', body: '用现场能对上号的问句代替系统术语：「实际到货多少张？」「抽检时会把包材拆坏吗？」', ref: '见 A10 / A18' },
      { no: '5', title: '只在需要时出现', body: '差异原因只在数量不一致时出现；拆坏包材的后果只在这时出现；默认选好常用项。', ref: '见 A10 / A18' },
      { no: '6', title: '不可逆操作讲清后果', body: '作废、拒绝、整单完结用红色说明 + 勾选确认，按钮写明动作本身。', ref: '见 A18 / A20' },
      { no: '7', title: '每次提交都有回执', body: '提交后告诉用户保存了什么、差异去了哪里、下一张在哪。', ref: '见 A18b' },
      { no: '8', title: '看得见进度', body: '扫码页显示「还差几件」；抽到一半和待作决定的单都在「验收中」页签，写明还差几件。', ref: '见 A12 / A06i' },
    ],
    flowTitle: '主流程（包材验收）',
    flowSteps: [
      { step: '工作台', sub: '待处理计数', highlight: true },
      { step: '待验收列表', sub: '卡片标出卡在哪一步' },
      { step: '验收单详情', sub: '下一步：扫码抽检' },
      { step: '扫码抽检', sub: '还差几件' },
      { step: '作出验收决定', sub: '确认 / 调减 / 拒绝' },
      { step: '提交回执', sub: '验收下一张', highlight: true },
    ],
    archZones: [
      { zone: '工作台', badge: 'Tab 1', items: ['问候与当前企业', '底部固定「扫码验收」主按钮', '待处理（按类型计数直达）', '常用功能（平铺 <= 7 项）'] },
      { zone: '待办', badge: 'Tab 2', items: ['待办 / 已办切换', '要你处理的事只在这里列一次', '已办可看单据后续走到哪一步'] },
      { zone: '我的', badge: 'Tab 3', items: ['身份、企业切换', '扫码提示音 / 震动开关', '协议、版本号、关怀模式', '退出登录'] },
      { zone: '消息', badge: '下一阶段 · 铃铛进入', muted: true, items: ['只放知会类：处理结果、经营关注', '不进底部导航，不放要你做的事'] },
    ],
    archFootnote: '下一阶段接入审批与消息提醒时：待办新增审批流，消息从工作台右上角铃铛进入，底部 Tabbar 仍固定为 工作台 / 待办 / 我的 三项。',
    adjustmentsTitle: '对交接包 9 项现行规则的调整',
    adjustments: [
      { no: 1, before: '首页不显示问候语和待办数量', after: '工作台显示问候与「待处理」计数，与 PC 一致' },
      { no: 2, before: '「我的」只显示身份卡', after: '合并为一页，少一次跳转' },
      { no: 3, before: 'Tabbar 只有首页 / 我的', after: '本期「工作台 / 待办 / 我的」，待办带唯一数量角标' },
      { no: 4, before: '抽检保存后没有继续抽检入口', after: '已抽检待决定时可随时点「继续抽检」' },
      { no: 5, before: '详情无操作历史、无「下一步」', after: '顶部固定「下一步」卡；终态展示关键操作记录' },
      { no: 6, before: '确认 / 拒绝 / 差异全部塞进底部小弹窗', after: '确认、调减、拒绝改为独立决定页；仅简短差异处理用底部弹窗' },
      { no: 7, before: '扫码结果左记录右统计双栏拥挤', after: '统计固定在取景器上方，记录收进底部抽屉；配色统一' },
      { no: 8, before: '暖白底、灰蓝、砖红、金色混杂', after: '对齐 PC「标识中台」：浅灰底、深海蓝主色、橙色点缀，去掉金色' },
      { no: 9, before: '技术支持入口点击提示不可用', after: '没有可用渠道时不显示空入口' },
    ],
    adjustmentsFootnote: '以上 9 项调整同步回写至《前端用户体验规范》与移动端组件验收清单。',
    terms: [
      { systemTerm: '仅外码', uiTerm: '只扫外码', note: '扫包装外侧的码，1 个码算 1 件' },
      { systemTerm: '内外码 / 配对抽检', uiTerm: '外码 + 内码配对', note: '先扫外侧码，再扫里面对应的码，1 组算 1 件' },
      { systemTerm: '保留码', uiTerm: '不会拆坏，抽完还能用', note: '码保留，可继续正常使用' },
      { systemTerm: '作废码 / 破坏性抽检', uiTerm: '会拆坏，抽完不能再用', note: '抽检过的码自动作废，不能恢复' },
      { systemTerm: '本订单已全部到货', uiTerm: '不会了，已全部送完', note: '剩余未回传的码会被作废' },
      { systemTerm: '本批到货', uiTerm: '还会继续送', note: '只是这批先到，剩下的后面送来' },
    ],
    readability: [
      { label: '字号', spec: '正文 >= 15px，字段 14px，辅助 >= 13px，关键数字 >= 22px；不使用 12px 以下字号承载信息' },
      { label: '系统字体放大', spec: '系统字体调大到 1.3 倍时不截断、不重叠；卡片高度自适应，按钮文字不换行时允许按钮变高' },
      { label: '对比度', spec: '正文与字段名 >= 4.5:1（户外强光可读）；三级文字统一 #5D6673，占位色 #9AA1AD 只用于占位' },
      { label: '数字', spec: '千分位，单位紧跟数字，单位以后端返回为准；同一屏数字右对齐或等宽' },
      { label: '时间', spec: '今天 15:32 / 昨天 16:05 / 12-06 11:20，跨年显示年份；不显示秒' },
      { label: '码值', spec: '只显示脱敏码（8812****3341），等宽字体，便于逐位核对' },
      { label: '点击区域', spec: '>= 44 × 44px；破坏性按钮与主按钮之间至少隔一个按钮或 10px' },
      { label: '现场反馈', spec: '扫码结果同时用颜色、文字、声音、震动反馈；声音和震动可在「我的」中关闭' },
    ],
    workbenchTitle: '工作台：所有应用的统一入口',
    workbenchSubtitle: '工作台不绑定任何角色或业务，结构固定，内容由各应用按权限接入。本期只有包材验收，后续审批接入时不改结构。',
    workbenchEntries: [
      { block: '待处理', rule: '待办类型和数量由后端按权限统一返回；0 项隐藏，全部为 0 时提示「都完成了」', currentScope: '已接入：待验收包材、差异待处理', nextScope: '待我审批（采购单、发码订单）' },
      { block: '快捷操作', rule: '固定在工作台底部导航栏上方的大按钮（拇指区），有权限才出现', currentScope: '扫码验收', nextScope: '只放 1 个核心现场动作' },
      { block: '常用功能', rule: '不超过 7 个时全部平铺；超过 7 个时显示 7 个 +「全部功能」', currentScope: '包材验收、数量差异', nextScope: '发码单审批、采购订单审批、数据查看' },
      { block: '全部功能', rule: '按 PC 业务环节分组，只列手机上可用且有权限的功能，支持搜索', currentScope: '发码交付一组', nextScope: '建批入库、可用消费等' },
      { block: '显示规则', rule: '模块、待办类型、应用入口都只由服务端返回的权限与可用动作决定', currentScope: '前端不写死任何角色', nextScope: '前端不写死任何角色' },
    ],
    reminders: [
      { place: '底部「待办」', content: '所有要你处理的事（验收、差异、后续审批）', rule: '全应用唯一的数字红角标；办完自动移到「已办」' },
      { place: '工作台「待处理」', content: '待办按类型拆开的数量', rule: '只是概览，数字用主色不用红色；点哪行进待办并按该类型筛选' },
      { place: '消息（下一阶段）', content: '知会类：处理结果、经营关注', rule: '工作台铃铛进入，只显示红点不显示数字' },
      { place: '列表页签数字', content: '待验收 9、验收中 3', rule: '灰底计数，表示规模数量，不算提醒' },
      { place: '服务通知推送', content: '要你处理的新事项、等待超过 3 天', rule: '用户在「我的」开启；每件只推一次' },
    ],
    conventionsTitle: '移动端交互约定（开发实现时统一遵守）',
    conventions: [
      { label: '筛选', spec: '分三个页签（待验收/验收中/全部）；页签下是条件栏，已选条件主色高亮，有条件时列表上方给「清除筛选」' },
      { label: '日期', spec: '一律用日历或快捷项（今天 / 近 7 天 / 近 30 天），不手输；不可选日期置灰' },
      { label: '文本条件', spec: '订单号、包材、码包不放进筛选下拉，统一走搜索框并保留最近搜索' },
      { label: '列表', spec: '下拉刷新、上拉加载更多，到底显示「没有更多了」；返回列表时保留筛选和滚动位置' },
      { label: '弹窗选择', spec: '2–5 个选项平铺为选项卡片；更多选项用可搜索列表，不使用原生下拉框' },
      { label: '数字输入', spec: '步进器中间可直接输入，弹出数字键盘；超出范围时就近提示不弹窗' },
      { label: '键盘', spec: '输入框获得焦点时，底部动作栏顶到键盘上方，正在输入的框不被遮挡' },
      { label: '照片', spec: '点「拍照」弹出相机/相册选择；上传中可继续填写，失败照片支持单独重传' },
      { label: '离开拦截', spec: '扫码页、表单页有未保存内容时，返回或关闭需确认，默认按钮是「继续」' },
      { label: '扫码反馈', spec: '合格、不合格、扫过了、扫错码各用不同颜色、提示音与震动；手动记不合格可在几秒内撤销' },
      { label: '悬浮入口', spec: '「扫码验收」仅在列表右下角滚动时出现，不占卡片位置；其他页面不放悬浮按钮' },
      { label: '反馈分级', spec: '成功用 2 秒轻提示；需用户决定的错误用居中单按钮弹窗；不可逆操作红色写明后果' },
    ],
    specialModeTitle: '包材验收页面：面向工厂中老年用户关怀档',
    specialModeSubtitle: '现场验收员多为工厂中老年用户，这部分页面在可读性底线之上再加一档：字更大、字更少、按钮更大。',
    specialModeRows: [
      { label: '字号', spec: '正文 17px，辅助信息不小于 15px，关键数字 24–32px，问题标题 19px，主按钮文字 19px' },
      { label: '点击区域', spec: '按钮高 52–56px，选项卡片高 >= 56px，单选圆点 24px，勾选框 24px，步进器按钮 60px' },
      { label: '文案', spec: '一句话说一件事，尽量不超过 15 个字；用口语不用系统术语，能用一个词就不用一句话' },
      { label: '信息量', spec: '卡片只留认得出这张单所需的 4 项信息；解释性长文收进「说明」不常驻页面' },
      { label: '对比度', spec: '辅助文字统一加深为 #444C57，不用浅灰承载任何业务信息' },
      { label: '操作', spec: '每屏一个主按钮；选项竖排单列避免并排折行；不可逆操作红色写清后果' },
      { label: '实现', spec: '相关页面根节点统一加 elder 样式档整体放大，不逐个页面硬改字号' },
    ],
    palettes: {
      primary: [
        { name: '主色 深海蓝', cssVar: '--field-primary', lightHex: '#1D4A74', darkHex: '#4D94D4', use: '主按钮、核心数字、链接、选中外框', contrast: '白字 9.1:1' },
        { name: '主色 按下', cssVar: '--field-press', lightHex: '#163A5C', darkHex: '#3A7BB8', use: '主按钮按下反馈态', contrast: '白字 11.2:1' },
        { name: '主色 浅底', cssVar: '--field-soft', lightHex: '#EEF4FA', darkHex: '#152638', use: '下一步卡浅底、图标圆底、选中卡片底色', contrast: '配深海蓝 >= 7.2:1' },
        { name: '点缀 橙', cssVar: '--field-accent', lightHex: '#C97729', darkHex: '#F09B46', use: '下一步标记、当前页签竖条（同 PC 侧栏选中）', contrast: '实测 >= 4.7:1' },
      ],
      neutral: [
        { name: '页面底', cssVar: '--field-bg', lightHex: '#F4F6F9', darkHex: '#0D1014', use: '所有页面背景（同 PC）', contrast: '基准浅灰底' },
        { name: '卡片', cssVar: '--field-card', lightHex: '#FFFFFF', darkHex: '#181C22', use: '卡片、顶部导航、底部动作栏', contrast: '纯白抬升层' },
        { name: '描边', cssVar: '--field-border', lightHex: '#E4E8EE', darkHex: '#282E38', use: '卡片 1px 外描边与分隔线', contrast: '清爽边界' },
        { name: '控件描边', cssVar: '--field-ctrl-border', lightHex: '#D5DBE3', darkHex: '#3A4250', use: '输入框、次按钮与步进器描边', contrast: '户外清晰可辨' },
        { name: '文字 一级', cssVar: '--field-ink-1', lightHex: '#16202C', darkHex: '#EEF1F6', use: '标题、单号与核心正文', contrast: '14.8:1' },
        { name: '文字 二级', cssVar: '--field-ink-2', lightHex: '#444C57', darkHex: '#B2B8C2', use: '卡片说明与关怀档辅助字', contrast: '8.4:1' },
        { name: '文字 三级', cssVar: '--field-ink-3', lightHex: '#5D6673', darkHex: '#929AA6', use: '字段名标签、时间戳辅助', contrast: '5.6:1' },
        { name: '占位', cssVar: '--field-placeholder', lightHex: '#9AA1AD', darkHex: '#68707D', use: '仅占位提示与列表右箭头', contrast: '不承载业务正文' },
      ],
      semantic: [
        { name: '成功', cssVar: '--field-ok', lightHex: '#408A5C', darkHex: '#52B778', softLightHex: '#EAF4EE', softDarkHex: '#142B1E', use: '已验收、扫码合格、差异已处理', contrast: '>= 5.1:1' },
        { name: '提醒 橙', cssVar: '--field-warn', lightHex: '#C97729', darkHex: '#EDA04C', softLightHex: '#FDF3E7', softDarkHex: '#2E2010', use: '差异待处理、不合格计数警示', contrast: '配 #8F5216 字 >= 5.3:1' },
        { name: '危险', cssVar: '--field-danger', lightHex: '#C2413A', darkHex: '#EE6B64', softLightHex: '#FBECEA', softDarkHex: '#321616', use: '拒绝验收、作废码、上传失败', contrast: '>= 5.4:1' },
        { name: '进行中', cssVar: '--field-info', lightHex: '#1D4A74', darkHex: '#5DA3E8', softLightHex: '#EEF4FA', softDarkHex: '#142538', use: '待验收、验收抽检进行中', contrast: '>= 7.2:1' },
      ],
      dedicated: [
        { name: '深色扫码底', cssVar: '--field-dark', lightHex: '#121A24', darkHex: '#06080B', use: '扫码取景页背景、品牌标深色衬底', contrast: '16.5:1' },
        { name: '中性浅底', cssVar: '--field-muted-bg', lightHex: '#EFF1F4', darkHex: '#12151B', use: '已关闭标签底色、骨架屏占位', contrast: '静音层' },
        { name: '遮罩', cssVar: '--field-mask', lightHex: '#0F1115', darkHex: '#000000', use: '50% 底部抽屉与错误弹窗遮罩', contrast: '聚焦前景' },
        { name: '批次辅助蓝', cssVar: '--field-batch', lightHex: '#34699A', darkHex: '#70A8DE', use: '多批次到货进度条填充色', contrast: '>= 4.8:1' },
      ],
    },
    statusTableTitle: '验收状态色对照总表',
    statusMappings: [
      { label: '待验收', tone: 'info', tokenName: '深海蓝 · 浅底', meaning: '还没开始抽检', rule: '同 PC 待验收包材' },
      { label: '验收中', tone: 'active', tokenName: '深海蓝 · 描边', meaning: '已开始抽检未作决定；另注「还差 N 件」', rule: '同 PC 验收中，扫码扫到的单也在此列' },
      { label: '已验收', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '已确认或已调减签收', rule: '终态，差异子状态不覆盖它' },
      { label: '验收未通过', tone: 'danger-soft', tokenName: '危险红 · 浅底', meaning: '已整单拒绝验收', rule: '终态' },
      { label: '验收异常', tone: 'danger-solid', tokenName: '危险红 · 唯一实底', meaning: '服务端返回异常，需平台支持介入', rule: '全应用唯一实底标签' },
      { label: '差异待处理', tone: 'warn', tokenName: '提醒橙 · 浅底', meaning: '存在未处理完的到货数量差异', rule: '与主验收结论并列显示' },
      { label: '已处理', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '数量差异已给出处理方案', rule: '差异子维度' },
      { label: '已关闭', tone: 'muted', tokenName: '中性灰 · 浅底', meaning: '差异已关闭（附关闭原因与时间）', rule: '差异子维度' },
      { label: '处理中', tone: 'active', tokenName: '深海蓝 · 描边', meaning: '差异单正在协同核对', rule: '差异子维度' },
    ],
    statusNote:
      '两个维度，互不相盖：验收结论（待验收 / 已验收 / 验收未通过 / 验收异常）始终显示在标题旁；差异状态（差异待处理 / 已处理 / 已关闭）只出现在差异区块与差异页。状态文案与色值由一份映射表输出，列表、详情、结果页共用。',
    brandNote:
      '与 PC「标识中台」同一个标：白色圆角菱形 + 深色中心方块 + 橙色角标，只放在深色底 #121A24 上。用于登录页（72px）、导航头（48px）、圆形头像裁切（40px）；产品名写「标识助手」，不加“移动端”等定位语。',
    typeScale: [
      { role: '导航标题', sizeWeight: '17 / 600', lineHeight: '行高 24', sample: '验收单详情', px: 17, weight: 600 },
      { role: '页面主数字', sizeWeight: '28 / 600', lineHeight: '行高 34 · 等宽数字', sample: '12,000 张', px: 28, weight: 600, mono: true },
      { role: '次级数字', sizeWeight: '22 / 600', lineHeight: '行高 28', sample: '11,800', px: 22, weight: 600, mono: true },
      { role: '区块标题', sizeWeight: '16 / 600', lineHeight: '行高 22', sample: '抽检结果', px: 16, weight: 600 },
      { role: '正文', sizeWeight: '15 / 400', lineHeight: '行高 22', sample: '请核对实物到货数量', px: 15, weight: 400 },
      { role: '字段', sizeWeight: '14 / 400', lineHeight: '行高 20', sample: '苏州恒印包装有限公司', px: 14, weight: 400 },
      { role: '辅助', sizeWeight: '13 / 400', lineHeight: '行高 18', sample: '最后回传 12-08 15:32', px: 13, weight: 400 },
      { role: '标签', sizeWeight: '12 / 500', lineHeight: '高 24', sample: '待验收', px: 12, weight: 500, isTag: true },
    ],
    typeFootnote: '窄屏（<= 350px）不缩小字号，改为换行；包材名最多 2 行，服务商名完整换行显示。数量单位由后端动态返回，画板中的「张」仅为示例。',
    spacingScale: [4, 8, 12, 16, 24, 32],
    spacingRule: '页面左右 16 · 卡片内距 16 · 卡片间距 12 · 字段行间距 8 · 点击区域 >= 44 × 44',
    radii: [
      { px: '4px', target: '标签', radius: 4 },
      { px: '6px', target: '按钮 · 输入 · 选项', radius: 6 },
      { px: '10px', target: '卡片', radius: 10 },
      { px: '14px', target: '弹窗', radius: 14 },
    ],
    elevations: [
      { name: '卡片：无阴影', spec: '1px 描边 #E4E8EE', kind: 'flat' },
      { name: '底部弹窗', spec: '0 -8 28 · 14%', kind: 'sheet' },
      { name: '居中弹窗', spec: '0 12 32 · 18%', kind: 'modal' },
      { name: '底部动作栏', spec: '顶部 1px 分隔', kind: 'bar' },
    ],
    codeMapTitle: '移动端统一组件库对应表',
    codeMappings: [
      { pattern: '按钮', component: 'wd-button', rule: 'type=primary / info(次) / error(危险)；plain 做描边；主题变量绑定 #1D4A74' },
      { pattern: '状态标签', component: 'wd-tag', rule: 'custom-class 套单一映射表色值；禁止散写内联颜色' },
      { pattern: '选项卡片', component: 'wd-radio-group cell', rule: '2–5 个选项平铺为带说明卡片，取代原生底部滚轮选择器' },
      { pattern: '数量步进器', component: 'wd-input-number', rule: '高 48px，中间输入框可直接键入，触顶自动置灰加号' },
      { pattern: '底部弹窗', component: 'wd-popup (bottom)', rule: '开启底部安全区留白；内容区独立滚动，底栏提交按钮固定首屏' },
      { pattern: '筛选/搜索', component: 'FilterBar + wd-search', rule: '条件栏显示已选值并从底部弹出；订单号/包材文本条件统一走搜索框' },
      { pattern: '页签', component: 'wd-tabs + wd-badge', rule: '仅底部待办挂唯一红角标；列表页签计数用灰底数字' },
      { pattern: '页面状态与异常', component: 'PageState + ErrorDialog', rule: '统一收口 10 种通用状态，409 冲突与超时防重提只认服务端回执' },
    ],
  },

  'FW-DATA-CANVAS': {
    id: 'FW-DATA-CANVAS',
    displayTitle: '自由画布与演示舞台',
    eyebrow00: '空间化思维 · 画布即舞台、浮层随手退隐、多框架自由并行',
    eyebrow01: '100vw 全画幅视口 · 节点连线色觉安全令牌 · 无显卡降级帧率保障',
    eyebrow02: '画布扩展组件 · 常在「宽松」模式下与 FW-CDS-UI 并行挂载',
    subtitle: '100vw × 100vh 无限空间画布 · 悬浮四角胶囊工具栏 · 键盘方向键与缩放手势优先',
    targetEnv: '无限画布 / 全屏作品舞台',
    summary00:
      '为涌现白板、架构拓扑编排、多方案作品同台审阅提供的空间化扩展框架。打破常规表单栅格的居中宽度束缚，让画布作品占据 92% 以上视觉面积，常在「宽松」约束下与主控台框架并行绑定。',
    summary01:
      '画布底色采用低饱和点阵中性底，确保彩色架构连线与内嵌浅色/深色稿件样张均不串色；所有悬浮工具条采用发丝描边无大糊影设计。',
    defaultTier: 'loose',
    pillarsReady: [true, true, true, true],
    principles: [
      { no: '1', title: '内容占满 92% 以上画幅', body: '工具条收纳为四角紧凑胶囊，空闲时自动退隐降低存在感。', ref: '见 C-01' },
      { no: '2', title: '缩放与抓手零门槛', body: '同时支持滚轮缩放、空格拖拽平移与显式百分比预设按钮（65% / 80% / 100%）。', ref: '见 C-02' },
      { no: '3', title: '选中节点就近出工具', body: '上下文动作跟随选中节点就近浮现，免去跨整个大屏移动鼠标。', ref: '见 C-03' },
      { no: '4', title: '连线状态三冗余编码', body: '同时用色彩、实虚线型与流速表达关系，色弱用户也能一眼分辨。', ref: '见 C-04' },
      { no: '5', title: '多框架无冲突共处', body: '外层壳体用主框架令牌，画布内部卡片按独立作用域隔离样式。', ref: '见 C-05' },
      { no: '6', title: '空画布给起手模板', body: '首次进入提供 3 个一键可点起手骨架，彻底消除空白画布恐惧。', ref: '见 C-06' },
      { label: '', no: '7', title: '减少动态偏好即刻静默', body: '开启系统减少动态或后台空闲时立即停止无限循环流光，保护无显卡机器。', ref: '见 G-13' } as PrincipleItem,
      { no: '8', title: '窄屏自动降级纵向流', body: '在 375px 手机上自动将自由二维画布折叠为结构化单列阅读流。', ref: '见 R-07' },
    ],
    flowTitle: '主流程（画布探索与作品比选）',
    flowSteps: [
      { step: '选定起手式', sub: '空白或模板导入', highlight: true },
      { step: '铺开多画板', sub: '全景横向并排对比' },
      { step: '局部放大精读', sub: '80% / 100% 切换' },
      { step: '打点标注反馈', sub: '坐标绑定具体元素' },
      { step: '锁定优胜方案', sub: '转正关联正式稿件', highlight: true },
    ],
    archZones: [
      { zone: '左上返回与标题胶囊', badge: '定位区', items: ['一键返回常规工作台壳体', '当前画布/框架切换下拉'] },
      { zone: '顶部画板快速锚点', badge: '导航区', items: ['00 / 01 / 02 / 03 一键滚动定位', '全景并排 vs 通栏长卷切换'] },
      { zone: '右上缩放与主题栏', badge: '控制区', items: ['80% 全景 / 100% 原寸切换', '浅色纸感 / 深色控制台切换'] },
      { zone: '主画布舞台', badge: '100vw 承载区', items: ['鼠标抓手拖拽平移', '窄屏自动转单列流式阅读'] },
    ],
    archFootnote: '画布扩展框架专门服务空间审阅与自由编排场景，与主控台框架并行时不覆盖全局鉴权与隐私底线。',
    adjustmentsTitle: '对常规栅格布局的 5 项空间化扩展',
    adjustments: [
      { no: 1, before: '受限于 1240px 居中容器，多张设计画板无法并排同看', after: '提供 100vw 全屏舞台，四张规范画板一次横向铺开全景同览' },
      { no: 2, before: '缩放依赖浏览器全局 Ctrl+/-，连带顶栏导航一起变形', after: '顶栏保持固定清晰尺度，仅对舞台内画板执行安全比例切换' },
      { no: 3, before: '二维画布在手机端变成缩成一团的蚂蚁字', after: '窄屏断点下自动切换为单列纵向卡片流，保证字号 >= 12px' },
      { no: 4, before: '常驻流光动画在无 GPU 沙箱占满单核 CPU', after: '默认零无限动画，遵循 prefers-reduced-motion 零占用静默' },
      { no: 5, before: '全屏后迷失返回路径', after: '左上角固定显式「返回工作台」入口，保留原筛选与页签上下文' },
    ],
    adjustmentsFootnote: '在宽松约束模式下启用本扩展框架时，自动继承 G-08 隐私与 G-13 边缘不裁切检查。',
    terms: [
      { systemTerm: 'viewport pan / zoom matrix', uiTerm: '抓手平移 / 画板比例', note: '直接标明百分比与全景/连读模式' },
      { systemTerm: 'promote scratch revision', uiTerm: '关联转正为正式版', note: '将画布上拍板的样张绑定至正式稿件版本' },
    ],
    readability: [
      { label: '缩放字号底线', spec: '任何预设缩放档位下，实际渲染字号均不低于 9.5px（标准档 >= 12px）' },
      { label: '画板间距', spec: '并排画板间距 28px，画板外围留白 >= 24px，确保阴影与圆角完整露全' },
    ],
    workbenchTitle: '画布舞台：多模块共享的空间化审阅容器',
    workbenchSubtitle: '任何需要并排比选多张画板或编排节点拓扑的模块，均可按需并行挂载本画布容器。',
    workbenchEntries: [
      { block: '设计框架全景画册', rule: '00 至 03 四张规范大画板横向并排或纵向长卷通读', currentScope: '已接入：框架全景画布', nextScope: '跨版本双画板像素级叠图对比' },
      { block: '作品展示舞台', rule: '同一模块多方向样张并排演示与键盘切稿', currentScope: '已接入：作品展示视图', nextScope: '多人实时光标批注' },
    ],
    reminders: [
      { place: '画板右上角状态标', content: '当前画板所属支柱编号与标本数量', rule: '静态中性胶囊，不闪烁不遮挡正文' },
    ],
    conventionsTitle: '画布空间交互约定',
    conventions: [
      { label: '平移与滚动', spec: '支持触控板横向滑动、鼠标滚轮及按住空白画布拖拽平移；点击按钮与表格文字时不误触拖拽' },
      { label: '模式记忆', spec: '支持一键在「全景四画板并排」与「通栏长卷连读」之间切换，适应宽屏大显示器与笔记本单屏' },
    ],
    specialModeTitle: '投屏演示增强档：评审会大屏远距阅读',
    specialModeSubtitle: '面向会议室投屏与多人围观评审，一键切至「通栏长卷 + 100% 原寸 + 浅色纸感画板」。',
    specialModeRows: [
      { label: '推荐组合', spec: '通栏长卷连读 + 100% 比例 + 浅色白纸画板，3 米外依然清晰可读' },
    ],
    palettes: {
      primary: [
        { name: '画布电光蓝', cssVar: '--canvas-accent', lightHex: '#2563EB', darkHex: '#60A5FA', use: '选中画板高亮框、当前定位锚点', contrast: '>= 5.4:1' },
        { name: '并行紫罗兰', cssVar: '--canvas-parallel', lightHex: '#6D28D9', darkHex: '#A78BFA', use: '多框架并行连接标识', contrast: '>= 5.2:1' },
      ],
      neutral: [
        { name: '画布点阵底', cssVar: '--canvas-bg', lightHex: '#E9EDF3', darkHex: '#080A0E', use: '衬托白色规范画板的低饱和工作室底色', contrast: '画板边界分明' },
        { name: '画板纸面', cssVar: '--canvas-paper', lightHex: '#FFFFFF', darkHex: '#141820', use: '独立规范画板承载底面', contrast: '14.5:1' },
      ],
      semantic: [
        { name: '运行健康绿', cssVar: '--ok', lightHex: '#16A34A', darkHex: '#4ADE80', softLightHex: '#DCFCE7', softDarkHex: '#132A1C', use: '已对齐节点', contrast: '>= 5.1:1' },
        { name: '偏离建议琥珀', cssVar: '--warn', lightHex: '#D97706', darkHex: '#FBBF24', softLightHex: '#FEF3C7', softDarkHex: '#2D200E', use: '宽松模式规劝提示', contrast: '>= 5.0:1' },
      ],
      dedicated: [
        { name: '参考辅助线', cssVar: '--canvas-guide', lightHex: '#0284C7', darkHex: '#38BDF8', use: '对齐标尺与跳转高亮', contrast: '>= 4.8:1' },
      ],
    },
    statusTableTitle: '画布节点与规劝状态对照',
    statusMappings: [
      { label: '已对齐基线', tone: 'ok', tokenName: '成功绿 · 浅底', meaning: '画板与线上正式实现一致', rule: '常规态' },
      { label: '规劝建议', tone: 'warn', tokenName: '提醒橙 · 浅底', meaning: '宽松模式下检测到局部重构差异，仅提示不阻断', rule: '非阻断引导' },
    ],
    statusNote: '宽松模式下框架状态仅作审美引导与差异透明化记录，不阻断创新探索。',
    brandNote: '与主框架共享左上角标识，并标注「全屏规范画布」工作模式胶囊。',
    typeScale: [
      { role: '画板悬浮大标', sizeWeight: '16 / 650', lineHeight: '行高 22', sample: '00 交互原则与信息架构', px: 16, weight: 650 },
      { role: '画板内主标题', sizeWeight: '26 / 700', lineHeight: '行高 34', sample: '交互原则与信息架构', px: 26, weight: 700 },
    ],
    typeFootnote: '窄屏自动切换为单列纵向流式布局，保持原字号不缩放。',
    spacingScale: [8, 16, 24, 28, 36],
    spacingRule: '画板外边距 24–28px · 画板内边距 28–32px · 并排画板间距 28px',
    radii: [
      { px: '8px', target: '悬浮工具按钮', radius: 8 },
      { px: '14px', target: '独立规范画板', radius: 14 },
    ],
    elevations: [
      { name: '画板纸面轻影', spec: '1px 描边 + 0 4 20 6% 柔和纸张层次', kind: 'flat' },
    ],
    codeMapTitle: '画布容器组件对应表',
    codeMappings: [
      { pattern: '全屏规范画布', component: 'FrameworkFullscreenCanvas', rule: '支持 board（四画板横向并排）与 scroll（通栏长卷连读）双模式切换' },
    ],
  },
};
