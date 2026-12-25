/**
 * 持续优化 · 项目性能的视图模型：把服务端的 PerfProjectView 整理成各视图直接要用的形状。
 *
 * 只统计计入的快照（L2 起）作为「以前 → 现在」的时间轴；智能体自报（L1）单独作为空心点展示，不进入对比。
 * 这里只做整理和计算，不编造数据：服务端没给的字段（例如定位是否确认、争议双方的理由）对应区块就不显示。
 */
import { perfCategory, type PerfCategoryKey, type PerfEndpointView, type PerfOverview, type PerfRoundView, type PerfSnapshotSummary } from '../../../../src/shared/perf';

export type PerfTarget = { branch: string; isDefault: boolean };
/**
 * 复测默认选哪个分支：服务端标出的默认分支；没标时按 Git 惯例认 main / master，再认最近一次快照测的分支，最后才取第一个。
 * 不拿按名字排第一的分支（例如某个临时分支）冒充要复测的分支。
 */
export function pickRemeasureBranch(targets: PerfTarget[], lastBranch?: string): string | undefined {
  const pick = (name?: string) => name ? targets.find(t => t.branch === name) : undefined;
  return (targets.find(t => t.isDefault) ?? pick('main') ?? pick('master') ?? pick(lastBranch) ?? targets[0])?.branch;
}
export type PerfJobView = {
  id: string; branch: string; state: 'running' | 'done' | 'failed' | 'cancelled'; total: number; done: number;
  current?: string; skipped: { key: string; reason: string }[]; message?: string; startedAt: number; finishedAt?: number;
  actor: { label: string };
};
export type PerfMonitorStatusView = { lastRunAt?: number; nextAt?: number; skipped?: { at: number; reason: string } };
/** 真实访问汇总：CDS 每天从默认分支的转发日志自动汇总，不需要配置。 */
export type PerfTrafficStatusView = { lastAt?: number; nextAt: number; skipped?: { at: number; reason: string } };

/** 分类争议里提交方与规则各自的理由和证据（由铺开技能随快照提交）。 */
export type PerfClaimDetail = {
  raisedBy?: string; ruleWhy?: string; submittedBy?: string; submittedWhy?: string;
  evidence?: { label: string; text: string; source: string }[];
};
/** 优化登记的定位核对：CDS 发现智能体改动的位置不是页面实际调用的那条链路时为 false。 */
export type PerfRoundLocate = { ok: boolean; reason?: string; actual?: string };

export type PerfProjectView = Omit<PerfOverview, 'endpoints' | 'rounds'> & {
  endpoints: (PerfEndpointView & { claim?: PerfEndpointView['claim'] & PerfClaimDetail })[];
  rounds: (PerfRoundView & { locate?: PerfRoundLocate })[];
  job: PerfJobView | null; targets: PerfTarget[]; permissions: ('read' | 'write' | 'approve')[]; monitorStatus: PerfMonitorStatusView | null;
  /** 旧版 CDS 没有这个字段。 */
  trafficStatus?: PerfTrafficStatusView;
};

export type Tone = 'ok' | 'warn' | 'bad' | '';
export type Status = 'ok' | 'bad' | 'warn' | 'none';
export type Cmp = 'last' | 'base';

export interface Api {
  e: PerfProjectView['endpoints'][number];
  key: string; m: string; p: string; c: PerfCategoryKey; th: number;
  /** 计入的当前值（L2 起）。 */
  v?: number;
  /** 智能体自报（L1），不计入。 */
  self?: number;
  lv: number;
  dispute: boolean;
  /** 计入快照轴上的取值，与 Board.cols 一一对应；没有任何计入测量时为 null。 */
  h: (number | null)[] | null;
  n?: number;
}

export interface Change { d: number; kind: 'faster' | 'slower' | 'flat'; newPass: boolean; newFail: boolean; was: number; now: number }

export interface Board {
  view: PerfProjectView;
  cols: PerfSnapshotSummary[];
  NOW: number;
  apis: Api[];
  by: Map<string, Api>;
  /** 本项目各图共用的倍数轴，按实际数据伸缩。 */
  axis: Axis;
}

export function buildBoard(view: PerfProjectView): Board {
  /* 一个值都没测到的复测（比如登录全部被拒）不占快照轴：它会被当成「上次」，让所有对比落空。 */
  const idx = view.snapshots.map((s, i) => [s, i] as const).filter(([s, i]) => s.level >= 2 && view.endpoints.some(e => e.history[i] != null));
  const cols = idx.map(([s]) => s);
  const apis = view.endpoints.map((e): Api => {
    const th = perfCategory(e.category).thresholdMs;
    const h = idx.map(([, i]) => e.history[i] ?? null);
    return {
      e, key: e.key, m: e.method, p: e.path, c: e.category, th,
      ...(e.current ? { v: e.current.p75, n: e.current.n } : {}),
      ...(e.self ? { self: e.self.p75 } : {}),
      lv: e.level, dispute: e.status === 'dispute', h: h.some(v => v != null) ? h : null,
    };
  });
  const axis = axisOf(apis.flatMap(a => { const v = a.v ?? a.self; return v === undefined ? [] : [v / a.th]; }));
  return { view, cols, NOW: cols.length - 1, apis, by: new Map(apis.map(a => [a.key, a])), axis };
}

export const counted = (a: Api) => a.lv >= 2 && a.v !== undefined;
export const eligible = (a: Api, b: Board) => counted(a) && !a.dispute && a.h?.[b.NOW] != null;
export const valueOf = (a: Api) => a.v ?? a.self;
export const ratioOf = (a: Api) => { const v = valueOf(a); return v === undefined ? undefined : v / a.th; };
export const tone = (r?: number): Tone => r === undefined ? '' : r <= 1 ? 'ok' : r <= 1.5 ? 'warn' : 'bad';
export const statusOf = (a: Api): Status => a.dispute ? 'warn' : !counted(a) ? 'none' : (ratioOf(a) ?? 0) <= 1 ? 'ok' : 'bad';
export const baseIndex = (b: Board, cmp: Cmp) => cmp === 'base' ? 0 : Math.max(0, b.NOW - 1);

export function change(a: Api, b: Board, cmp: Cmp): Change | null {
  const i = baseIndex(b, cmp);
  const was = a.h?.[i], now = a.h?.[b.NOW];
  if (was == null || now == null || !counted(a) || i === b.NOW) return null;
  const d = (now - was) / was;
  return { d, was, now, kind: d <= -0.05 ? 'faster' : d >= 0.05 ? 'slower' : 'flat', newPass: was > a.th && now <= a.th, newFail: was <= a.th && now > a.th };
}

export function rateAt(b: Board, i: number) {
  const list = b.apis.filter(a => eligible(a, b) && a.h![i] != null);
  return list.length ? list.filter(a => a.h![i]! <= a.th).length / list.length : 0;
}
export function overAt(b: Board, i: number) {
  return b.apis.filter(a => eligible(a, b) && a.h![i] != null && a.h![i]! > a.th).length;
}
export function maxAt(b: Board, i: number) {
  return Math.max(0, ...b.apis.filter(a => eligible(a, b) && a.h![i] != null).map(a => a.h![i]! / a.th));
}

/** 一个接口都还没计入时，说明为什么：最近一次 CDS 复测测到几个、没测到的按 CDS 记下的原因合并。有计入的接口时返回 null。 */
export interface Uncounted {
  total: number;
  /** 最近一次 CDS 复测；从来没复测过时没有。 */
  run?: { at: number; branch?: string; tried: number; failed: number };
  reasons: { text: string; n: number }[];
  /** 真实访问汇总最近一次没写出快照的原因（访问太少、没有默认分支等）。 */
  traffic?: string;
}
export function uncounted(b: Board): Uncounted | null {
  if (b.apis.some(counted)) return null;
  const traffic = b.view.trafficStatus?.skipped?.reason;
  const snap = b.view.snapshots.filter(s => s.source === 'cds').at(-1);
  if (!snap) return { total: b.apis.length, reasons: [], ...(traffic ? { traffic } : {}) };
  const runs = b.apis.flatMap(a => { const r = a.e.lastCdsRun; return r && r.at === snap.at ? [r] : []; });
  const by = new Map<string, number>();
  for (const r of runs) if (!r.ok) { const t = r.reason ?? '有效样本不足'; by.set(t, (by.get(t) ?? 0) + 1); }
  return {
    total: b.apis.length,
    run: { at: snap.at, ...(snap.branch ? { branch: snap.branch } : {}), tried: snap.count, failed: snap.failed },
    reasons: [...by.entries()].map(([text, n]) => ({ text, n })).sort((x, y) => y.n - x.n),
    ...(traffic ? { traffic } : {}),
  };
}

export type Tok = 'all' | 'over' | 'faster' | 'slower' | 'newPass' | 'newFail' | 'dispute';
export function tokMatch(a: Api, b: Board, cmp: Cmp, tok: Tok) {
  if (tok === 'all') return true;
  if (tok === 'dispute') return a.dispute;
  const c = change(a, b, cmp);
  if (tok === 'over') return eligible(a, b) && a.h![b.NOW]! > a.th;
  if (!c) return false;
  if (tok === 'faster' || tok === 'slower') return c.kind === tok;
  return tok === 'newPass' ? c.newPass : c.newFail;
}

/* ---------- 格式 ---------- */
export const fmtMs = (v?: number | null) => v == null ? '—' : v >= 10_000 ? `${(v / 1000).toFixed(0)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`;
export const fx = (r?: number | null) => r == null ? '—' : `${r < 1 ? r.toFixed(2) : r < 10 ? r.toFixed(1) : r.toFixed(0)}×`;
export const md = (at?: number) => { if (!at) return '—'; const d = new Date(at); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
export const hm = (at?: number) => { if (!at) return '—'; const d = new Date(at); return `${md(at)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
export const shortPath = (p: string) => { const s = p.replace(/^\/api\/(v1\/)?/, '/'); return s.length > 26 ? `${s.slice(0, 25)}…` : s; };
export const hsh = (s: string) => { let h = 7; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) % 10007; return h; };
/** 倍数轴（log2 的上下界）。默认 0.25× – 8×，1× 在 40%。 */
export interface Axis { lo: number; hi: number }
export const DEFAULT_AXIS: Axis = { lo: -2, hi: 3 };
/** 按实际倍数伸缩：都远快于标准时向左扩到 1/32×，都没超标时右侧只留到 2×，免得点挤在边缘、半张图空着。 */
export function axisOf(rs: number[]): Axis {
  const v = rs.filter(r => r > 0 && Number.isFinite(r));
  if (!v.length) return DEFAULT_AXIS;
  return {
    lo: Math.max(-5, Math.min(-2, Math.floor(Math.log2(Math.min(...v) * 0.9)))),
    hi: Math.min(3, Math.max(1, Math.ceil(Math.log2(Math.max(...v) * 1.1)))),
  };
}
/** 倍数在轴上的位置（百分比）。 */
export const lpos = (r: number, ax: Axis = DEFAULT_AXIS) => {
  const l = Math.log2(Math.max(2 ** ax.lo, Math.min(2 ** ax.hi, r)));
  return Math.max(0, Math.min(100, (l - ax.lo) / (ax.hi - ax.lo) * 100));
};
/** 轴上的刻度（不含 1×，标准线单独画）。 */
export const axisTicks = (ax: Axis) => Array.from({ length: ax.hi - ax.lo + 1 }, (_, k) => ax.lo + k).filter(k => k !== 0).map(k => 2 ** k);
export const tickLabel = (t: number) => t >= 0.25 ? `${t}×` : `1/${Math.round(1 / t)}×`;
/** 毫秒在 100 ms – 90 s 的对数轴上的位置（百分比）。 */
export const msPos = (v: number) => Math.max(0, Math.min(100, (Math.log(Math.max(100, v)) - Math.log(100)) / (Math.log(90_000) - Math.log(100)) * 100));
/** 一次计入的测量是怎么来的：真实访问是 CDS 读日志汇总的，不是 CDS 发请求测的。 */
export const sourceLabel = (c: Pick<PerfSnapshotSummary, 'source' | 'level'>) =>
  c.source === 'traffic' ? 'CDS 真实访问' : c.level === 4 ? 'CDS 定时监控' : 'CDS 复测';
export const levelLabel = (lv: number) => ['L0 未测', 'L1 自报', 'L2 复测', 'L3 发布后', 'L4 监控'][lv] ?? 'L0 未测';
export const colLabel = (b: Board, i: number) => i === 0 ? `#1 基线 ${md(b.cols[0]?.at)}` : `#${i + 1} · ${md(b.cols[i]?.at)}`;

/* ---------- 优化轮次：同一分支上的多次登记合成一轮 ---------- */
export const STAGES = ['定位确认', '修改', '自测 L1', '独立复测 L2', '发布', '发布后 L3'] as const;
export interface RoundItem {
  api: Api; round: PerfProjectView['rounds'][number]; stage: number;
  before?: number; self?: number; indep?: number; flag?: 'loc' | 'self-gap' | 'no-l2';
}
export interface RoundGroup { no: number; branch: string; start: number; agent: string; items: RoundItem[]; done: number; released: boolean }

export function roundGroups(b: Board): RoundGroup[] {
  const by = new Map<string, PerfProjectView['rounds']>();
  for (const r of b.view.rounds) { const k = r.branch ?? r.title; by.set(k, [...(by.get(k) ?? []), r]); }
  const groups = [...by.entries()].map(([branch, rounds]) => ({ branch, rounds, start: Math.min(...rounds.map(r => r.at)) })).sort((x, y) => x.start - y.start);
  return groups.map((g, gi) => {
    const items: RoundItem[] = g.rounds.flatMap(r => r.effects.flatMap(ef => {
      const api = b.by.get(ef.key);
      if (!api) return [];
      const self = api.e.self && api.e.self.at > r.at ? api.e.self.p75 : undefined;
      const indep = ef.after;
      const afterCol = ef.afterAt ? b.cols.find(s => s.at === ef.afterAt) : undefined;
      const flag = r.locate?.ok === false ? 'loc' as const : self !== undefined && indep !== undefined && Math.abs(self - indep) / indep > 0.3 ? 'self-gap' as const
        : self !== undefined && indep === undefined ? 'no-l2' as const : undefined;
      const released = afterCol ? b.cols.some(s => s.level >= 3 && s.at >= afterCol.at && s.at > r.at) : false;
      const stage = flag === 'loc' ? 0 : indep === undefined ? (self !== undefined ? 2 : 1) : indep > api.th ? 3 : released && afterCol!.level >= 3 ? 5 : 4;
      return [{ api, round: r, stage, ...(ef.before !== undefined ? { before: ef.before } : {}), ...(self !== undefined ? { self } : {}), ...(indep !== undefined ? { indep } : {}), ...(flag ? { flag } : {}) }];
    }));
    const done = items.filter(it => it.indep !== undefined && it.indep <= it.api.th).length;
    return { no: gi + 1, branch: g.branch, start: g.start, agent: g.rounds[0].actor.label, items, done, released: items.length > 0 && items.every(it => it.stage === 5 || (it.indep !== undefined && b.cols.some(s => s.level >= 3 && s.at > (it.round.at)))) };
  });
}

/* ---------- 分类争议 ---------- */
export interface Dispute {
  id: string; api: Api; raisedBy?: string;
  rule: { cat: PerfCategoryKey; who: string; why: string };
  submitted: { cat: PerfCategoryKey; who: string; why: string };
  evidence: { label: string; text: string; source: string }[];
  /** 同一条规则命中的其他接口数，改规则时会一起改判。 */
  sameRule: number;
}
export function disputes(b: Board): Dispute[] {
  const list = b.apis.filter(a => a.dispute && a.e.claim);
  return list.map((a, i) => {
    const c = a.e.claim!;
    const rule = b.view.rules.find(r => r.id === c.ruleId);
    const code = a.e.code ?? {};
    const evidence = c.evidence?.length ? c.evidence : [
      ...(code.frontend ? [{ label: '前端调用', text: code.frontend, source: '代码' }] : []),
      ...(code.backend ? [{ label: '后端', text: code.backend, source: '代码' }] : []),
      ...(a.e.note ? [{ label: '说明', text: a.e.note, source: '提交方' }] : []),
    ];
    return {
      id: `D${b.view.rulings.length + i + 1}`, api: a, ...(c.raisedBy ? { raisedBy: c.raisedBy } : {}),
      rule: { cat: c.rule, who: `规则 ${c.ruleId ?? ''}`.trim(), why: c.ruleWhy ?? rule?.when ?? '' },
      submitted: { cat: c.submitted, who: c.submittedBy ?? '提交方', why: c.submittedWhy ?? a.e.note ?? '' },
      evidence,
      sameRule: b.apis.filter(x => x !== a && x.e.claim?.ruleId === c.ruleId).length,
    };
  });
}

/* ---------- 发布与监控 ---------- */
export interface ReleaseView {
  col: number; label: string; sha?: string; at: number;
  rows: { api: Api; pre: number; post: number }[];
  pass: number;
  /** 发布前达标、发布后越线的接口数 */
  regressed: number;
  /** true：只复测了这次发布前登记过优化的接口；false：这期间没有登记，复测了全部接口 */
  scoped: boolean;
}
export function releases(b: Board): ReleaseView[] {
  const rels = b.cols.map((s, i) => [s, i] as const).filter(([s]) => s.level === 3);
  return rels.map(([s, i], k) => {
    const prevAt = k ? rels[k - 1][0].at : 0;
    const changed = new Set(b.view.rounds.filter(r => r.at > prevAt && r.at < s.at).flatMap(r => r.keys));
    const rows = b.apis.flatMap(a => {
      if (!a.h || a.dispute || a.h[i] == null) return [];
      let pre: number | null = null;
      for (let j = i - 1; j >= 0; j--) if (a.h[j] != null) { pre = a.h[j]; break; }
      if (pre == null || (changed.size && !changed.has(a.key))) return [];
      return [{ api: a, pre, post: a.h[i]! }];
    });
    /* 回退 = 发布前达标、发布后越线；本来就超标、发布后仍超标的不算回退 */
    const regressed = rows.filter(r => r.pre <= r.api.th && r.post > r.api.th).length;
    return { col: i, label: s.label.split('·').pop()!.trim(), ...(s.commitSha ? { sha: s.commitSha.slice(0, 7) } : {}), at: s.at, rows, pass: rows.filter(r => r.post <= r.api.th).length, regressed, scoped: changed.size > 0 };
  });
}
export interface Drift { api: Api; series: number[]; first: number; cause?: string; inRound: boolean; runs: number }
/** 曾经达标、现在在默认分支（发布后或监控）上越线的接口。 */
export function drifts(b: Board): Drift[] {
  const pending = new Set(roundGroups(b).at(-1)?.items.map(it => it.api.key) ?? []);
  return b.apis.flatMap(a => {
    if (!a.h || a.dispute || !counted(a)) return [];
    const last = a.h[b.NOW];
    if (last == null || last <= a.th || (a.e.current?.level ?? 0) < 3) return [];
    const series = a.h.map(v => v == null ? null : v / a.th);
    let first = -1;
    for (let i = series.length - 1; i > 0; i--) { if (series[i]! > 1 && series[i - 1] != null && series[i - 1]! <= 1) { first = i; break; } }
    if (first < 0) return [];
    return [{ api: a, series: series.map(v => v ?? 0), first: b.cols[first].at, ...(a.e.note ? { cause: a.e.note } : {}), inRound: pending.has(a.key), runs: series.slice(first).filter(v => v != null && v > 1).length }];
  });
}
/** 每个分类在最近几次计入快照上是否守住：守住 / 越线后恢复 / 持续越线 / 无数据。 */
export function hold(b: Board, cat: PerfCategoryKey, span = 8): ('ok' | 'warn' | 'bad' | 'none')[] {
  const list = b.apis.filter(a => a.c === cat && a.h && !a.dispute);
  const from = Math.max(0, b.cols.length - span);
  /* 「保持」看的是此前已达标的接口有没有守住：本来就超标的不算失守 */
  const prev = (a: Api, i: number) => { for (let j = i - 1; j >= 0; j--) if (a.h![j] != null) return a.h![j]!; return null; };
  const next = (a: Api, i: number) => { for (let j = i + 1; j <= b.NOW; j++) if (a.h![j] != null) return a.h![j]!; return null; };
  return b.cols.slice(from).map((_, k) => {
    const i = from + k;
    const held = list.filter(a => a.h![i] != null && (prev(a, i) ?? Infinity) <= a.th);
    if (!held.length) return 'none';
    const lost = held.filter(a => a.h![i]! > a.th);
    if (!lost.length) return 'ok';
    return lost.every(a => { const n = next(a, i); return n != null && n <= a.th; }) ? 'warn' : 'bad';
  });
}

/* ---------- 接口档案 ---------- */
export interface DossierPoint { label: string; v: number; lv: number; at: number; n?: number; actor: string }
export function dossier(b: Board, a: Api, groups: RoundGroup[]) {
  const pts: DossierPoint[] = [];
  const first = a.h?.findIndex(v => v != null) ?? -1;
  if (first >= 0) pts.push({ label: `初测 ${md(b.cols[first].at)}`, v: a.h![first]!, lv: b.cols[first].level, at: b.cols[first].at, actor: b.cols[first].actor });
  for (const g of groups) {
    const it = g.items.find(x => x.api === a && x.indep !== undefined);
    if (it) pts.push({ label: `第 ${g.no} 轮`, v: it.indep!, lv: 2, at: it.round.at, actor: 'CDS 复测' });
  }
  if (a.v !== undefined && a.e.current && (!pts.length || pts.at(-1)!.v !== a.v)) {
    const col = b.cols.find(c => c.at === a.e.current!.at);
    pts.push({ label: `当前 ${md(a.e.current.at)}`, v: a.v, lv: a.e.current.level, at: a.e.current.at, n: a.n, actor: col ? sourceLabel(col) : 'CDS 复测' });
  }
  else if (pts.length && a.n) pts[pts.length - 1].n = a.n;
  /* 没有被任何一轮优化点到的接口：按每次计入的测量画，变慢变快都看得见，而不是只连「初测」和「当前」两点 */
  if (pts.length <= 2 && a.h) {
    const all = b.cols.flatMap((c, i) => a.h![i] != null ? [{ label: md(c.at), v: a.h![i]!, lv: c.level, at: c.at, actor: sourceLabel(c) } as DossierPoint] : []);
    if (all.length > pts.length) { if (a.n) all[all.length - 1].n = a.n; return { pts: all, ladder: ladderOf(b, a) }; }
  }
  return { pts, ladder: ladderOf(b, a) };
}
function ladderOf(b: Board, a: Api) {
  const lastAt = (lv: number) => { for (let i = b.cols.length - 1; i >= 0; i--) if (b.cols[i].level === lv && a.h?.[i] != null) return a.h[i]!; return undefined; };
  /* 这一级最近一次复测试过但没测到（例如需要登录）：如实写「没测到」，不写成还在等 */
  const missed = (lv: number) => { const r = a.e.lastCdsRun; return r && !r.ok && r.level === lv ? `${md(r.at)} 没测到，原因见说明` : undefined; };
  const ladder = [
    { lv: 1, v: a.self, note: a.self !== undefined ? '智能体本地' : '未自报', counted: false },
    { lv: 2, v: lastAt(2), note: lastAt(2) !== undefined ? `CDS 复测${a.n ? ` · n=${a.n}` : ''}` : missed(2) ?? '等待复测', counted: true },
    { lv: 3, v: lastAt(3), note: lastAt(3) !== undefined ? '默认分支 · 发布后' : missed(3) ?? '待发布后验证', counted: true },
    { lv: 4, v: lastAt(4), note: lastAt(4) !== undefined ? '常设探针' : missed(4) ?? (b.view.monitor?.enabled ? '下一轮监控' : '未开启监控'), counted: true },
  ];
  return ladder;
}
