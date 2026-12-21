/**
 * 持续优化 · 项目性能。
 *
 * 部门速度标准、证据等级与分类规则只在这里定义一次，后端汇总与前端展示共用。
 * 规则用结构化特征（方法、接口类型、响应特征）判定，不解析自由文本。
 */

export const perfCategoryKeys = ['login', 'page', 'list', 'detail', 'search', 'submit', 'download', 'export', 'stream'] as const;
export type PerfCategoryKey = typeof perfCategoryKeys[number];

export interface PerfCategory {
  key: PerfCategoryKey;
  name: string;
  thresholdMs: number;
  /** 计时起点 → 终点，写给人看的口径。 */
  span: string;
}

export const PERF_STANDARD_VERSION = 'v1.2';
export const perfCategories: readonly PerfCategory[] = [
  { key: 'login', name: '登录', thresholdMs: 1500, span: '点击登录 → 首页主内容可见' },
  { key: 'page', name: '页面显示', thresholdMs: 2500, span: '路由切换 → 主内容可见' },
  { key: 'list', name: '列表加载', thresholdMs: 500, span: '发出请求 → 首屏数据返回' },
  { key: 'detail', name: '详情查询', thresholdMs: 300, span: '发出请求 → 单条数据返回' },
  { key: 'search', name: '搜索', thresholdMs: 800, span: '停止输入 → 结果返回' },
  { key: 'submit', name: '交互提交', thresholdMs: 400, span: '点击保存或提交 → 接口完成' },
  { key: 'download', name: '即时下载', thresholdMs: 5000, span: '点击 → 文件落地（10 MB 以内）' },
  { key: 'export', name: '后台导出', thresholdMs: 60000, span: '受理 → 任务完成并通知' },
  { key: 'stream', name: '流式生成', thresholdMs: 1500, span: '发送 → 首个内容可见' },
];
export const perfCategory = (key: PerfCategoryKey): PerfCategory => perfCategories.find(c => c.key === key)!;
export const isPerfCategory = (value: unknown): value is PerfCategoryKey =>
  typeof value === 'string' && (perfCategoryKeys as readonly string[]).includes(value);

/** 证据等级：只有 L2 起计入达标率。 */
export const perfLevels = [
  { level: 0, name: '未测' },
  { level: 1, name: '智能体自报' },
  { level: 2, name: '独立复测' },
  { level: 3, name: '发布后验证' },
  { level: 4, name: '持续监控' },
] as const;
export type PerfLevel = 0 | 1 | 2 | 3 | 4;
export const PERF_COUNTED_LEVEL = 2;

export const perfTraits = ['stream', 'attachment', 'async-job', 'collection', 'single', 'keyword', 'auth'] as const;
export type PerfTrait = typeof perfTraits[number];
export type PerfMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'PAGE';

export interface PerfRule {
  id: string;
  when: string;
  category: PerfCategoryKey;
}
/** 自上而下，首条命中。 */
export const perfRules: readonly PerfRule[] = [
  { id: 'R1', when: '登录链路（带 auth 特征）', category: 'login' },
  { id: 'R2', when: '响应为 text/event-stream', category: 'stream' },
  { id: 'R3', when: '响应带 attachment 且同步等待', category: 'download' },
  { id: 'R4', when: '返回任务号，前端轮询进度或等通知', category: 'export' },
  { id: 'R5', when: '前端路由切换（页面级）', category: 'page' },
  { id: 'R6', when: 'GET 带关键词参数且来自输入框', category: 'search' },
  { id: 'R7', when: 'GET 返回数组或分页对象', category: 'list' },
  { id: 'R8', when: 'GET 返回单个对象', category: 'detail' },
  { id: 'R9', when: 'POST / PUT / PATCH / DELETE 由按钮触发', category: 'submit' },
];

export function classifyPerf(method: PerfMethod, traits: readonly PerfTrait[]): { category: PerfCategoryKey; rule: string } | null {
  const has = (t: PerfTrait) => traits.includes(t);
  const hit = (id: string) => ({ category: perfRules.find(r => r.id === id)!.category, rule: id });
  if (has('auth')) return hit('R1');
  if (has('stream')) return hit('R2');
  if (has('attachment')) return hit('R3');
  if (has('async-job')) return hit('R4');
  if (method === 'PAGE') return hit('R5');
  if (method === 'GET') {
    if (has('keyword')) return hit('R6');
    if (has('collection')) return hit('R7');
    if (has('single')) return hit('R8');
    return null;
  }
  return hit('R9');
}

export interface PerfCodeRefs {
  route?: string;
  backend?: string;
  data?: string;
  frontend?: string;
  page?: string;
}

export interface PerfMeasurementInput {
  method: PerfMethod;
  path: string;
  /** 带真实参数、可直接请求的路径，供 CDS 复测。 */
  samplePath?: string;
  traits?: PerfTrait[];
  /** 提交方给出的分类；与规则判定不同时记为争议。 */
  category?: PerfCategoryKey;
  samples?: number[];
  p50?: number;
  p75?: number;
  p95?: number;
  n?: number;
  code?: PerfCodeRefs;
  note?: string;
}

export interface PerfSnapshotInput {
  label?: string;
  commitSha?: string;
  branch?: string;
  measurements: PerfMeasurementInput[];
}

export interface PerfMeasurement extends Required<Pick<PerfMeasurementInput, 'method' | 'path'>> {
  key: string;
  samplePath?: string;
  traits: PerfTrait[];
  category?: PerfCategoryKey;
  p50: number;
  p75: number;
  p95: number;
  n: number;
  failed?: number;
  code?: PerfCodeRefs;
  note?: string;
}

export interface PerfSnapshot {
  id: string;
  at: number;
  label: string;
  level: PerfLevel;
  source: 'agent' | 'cds';
  actor: { kind: 'human' | 'agent' | 'cds'; id: string; label: string };
  commitSha?: string;
  branch?: string;
  measurements: PerfMeasurement[];
}

export interface PerfRuling {
  id: string;
  at: number;
  key: string;
  category: PerfCategoryKey;
  reason: string;
  actor: { kind: 'human' | 'agent' | 'cds'; id: string; label: string };
}

export type PerfEvent = { type: 'snapshot'; snapshot: PerfSnapshot } | { type: 'ruling'; ruling: PerfRuling };

export const endpointKey = (method: string, path: string) => `${method} ${path}`;

const MAX_PATH = 300;
const MAX_TEXT = 300;
const MAX_MEASUREMENTS = 400;
const MAX_SAMPLES = 500;
const methods: readonly PerfMethod[] = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'PAGE'];

function text(value: unknown, max = MAX_TEXT): string | undefined {
  if (typeof value !== 'string') return undefined;
  const v = value.trim();
  return v ? v.slice(0, max) : undefined;
}
function ms(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 86_400_000 ? Math.round(value) : undefined;
}
export function isSafePerfPath(value: unknown): value is string {
  return typeof value === 'string' && value.startsWith('/') && !value.startsWith('//') && value.length <= MAX_PATH
    && !/[\s\\]/.test(value) && !/^\/[a-z][a-z0-9+.-]*:/i.test(value);
}

/** 按升序样本取分位（最近秩法）。 */
export function percentile(sorted: readonly number[], p: number): number {
  if (!sorted.length) return 0;
  const rank = Math.max(1, Math.ceil(p / 100 * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1];
}

export function summarizeSamples(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  return { p50: percentile(sorted, 50), p75: percentile(sorted, 75), p95: percentile(sorted, 95), n: sorted.length };
}

/** 校验上传。返回 null 时附原因，调用方原样告诉提交者。 */
export function readPerfSnapshotInput(raw: unknown): { input: PerfSnapshotInput } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '请提交 JSON 对象' };
  const body = raw as Record<string, unknown>;
  if (!Array.isArray(body.measurements) || !body.measurements.length) return { error: 'measurements 至少需要一项' };
  if (body.measurements.length > MAX_MEASUREMENTS) return { error: `measurements 最多 ${MAX_MEASUREMENTS} 项` };
  const out: PerfMeasurementInput[] = [];
  const seen = new Set<string>();
  for (const [i, item] of body.measurements.entries()) {
    if (!item || typeof item !== 'object') return { error: `第 ${i + 1} 项不是对象` };
    const m = item as Record<string, unknown>;
    const method = typeof m.method === 'string' ? m.method.toUpperCase() as PerfMethod : undefined;
    if (!method || !methods.includes(method)) return { error: `第 ${i + 1} 项 method 需为 ${methods.join(' / ')}` };
    if (!isSafePerfPath(m.path)) return { error: `第 ${i + 1} 项 path 需以 / 开头且不含空白或协议` };
    if (m.samplePath !== undefined && !isSafePerfPath(m.samplePath)) return { error: `第 ${i + 1} 项 samplePath 格式不符` };
    const key = endpointKey(method, m.path);
    if (seen.has(key)) return { error: `${key} 重复出现` };
    seen.add(key);
    const traits = Array.isArray(m.traits) ? m.traits.filter((t): t is PerfTrait => (perfTraits as readonly unknown[]).includes(t)) : [];
    if (m.category !== undefined && !isPerfCategory(m.category)) return { error: `第 ${i + 1} 项 category 不在九类标准里` };
    const samples = Array.isArray(m.samples) ? m.samples.map(ms) : undefined;
    if (samples && (samples.length > MAX_SAMPLES || samples.some(v => v === undefined))) {
      return { error: `第 ${i + 1} 项 samples 需为毫秒数，最多 ${MAX_SAMPLES} 个` };
    }
    const p75 = ms(m.p75);
    if (!samples?.length && p75 === undefined) return { error: `第 ${i + 1} 项需提供 samples 或 p75` };
    const code = m.code && typeof m.code === 'object' ? m.code as Record<string, unknown> : undefined;
    out.push({
      method, path: m.path,
      ...(m.samplePath ? { samplePath: m.samplePath as string } : {}),
      traits,
      ...(m.category ? { category: m.category as PerfCategoryKey } : {}),
      ...(samples?.length ? { samples: samples as number[] } : { p75, p50: ms(m.p50), p95: ms(m.p95), n: typeof m.n === 'number' && m.n > 0 ? Math.min(100000, Math.floor(m.n)) : undefined }),
      ...(code ? { code: { route: text(code.route), backend: text(code.backend), data: text(code.data), frontend: text(code.frontend), page: text(code.page) } } : {}),
      ...(text(m.note) ? { note: text(m.note) } : {}),
    });
  }
  return {
    input: {
      measurements: out,
      ...(text(body.label, 80) ? { label: text(body.label, 80) } : {}),
      ...(typeof body.commitSha === 'string' && /^[0-9a-f]{7,40}$/i.test(body.commitSha) ? { commitSha: body.commitSha.toLowerCase() } : {}),
      ...(text(body.branch, 200) ? { branch: text(body.branch, 200) } : {}),
    },
  };
}

export function toMeasurement(input: PerfMeasurementInput): PerfMeasurement {
  const stats = input.samples?.length ? summarizeSamples(input.samples)
    : { p50: input.p50 ?? input.p75!, p75: input.p75!, p95: input.p95 ?? input.p75!, n: input.n ?? 1 };
  return {
    key: endpointKey(input.method, input.path), method: input.method, path: input.path,
    ...(input.samplePath ? { samplePath: input.samplePath } : {}),
    traits: input.traits ?? [], ...(input.category ? { category: input.category } : {}),
    ...stats, ...(input.code ? { code: input.code } : {}), ...(input.note ? { note: input.note } : {}),
  };
}

/* ---------------- 汇总视图 ---------------- */

export type PerfStatus = 'ok' | 'over' | 'dispute' | 'uncounted';

export interface PerfEndpointView {
  key: string;
  method: PerfMethod;
  path: string;
  samplePath?: string;
  category: PerfCategoryKey;
  /** 规则判定与提交方分类不一致且未裁决时，两种分类都列出。 */
  claim?: { rule: PerfCategoryKey; ruleId?: string; submitted: PerfCategoryKey };
  ruled?: boolean;
  status: PerfStatus;
  level: PerfLevel;
  /** 每次快照的 P75（与 snapshots 对齐，未测为 null），只取该快照里等级最高的那次。 */
  history: (number | null)[];
  levels: (PerfLevel | null)[];
  current?: { p50: number; p75: number; p95: number; n: number; failed?: number; at: number; level: PerfLevel };
  /** 最近一次智能体自报，单独展示，不计入。 */
  self?: { p75: number; n: number; at: number };
  ratio?: number;
  code?: PerfCodeRefs;
  note?: string;
}

export interface PerfSnapshotSummary {
  id: string; at: number; label: string; level: PerfLevel; source: 'agent' | 'cds';
  actor: string; commitSha?: string; branch?: string; count: number; failed: number;
}

export interface PerfOverview {
  projectId: string;
  standardVersion: string;
  categories: readonly PerfCategory[];
  rules: readonly PerfRule[];
  snapshots: PerfSnapshotSummary[];
  endpoints: PerfEndpointView[];
  rulings: PerfRuling[];
  revision: number;
}

export function buildPerfOverview(projectId: string, events: readonly PerfEvent[], revision = events.length): PerfOverview {
  const snapshots = events.flatMap(e => e.type === 'snapshot' ? [e.snapshot] : []);
  const rulings = events.flatMap(e => e.type === 'ruling' ? [e.ruling] : []);
  const ruledBy = new Map<string, PerfRuling>();
  for (const r of rulings) ruledBy.set(r.key, r);
  const keys = new Map<string, PerfMeasurement>();
  for (const s of snapshots) for (const m of s.measurements) {
    const prior = keys.get(m.key);
    // 后到的描述（分类、代码位置、样例路径）覆盖早先的，测量数值另按快照取。
    keys.set(m.key, { ...prior, ...m, code: m.code ?? prior?.code, samplePath: m.samplePath ?? prior?.samplePath,
      traits: m.traits.length ? m.traits : prior?.traits ?? [], category: m.category ?? prior?.category, note: m.note ?? prior?.note });
  }
  const endpoints: PerfEndpointView[] = [];
  for (const [key, meta] of keys) {
    const history: (number | null)[] = [];
    const levels: (PerfLevel | null)[] = [];
    let current: PerfEndpointView['current'];
    let self: PerfEndpointView['self'];
    snapshots.forEach(s => {
      const m = s.measurements.find(x => x.key === key && !(x.failed && x.n === 0));
      history.push(m && s.level >= PERF_COUNTED_LEVEL ? m.p75 : null);
      levels.push(m ? s.level : null);
      if (!m) return;
      if (s.level >= PERF_COUNTED_LEVEL) current = { p50: m.p50, p75: m.p75, p95: m.p95, n: m.n, at: s.at, level: s.level, ...(m.failed ? { failed: m.failed } : {}) };
      else self = { p75: m.p75, n: m.n, at: s.at };
    });
    const ruleHit = classifyPerf(meta.method, meta.traits);
    const ruling = ruledBy.get(key);
    let category: PerfCategoryKey;
    let claim: PerfEndpointView['claim'];
    if (ruling) category = ruling.category;
    else if (ruleHit && meta.category && ruleHit.category !== meta.category) {
      category = meta.category;
      claim = { rule: ruleHit.category, ruleId: ruleHit.rule, submitted: meta.category };
    } else category = ruleHit?.category ?? meta.category ?? (meta.method === 'GET' ? 'detail' : 'submit');
    const level: PerfLevel = current?.level ?? (self ? 1 : 0);
    const ratio = current ? current.p75 / perfCategory(category).thresholdMs : self ? self.p75 / perfCategory(category).thresholdMs : undefined;
    const status: PerfStatus = claim ? 'dispute' : !current ? 'uncounted' : ratio! <= 1 ? 'ok' : 'over';
    endpoints.push({
      key, method: meta.method, path: meta.path, ...(meta.samplePath ? { samplePath: meta.samplePath } : {}),
      category, ...(claim ? { claim } : {}), ...(ruling ? { ruled: true } : {}), status, level, history, levels,
      ...(current ? { current } : {}), ...(self ? { self } : {}), ...(ratio !== undefined ? { ratio } : {}),
      ...(meta.code ? { code: meta.code } : {}), ...(meta.note ? { note: meta.note } : {}),
    });
  }
  endpoints.sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0));
  return {
    projectId, standardVersion: PERF_STANDARD_VERSION, categories: perfCategories, rules: perfRules,
    snapshots: snapshots.map(s => ({ id: s.id, at: s.at, label: s.label, level: s.level, source: s.source, actor: s.actor.label,
      ...(s.commitSha ? { commitSha: s.commitSha } : {}), ...(s.branch ? { branch: s.branch } : {}),
      count: s.measurements.length, failed: s.measurements.filter(m => m.failed && m.n === 0).length })),
    endpoints, rulings, revision,
  };
}

/** 平台总面板用的单项目摘要。 */
export interface PerfProjectSummary {
  projectId: string;
  name: string;
  endpoints: number;
  counted: number;
  passing: number;
  disputes: number;
  worst?: number;
  /** 每次快照的达标率（只算计入的接口），用于走势。 */
  trend: (number | null)[];
  lastAt?: number;
  firstAt?: number;
  /** 各分类计入与达标数，平台页的分类矩阵用。 */
  categories: Partial<Record<PerfCategoryKey, { counted: number; passing: number }>>;
  /** 离标准最远的几个计入接口。 */
  farthest: { method: PerfMethod; path: string; category: PerfCategoryKey; ratio: number }[];
}

export function summarizePerf(name: string, overview: PerfOverview): PerfProjectSummary {
  const counted = overview.endpoints.filter(e => e.current && e.status !== 'dispute');
  const passing = counted.filter(e => e.status === 'ok').length;
  const trend = overview.snapshots.map((_, i) => {
    const rows = overview.endpoints.filter(e => e.history[i] != null && e.status !== 'dispute');
    if (!rows.length) return null;
    return rows.filter(e => e.history[i]! <= perfCategory(e.category).thresholdMs).length / rows.length;
  });
  return {
    projectId: overview.projectId, name, endpoints: overview.endpoints.length, counted: counted.length, passing,
    disputes: overview.endpoints.filter(e => e.status === 'dispute').length,
    ...(counted.length ? { worst: Math.max(...counted.map(e => e.ratio ?? 0)) } : {}),
    trend, ...(overview.snapshots.length ? { lastAt: overview.snapshots.at(-1)!.at, firstAt: overview.snapshots[0].at } : {}),
    categories: counted.reduce<PerfProjectSummary['categories']>((acc, e) => {
      const slot = acc[e.category] ?? (acc[e.category] = { counted: 0, passing: 0 });
      slot.counted += 1;
      if (e.status === 'ok') slot.passing += 1;
      return acc;
    }, {}),
    farthest: counted.filter(e => (e.ratio ?? 0) > 1).sort((a, b) => (b.ratio ?? 0) - (a.ratio ?? 0)).slice(0, 3)
      .map(e => ({ method: e.method, path: e.path, category: e.category, ratio: e.ratio! })),
  };
}
