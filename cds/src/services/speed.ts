/** 持续优化 · 汇总。把直方图变成「哪些慢、哪些改好了、整体有没有变好」。 */
import {
  CARRY_DAYS, CURVE_DAYS, HEALTH_GOAL, MIN_SAMPLES, SPEED_CYCLE, STANDARD_MAX_MS, STANDARD_MIN_MS, addStat, agentBrief, causeTagOf, curve, dayName, dayStart, defaultStandards, diagnose, emptyStat,
  impactScore, isSpeedKind, judge, okPercent, reading, recentReading, speedKindName, speedKinds, splitKey, systemId,
  type BranchReading, type DayReading, type Pending, type PendingSample, type Sample, type SpeedCase, type SpeedDetail, type SpeedDetailMetrics, type SpeedItem, type SpeedKind, type SpeedOverview, type SpeedProject,
  type SpeedReportData, type SpeedStandards, type SpeedStat, type SpeedSystem,
} from '../shared/speed.js';
import { type BranchInfo, type SpeedReadDoc, type SpeedStore } from './speed-store.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const CACHE_MS = 30_000;
const SEP = '\u0000';

export class SpeedInputError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** 新版本部署以后的访问次数。 */
const freshCount = (docs: readonly SpeedReadDoc[], since: number): number => docs.reduce((n, d) => n + (d.last ?? []).filter(s => s[0] >= since).length, 0);

type Day = Map<string, DayReading & { kind?: SpeedKind }>;
interface Snapshot { days: Day[]; names: string[]; recent: Map<string, ReturnType<typeof recentReading>>; kinds: Map<string, SpeedKind>; pending: Map<string, Pending> }
interface Row { item: SpeedItem; autoKind: SpeedKind; days: (DayReading | null)[] }

export class SpeedService {
  /** 过完的日子不会再变，只留每个接口的分位数，换标准也不用重读。 */
  private past = new Map<number, Day>();
  private snap: Promise<Snapshot> | undefined;
  private snapAt = 0;
  private loading = false;

  constructor(private readonly store: SpeedStore, private readonly branches: () => ({ id: string } & BranchInfo)[], private readonly now = Date.now) {}

  private project(d: SpeedReadDoc, byBranch: Map<string, string>): string | undefined { return d.p ?? byBranch.get(d.b); }

  private merge(docs: SpeedReadDoc[], byBranch: Map<string, string>): Day {
    const sums = new Map<string, SpeedStat & { kind?: SpeedKind }>();
    for (const d of docs) {
      const p = this.project(d, byBranch);
      if (!p) continue;
      const id = p + SEP + d.k;
      let s = sums.get(id);
      if (!s) { s = emptyStat(); sums.set(id, s); }
      addStat(s, d);
      if (d.kind) s.kind = d.kind;
    }
    return new Map([...sums].map(([id, s]) => {
      const r = reading(s);
      return [id, { n: r.n, p50: r.p50, p75: r.p75, ...(s.err ? { err: s.err } : {}), ...(s.kind ? { kind: s.kind } : {}) }];
    }));
  }

  /** 最近几次访问的耗时，按分支只看当前部署的版本。 */
  private nowOf(docs: readonly SpeedReadDoc[], deployed: Map<string, number | undefined>): ReturnType<typeof recentReading> {
    const groups = new Map<string, Sample[]>();
    for (const d of docs) { const list = groups.get(d.b); if (list) list.push(...d.last ?? []); else groups.set(d.b, [...d.last ?? []]); }
    return recentReading([...groups].map(([b, samples]) => ({ samples, deployedAt: deployed.get(b) })));
  }

  /** 最近一次部署的分支，如果新版本还没满 MIN_SAMPLES 次访问，说清楚等到哪了。 */
  private waiting(docs: readonly SpeedReadDoc[], live: Map<string, BranchInfo>): Pending | undefined {
    const latest = docs.reduce<string | undefined>((a, d) => (live.get(d.b)?.deployedAt ?? 0) > (a ? live.get(a)!.deployedAt! : 0) ? d.b : a, undefined);
    if (!latest) return undefined;
    const { branch, deployedAt } = live.get(latest)!;
    const seen = freshCount(docs.filter(d => d.b === latest), deployedAt!);
    return seen < MIN_SAMPLES ? { branch, seen, at: deployedAt! } : undefined;
  }

  private async load(): Promise<Snapshot> {
    const now = this.now(), today = dayStart(now), first = today - (CURVE_DAYS - 1) * DAY;
    const live = this.branches();
    const byBranch = new Map(live.map(b => [b.id, b.projectId])), deployed = new Map(live.map(b => [b.id, b.deployedAt]));
    // 刚过零点时昨天最后一批可能还没写完，晚 10 分钟再定稿。
    const settled = now - today > 10 * 60_000 ? today : today - DAY;
    const starts = Array.from({ length: CURVE_DAYS }, (_, i) => first + i * DAY);
    const visits = new Map<string, SpeedReadDoc[]>();
    const kinds = new Map<string, SpeedKind>();
    const days: Day[] = [];
    // 一天一天读，内存里最多同时有一天的原始行；过完的日子读过一次就不再读。
    for (const s of starts) {
      let day = this.past.get(s);
      if (!day) {
        const docs = await this.store.read({ from: s, to: s + DAY, only: 'hist' });
        day = this.merge(docs, byBranch);
        if (s < settled) this.past.set(s, day);
      }
      for (const [id, r] of day) if (r.kind) kinds.set(id, r.kind);
      days.push(day);
    }
    for (const s of this.past.keys()) if (s < first) this.past.delete(s);
    // 「现在」只看今天和昨天。
    for (const d of await this.store.read({ from: today - DAY, to: today + DAY, only: 'last' })) {
      const p = this.project(d, byBranch);
      if (!p) continue;
      const list = visits.get(p + SEP + d.k);
      if (list) list.push(d); else visits.set(p + SEP + d.k, [d]);
    }
    const names = starts.map(dayName), info = new Map(live.map(b => [b.id, b])), pending = new Map<string, Pending>();
    for (const [id, docs] of visits) { const w = this.waiting(docs, info); if (w) pending.set(id, w); }
    return { days, names, pending, recent: new Map([...visits].map(([id, docs]) => [id, this.nowOf(docs, deployed)])), kinds };
  }

  /** 所有人共用一份，正在算的时候后来的人等同一次，不会叠加。 */
  private snapshot(): Promise<Snapshot> {
    if (this.snap && (this.loading || this.now() - this.snapAt <= CACHE_MS)) return this.snap;
    this.loading = true;
    const p = this.load();
    this.snap = p;
    p.then(() => { this.snapAt = this.now(); }, () => { this.snap = undefined; }).finally(() => { this.loading = false; });
    return p;
  }

  async standards(): Promise<SpeedStandards> {
    return { ...defaultStandards(), ...(await this.store.configs(['standards'])).get('standards')?.standards };
  }

  private async rows(projects: readonly SpeedProject[], snap: Snapshot, standards: SpeedStandards): Promise<Row[]> {
    const allowed = new Set(projects.map(p => p.id));
    const overrides = await this.store.configs(projects.map(p => `project:${p.id}`));
    const out: Row[] = [];
    for (const [id, autoKind] of snap.kinds) {
      const [projectId, key] = id.split(SEP);
      if (!allowed.has(projectId)) continue;
      const kind = overrides.get(`project:${projectId}`)?.kinds?.[key] ?? autoKind;
      const std = standards[kind];
      const days = snap.days.map(d => d.get(id) ?? null);
      const last = snap.recent.get(id);
      const now = last ? { n: last.n, p50: last.p50, p75: last.p75, p95: last.p95 } : null;
      const verdict = judge(now, days, snap.names, std);
      if (!verdict) continue;
      const site = splitKey(key)?.site, pending = verdict.state === 'slow' ? snap.pending.get(id) : undefined;
      const visits30d = days.reduce((sum, d) => sum + (d?.n ?? 0), 0);
      const errors30d = days.reduce((sum, d) => sum + (d?.err ?? 0), 0);
      const item: SpeedItem = {
        projectId, ...(site ? { site } : {}), key, kind, std, ...verdict, ...(pending ? { pending } : {}),
        ...(visits30d ? { visits30d } : {}), ...(errors30d ? { errors30d } : {}),
      };
      const causeTag = causeTagOf(item);
      if (causeTag) item.causeTag = causeTag;
      out.push({ item, autoKind, days });
    }
    const rank = { slow: 0, fixed: 1, ok: 2, few: 3 } as const;
    return out.sort((a, b) => rank[a.item.state] - rank[b.item.state] || b.item.now.p75 / b.item.std - a.item.now.p75 / a.item.std || a.item.key.localeCompare(b.item.key));
  }

  async overview(projects: readonly SpeedProject[], canEditStandards: boolean): Promise<SpeedOverview> {
    if (!this.store.ready()) return { recording: false, projects: [...projects], standards: defaultStandards(), canEditStandards: false, items: [], few: 0, pendingSamples: [], visits: 0, curve: [], systems: [], kinds: [], cycle: SPEED_CYCLE };
    const [snap, standards] = await Promise.all([this.snapshot(), this.standards()]);
    const rows = await this.rows(projects, snap, standards);
    const line = (list: readonly Row[]) => {
      const points = curve(list.map(r => ({ std: r.item.std, days: r.days, state: r.item.state })), snap.names);
      const at = points.findIndex(p => p.ok + p.slow > 0);
      return at < 0 ? [] : points.slice(at);
    };
    const split = <K extends string>(by: (r: Row) => K) => {
      const groups = new Map<K, Row[]>();
      for (const r of rows) { const k = by(r), list = groups.get(k); if (list) list.push(r); else groups.set(k, [r]); }
      return groups;
    };
    const visits = (list: readonly Row[]) => list.reduce((n, r) => n + r.days.reduce((m, d) => m + (d?.n ?? 0), 0), 0);
    const few = (list: readonly Row[]) => list.filter(r => r.item.state === 'few').length;
    const pendingSamples: PendingSample[] = rows
      .filter(r => r.item.state === 'few')
      .sort((a, b) => b.item.now.n - a.item.now.n || a.item.key.localeCompare(b.item.key))
      .slice(0, 30)
      .map(r => ({ projectId: r.item.projectId, ...(r.item.site ? { site: r.item.site } : {}), key: r.item.key, kind: r.item.kind, n: r.item.now.n, std: r.item.std }));
    const mine = split(r => systemId(r.item.projectId, r.item.site));
    const systems = projects.flatMap(p => {
      // 声明过的网站都列出来；以前声明、现在删掉的，还有数据就继续列。
      const sites = new Map((p.sites ?? []).map(s => [s.id, s.name]));
      for (const r of rows) if (r.item.projectId === p.id && r.item.site && !sites.has(r.item.site)) sites.set(r.item.site, r.item.site);
      return [{ name: p.name } as { site?: string; name: string }, ...[...sites].map(([site, name]) => ({ site, name }))].map((s): SpeedSystem => {
        const id = systemId(p.id, s.site), list = mine.get(id) ?? [];
        return { id, projectId: p.id, ...s, curve: line(list), visits: visits(list), few: few(list) };
      });
    });
    const points = line(rows);
    return { recording: true, ...(points.length ? { from: points[0].day } : {}), projects: [...projects], standards, canEditStandards,
      items: rows.filter(r => r.item.state !== 'few').map(r => r.item), few: few(rows), pendingSamples, visits: visits(rows), curve: points, systems,
      kinds: [...split(r => r.item.kind)].map(([kind, list]) => ({ kind, curve: line(list) })).filter(k => k.curve.length), cycle: SPEED_CYCLE };
  }

  /** 一个接口的证据：分支对比、变慢前的耗时、当天的提交。 */
  private async cases(project: SpeedProject, rows: readonly Row[], snap: Snapshot): Promise<SpeedCase[]> {
    if (!rows.length) return [];
    const info = this.branches();
    const byBranch = new Map(info.map(b => [b.id, b])), deployed = new Map(info.map(b => [b.id, b.deployedAt]));
    const today = dayStart(this.now()), from = today - (CARRY_DAYS - 1) * DAY;
    const since = rows.map(r => r.item.since).filter((d): d is string => !!d).map(d => snap.names.indexOf(d)).filter(i => i >= 0);
    const oldest = Math.min(from, ...since.map(i => today - (CURVE_DAYS - 1 - i) * DAY));
    const byKey = new Map<string, SpeedReadDoc[]>(rows.map(r => [r.item.key, []]));
    // 只读这几个接口的行。
    for (const d of await this.store.read({ from: oldest, to: today + DAY, keys: [...byKey.keys()] })) {
      if ((d.p ?? byBranch.get(d.b)?.projectId) === project.id) byKey.get(d.k)?.push(d);
    }
    return rows.map(({ item, days }) => {
      const all = byKey.get(item.key) ?? [];
      const recent = all.filter(d => +d.at >= today - DAY);
      const source = recent.reduce((n, d) => n + d.n, 0) >= MIN_SAMPLES ? recent : all.filter(d => +d.at >= from);
      const stat = source.reduce((s, d) => addStat(s, d), emptyStat());
      const perBranch = new Map<string, SpeedReadDoc[]>();
      for (const d of source) { const name = d.bn ?? byBranch.get(d.b)?.branch ?? d.b; perBranch.set(name, [...(perBranch.get(name) ?? []), d]); }
      const branches: BranchReading[] = [...perBranch].map(([branch, docs]) => {
        const r = this.nowOf(docs, deployed) ?? reading(docs.reduce((s, d) => addStat(s, d), emptyStat()));
        const at = deployed.get(docs.at(-1)!.b), fresh = at ? freshCount(docs, at) : MIN_SAMPLES;
        return { branch, n: docs.reduce((n, d) => n + d.n, 0), p75: r.p75, ...(fresh < MIN_SAMPLES ? { fresh } : {}) };
      }).filter(b => b.n > 0).sort((a, b) => b.n - a.n).slice(0, 8);
      const at = item.since ? snap.names.indexOf(item.since) : -1;
      let before: number | undefined;
      for (let i = at - 1; i >= 0 && before === undefined; i--) if ((days[i]?.n ?? 0) >= MIN_SAMPLES) before = days[i]!.p75;
      const commit = at >= 0 ? all.filter(d => dayName(+d.at) === item.since && d.c).sort((a, b) => b.n - a.n)[0]?.c : undefined;
      return { item, stat, branches, ...(before !== undefined && item.state === 'slow' ? { before } : {}), ...(commit ? { commit } : {}) };
    });
  }

  async detail(project: SpeedProject, key: string, canEdit: boolean, host: string): Promise<SpeedDetail> {
    const [snap, standards] = await Promise.all([this.snapshot(), this.standards()]);
    const row = (await this.rows([project], snap, standards)).find(r => r.item.key === key);
    if (!row) throw new SpeedInputError(404, 'not_found', '这个接口近 7 天没有人访问');
    const [c] = await this.cases(project, [row], snap);
    // 今天的最后一点用「现在」的数，图和上面的大字一致。
    const last = snap.recent.get(project.id + SEP + key);
    const today = row.days.length - 1;
    if (last && dayName(last.at) === snap.names[today]) row.days[today] = { n: Math.max(last.n, row.days[today]?.n ?? 0), p50: last.p50, p75: last.p75, ...(row.days[today]?.err ? { err: row.days[today]!.err } : {}) };
    const visits30d = row.item.visits30d ?? c.stat.n;
    const errors30d = row.item.errors30d ?? c.stat.err;
    const total = visits30d + errors30d;
    const metrics: SpeedDetailMetrics = {
      visits30d,
      errors30d,
      errorRate: total > 0 ? Math.round((errors30d / total) * 1000) / 10 : 0,
      ...(row.item.kind === 'page' && c.stat.n > 0
        ? { page: { avgTtfb: Math.round(c.stat.ttfb / c.stat.n), avgKb: Math.round(c.stat.kb / c.stat.n), avgReqs: Math.round(c.stat.reqs / c.stat.n) } }
        : c.stat.n > 0 && c.stat.bytes > 0 ? { avgBytes: Math.round(c.stat.bytes / c.stat.n) } : {}),
      ...(c.commit ? { commit: c.commit } : {}),
      ...(c.before !== undefined ? { before: c.before } : {}),
    };
    return { item: row.item, autoKind: row.autoKind, canEdit, days: snap.names.map((day, i) => ({ day, r: row.days[i] && { n: row.days[i]!.n, p50: row.days[i]!.p50, p75: row.days[i]!.p75, ...(row.days[i]!.err ? { err: row.days[i]!.err } : {}) } })),
      branches: c.branches, findings: diagnose(c), brief: agentBrief(project, [c], host), metrics, cycle: SPEED_CYCLE };
  }

  /** 给智能体与报告面板的结构化分析报告：按综合影响排序，最多 20 个。 */
  async reportData(project: SpeedProject, host: string, filter?: { site?: string; kind?: SpeedKind }): Promise<SpeedReportData> {
    const [snap, standards] = await Promise.all([this.snapshot(), this.standards()]);
    let all = await this.rows([project], snap, standards);
    if (filter?.site !== undefined) all = all.filter(r => (r.item.site ?? '-') === filter.site);
    if (filter?.kind) all = all.filter(r => r.item.kind === filter.kind);
    const active = all.filter(r => r.item.state !== 'few');
    const slowRows = active.filter(r => r.item.state === 'slow')
      .sort((a, b) => impactScore(b.item) - impactScore(a.item) || b.item.now.p75 / b.item.std - a.item.now.p75 / a.item.std);
    const picked = slowRows.slice(0, 20);
    const cases = await this.cases(project, picked, snap);
    const fixed = active.filter(r => r.item.state === 'fixed').length;
    const ok = active.filter(r => r.item.state === 'ok').length;
    const percent = okPercent({ ok: ok + fixed, slow: slowRows.length });
    return {
      project,
      generatedAt: new Date(this.now()).toISOString(),
      cycle: SPEED_CYCLE,
      summary: {
        total: active.length,
        slow: slowRows.length,
        fixed,
        ok,
        few: all.length - active.length,
        percent,
        goal: HEALTH_GOAL,
        gap: percent === null ? 0 : Math.max(0, HEALTH_GOAL - percent),
        visits30d: all.reduce((n, r) => n + (r.item.visits30d ?? 0), 0),
      },
      cases: cases.map(c => ({
        key: c.item.key,
        ...(c.item.site ? { site: c.item.site } : {}),
        kind: c.item.kind,
        kindName: speedKindName(c.item.kind),
        std: c.item.std,
        p50: c.item.now.p50,
        p75: c.item.now.p75,
        p95: c.item.now.p95,
        ratio: Math.round((c.item.now.p75 / Math.max(1, c.item.std)) * 100) / 100,
        visits30d: c.item.visits30d ?? c.item.now.n,
        errors30d: c.item.errors30d ?? 0,
        ...(c.item.since ? { since: c.item.since } : {}),
        ...(c.before !== undefined ? { before: c.before } : {}),
        ...(c.commit ? { commit: c.commit } : {}),
        ...(c.item.pending ? { pending: c.item.pending } : {}),
        impactScore: impactScore(c.item),
        findings: diagnose(c),
        branches: c.branches,
      })),
      brief: agentBrief(project, cases, host),
    };
  }

  /** 给智能体的报告：这个项目现在慢的接口，最多 20 个。 */
  async report(project: SpeedProject, host: string, filter?: { site?: string; kind?: SpeedKind }): Promise<string> {
    return (await this.reportData(project, host, filter)).brief;
  }

  async setStandards(raw: unknown): Promise<SpeedStandards> {
    const input = raw as Record<string, unknown> | null;
    if (!input || typeof input !== 'object') throw new SpeedInputError(400, 'invalid', '请填写标准时间');
    const next = await this.standards();
    for (const { kind, name } of speedKinds) {
      if (input[kind] === undefined) continue;
      const ms = input[kind];
      if (typeof ms !== 'number' || !Number.isInteger(ms) || ms < STANDARD_MIN_MS || ms > STANDARD_MAX_MS) {
        throw new SpeedInputError(400, 'invalid', `「${name}」请填 ${STANDARD_MIN_MS / 1000} 到 ${STANDARD_MAX_MS / 1000} 秒之间的时间`);
      }
      next[kind] = ms;
    }
    await this.store.saveConfig('standards', { standards: next });
    return next;
  }

  /** 改一个接口归哪类标准。传 null 恢复自动判断。 */
  async setKind(projectId: string, key: unknown, kind: unknown): Promise<void> {
    if (typeof key !== 'string' || !splitKey(key) || (kind !== null && !isSpeedKind(kind))) {
      throw new SpeedInputError(400, 'invalid', '请选择接口和类别');
    }
    const kinds = { ...(await this.store.configs([`project:${projectId}`])).get(`project:${projectId}`)?.kinds };
    if (kind === null) delete kinds[key]; else kinds[key] = kind;
    if (Object.keys(kinds).length > 500) throw new SpeedInputError(400, 'too_many', '手动归类的接口太多了，请先恢复一些为自动');
    await this.store.saveConfig(`project:${projectId}`, { kinds });
  }

  /** 每小时给转发进程写下的行补项目归属，分支删除后历史仍在。 */
  startAdoption(): () => void {
    const run = () => { if (this.store.ready()) void this.store.adopt(this.branches(), dayStart(this.now()) - DAY).catch(() => undefined); };
    const first = setTimeout(run, 60_000), timer = setInterval(run, HOUR);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }
}
