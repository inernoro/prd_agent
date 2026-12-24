import { perfCategory, type PerfCategoryKey, type PerfEndpointView, type PerfOverview } from '../../../../src/shared/perf';

export type PerfTarget = { branch: string; isDefault: boolean };
export type PerfJobView = {
  id: string; branch: string; state: 'running' | 'done' | 'failed' | 'cancelled'; total: number; done: number;
  current?: string; skipped: { key: string; reason: string }[]; message?: string; startedAt: number; finishedAt?: number;
  actor: { label: string };
};
export type PerfMonitorStatusView = { lastRunAt?: number; nextAt?: number; skipped?: { at: number; reason: string } };
export type PerfProjectView = PerfOverview & {
  job: PerfJobView | null; targets: PerfTarget[]; permissions: ('read' | 'write' | 'approve')[]; monitorStatus: PerfMonitorStatusView | null;
};

/** 一行接口在「以前 → 现在」视角下的数值，全部是相对本类标准的倍数。 */
export interface PerfRow {
  e: PerfEndpointView;
  threshold: number;
  /** 现在：计入的取复测值，否则取自报（空心展示）。 */
  now?: number;
  counted: boolean;
  /** 上次计入的值（当前计入值之前最近一次）。 */
  before?: number;
  delta?: number;
  crossed?: 'in' | 'out';
  tone: 'ok' | 'bad' | 'warn' | 'none';
}

export function perfRow(e: PerfEndpointView): PerfRow {
  const threshold = perfCategory(e.category).thresholdMs;
  const counted = Boolean(e.current) && e.status !== 'dispute';
  const values = e.history.map((v, i) => ({ v, i })).filter(x => x.v != null) as { v: number; i: number }[];
  const nowMs = e.current?.p75 ?? e.self?.p75;
  const now = nowMs !== undefined ? nowMs / threshold : undefined;
  const prior = values.length >= 2 ? values[values.length - 2].v / threshold : undefined;
  const before = e.current ? prior : undefined;
  const delta = before !== undefined && now !== undefined ? now / before - 1 : undefined;
  const crossed = before !== undefined && now !== undefined
    ? before > 1 && now <= 1 ? 'in' : before <= 1 && now > 1 ? 'out' : undefined : undefined;
  const tone = e.status === 'dispute' ? 'warn' : !counted || now === undefined ? 'none' : now <= 1 ? 'ok' : 'bad';
  return { e, threshold, now, counted, before, delta, crossed, tone };
}

export interface PerfCategoryView {
  key: PerfCategoryKey;
  name: string;
  thresholdMs: number;
  rows: PerfRow[];
  passing: number;
  counted: number;
  /** 每次快照的达标率，没有计入数据为 null。 */
  trend: (number | null)[];
}

export function categoryViews(view: PerfOverview, rows: PerfRow[]): PerfCategoryView[] {
  return view.categories.map(c => {
    const own = rows.filter(r => r.e.category === c.key);
    const counted = own.filter(r => r.counted);
    const trend = view.snapshots.map((_, i) => {
      const at = own.filter(r => r.e.status !== 'dispute' && r.e.history[i] != null);
      return at.length ? at.filter(r => r.e.history[i]! <= c.thresholdMs).length / at.length : null;
    });
    return { key: c.key, name: c.name, thresholdMs: c.thresholdMs, rows: own, passing: counted.filter(r => r.tone === 'ok').length,
      counted: counted.length, trend };
  }).filter(c => c.rows.length > 0);
}

export interface PerfSummary {
  total: number; counted: number; passing: number; over: number; disputes: number; uncounted: number;
  rate?: number; rateBefore?: number; worst?: PerfRow;
  faster: PerfRow[]; slower: PerfRow[]; steady: number; crossedIn: PerfRow[]; crossedOut: PerfRow[];
}

export function summarize(rows: PerfRow[]): PerfSummary {
  const counted = rows.filter(r => r.counted);
  const passing = counted.filter(r => r.tone === 'ok').length;
  const compared = counted.filter(r => r.before !== undefined);
  const rateBefore = compared.length ? compared.filter(r => r.before! <= 1).length / compared.length : undefined;
  const changed = compared.filter(r => Math.abs(r.delta!) >= 0.1);
  return {
    total: rows.length, counted: counted.length, passing, over: counted.length - passing,
    disputes: rows.filter(r => r.tone === 'warn').length, uncounted: rows.filter(r => !r.counted && r.tone !== 'warn').length,
    ...(counted.length ? { rate: passing / counted.length } : {}),
    ...(rateBefore !== undefined ? { rateBefore } : {}),
    worst: counted.slice().sort((a, b) => b.now! - a.now!)[0],
    faster: changed.filter(r => r.delta! < 0).sort((a, b) => a.delta! - b.delta!),
    slower: changed.filter(r => r.delta! > 0).sort((a, b) => b.delta! - a.delta!),
    steady: compared.length - changed.length,
    crossedIn: compared.filter(r => r.crossed === 'in'), crossedOut: compared.filter(r => r.crossed === 'out'),
  };
}

export const fx = (r?: number) => r === undefined ? '-' : r >= 10 ? `${Math.round(r)}×` : `${r.toFixed(r >= 1 ? 1 : 2)}×`;
export const ms = (v?: number) => v === undefined ? '-' : v >= 10_000 ? `${(v / 1000).toFixed(v >= 60_000 ? 0 : 1)} s` : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`;
export const pct = (v?: number) => v === undefined ? '-' : `${Math.round(v * 100)}%`;
export const signedPct = (v?: number) => v === undefined ? '' : `${v > 0 ? '+' : ''}${Math.round(v * 100)}%`;
export const when = (at?: number) => {
  if (!at) return '-';
  const d = new Date(at);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
};
export const shortPath = (path: string) => path.length > 40 ? `${path.slice(0, 38)}…` : path;
export const levelName = (level: number) => ['未测', '智能体自报', '独立复测', '发布后验证', '持续监控'][level] ?? '未测';

/** 一次发布后验证或持续监控：这一刻默认分支达标多少、比上一次计入的测量变了什么。 */
export interface PerfReleaseView {
  index: number;
  snapshot: PerfOverview['snapshots'][number];
  measured: number;
  passing: number;
  rate?: number;
  /** 同一批接口在上一次计入测量时的达标率。 */
  ratePrev?: number;
  slower: { key: string; path: string; delta: number }[];
  newlyOver: { key: string; path: string; before: number; after: number; threshold: number }[];
  newlyIn: number;
}

export function releaseViews(view: PerfOverview): PerfReleaseView[] {
  const eps = view.endpoints.filter(e => e.status !== 'dispute');
  return view.snapshots.flatMap((snapshot, index) => {
    if (snapshot.level < 3) return [];
    let measured = 0, passing = 0, compared = 0, passingPrev = 0, newlyIn = 0;
    const slower: PerfReleaseView['slower'] = [];
    const newlyOver: PerfReleaseView['newlyOver'] = [];
    for (const e of eps) {
      const now = e.history[index];
      if (now == null) continue;
      const threshold = perfCategory(e.category).thresholdMs;
      measured++;
      if (now <= threshold) passing++;
      const prev = e.history.slice(0, index).reverse().find(v => v != null);
      if (prev == null) continue;
      compared++;
      if (prev <= threshold) passingPrev++;
      const delta = prev > 0 ? now / prev - 1 : 0;
      if (delta >= 0.1) slower.push({ key: e.key, path: e.path, delta });
      if (prev <= threshold && now > threshold) newlyOver.push({ key: e.key, path: e.path, before: prev, after: now, threshold });
      if (prev > threshold && now <= threshold) newlyIn++;
    }
    return [{ index, snapshot, measured, passing, ...(measured ? { rate: passing / measured } : {}),
      ...(compared ? { ratePrev: passingPrev / compared } : {}),
      slower: slower.sort((a, b) => b.delta - a.delta), newlyOver, newlyIn }];
  }).reverse();
}

export const hours = (at: number | undefined, now = Date.now()) => {
  if (!at) return '-';
  const diff = at - now;
  const h = Math.abs(diff) / 3_600_000;
  const text = h < 1 ? `${Math.max(1, Math.round(h * 60))} 分钟` : h < 48 ? `${Math.round(h)} 小时` : `${Math.round(h / 24)} 天`;
  return diff >= 0 ? `${text}后` : `${text}前`;
};
