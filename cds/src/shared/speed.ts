/**
 * 持续优化。整件事只回答一个问题：什么叫慢，怎么让它不慢。
 *
 *   标准（speedKinds）→ 接口归到哪一类（requestTarget）→ CDS 转发时自动计时（直方图）
 *   → 慢在哪、先改什么（diagnose）→ 不慢的占比曲线（curve）
 *
 * 判定只在这里写一次，后端汇总、智能体报告和页面共用。
 */

/* ---------- 标准：什么叫慢 ---------- */

export const speedKinds = [
  { kind: 'page', name: '打开页面', ms: 2500, about: '从点开到主要内容出现，由访客的浏览器计时' },
  { kind: 'login', name: '登录', ms: 1500, about: '登录、退出、换取会话' },
  { kind: 'read', name: '加载数据', ms: 500, about: '列表、详情、搜索' },
  { kind: 'write', name: '保存提交', ms: 1000, about: '新增、修改、删除' },
  { kind: 'doc', name: '网页响应', ms: 800, about: '服务器返回网页本身' },
  { kind: 'heavy', name: '下载与生成', ms: 10_000, about: '上传下载、导入导出、AI 生成' },
] as const;
export type SpeedKind = typeof speedKinds[number]['kind'];
export type SpeedStandards = Record<SpeedKind, number>;
export const isSpeedKind = (v: unknown): v is SpeedKind => speedKinds.some(k => k.kind === v);
export const speedKindName = (kind: SpeedKind): string => speedKinds.find(k => k.kind === kind)!.name;
export const defaultStandards = (): SpeedStandards => Object.fromEntries(speedKinds.map(k => [k.kind, k.ms])) as SpeedStandards;
export const STANDARD_MIN_MS = 50;
export const STANDARD_MAX_MS = 600_000;

/** 每 4 次里至少 1 次超过标准，就算慢（P75）。 */
export const SLOW_QUANTILE = 0.75;
/** 少于这么多次不下结论。 */
export const MIN_SAMPLES = 5;
/** 「现在」取最近这么多次，改完很快就能看到变化。 */
export const NOW_SAMPLES = 20;
/** 没人访问的接口，结论最多沿用这么多天。 */
export const CARRY_DAYS = 7;
export const CURVE_DAYS = 30;

/* ---------- 接口：哪些请求归标准管 ---------- */

const STATIC_EXT = /\.(?:m?js|cjs|jsx|tsx?|vue|css|less|scss|map|png|jpe?g|gif|webp|avif|svg|ico|bmp|woff2?|ttf|otf|eot|mp4|webm|mp3|wav|wasm|webmanifest)$/i;
const SKIP = /^\/(?:_cds|__cds|__forwarder|assets|static|sockjs-node|@[a-z-]+|node_modules|\.well-known)(?:\/|$)/i;
/** 存活检查和版本轮询不是用户在等的东西。 */
const PROBE = /(?:^|\/)(?:health|healthz|livez|readyz|ready|ping|metrics|heartbeat|version\.json|robots\.txt|favicon\.ico)$/i;
const LOGIN = /(?:^|\/)(?:log-?in|log-?out|sign-?in|sign-?out|sso|oauth2?|token|refresh(?:-?token)?)$/i;
const HEAVY = /(?:^|\/)(?:up|down)?loads?(?:\/|$)|(?:^|[/_-])(?:exports?|imports?|attachments?|generat(?:e|ion|ions)|completions?|chat|transcri(?:be|ptions?)|ocr|asr|tts)(?:[/_-]|$)/i;
/** 许多系统用 POST 查数据，看最后一段的动词。 */
const READ_POST = /^(?:get|find|query|search|list|page|select|load|count|detail|details|info|check)(?=$|[A-Z_-])|(?:List|Page|Query|Search|Detail|Info|Count)$|^(?:list|page|query|search|detail|info|count)$/;

/** 路径里的一段像不像具体编号（数字、GUID、ObjectId、长随机串）。 */
export function isIdSegment(s: string): boolean {
  if (/^\d+$/.test(s)) return true;
  if (/^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i.test(s)) return true;
  if (/^[0-9a-f]{12,}$/i.test(s) && /\d/.test(s)) return true;
  return s.length >= 16 && /^[A-Za-z0-9_-]+$/.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s);
}

/** 编号换成 :id；查询串一律丢掉，不把令牌或个人信息写进记录。认不出或太长的返回 null。 */
export function normalizePath(raw: string): string | null {
  const path = raw.split(/[?#]/, 1)[0];
  if (!path.startsWith('/') || path.length > 240) return null;
  const segments = path.split('/').filter(Boolean);
  if (segments.length > 12) return null;
  const out = '/' + segments.map(s => isIdSegment(s) ? ':id' : s).join('/');
  return /^[A-Za-z0-9/:._~@-]+$/.test(out) && out.length <= 160 ? out : null;
}

/**
 * 一个项目可以有好几个网站（例如主应用和它的网关控制台）。接入时声明了独立入口的，接口名前面带上入口，
 * 各算各的；没声明的不带，整个项目当一个网站。
 */
const KEY = /^(?:([A-Za-z0-9][A-Za-z0-9._-]{0,62}) )?((?:GET|POST|PUT|PATCH|DELETE|PAGE) \/[A-Za-z0-9/:._~@-]{0,160})$/;
export const siteKey = (site: string | undefined, key: string): string => site ? `${site} ${key}` : key;
export function splitKey(id: string): { site?: string; key: string } | null {
  const m = KEY.exec(id);
  return m && { ...(m[1] ? { site: m[1] } : {}), key: m[2] };
}

export interface RequestFacts {
  method: string;
  path: string;
  status: number;
  /** 响应 content-type。 */
  type?: string;
  /** 请求 content-type。 */
  sent?: string;
  /** CDS 自己定时访问首页的请求。 */
  probe?: boolean;
  /** 长连接、轮询等不计时的请求。 */
  streaming?: boolean;
}
export interface SpeedTarget { key: string; kind: SpeedKind; ok: boolean }

/**
 * 一条真实请求归到哪个接口、哪一类标准。返回 null 表示不归标准管。
 * 失败的请求 ok=false：只记次数，不参与快慢，否则秒回的报错会把慢接口「变快」。
 */
export function requestTarget(f: RequestFacts): SpeedTarget | null {
  const method = f.method.toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) || f.streaming) return null;
  const type = (f.type ?? '').toLowerCase();
  if (/event-stream|^(?:image|font|audio|video)\/|javascript|text\/css|manifest\+json/.test(type)) return null;
  const path = normalizePath(f.path);
  if (!path || SKIP.test(path) || PROBE.test(path) || STATIC_EXT.test(path)) return null;
  const key = `${method} ${path}`;
  if (f.probe) return path === '/' && method === 'GET' ? { key, kind: 'doc', ok: f.status < 500 } : null;
  const ok = (f.status >= 200 && f.status < 300) || f.status === 304;
  if (!ok) return f.status >= 500 ? { key, kind: 'read', ok: false } : null;
  if (method === 'GET' && type.includes('text/html')) return { key, kind: 'doc', ok };
  const last = path.split('/').at(-1)!;
  if (LOGIN.test(path)) return { key, kind: 'login', ok };
  if (HEAVY.test(path) || /octet-stream|\/(?:pdf|zip|gzip)|ms-excel|spreadsheetml|wordprocessingml/.test(type) || /multipart\/form-data/i.test(f.sent ?? '')) return { key, kind: 'heavy', ok };
  return { key, kind: method === 'GET' || (method === 'POST' && READ_POST.test(last.charAt(0).toLowerCase() + last.slice(1))) ? 'read' : 'write', ok };
}

/** 浏览器上报的一次页面打开。字段不合理就丢弃。 */
export interface PageReport { path: string; ms: number; ttfb: number; kb: number; reqs: number }
export function parsePageReport(raw: unknown): (PageReport & { key: string }) | null {
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== 'object' || typeof o.path !== 'string') return null;
  const num = (v: unknown, max: number) => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= max ? Math.round(v) : null;
  const ms = num(o.ms, 120_000), ttfb = num(o.ttfb, 120_000), kb = num(o.kb, 1_000_000), reqs = num(o.reqs, 10_000);
  const path = normalizePath(o.path);
  if (!ms || ttfb === null || kb === null || reqs === null || !path) return null;
  return { path, ms, ttfb, kb, reqs, key: `PAGE ${path}` };
}

/* ---------- 计时：对数直方图，每格约 8% ---------- */

export type Hist = Record<string, number>;
const STEP = Math.log(1.08);
export const bucketOf = (ms: number): number => ms <= 1 ? 0 : Math.min(200, Math.floor(Math.log(ms) / STEP));
const edge = (i: number) => Math.exp(i * STEP);

export interface SpeedStat {
  /** 成功次数。 */
  n: number;
  /** 失败次数。 */
  err: number;
  h: Hist;
  /** 返回体字节数合计。 */
  bytes: number;
  /** 页面专有：首字节、下载量、请求数合计。 */
  ttfb: number;
  kb: number;
  reqs: number;
}
export const emptyStat = (): SpeedStat => ({ n: 0, err: 0, h: {}, bytes: 0, ttfb: 0, kb: 0, reqs: 0 });
/** b 可以没有直方图：当天只有报错的接口，数据库里那一行不带 h。 */
export function addStat(a: SpeedStat, b: Omit<SpeedStat, 'h'> & { h?: Hist }): SpeedStat {
  for (const k of ['n', 'err', 'bytes', 'ttfb', 'kb', 'reqs'] as const) a[k] += b[k] || 0;
  for (const [i, c] of Object.entries(b.h ?? {})) a.h[i] = (a.h[i] ?? 0) + c;
  return a;
}
/** 分位数，格内按比例取，误差不超过一格。 */
export function quantile(h: Hist, q: number): number {
  const rows = Object.entries(h).map(([i, c]) => [Number(i), c]).sort((a, b) => a[0] - b[0]);
  const total = rows.reduce((s, r) => s + r[1], 0);
  if (!total) return 0;
  let seen = 0;
  for (const [i, c] of rows) {
    if (seen + c >= q * total) return Math.round(edge(i) + (edge(i + 1) - edge(i)) * ((q * total - seen) / c));
    seen += c;
  }
  return Math.round(edge(rows.at(-1)![0] + 1));
}

/* ---------- 一天按北京时间切 ---------- */

const DAY = 86_400_000, OFFSET = 8 * 3_600_000;
export const dayStart = (at: number): number => Math.floor((at + OFFSET) / DAY) * DAY - OFFSET;
export const dayName = (at: number): string => new Date(at + OFFSET).toISOString().slice(0, 10);

/* ---------- 一个接口的结论 ---------- */

export interface Reading { n: number; p50: number; p75: number; p95: number }
export const reading = (s: SpeedStat): Reading => ({ n: s.n, p50: quantile(s.h, 0.5), p75: quantile(s.h, SLOW_QUANTILE), p95: quantile(s.h, 0.95) });

/** slow 慢；fixed 近 30 天慢过、现在不慢；ok 不慢；few 访问太少，不下结论。 */
export type SpeedState = 'slow' | 'fixed' | 'ok' | 'few';
export interface DayReading { n: number; p50: number; p75: number }

/** 分支部署了新版本，还没攒够访问：seen 是新版本已有的访问次数，满 MIN_SAMPLES 次就换成新结果。 */
export interface Pending { branch: string; seen: number; at: number }

export interface SpeedItem {
  projectId: string;
  /** 哪个网站；项目只有一个网站时没有。 */
  site?: string;
  /** 接口，项目有多个网站时前面带网站。 */
  key: string;
  kind: SpeedKind;
  std: number;
  state: SpeedState;
  now: Reading;
  /** fixed：变快之前的耗时。 */
  was?: number;
  /** slow：从哪天起慢；fixed：哪天变快。近 30 天一直慢时不给日期。 */
  since?: string;
  /** slow：已经有新版本，正在等访问。 */
  pending?: Pending;
}

/** 一次访问：什么时候、多少毫秒。 */
export type Sample = [at: number, ms: number];
/**
 * 「现在」只看最近 NOW_SAMPLES 次真实访问；近两天不足 MIN_SAMPLES 次时返回 null。
 * 分支重新部署后有了 MIN_SAMPLES 次新访问，就不再看旧版本的，刚改快的接口不会被旧数据拖着。
 */
export function recentReading(branches: readonly { samples: readonly Sample[]; deployedAt?: number }[]): (Reading & { at: number }) | null {
  const picked = branches.flatMap(({ samples, deployedAt = 0 }) => {
    const current = samples.filter(s => s[0] >= deployedAt);
    return current.length >= MIN_SAMPLES ? current : samples;
  }).sort((a, b) => b[0] - a[0]).slice(0, NOW_SAMPLES);
  if (picked.length < MIN_SAMPLES) return null;
  const ms = picked.map(s => s[1]).sort((a, b) => a - b);
  const q = (v: number) => ms[Math.ceil(v * ms.length) - 1];
  return { n: ms.length, p50: q(0.5), p75: q(SLOW_QUANTILE), p95: q(0.95), at: picked[0][0] };
}

function lastIndex<T>(rows: readonly T[], hit: (row: T, i: number) => boolean): number {
  for (let i = rows.length - 1; i >= 0; i--) if (hit(rows[i], i)) return i;
  return -1;
}

/** days 由旧到新、长度 CURVE_DAYS、最后一格是今天。 */
export function judge(now: Reading | null, days: readonly (DayReading | null)[], dayNames: readonly string[], std: number): Pick<SpeedItem, 'state' | 'now' | 'was' | 'since'> | null {
  const counted = days.map(d => d && d.n >= MIN_SAMPLES ? d : null);
  const last = lastIndex(counted, d => !!d);
  const recent = last >= 0 && counted.length - 1 - last < CARRY_DAYS;
  const cur = now ?? (recent ? { ...counted[last]!, p95: counted[last]!.p75 } : null);
  if (!cur) {
    const n = days.slice(-CARRY_DAYS).reduce((s, d) => s + (d?.n ?? 0), 0);
    return n ? { state: 'few', now: { n, p50: 0, p75: 0, p95: 0 } } : null;
  }
  const slowDays = counted.map((d, i) => d && d.p75 > std ? i : -1).filter(i => i >= 0);
  if (cur.p75 > std) {
    // 往回数连续慢的日子，中间没人访问的天不算断开。
    const lastFast = lastIndex(counted, (d, i) => !!d && d.p75 <= std && (i < counted.length - 1));
    const first = slowDays.find(i => i > lastFast);
    return { state: 'slow', now: cur, ...(lastFast >= 0 ? { since: dayNames[first ?? counted.length - 1] } : {}) };
  }
  if (!slowDays.length) return { state: 'ok', now: cur };
  const end = slowDays.at(-1)!;
  const fastBefore = lastIndex(counted, (d, i) => !!d && i < end && d.p75 <= std);
  const run = slowDays.filter(i => i > fastBefore).map(i => counted[i]!.p75).sort((a, b) => a - b);
  return { state: 'fixed', now: cur, was: run[Math.floor((run.length - 1) / 2)], since: dayNames[Math.min(end + (end === counted.length - 1 ? 0 : 1), dayNames.length - 1)] };
}

/* ---------- 曲线：改了有没有用 ---------- */

export interface CurvePoint { day: string; ok: number; slow: number }
/** 整数百分比只计已达到的整点。先乘后除，避免 18/19 显示达标或恰好达标时被浮点误差截掉。 */
export const okPercent = (p: { ok: number; slow: number }): number | null =>
  p.ok + p.slow === 0 ? null : Math.floor(100 * p.ok / (p.ok + p.slow));

/** 健康目标：不慢的接口至少占这么多。整体、每个系统、每类标准用同一个目标。 */
export const HEALTH_GOAL = 95;
export const meetsGoal = (percent: number): boolean => percent >= HEALTH_GOAL;

/** 每天「不慢」的接口占比。某天没人访问的接口沿用最近 7 天内的结论，曲线不会因访问量忽高忽低。今天这一点与列表同源。 */
export function curve(rows: readonly { std: number; days: readonly (DayReading | null)[]; state: SpeedState }[], dayNames: readonly string[]): CurvePoint[] {
  const out = dayNames.map(day => ({ day, ok: 0, slow: 0 }));
  const today = dayNames.length - 1;
  for (const r of rows) {
    let slow: boolean | null = null, age = 0;
    for (let i = 0; i < today; i++) {
      const d = r.days[i];
      if (d && d.n >= MIN_SAMPLES) { slow = d.p75 > r.std; age = 0; } else if (++age >= CARRY_DAYS) slow = null;
      if (slow !== null) out[i][slow ? 'slow' : 'ok']++;
    }
    if (r.state === 'slow') out[today].slow++;
    else if (r.state !== 'few') out[today].ok++;
  }
  return out;
}

/* ---------- 建议：慢在哪，先改什么 ---------- */

/** fresh：新版本还没满 MIN_SAMPLES 次访问，p75 仍是上一版的。 */
export interface BranchReading { branch: string; n: number; p75: number; fresh?: number }
export interface SpeedCase {
  item: SpeedItem;
  stat: SpeedStat;
  branches: BranchReading[];
  /** 变慢那天的前一段耗时与当天部署的提交。 */
  before?: number;
  commit?: string;
}
/** fact 是测到的事实，todo 是先从哪里查，是推断。 */
export interface Finding { fact: string; todo: string }

export const fmtMs = (ms: number): string => ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
export const fmtBytes = (b: number): string => b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`;
export const fmtDay = (day: string): string => `${Number(day.slice(5, 7))} 月 ${Number(day.slice(8))} 日`;

export function diagnose(c: SpeedCase): Finding[] {
  const { item: { kind, std, now, since, state }, stat } = c;
  const out: Finding[] = [];
  const total = stat.n + stat.err;
  if (state === 'slow') {
    if (since && c.before) out.push({ fact: `${fmtDay(since)}起变慢，之前是 ${fmtMs(c.before)}${c.commit ? `，当天运行的是提交 ${c.commit.slice(0, 8)}` : ''}`, todo: '先看那次改动碰了什么' });
    if (kind === 'page') {
      const ttfb = stat.ttfb / stat.n, kb = stat.kb / stat.n, reqs = Math.round(stat.reqs / stat.n);
      if (ttfb > 800) out.push({ fact: `服务器平均 ${fmtMs(ttfb)} 才开始返回网页`, todo: '先让服务器快点返回，再管前端' });
      if (kb > 1500 || reqs > 100) out.push({ fact: `每次打开要下载 ${fmtBytes(kb * 1024)}、发 ${reqs} 个请求`, todo: '首屏用不到的脚本和图片改成稍后加载' });
      if (ttfb <= 800 && kb <= 1500 && reqs <= 100) out.push({ fact: `下载量不大（${fmtBytes(kb * 1024)}），服务器返回也快`, todo: '时间花在浏览器里，查首屏在等哪个接口、有没有很重的渲染' });
    } else {
      const bytes = stat.bytes / stat.n;
      if (bytes > 500 * 1024) out.push({ fact: `每次平均返回 ${fmtBytes(bytes)}`, todo: '分页，只返回页面用到的字段，并开启压缩' });
      if (now.p50 > std) out.push({ fact: `一半以上的请求都超标，中位数 ${fmtMs(now.p50)}`, todo: '活儿本身太重：查一次请求里的数据库次数、缺不缺索引、有没有排队等外部接口' });
      else out.push({ fact: `平时 ${fmtMs(now.p50)}，但每 4 次有 1 次要 ${fmtMs(now.p75)} 以上`, todo: '时快时慢多半是在等：缓存刚失效、连接池不够、锁，或服务刚被唤醒' });
    }
    const usable = c.branches.filter(b => b.n >= MIN_SAMPLES);
    const fast = usable.filter(b => b.p75 <= std);
    const slow = usable.filter(b => b.p75 > std);
    if (fast.length && slow.length) out.push({ fact: `${slow[0].branch} 要 ${fmtMs(slow[0].p75)}，${fast[0].branch} 只要 ${fmtMs(fast[0].p75)}`, todo: '对照这两个分支的差别' });
  }
  if (total >= 20 && stat.err / total >= 0.05) out.push({ fact: `另有 ${Math.round(stat.err / total * 100)}% 的请求报错`, todo: '先修报错，再谈快慢' });
  return out;
}

/** 给智能体的话。页面「交给智能体」与 /speed/report 用同一份。 */
export function agentBrief(project: SpeedProject, cases: readonly SpeedCase[], host: string): string {
  if (!cases.length) return `「${project.name}」目前没有慢的接口。`;
  const lines = [`在「${project.name}」里把下面 ${cases.length} 个慢接口改快。数据是 CDS 在真实访问中记下的。`, ''];
  cases.forEach((c, i) => {
    const { item } = c;
    const id = splitKey(item.key), site = project.sites?.find(s => s.id === id?.site)?.name ?? id?.site;
    lines.push(`${i + 1}. ${id?.key ?? item.key}${site ? `（网站：${site}）` : ''}`, `   现在 ${fmtMs(item.now.p75)}，标准 ${fmtMs(item.std)}（${speedKindName(item.kind)}）`);
    for (const f of diagnose(c)) lines.push(`   - ${f.fact}。${f.todo}`);
  });
  lines.push('', '做法：先在代码里找到接口，确认真正耗时的一步再改，不要只加缓存盖住。功能和返回内容保持不变。',
    `改完推送到分支。新版本部署后被访问 ${MIN_SAMPLES} 次，约 1 分钟内这条分支的新耗时就会出现在页面上，不用上传数据。`,
    `核对结果：GET ${host}/api/projects/${encodeURIComponent(project.id)}/speed/endpoint?key=${encodeURIComponent(cases[0].item.key)}，branches 里低于标准就是改好了。`,
    `查看结果：${host}/perf?project=${encodeURIComponent(project.id)}`);
  return lines.join('\n');
}

/* ---------- 接口响应 ---------- */

export interface SpeedProject {
  id: string;
  name: string;
  /** 接入时声明了独立入口的网站，不含主站。 */
  sites?: { id: string; name: string }[];
}
/** 页面上的一个系统：一个网站。项目没声明多个网站时就是项目本身。 */
export interface SpeedSystem {
  id: string;
  projectId: string;
  site?: string;
  name: string;
  curve: CurvePoint[];
  /** 近 30 天记到的访问次数。 */
  visits: number;
  /** 访问太少、还没有结论的接口个数。 */
  few: number;
}
export const systemId = (projectId: string, site?: string): string => site ? `${projectId}~${site}` : projectId;
export interface SpeedOverview {
  /** 这台 CDS 能不能记录访问。 */
  recording: boolean;
  /** 从哪天开始有数据。 */
  from?: string;
  projects: SpeedProject[];
  standards: SpeedStandards;
  canEditStandards: boolean;
  items: SpeedItem[];
  /** 访问太少、还没有结论的接口个数，不逐条返回。 */
  few: number;
  curve: CurvePoint[];
  /** 近 30 天记到的访问次数。 */
  visits: number;
  /** 每个系统，没人访问的也在；各类标准只有有结论的。 */
  systems: SpeedSystem[];
  kinds: { kind: SpeedKind; curve: CurvePoint[] }[];
}
export interface SpeedDetail {
  item: SpeedItem;
  autoKind: SpeedKind;
  canEdit: boolean;
  days: { day: string; r: DayReading | null }[];
  branches: BranchReading[];
  findings: Finding[];
  brief: string;
}
