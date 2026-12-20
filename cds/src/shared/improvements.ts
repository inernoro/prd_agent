/**
 * Public CDS experience reports. Keep the vocabulary closed: these summaries
 * are visible to console members, unlike raw evidence, logs and deployments.
 * The schema and acceptance rules are versioned with the published numbers.
 */
export const improvementScopes = {
  opening: ['页面打开', '直达与首次可用', '从打开链接到首批内容可操作。固定入口、内容量和缓存状态，冷开与再次打开分开记录。'],
  interaction: ['操作响应', '点击、详情与日志', '从点击起分段计时。首次反馈、数据与界面同时可用、日志出现各记一项，避免把提示当作完成。'],
  preview: ['推送到预览', '目标版本可用', '用相同提交串联推送、排队、构建和预览。在浏览器看到新版且确认版本后才算完成。'],
  build: ['构建', '排队与执行', '区分排队和实际构建。固定项目、构建配置和缓存条件，记录每笔任务的终态。'],
  image: ['镜像', '核验、拉取与恢复', '按部署去重，核对版本冲突时的轮数、拉取次数和旧服务状态。正确制品到达后仍需完成全部核验。'],
  release: ['发布', '正式可用与主控切换', '分别测量正式发布和主控更新。以健康检查通过且浏览器确认目标版本为终点，记录失败与恢复。'],
  reliability: ['可靠性', '入口和操作失败', '按入口记录失败、超时和提前停止，复测另记。一次访问可以包含多个失败请求。'],
  resources: ['资源', '主机负载与数据库', '固定并发、机器规格、数据量和时间窗口，分别核对处理器、内存、磁盘与数据库读取量。负载均值不等于 CPU 使用率。'],
} as const;
export type ImprovementScope = keyof typeof improvementScopes;

export const improvementMetrics = {
  design: ['设计直达', 'ms', 2000], branch: ['分支列表', 'ms'], openPaint: ['首次反馈', 'ms', 200],
  visible: ['首卡显示', 'ms'], actionable: ['首卡可点击', 'ms', 2000], deferred: ['暂缓审批提示', '次'],
  data: ['详情取数', 'ms'], usable: ['详情可用', 'ms', 1500], chain: ['点击至日志出现', 'ms'],
  projects: ['项目列表就绪', 'ms'], detailReady: ['点击至详情就绪', 'ms', 1500], logReady: ['点击至日志就绪', 'ms'],
  releaseCheck: ['发布至平台健康检查通过', 'ms'],
  preview: ['推送至预览可用', 'ms'], queue: ['等待构建', 'ms'], build: ['执行构建', 'ms'],
  rounds: ['核验轮数', '轮', 2], pulls: ['拉取请求', '次'], unsafe: ['误启动', '次', 0],
  replaced: ['旧服务被替换', '次', 0], recovery: ['恢复至全部通过', 'ms'], verdictTime: ['看到冲突终态', 'ms'],
  release: ['发布至正式可用', 'ms'], control: ['更新至主控可用', 'ms'],
  codeToMain: ['代码推送至主站新页可用', 'ms'], toMerge: ['推送至合并', 'ms'], toRequest: ['合并至请求更新', 'ms'],
  imageWire: ['设计预览图总传输量', 'KiB'], imageRequests: ['预览图请求总数', '次'], outside: ['屏外预览图请求', '次'],
  elapsed: ['主控总耗时', 'ms'], drain: ['等待部署排空', 'ms'], prepare: ['执行更新（扣除排空）', 'ms'], handoff: ['交接至就绪', 'ms'],
  asset400: ['列表脚本原地址 400', '次', 0], retryScript: ['备用脚本请求', '次'],
  reload: ['发生重载的访问', '次', 0], unread: ['未读到日志', '次', 0],
  overridden: ['手选页签被切走', '次', 0], cancelledRead: ['切走时读取被取消', '次', 0], vanished: ['已显示的日志消失', '次', 0],
  covered: ['授权按钮被浮窗遮挡的访问', '次', 0], cannotDefer: ['稍后处理无法点击的访问', '次', 0],
  navigationErrors: ['页面导航失败', '次', 0], httpErrors: ['HTTP 错误响应', '次', 0],
  cpu: ['CPU 使用率', '%'], memory: ['内存使用率', '%'], disk: ['磁盘使用率', '%'],
  requestStart: ['发出请求前等待', 'ms'], firstByte: ['发出至首字节', 'ms'],
  app: ['服务端处理', 'ms'], resource: ['完整请求', 'ms'], decoded: ['解压后大小', 'KiB'],
  reads: ['数据库读取批次', '次'], readTime: ['累计读取', 'ms'], documents: ['读取文档', '条'],
  noClick: ['未发出点击', '次', 0], noMarker: ['点击后未检测到就绪', '次', 0],
} as const;
export type ImprovementMetric = keyof typeof improvementMetrics;
export function isTotalMetric(metric: ImprovementMetric): boolean {
  const unit = improvementMetrics[metric][1];
  return unit === '次' || unit === '轮' || unit === '条' || metric === 'imageWire';
}

export const improvementSources = {
  ci: 'GitHub Actions', chromium: '主站浏览器实测', daily: '日常用户', release: '部署记录', replay: '隔离回放', host: '主机采样',
  diagnostic: '浏览器测量诊断', database: '主控数据库计量',
} as const;
export type ImprovementSource = keyof typeof improvementSources;
type Scenario = {
  title: string;
  scope: ImprovementScope;
  metrics: readonly ImprovementMetric[];
  sources: readonly ImprovementSource[];
  next: string;
};
const branchMetrics = ['branch', 'openPaint', 'data', 'usable', 'chain'] as const;
const requestMetrics = ['requestStart', 'firstByte', 'app', 'resource', 'decoded'] as const;
export const improvementScenarios = {
  design: { title: '设计直达', scope: 'opening', metrics: ['design'], sources: ['chromium', 'daily'],
    next: '区分首次请求前的等待、列表返回和首批卡片出现。首卡显示时可能有弹窗遮挡，可点击时间另测。' },
  designAccess: { title: '设计首卡可操作', scope: 'opening', metrics: ['visible', 'actionable', 'deferred'], sources: ['chromium'],
    next: '从直达链接到首卡显示，再确认首卡可点击。包含核对收件箱、暂缓审批提示和浏览器命中检查的用时。审批状态保持不变。' },
  designCold: { title: '主控重启后首次打开设计', scope: 'opening', metrics: ['design'], sources: ['chromium'],
    next: '单列首次访问，超时上限 30 秒。后续请求命中缓存，不能替代首次访问。' },
  designRequest: { title: '设计首屏请求', scope: 'opening', metrics: requestMetrics, sources: ['chromium'],
    next: '取浏览器首个成功的工作区摘要请求，对照资源计时、服务端计时和解压后字节。首字节等待包含服务端处理，不能相加。' },
  designPictures: { title: '设计首屏图片', scope: 'opening', metrics: ['imageWire', 'imageRequests', 'outside'], sources: ['chromium'],
    next: '从直达起观察至少 5 秒并确认首卡可操作，不滚动页面。按整批合计传输量和请求数，区分未进入视口的图片。另测滚动后是否能看到图片。' },
  dailyProjects: { title: '日常 · 项目列表直达', scope: 'opening', metrics: ['projects'], sources: ['daily'],
    next: '从完整导航到项目列表就绪。按客户端版本配对，区分等待、提前离开和页面隐藏。' },
  dailyBranches: { title: '日常 · 分支列表直达', scope: 'opening', metrics: ['branch'], sources: ['daily'],
    next: '单独检查直达与站内切换，保留离开、切到后台和缺少终态的访问。' },
  dailyDesign: { title: '日常 · 设计直达', scope: 'opening', metrics: ['design'], sources: ['daily'],
    next: '从完整导航到设计页就绪，按客户端版本和访问编号配对。日常访问和受控浏览器分开跟踪。' },
  branch: { title: '分支点击', scope: 'interaction', metrics: branchMetrics, sources: ['chromium'],
    next: '把首次反馈和日志出现对照，检查客户端忙碌与连接排队。' },
  branchDetail: { title: '分支卡片至详情可用', scope: 'interaction', metrics: ['branch', 'openPaint', 'data', 'usable'], sources: ['chromium'],
    next: '只看详情前的步骤。首个详情请求和可交互界面都到达才算可用。后续日志超时保留在完整的分支点击记录里。' },
  constrained: { title: '分支点击 · 受限浏览器', scope: 'interaction', metrics: branchMetrics, sources: ['chromium'],
    next: '在 HTTP/1.1 和客户端四倍降速下复测，检查事件流占用与页面绘制。' },
  branchRequest: { title: '详情请求', scope: 'interaction', metrics: requestMetrics, sources: ['chromium'],
    next: '取点击后的首个详情 GET。先对照发出前的等待和服务端处理，再看完整请求与界面可用之间的间隔。' },
  constrainedRequest: { title: '详情请求 · 受限浏览器', scope: 'interaction', metrics: requestMetrics, sources: ['chromium'],
    next: '固定 HTTP/1.1、四倍降速和前后台标签数。排查事件流占用连接。发出前等待还包括连接和调度，无法单独归因给事件流。' },
  dailyDetail: { title: '日常 · 分支详情点击', scope: 'interaction', metrics: ['detailReady'], sources: ['daily'],
    next: '从点击到详情就绪。复核长任务、首个请求和放弃率，另用受控浏览器核对反馈与日志。' },
  dailyLogs: { title: '日常 · 系统日志点击', scope: 'interaction', metrics: ['logReady'], sources: ['daily'],
    next: '只计本次点击到日志就绪。分支卡片到日志的全程另测。' },
  preview: { title: '推送到预览', scope: 'preview', metrics: ['preview'], sources: ['release'],
    next: '按同一提交核对浏览器看到的版本和完整等候时间。' },
  build: { title: '构建任务', scope: 'build', metrics: ['queue', 'build'], sources: ['release'],
    next: '分别检查排队、缓存命中与执行环境。' },
  candidate: { title: 'CDS 候选镜像构建', scope: 'build', metrics: ['queue', 'build'], sources: ['ci'],
    next: '按原始执行轮次核对候选构建任务。排队从创建至开始，执行从开始至结束，不含后续发布。' },
  conflict: { title: '镜像版本冲突', scope: 'image', metrics: ['rounds', 'pulls', 'unsafe', 'replaced'], sources: ['release', 'replay'],
    next: '在主站同类冲突中复核停止重试、保留旧服务和正确制品恢复。' },
  verdict: { title: '冲突提示等待', scope: 'image', metrics: ['verdictTime', 'rounds', 'pulls'], sources: ['replay'],
    next: '保持镜像始终不匹配，按实际时钟等待浏览器显示拒绝或超时。完成指已看到失败终态。此场景不计入部署成功率或上线提速。' },
  recovery: { title: '镜像缓存恢复', scope: 'image', metrics: ['recovery'], sources: ['release', 'replay'],
    next: '核对正确制品到达后的全部核验、健康检查与部署状态。' },
  release: { title: '正式发布', scope: 'release', metrics: ['release'], sources: ['release'],
    next: '核实正式入口、健康检查、目标版本和回滚记录。' },
  releaseHealth: { title: '正式发布 · 平台健康检查', scope: 'release', metrics: ['releaseCheck'], sources: ['release'],
    next: '按正式发布编号去重，从开始至平台检查通过，保留检查前失败的发布。公开入口与运行版本仍需单独确认。' },
  control: { title: '主控更新', scope: 'release', metrics: ['control'], sources: ['release'],
    next: '核对排空耗时、存量连接恢复和浏览器看到的版本。' },
  codeToMain: { title: '主控代码推送至主站', scope: 'release', metrics: ['codeToMain', 'toMerge', 'toRequest', 'control'], sources: ['release'],
    next: '从最终代码开始推送，到新标签页加载目标主控版本。含评审、自动检查和等待更新的时间。项目预览和业务正式发布分别验收。' },
  handoff: { title: '主控更新分段', scope: 'release', metrics: ['elapsed', 'drain', 'prepare', 'handoff'], sources: ['release'],
    next: '按更新记录核对排空、执行和交接。若排空占比高，查重叠的部署和阻塞阶段。主控就绪后还需单独验收浏览器。' },
  routeScript: { title: '分支脚本与操作恢复', scope: 'reliability', metrics: ['asset400', 'retryScript', 'reload', 'unread'], sources: ['chromium', 'replay'],
    next: '从列表点开分支详情并读取系统日志。检查脚本重试后是否重载页面。隔离回放让原脚本持续返回 400，主站仅记录自然请求。' },
  tabContinuity: { title: '主控更新后继续使用旧页', scope: 'reliability', metrics: ['reload', 'unread', 'chain'], sources: ['release'],
    next: '用更新前已打开的分支列表，在切换后直接点详情和系统日志。核对页面重载、未读到日志和成功操作用时。版本号为更新目标。' },
  approvalFocus: { title: '授权弹窗可操作性', scope: 'reliability', metrics: ['covered', 'cannotDefer'], sources: ['chromium'],
    next: '让项目提醒和运维申请同时出现，分别检查手机和桌面。核对每个操作按钮的中心位置，并检测“稍后处理”能否点击。按访问计数，不代替用户做审批决定。' },
  logChoice: { title: '系统日志选中状态', scope: 'reliability', metrics: ['overridden', 'cancelledRead', 'vanished'], sources: ['chromium'],
    next: '在失败分支手选系统日志。按正常顺序、详情晚到且日志在途、日志先显示三种顺序核对。只在测试浏览器控制请求顺序，确认最终页签和内容。' },
  designEntry: { title: '设计入口', scope: 'reliability', metrics: ['navigationErrors', 'httpErrors'], sources: ['chromium'],
    next: '按时间窗核对浏览器、网关与应用记录，复测相同入口。' },
  branchEntry: { title: '分支入口与日志', scope: 'reliability', metrics: ['navigationErrors', 'httpErrors'], sources: ['chromium'],
    next: '区分页面导航失败和日志超时，核对网关与应用记录。' },
  instrument: { title: '测量中断排查', scope: 'reliability', metrics: ['noClick', 'noMarker', 'httpErrors'], sources: ['diagnostic'],
    next: '检查授权提示是否遮挡页面，按可访问名称定位带角标的按钮。单列脚本超时，另行确认用户能否点击和看到内容。' },
  host: { title: '主机占用 · 每 10 分钟', scope: 'resources', metrics: ['cpu', 'memory', 'disk'], sources: ['host'],
    next: '按每 10 分钟的汇总值观察，跨版本不归因。对齐业务量与并发后再比较。' },
  library: { title: '设计库首次读取', scope: 'resources', metrics: ['readTime', 'reads', 'documents'], sources: ['database'],
    next: '主控重启后首次直达设计，核实摘要行数一致、读表计量完整。读表累计用时与页面打开耗时分别看。' },
} as const satisfies Record<string, Scenario>;
export type ImprovementScenario = keyof typeof improvementScenarios;

export const improvementChanges = {
  baseline: '基线采样', check: '同场景复测', conflict: '限制重复核验，正确回执唤醒',
  detail: '提前读取详情，拆分侧栏加载', logs: '分离日志等候与事件流',
  opening: '按需读取首批内容', feedback: '先给点击反馈，再展开详情',
  batching: '合并分批读取', splitting: '拆分加载', reuse: '复用缓存', scheduling: '调整排队与并发',
  incident: '保留异常批次', recovery: '核对正确制品恢复', rollout: '主控版本切换',
  asset: '隔离页面脚本与子面板的共享依赖',
  selection: '保留手动选择的页签',
  foreground: '授权浮窗在有模态对话框时暂时收起',
  dialog: '检查授权提示遮挡', label: '校正带角标的按钮定位', request: '核对请求与服务端耗时',
} as const;
export type ImprovementChange = keyof typeof improvementChanges;

export interface ImprovementMeasure {
  metric: ImprovementMetric;
  n: number;
  /** A single observation, or nearest rank P50 and P95 for >= 100 observations. */
  value?: number;
  p50?: number;
  p95?: number;
  over5s?: number;
}
export interface ImprovementSample {
  source: ImprovementSource;
  /** Epoch milliseconds. Half-open window. Missing release means multiple or unconfirmed builds. */
  from: number;
  to: number;
  release: string | null;
  /** SHA-256 of the evidence file, collection script and fixed test conditions, respectively. */
  evidence: string;
  script: string;
  profile: string;
  /** Number of cards on fixed-load pages, otherwise null. */
  cards: number | null;
  completed: number;
  failed: number;
  timedOut: number;
  abandoned: number;
  hidden: number;
  missingStart: number;
  pending: number;
  stopped: boolean;
  /** Request-level errors include failures in otherwise successful journeys. */
  httpErrors: number | null;
  measures: ImprovementMeasure[];
}
export interface ImprovementInput {
  schema: 1;
  scenario: ImprovementScenario;
  change: ImprovementChange;
  before?: ImprovementSample;
  after: ImprovementSample;
}
export interface ImprovementRecord extends ImprovementInput {
  revision: number;
  publishedAt: number;
  digest: string;
}
export const improvementPageSize = 24;
export interface ImprovementPage {
  revision: number;
  latest: ImprovementRecord[];
  records: ImprovementRecord[];
  nextBefore: number | null;
}
export interface ImprovementReceipt { record: ImprovementRecord; reused: boolean }
export type ImprovementAccess = 'read' | 'publish';

export function attempts(row: ImprovementSample): number {
  return row.completed + row.failed + row.timedOut + row.abandoned + row.hidden + row.missingStart + row.pending;
}


// Pick known fields in a stable order before signing or storing anything.
// Reject unknown data at import instead of silently stripping fields from a private file.
type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const only = (v: Fields, names: string[]) => Object.keys(v).every(k => names.includes(k));
const named = <T extends object>(v: unknown, table: T): v is Extract<keyof T, string> =>
  typeof v === 'string' && Object.hasOwn(table, v);
const count = (n: unknown, max = 1_000_000_000): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= max;
const sha256 = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const stamp = (n: unknown): n is number => count(n, 8_640_000_000_000_000) && n > 0;

function measure(v: unknown, key: ImprovementMetric, done: number, total: number): ImprovementMeasure | null {
  if (!isObject(v) || !only(v, ['metric', 'n', 'value', 'p50', 'p95', 'over5s']) || v.metric !== key || !count(v.n, total)) return null;
  const { n, value, p50, p95, over5s } = v;
  const unit = improvementMetrics[key][1];
  if (isTotalMetric(key)) {
    if (!n && key !== 'httpErrors' && Object.keys(v).length === 2) return { metric: key, n };
    if (!count(value) || n !== total || Object.keys(v).length !== 3) return null;
    if (['unsafe', 'replaced', 'navigationErrors', 'noMarker', 'noClick', 'deferred'].includes(key) && value > total) return null;
    return { metric: key, n, value };
  }
  // Non-terminal or failed operations are never invented as zero-duration observations.
  if (n > done) return null;
  const m: ImprovementMeasure = { metric: key, n };
  if (unit === 'ms') {
    if (!count(over5s, n)) return null;
    m.over5s = over5s;
  } else if (Object.hasOwn(v, 'over5s')) return null;
  const valid = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0
    && x <= (unit === '%' ? 100 : 31_536_000_000);
  if (n === 1) {
    if (!valid(value) || (m.over5s !== undefined && m.over5s !== Number(value > 5000))) return null;
    m.value = value;
  } else if (n >= 100) {
    if (!valid(p50) || !valid(p95) || p95 < p50) return null;
    if (m.over5s !== undefined) {
      const slow = (q: number) => n - m.over5s! < Math.ceil(q * n);
      if ((p50 > 5000) !== slow(.5) || (p95 > 5000) !== slow(.95)) return null;
    }
    m.p50 = p50;
    m.p95 = p95;
  }
  return Object.keys(m).length === Object.keys(v).length ? m : null;
}

function sample(v: unknown, scenario: ImprovementScenario, now: number): ImprovementSample | null {
  if (!isObject(v)) return null;
  const spec: Scenario = improvementScenarios[scenario];
  const { source, from, to, release, evidence, script, profile, cards, completed, failed, timedOut,
    abandoned, hidden, missingStart, pending, stopped, httpErrors, measures } = v;
  if (!named(source, improvementSources) || !spec.sources.includes(source)
    || !stamp(from) || !stamp(to) || to <= from || to > now
    || !(release === null || (typeof release === 'string' && /^[a-f0-9]{40}$/.test(release)))
    || !sha256(evidence) || !sha256(script) || !sha256(profile)
    || !(cards === null || (count(cards) && cards > 0))
    || !count(completed) || !count(failed) || !count(timedOut) || !count(abandoned)
    || !count(hidden) || !count(missingStart) || !count(pending) || !(count(httpErrors) || (httpErrors === null && source !== 'chromium'))
    || typeof stopped !== 'boolean' || !Array.isArray(measures) || measures.length !== spec.metrics.length) return null;
  const row: ImprovementSample = { source, from, to, release, evidence, script, profile, cards, completed,
    failed, timedOut, abandoned, hidden, missingStart, pending, stopped, httpErrors, measures: [] };
  const total = attempts(row);
  if (Object.keys(v).length !== Object.keys(row).length || !total || !count(total)) return null;
  for (const key of spec.metrics) {
    const m = measure(measures.find(x => x?.metric === key), key, completed, total);
    if (!m || (key === 'httpErrors' && m.value !== httpErrors)
      || (key === 'navigationErrors' && m.value! > failed + timedOut)) return null;
    row.measures.push(m);
  }
  if (scenario === 'designAccess') {
    const [visible, actionable, deferred] = row.measures;
    if (!deferred.n || actionable.n !== completed || visible.n !== completed
      || (actionable.over5s ?? 0) < (visible.over5s ?? 0)
      || (['p50', 'p95', 'value'] as const).some(key => (actionable[key] ?? 0) < (visible[key] ?? 0))) return null;
  }
  if (scenario === 'branchDetail') {
    const [, , data, usable] = row.measures;
    if (row.measures.some(m => m.n !== completed) || usable.over5s! < data.over5s! ||
      (['p50', 'p95', 'value'] as const).some(key => (usable[key] ?? 0) < (data[key] ?? 0))) return null;
  }
  if (scenario === 'instrument' && (row.measures[0].value ?? 0) + (row.measures[1].value ?? 0) > failed + timedOut) return null;
  if (scenario === 'handoff' || scenario === 'codeToMain') {
    if (!release || !completed || row.measures.some(m => m.n !== completed)) return null;
    // For one release the stages must add up. Quantiles across releases are not additive.
    if (completed === 1 && row.measures[0].value !== row.measures.slice(1).reduce((ms, m) => ms + m.value!, 0)) return null;
  }
  if (scenario === 'routeScript') {
    const [errors, , reload, unread] = row.measures;
    if (row.measures.some(m => m.n !== total) || reload.value! > total || unread.value !== failed + timedOut ||
      (httpErrors !== null && errors.value! > httpErrors)) return null;
  }
  if (scenario === 'tabContinuity') {
    const [reload, unread, elapsed] = row.measures;
    if (!release || reload.n !== total || reload.value! > total || unread.n !== total ||
      unread.value !== failed + timedOut || elapsed.n !== completed) return null;
  }
  if (scenario === 'approvalFocus') {
    const [covered, cannotDefer] = row.measures;
    if (!release || row.measures.some(m => m.n !== total || m.value! > failed + timedOut)
      || covered.value! + cannotDefer.value! < failed) return null;
  }
  if (scenario === 'logChoice') {
    const [override, cancelled, vanished] = row.measures;
    if (row.measures.some(m => m.n !== total) || override.value! > failed + timedOut ||
      cancelled.value! + vanished.value! > override.value!) return null;
  }
  if (scenario === 'designPictures') {
    const [wire, requests, outside] = row.measures;
    if (row.measures.some(m => m.n !== total) || outside.value! > requests.value! || (!requests.value && wire.value)) return null;
  }
  return row;
}

export function readImprovement(v: unknown, now = Date.now()): ImprovementInput | null {
  if (!isObject(v) || !only(v, ['schema', 'scenario', 'change', 'before', 'after']) || v.schema !== 1
    || !named(v.scenario, improvementScenarios) || !named(v.change, improvementChanges)) return null;
  const { scenario, change } = v;
  const after = sample(v.after, scenario, now);
  if (!after) return null;
  if (!Object.hasOwn(v, 'before')) return { schema: 1, scenario, change, after };
  const before = sample(v.before, scenario, now);
  if (!before || before.evidence === after.evidence) return null;
  return { schema: 1, scenario, change, before, after };
}


export const improvementVerdicts = {
  stopped: '提前停止', failed: '存在失败', regressed: '有退化', verify: '待复核',
  missing: '缺少对照', observed: '小样本观察', target: '阶段达标', improved: '有所改善', unchanged: '持平',
} as const;
export type ImprovementVerdict = keyof typeof improvementVerdicts;
export interface ImprovementComparison {
  metric: ImprovementMetric;
  before?: ImprovementMeasure;
  after: ImprovementMeasure;
  /** Negative means lower. Never derive a speed ratio from counts, percentages, or incomplete windows. */
  delta?: number;
  speed?: number;
  goal?: number;
}
export interface ImprovementAssessment {
  verdict: ImprovementVerdict;
  reason: string;
  comparable: boolean;
  rows: ImprovementComparison[];
}
const smallSample = '有效样本不足 100 次';
function limitation(row: ImprovementInput): string {
  const { before, after } = row;
  if (after.stopped || before?.stopped) return '包含提前停止的批次，单独保留失败记录';
  if (!before) return '只有单侧证据，需要同场景对照';
  if (before.source !== after.source) return '证据来源不同，分别展示两边的观察值';
  if (after.source === 'daily') return '日常使用的环境和负载不固定，仅供观察';
  if (!before.release || !after.release || before.release === after.release) return '没有两个已确认的不同版本';
  if (row.scenario === 'conflict') return '核验次数不能换算部署速度';
  if (before.completed !== attempts(before) || after.completed !== attempts(after)) return '有未完成操作，不能只比较成功的访问';
  if (after.httpErrors) return '操作已完成，仍有 HTTP 请求错误';
  if (before.httpErrors) return '对照批次含错误响应，需先确认业务完整性';
  if (row.scenario === 'designAccess' && before.measures[2].value !== after.measures[2].value) return '审批提示出现次数不同';
  if (row.scenario === 'library' && (!after.measures[2].n || after.measures[2].value !== before.measures[2].value))
    return '数据库读取文档数不同或未确认';
  if (before.script !== after.script || before.profile !== after.profile) return '采集脚本或测试条件不同';
  if (before.cards !== after.cards || (after.source === 'chromium' && after.cards === null)) return '页面内容量不同或未确认';
  // Paired controller trials share a single registered experiment window.
  const paired = (row.scenario === 'recovery' || row.scenario === 'verdict') && after.source === 'replay'
    && after.from === before.from && after.to === before.to;
  if (before.to > after.from && !paired) return '前后窗口重叠或顺序不符';
  if (before.completed !== after.completed) return '两边操作数不同';
  if (after.measures.some((x, i) => x.n < 100 || before.measures[i].n < 100)) return smallSample;
  if (after.measures.some((x, i) => x.n !== after.completed || before.measures[i].n !== before.completed)) return '有操作缺少部分时点';
  return '';
}

export function assessImprovement(row: ImprovementInput): ImprovementAssessment {
  const { before, after, scenario } = row;
  const reason = limitation(row);
  const rows = after.measures.map((m, i): ImprovementComparison => {
    const old = before?.measures[i];
    const [, unit, goal] = improvementMetrics[m.metric];
    const pair: ImprovementComparison = { metric: m.metric, before: old, after: m, goal };
    if (!reason && old?.p95 !== undefined && m.p95 !== undefined) {
      pair.delta = m.p95 - old.p95;
      if (unit === 'ms' && old.p95 > 0 && m.p95 > 0) pair.speed = old.p95 / m.p95;
    }
    return pair;
  });
  const result = (verdict: ImprovementVerdict, note: string): ImprovementAssessment => ({
    rows, verdict, reason: note, comparable: !reason && rows.some(x => x.delta !== undefined),
  });
  if (scenario === 'instrument') return result(after.stopped ? 'stopped' : 'verify',
    '测量过程单列，脚本超时不能直接视为真实用户操作失败');
  if (after.stopped) return result('stopped', reason);
  if (scenario === 'conflict') {
    if (rows.some(m => (m.metric === 'unsafe' || m.metric === 'replaced') && (m.after.value ?? 0) > 0))
      return result('failed', '检测到误启动或旧服务被替换');
    return result('verify', after.source === 'replay' ? '隔离回放可核对次数，仍需同类主站部署复核' : '次数不代表部署速度，需核对新制品到达后的恢复');
  }
  if (after.failed || after.timedOut) return result('failed', '有失败或超时，需先核对未完成的操作');
  if (scenario === 'tabContinuity' && after.measures[0].value)
    return result('failed', '主控更新后旧页发生重载，需核对操作是否中断');
  if (after.completed !== attempts(after)) return result('verify', '存在放弃、隐藏、缺少开始或未结操作');
  if (!before) return result('missing', reason);
  if (reason) return result(reason === smallSample ? 'observed' : 'verify', reason);
  if (rows.some(m => (m.delta ?? 0) > 0)) return result('regressed', '部分指标 P95 升高，需复查退化项');
  if (after.source === 'replay') return result('verify', '隔离回放结果，仍需主站复核');
  if (!rows.some(x => x.delta !== undefined)) return result('verify', '仅有次数记录，不计算速度倍数');
  const targets = rows.filter(x => x.goal !== undefined);
  if (targets.length && targets.every(x => x.after.p95 !== undefined && x.after.p95 <= x.goal!))
    return result('target', '已达到本场景的阶段目标，仍需跟踪日常体验');
  return rows.some(m => (m.delta ?? 0) < 0) ? result('improved', 'P95 下降，持续跟踪下一批操作')
    : result('unchanged', 'P95 持平，继续核对长尾和失败');
}
