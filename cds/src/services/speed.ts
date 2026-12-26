/** 持续优化 · 汇总。把直方图变成「哪些慢、哪些改好了、整体有没有变好」。 */
import {
  CARRY_DAYS, CURVE_DAYS, MIN_SAMPLES, STANDARD_MAX_MS, STANDARD_MIN_MS, addStat, agentBrief, curve, defaultStandards, diagnose, emptyStat,
  isSpeedKind, judge, reading, recentReading, speedKinds,
  type BranchReading, type DayReading, type Sample, type SpeedCase, type SpeedDetail, type SpeedItem, type SpeedKind, type SpeedOverview, type SpeedProject,
  type SpeedStandards, type SpeedStat,
} from '../shared/speed.js';
import { dayName, dayStart, type BranchInfo, type SpeedDoc, type SpeedStore } from './speed-store.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const RECENT_HOURS = 48;
const CACHE_MS = 15_000;
const SEP = '\u0000';

export class SpeedInputError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

type Day = Map<string, DayReading & { kind?: SpeedKind }>;
interface Snapshot { at: number; days: Day[]; names: string[]; recent: Map<string, ReturnType<typeof recentReading>>; kinds: Map<string, SpeedKind>; from?: string }
interface Row { item: SpeedItem; autoKind: SpeedKind; days: (DayReading | null)[] }

export class SpeedService {
  /** 过完的日子不会再变，只留每个接口的分位数，换标准也不用重读。 */
  private past = new Map<number, Day>();
  private snap: Promise<Snapshot> | undefined;
  private snapAt = 0;

  constructor(private readonly store: SpeedStore, private readonly branches: () => ({ id: string } & BranchInfo)[], private readonly now = Date.now) {}

  private project(d: SpeedDoc, byBranch: Map<string, string>): string | undefined { return d.p ?? byBranch.get(d.b); }

  private merge(docs: SpeedDoc[], byBranch: Map<string, string>): Day {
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
    return new Map([...sums].map(([id, s]) => { const r = reading(s); return [id, { n: r.n, p50: r.p50, p75: r.p75, ...(s.kind ? { kind: s.kind } : {}) }]; }));
  }

  /** 最近几次访问的耗时，按分支只看当前部署的版本。 */
  private nowOf(docs: readonly SpeedDoc[], deployed: Map<string, number | undefined>): ReturnType<typeof recentReading> {
    const groups = new Map<string, Sample[]>();
    for (const d of docs) groups.set(d.b, [...(groups.get(d.b) ?? []), ...(d.last ?? [])]);
    return recentReading([...groups].map(([b, samples]) => ({ samples, deployedAt: deployed.get(b) })));
  }

  private async load(): Promise<Snapshot> {
    const now = this.now(), today = dayStart(now), first = today - (CURVE_DAYS - 1) * DAY;
    const live = this.branches();
    const byBranch = new Map(live.map(b => [b.id, b.projectId])), deployed = new Map(live.map(b => [b.id, b.deployedAt]));
    // 刚过零点时昨天最后一批可能还没写完，晚 10 分钟再定稿。
    const settled = now - today > 10 * 60_000 ? today : today - DAY;
    const starts = Array.from({ length: CURVE_DAYS }, (_, i) => first + i * DAY);
    const missing = starts.filter(s => !this.past.has(s));
    if (missing.length) {
      const docs = await this.store.read('d', missing[0], today + DAY);
      const groups = new Map<number, SpeedDoc[]>();
      for (const d of docs) { const at = +d.at; groups.set(at, [...(groups.get(at) ?? []), d]); }
      for (const s of missing) {
        const day = this.merge(groups.get(s) ?? [], byBranch);
        this.past.set(s, day);
      }
    }
    const days = starts.map(s => this.past.get(s)!);
    for (const s of this.past.keys()) if (s >= settled || s < first) this.past.delete(s);
    const kinds = new Map<string, SpeedKind>();
    for (const day of days) for (const [id, r] of day) if (r.kind) kinds.set(id, r.kind);
    const recent = await this.store.read('h', Math.floor(now / HOUR) * HOUR - (RECENT_HOURS - 1) * HOUR, now + HOUR);
    const visits = new Map<string, SpeedDoc[]>();
    for (const d of recent) {
      const p = this.project(d, byBranch);
      if (!p) continue;
      const id = p + SEP + d.k;
      if (d.kind) kinds.set(id, d.kind);
      const list = visits.get(id);
      if (list) list.push(d); else visits.set(id, [d]);
    }
    const names = starts.map(dayName);
    const from = days.findIndex(d => d.size > 0);
    return { at: now, days, names, recent: new Map([...visits].map(([id, docs]) => [id, this.nowOf(docs, deployed)])), kinds, ...(from >= 0 ? { from: names[from] } : {}) };
  }

  private snapshot(): Promise<Snapshot> {
    if (!this.snap || this.now() - this.snapAt > CACHE_MS) {
      this.snapAt = this.now();
      const p = this.load();
      this.snap = p;
      p.catch(() => { if (this.snap === p) this.snap = undefined; });
    }
    return this.snap;
  }

  async standards(): Promise<SpeedStandards> {
    return { ...defaultStandards(), ...(await this.store.config('standards')).standards };
  }

  private async rows(projects: readonly SpeedProject[], snap: Snapshot, standards: SpeedStandards): Promise<Row[]> {
    const allowed = new Set(projects.map(p => p.id));
    const overrides = new Map(await Promise.all(projects.map(async p => [p.id, (await this.store.config(`project:${p.id}`)).kinds ?? {}] as const)));
    const out: Row[] = [];
    for (const [id, autoKind] of snap.kinds) {
      const [projectId, key] = id.split(SEP);
      if (!allowed.has(projectId)) continue;
      const kind = overrides.get(projectId)?.[key] ?? autoKind;
      const std = standards[kind];
      const days = snap.days.map(d => d.get(id) ?? null);
      const last = snap.recent.get(id);
      const now = last ? { n: last.n, p50: last.p50, p75: last.p75, p95: last.p95 } : null;
      const verdict = judge(now, days, snap.names, std);
      if (verdict) out.push({ item: { projectId, key, kind, std, ...verdict }, autoKind, days });
    }
    const rank = { slow: 0, fixed: 1, ok: 2, few: 3 } as const;
    return out.sort((a, b) => rank[a.item.state] - rank[b.item.state] || b.item.now.p75 / b.item.std - a.item.now.p75 / a.item.std || a.item.key.localeCompare(b.item.key));
  }

  async overview(projects: readonly SpeedProject[], canEditStandards: boolean): Promise<SpeedOverview> {
    if (!this.store.ready()) return { recording: false, projects: [...projects], standards: defaultStandards(), canEditStandards: false, items: [], curve: [] };
    const [snap, standards] = await Promise.all([this.snapshot(), this.standards()]);
    const rows = await this.rows(projects, snap, standards);
    const points = curve(rows.map(r => ({ std: r.item.std, days: r.days, state: r.item.state })), snap.names);
    const first = points.findIndex(p => p.ok + p.slow > 0);
    return { recording: true, ...(first >= 0 ? { from: points[first].day } : {}), projects: [...projects], standards, canEditStandards,
      items: rows.map(r => r.item), curve: first >= 0 ? points.slice(first) : [] };
  }

  /** 一个接口的证据：分支对比、变慢前的耗时、当天的提交。 */
  private async cases(project: SpeedProject, rows: readonly Row[], snap: Snapshot): Promise<SpeedCase[]> {
    if (!rows.length) return [];
    const info = this.branches();
    const byBranch = new Map(info.map(b => [b.id, b])), deployed = new Map(info.map(b => [b.id, b.deployedAt]));
    const wanted = new Set(rows.map(r => r.item.key));
    const from = dayStart(this.now()) - (CARRY_DAYS - 1) * DAY;
    const since = rows.map(r => r.item.since).filter((d): d is string => !!d).map(d => snap.names.indexOf(d)).filter(i => i >= 0);
    const oldest = Math.min(from, ...since.map(i => dayStart(this.now()) - (CURVE_DAYS - 1 - i) * DAY));
    const [daily, hourly] = await Promise.all([this.store.read('d', oldest, this.now() + DAY),
      this.store.read('h', Math.floor(this.now() / HOUR) * HOUR - (RECENT_HOURS - 1) * HOUR, this.now() + HOUR)]);
    const mine = (d: SpeedDoc) => wanted.has(d.k) && (d.p ?? byBranch.get(d.b)?.projectId) === project.id;
    const group = (docs: SpeedDoc[]) => { const m = new Map<string, SpeedDoc[]>(); for (const d of docs) if (mine(d)) m.set(d.k, [...(m.get(d.k) ?? []), d]); return m; };
    const byDay = group(daily), byHour = group(hourly);
    return rows.map(({ item, days }) => {
      const recent = byHour.get(item.key) ?? [];
      const all = byDay.get(item.key) ?? [];
      const source = recent.reduce((n, d) => n + d.n, 0) >= MIN_SAMPLES ? recent : all.filter(d => +d.at >= from);
      const stat = source.reduce((s, d) => addStat(s, d), emptyStat());
      const perBranch = new Map<string, SpeedDoc[]>();
      for (const d of source) { const name = d.bn ?? byBranch.get(d.b)?.branch ?? d.b; perBranch.set(name, [...(perBranch.get(name) ?? []), d]); }
      const branches: BranchReading[] = [...perBranch].map(([branch, docs]) => {
        const r = this.nowOf(docs, deployed) ?? reading(docs.reduce((s, d) => addStat(s, d), emptyStat()));
        return { branch, n: docs.reduce((n, d) => n + d.n, 0), p75: r.p75 };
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
    if (last && dayName(last.at) === snap.names[today]) row.days[today] = { n: Math.max(last.n, row.days[today]?.n ?? 0), p50: last.p50, p75: last.p75 };
    return { item: row.item, autoKind: row.autoKind, canEdit, days: snap.names.map((day, i) => ({ day, r: row.days[i] && { n: row.days[i]!.n, p50: row.days[i]!.p50, p75: row.days[i]!.p75 } })),
      branches: c.branches, findings: diagnose(c), brief: agentBrief(project, [c], host) };
  }

  /** 给智能体的报告：这个项目现在慢的接口，最多 20 个。 */
  async report(project: SpeedProject, host: string): Promise<string> {
    const [snap, standards] = await Promise.all([this.snapshot(), this.standards()]);
    const slow = (await this.rows([project], snap, standards)).filter(r => r.item.state === 'slow').slice(0, 20);
    return agentBrief(project, await this.cases(project, slow, snap), host);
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
    if (typeof key !== 'string' || !/^(?:GET|POST|PUT|PATCH|DELETE|PAGE) \/[A-Za-z0-9/:._~@-]{0,160}$/.test(key) || (kind !== null && !isSpeedKind(kind))) {
      throw new SpeedInputError(400, 'invalid', '请选择接口和类别');
    }
    const kinds = { ...(await this.store.config(`project:${projectId}`)).kinds };
    if (kind === null) delete kinds[key]; else kinds[key] = kind;
    if (Object.keys(kinds).length > 500) throw new SpeedInputError(400, 'too_many', '手动归类的接口太多了，请先恢复一些为自动');
    await this.store.saveConfig(`project:${projectId}`, { kinds });
  }

  /** 每小时给转发进程写下的行补项目归属，分支删除后历史仍在。 */
  startAdoption(): () => void {
    const run = () => { if (this.store.ready()) void this.store.adopt(this.branches()).catch(() => undefined); };
    const first = setTimeout(run, 60_000), timer = setInterval(run, HOUR);
    first.unref?.(); timer.unref?.();
    return () => { clearTimeout(first); clearInterval(timer); };
  }
}
