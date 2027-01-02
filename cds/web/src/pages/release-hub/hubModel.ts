/**
 * 发布中心的数据形状与读数函数。
 *
 * 一切从「发布单」出发：一次发布 = 一个版本 + 若干环境 + 分波顺序（可带观察期、审批、定时）。
 * 环境的线上版本、版本矩阵、待处理清单、历史都是发布单的不同读法，接口 GET /api/releases/hub 一次给全，
 * 页面只做展示和操作，不在前端推断状态（避免三套视图各算各的、对不上）。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiRequest } from '@/lib/api';
import type { Tone } from '@/pages/release-center/shared';

export type HealthStatus = 'healthy' | 'degraded' | 'down' | 'unknown';
export type ItemState = 'pending' | 'queued' | 'awaiting-approval' | 'running' | 'success' | 'failed' | 'paused' | 'cancelled' | 'rejected';
export type WaveState = 'pending' | 'running' | 'observing' | 'done' | 'failed' | 'paused' | 'cancelled';
export type OrderStatus = 'scheduled' | 'running' | 'awaiting-approval' | 'success' | 'failed' | 'partial' | 'cancelled';
export type Trigger = 'manual' | 'promote' | 'push' | 'schedule' | 'rollback' | 'retry';

export interface HubRule { id: string; envId: string; kind: 'push' | 'schedule'; text: string; enabled: boolean; nextAt?: string; note?: string }
export interface HubActivity {
  orderId: string; number: number; by: string; state: 'running' | 'queued' | 'awaiting-approval' | 'scheduled'; commit: string; wave: number; waveCount: number; runId?: string;
  startedAt?: string; scheduledAt?: string; progress?: { done: number; total: number; label: string }; waitingFor?: 'observe' | 'wave';
}
export interface HubEnvironment {
  id: string; name: string; short: string; group: 'internal' | 'customer';
  kind: 'staging' | 'production' | 'other' | 'customer'; environment: 'staging' | 'production' | 'other';
  /** 自己的线上：发布默认发到这里 */
  primary: boolean; canonical: boolean; mode: string; host: string; user: string; port: number; hostRef: string;
  /** 健康检查的完整地址 */
  url?: string; appPath: string; script: string;
  approval?: { approver: string; note: string };
  health: { status: HealthStatus; availability24h?: number; p95Ms?: number; series: Array<number | null>; note?: string; checkedAt?: string };
  commit?: string; releasedAt?: string; releasedBy?: string;
  /** 落后主干几个提交；算不出来是 null，原因在 behindReason */
  behind?: number | null; behindReason?: string;
  lastFailure?: { runId: string; orderId: string; commit: string; at?: string; reason: string;
    /** 发布脚本逐条列出的拦截项 */
    blocks: string[]; suggestion?: string; recheck?: { at: string; by: string; ok: boolean; message: string } };
  activity?: HubActivity; rule?: HubRule;
  trail: Array<{ runId: string; orderId: string; number?: number; commit: string; status: string; at?: string; by?: string; trigger: Trigger }>;
  createdAt?: string;
  /** 这个环境发一次一般多久（秒）：服务端取最近几次成功发布用时的中位数 */
  typicalSec?: number;
}
export interface HubVersion { sha: string; short: string; tag?: string; subject: string; author: string; at: string; envIds: string[]; rolling: string[]; failed: string[];
  /** 能不能直接发，不能发时 blockedReason 说明原因 */
  releasable: boolean; blockedReason?: string;
  /** 在主干上：只有主干上的版本之间能比先后 */
  onMain: boolean; branch?: string }
export interface HubItem {
  envId: string; name: string; state: ItemState; runId?: string; error?: string; startedAt?: string; finishedAt?: string; progress?: { done: number; total: number; label: string };
  approval?: { id: string; approvedAt?: string; by?: string; rejectedAt?: string; reason?: string; approver: string; applicant: boolean; mayReview: boolean; expiresAt: string };
}
export interface HubWave { name: string; state: WaveState; startAt?: string; observeMin: number; observeUntil?: string; items: HubItem[] }
export interface HubOrder {
  id: string; number: string; commit: string; tag?: string; subject?: string; branch?: string; trigger: Trigger; adopted?: boolean; haltedReason?: string; createdBy: string; createdAt: string; note: string; source?: string; ruleId?: string;
  status: OrderStatus; scheduledAt?: string; startedAt?: string; finishedAt?: string; cancelledBy?: string; waves: HubWave[];
  events: Array<{ at: string; text: string; tone?: 'ok' | 'bad' | 'warn' }>;
}
export interface HubAttention { id: string; tone: 'warn' | 'bad'; detail: string; action: { kind: 'approve' | 'diagnose' | 'env'; orderId?: string; envId: string; runId?: string } }
export interface HubData {
  project: { id: string; name: string; repo: string; mainBranch: string }; me: string; now: string; etag: string;
  /** 主干在 CDS 上跑着的那个环境：发布的来源。没部署过就没有 */
  main?: { branchId: string; status: string; commit?: string; deployedAt?: string; previewUrl?: string };
  environments: HubEnvironment[]; versions: HubVersion[];
  /** 其他分支正在运行的最新一版 */
  branches: HubVersion[]; versionsNote?: string;
  orders: HubOrder[]; rules: HubRule[]; attention: HubAttention[];
  /** 最近几次发布（含正在发的），主页面直接列出 */
  recent: HubRecentRun[];
  /** 近 N 天：次数、失败数、失败率、失败后恢复用时中位数（没有样本为 null，不拿 0 顶替） */
  stats: { windowDays: number; total: number; failed: number; ratio: number | null; recoveryP50Ms: number | null };
}

export interface HubRecentRun {
  releaseId: string; targetId: string; commitSha: string; status: string; startedAt: string; finishedAt?: string;
  orderId: string; trigger: Trigger; actor: string; step: string | null;
}
export interface PreflightEnv { envId: string; skip: boolean; items: Array<{ id: string; label: string; status: 'pass' | 'warn' | 'fail' | 'skip'; message: string; blocking: boolean }> }
export interface CreatedOrder { order: { id: string; number: number } }

type HubResponse = HubData | { unchanged: true; now: string; etag: string };

/**
 * 读接口并每 2 秒刷新。带上手里那份的标记，内容没变服务端只回一个标记；这时也只在分钟变了才重渲染
 * （「3 分钟前」要跟着走）。页面在后台时不刷新；切项目后晚到的旧响应丢掉。
 */
export function useReleaseHub(projectId: string): {
  data: HubData | null; error: string; reload: () => Promise<void>;
  act: <T = unknown>(path: string, body?: unknown, method?: 'POST' | 'PATCH') => Promise<T>;
} {
  const [data, setData] = useState<HubData | null>(null);
  const [error, setError] = useState('');
  const last = useRef('');
  const current = useRef(projectId);
  const seq = useRef({ sent: 0, seen: 0 });
  current.current = projectId;
  const reload = useCallback(async () => {
    if (!projectId) return;
    const mine = ++seq.current.sent;
    const fresh = () => current.current === projectId && mine > seq.current.seen;
    try {
      const since = last.current ? `&since=${encodeURIComponent(last.current)}` : '';
      const res = await apiRequest<HubResponse>(`/api/releases/hub?project=${encodeURIComponent(projectId)}${since}`);
      if (!fresh()) return;
      seq.current.seen = mine;
      setError('');
      if ('unchanged' in res) setData((had) => (had && had.now.slice(0, 16) !== res.now.slice(0, 16) ? { ...had, now: res.now } : had));
      else { last.current = res.etag; setData(res); }
    } catch (err) { if (fresh()) { seq.current.seen = mine; setError(errorText(err)); } }
  }, [projectId]);
  useEffect(() => {
    last.current = '';
    setData(null); setError('');
    void reload();
    let busy = false;
    const timer = window.setInterval(() => {
      if (document.hidden || busy) return;
      busy = true;
      void reload().finally(() => { busy = false; });
    }, 2000);
    return () => window.clearInterval(timer);
  }, [reload]);
  const act = useCallback(async <T,>(path: string, body: unknown = {}, method: 'POST' | 'PATCH' = 'POST') => {
    const res = await apiRequest<T>(path, { method, body });
    await reload();
    return res;
  }, [reload]);
  return { data, error, reload, act };
}

/* ── 读数 ── */
export const shortSha = (sha?: string) => (sha ? sha.slice(0, 7) : '');
/** 主干上的版本和其他分支的最新一版都算；都没有就是 undefined，只能显示提交号 */
export function findVersion(data: HubData | null, sha?: string): HubVersion | undefined {
  return sha ? data?.versions.find((x) => x.sha === sha) ?? data?.branches.find((x) => x.sha === sha) : undefined;
}
/**
 * 两个版本谁新：正数是 a 比 b 新几个提交，负数是旧几个，0 是同一版。
 * 只有都在主干最近那段提交里才比得出来；比不出来是 undefined，页面就不说先后。
 */
export function newerBy(data: HubData, a?: string, b?: string): number | undefined {
  if (!a || !b) return undefined;
  if (a === b) return 0;
  const at = data.versions.findIndex((x) => x.sha === a); const to = data.versions.findIndex((x) => x.sha === b);
  return at >= 0 && to >= 0 && data.versions[at].onMain && data.versions[to].onMain ? to - at : undefined;
}
/** 默认发哪一版：主干上最新的、现在就能发的那一版 */
export function latestReleasable(data: HubData): HubVersion | undefined { return data.versions.find((v) => v.onMain && v.releasable); }
/** 自己的正式环境。客户的不算，没接上就是 undefined（和服务端 ownProduction 一个口径） */
export function productionEnv(data: HubData): HubEnvironment | undefined { return data.environments.find((e) => e.primary) ?? data.environments.find((e) => e.kind === 'production'); }

/** 发 main 的哪一版：main 环境正跑着的那一版；它发不了就退到主干上最近能发的 */
export function mainCandidate(data: HubData): HubVersion | undefined {
  return (data.main?.status === 'running' ? data.versions.find((v) => v.sha === data.main?.commit && v.releasable) : undefined) ?? latestReleasable(data);
}

export type NextKind = 'connect' | 'deploy-main' | 'watch' | 'approve' | 'release' | 'retry' | 'none';
/**
 * 「main → 正式环境」现在该做什么：一句话加一个动作。电脑、手机、按钮文字都从这里来，不各写各的。
 * 顺序有讲究：没接上 → 正在发 → 等批准 → main 发不了 → 已是最新 → 上次失败 → 该发。
 */
export function nextStep(data: HubData): { kind: NextKind; tone: Tone; text: string; button: string; commit?: string; ahead?: number } {
  const branch = data.project.mainBranch; const prod = productionEnv(data);
  if (!prod) return { kind: 'connect', tone: 'muted', text: '还没告诉 CDS 正式环境在哪。接一次就行，以后每次点一下就发。', button: '接上正式环境' };
  const a = prod.activity;
  if (a && a.state !== 'scheduled') {
    const what = versionName(data, a.commit);
    if (a.state === 'awaiting-approval') return { kind: 'approve', tone: 'warn', text: `${actorName(a.by)} 要把 ${what} 发到正式环境，在等另一位成员批准。`, button: '看这次发布', commit: a.commit };
    return { kind: 'watch', tone: 'warn', text: `正在发 ${what}${a.progress ? `，第 ${Math.min(a.progress.done + 1, a.progress.total)}/${a.progress.total} 步${a.progress.label ? `：${a.progress.label}` : ''}` : ''}`, button: '看过程', commit: a.commit };
  }
  const pick = mainCandidate(data);
  if (!pick) return { kind: 'deploy-main', tone: 'warn', text: `${branch} 还没在 CDS 上跑起来。先部署它，跑起来的那一版才能发。`, button: `去部署 ${branch}` };
  if (prod.commit === pick.sha) return { kind: 'none', tone: 'ok', text: data.main?.commit === pick.sha ? `正式环境和 ${branch} 现在是同一版，没有要发的。` : `正式环境已经是能发的最新一版。${branch} ${data.main?.commit ? '现在跑的那版还发不了' : '还没在 CDS 上跑起来'}。`, button: '', commit: pick.sha, ahead: 0 };
  const ahead = newerBy(data, pick.sha, prod.commit);
  if (failing(prod) && prod.lastFailure!.commit === pick.sha) return { kind: 'retry', tone: 'bad', text: `上次没发成：${prod.lastFailure!.reason}。${prod.commit ? '正式环境还是旧版。' : ''}`, button: '再发一次', commit: pick.sha, ahead };
  const text = !prod.commit ? '已经接上，这是第一次发布。' : ahead === undefined ? '两边不是同一版，算不出差几个提交。' : ahead > 0 ? `有 ${ahead} 个提交还没到正式环境。` : `正式环境比 ${branch} 现在跑的还新，发过去会退回 ${-ahead} 个提交。`;
  return { kind: 'release', tone: 'warn', text, button: '发布到正式环境', commit: pick.sha, ahead };
}
/** 发布单号：#12。列表里没有（太旧被清理、刚创建还没刷新）就不编 */
export function orderNumber(data: HubData | null, id?: string): string { return data?.orders.find((o) => o.id === id)?.number ?? ''; }
/** 上次发布失败、线上还不是那一版、也没人处理过 */
export function failing(e: HubEnvironment): boolean { return Boolean(e.lastFailure && e.lastFailure.commit !== e.commit && !e.lastFailure.recheck?.ok); }
export function versionName(data: HubData | null, sha?: string): string {
  if (!sha) return '还没发布过';
  const v = findVersion(data, sha);
  return v?.tag ? `${v.tag}` : shortSha(sha);
}
export function envName(data: HubData | null, id: string): string { return data?.environments.find((e) => e.id === id)?.name ?? id; }

export function actorName(actor?: string): string {
  if (!actor) return '未知';
  if (actor.startsWith('user:')) return actor.split(':')[2] || '未知';
  if (actor.startsWith('ai:key:')) return '项目 Agent';
  if (actor.startsWith('system:scheduled-job:')) return '定时规则';
  return actor;
}

const STEP_TITLE: Record<string, string> = { connect: '连接目标', prepare: '进入站点目录', deploy: '执行发布命令', rollback: '准备回到旧版', healthcheck: '验证最终入口', record: '记录结果' };
/** 步骤名：以执行记录里的为准，只拿到步骤 id 时用通用叫法。脚本步骤的 id 是 script:<文件名> */
export function stepTitle(id?: string | null, title?: string): string {
  if (title) return title;
  if (!id) return '准备中';
  return STEP_TITLE[id] ?? (id.startsWith('script:') ? `执行 ${id.slice(7)}` : '执行中');
}
export const TRIGGER_LABEL: Record<Trigger, string> = { manual: '手动', promote: '提升', push: '推送触发', schedule: '定时', rollback: '回滚', retry: '重发' };

export const ITEM_LABEL: Record<ItemState, string> = {
  pending: '计划中', queued: '排队', 'awaiting-approval': '等审批', running: '发布中', success: '成功', failed: '失败', paused: '已暂停', cancelled: '已取消', rejected: '被驳回',
};
export function itemTone(state: ItemState): Tone {
  if (state === 'success') return 'ok';
  if (state === 'failed' || state === 'rejected') return 'bad';
  if (state === 'running' || state === 'awaiting-approval') return 'warn';
  return 'muted';
}

export const ORDER_LABEL: Record<OrderStatus, string> = {
  scheduled: '计划中', running: '进行中', 'awaiting-approval': '等审批', success: '完成', failed: '失败', partial: '部分完成', cancelled: '已取消',
};
export function orderTone(status: OrderStatus): Tone {
  if (status === 'success') return 'ok';
  if (status === 'failed') return 'bad';
  if (status === 'running' || status === 'awaiting-approval' || status === 'partial') return 'warn';
  return 'muted';
}

export const HEALTH_LABEL: Record<HealthStatus, string> = { healthy: '健康', degraded: '不稳定', down: '不可用', unknown: '未监测' };
export function healthTone(status: HealthStatus): Tone {
  if (status === 'healthy') return 'ok';
  if (status === 'degraded') return 'warn';
  if (status === 'down') return 'bad';
  return 'muted';
}

/** 「3 分钟前」「明天 02:00」这类相对时间 */
export function relTime(iso?: string, now = Date.now()): string {
  if (!iso) return '-';
  const t = Date.parse(iso);
  const diff = Math.round((now - t) / 1000);
  const d = new Date(t);
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diff < 0) {
    const ahead = -diff;
    if (ahead < 60) return '马上';
    if (ahead < 3600) return `${Math.round(ahead / 60)} 分钟后`;
    const days = Math.round((new Date(d.toDateString()).getTime() - new Date(new Date(now).toDateString()).getTime()) / 86_400_000);
    return `${days === 0 ? '今天' : days === 1 ? '明天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`} ${hm}`;
  }
  if (diff < 45) return '刚刚';
  if (diff < 3600) return `${Math.max(1, Math.round(diff / 60))} 分钟前`;
  if (diff < 6 * 3600) return `${Math.round(diff / 3600)} 小时前`;
  const days = Math.round((new Date(new Date(now).toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86_400_000);
  return `${days === 0 ? '今天' : days === 1 ? '昨天' : `${d.getMonth() + 1} 月 ${d.getDate()} 日`} ${hm}`;
}

/** 时:分:秒，24 小时制。不用 toLocaleTimeString：浏览器是英文时会显示成「7:40:26 PM」 */
export function clock(iso?: string): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

export function activityLabel(a: HubActivity): string {
  if (a.state === 'running') return a.progress ? `发布中 ${a.progress.done}/${a.progress.total}` : '发布中';
  if (a.state === 'awaiting-approval') return '等审批';
  if (a.state === 'scheduled') return `计划 ${relTime(a.scheduledAt)}`;
  return a.waitingFor === 'observe' ? `排队 · 上一波观察中` : `排队 · 第 ${a.wave} 波`;
}

/** 发起发布的预填（从环境、版本、发布单任一处进入都走同一个对话框） */
export interface ComposerIntent { commit?: string; envIds?: string[]; trigger?: Trigger; source?: string; note?: string }

/** 待处理的标题：先说是哪个环境、什么事（一行），细节放第二行 */
export function attentionTitle(data: HubData, a: HubAttention): string {
  const name = envName(data, a.action.envId);
  if (a.action.kind === 'approve') return `${name} 等你批准`;
  if (a.action.kind === 'diagnose') return data.environments.find((e) => e.id === a.action.envId)?.lastFailure?.blocks.length ? `${name} 上次发布被拦住` : `${name} 上次发布失败`;
  return `${name} ${a.tone === 'bad' ? '不可用' : '不稳定'}`;
}
export function attentionDetail(a: HubAttention): string { return a.detail; }
/** 待处理的去处：一个动词 */
/** 接口报错只留服务端说的那句话：「POST /api/… 失败：」「(HTTP 409) · requestId=…」是给开发者看的，控制台里有 */
export function errorText(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^(?:GET|POST|PUT|PATCH|DELETE) \S+ 失败：/, '').replace(/ \(HTTP \d+\)(?: · requestId=\S+)?$/, '') || raw;
}

/** 失败信息里拼着的整段脚本输出切掉，只留前面那句人话；原文在执行过程里 */
export function briefError(text: string): string { const t = text.split(/\s*-{3}\s/)[0].trim(); return t.length > 160 ? `${t.slice(0, 160)}…` : t; }

export function attentionAction(a: HubData['attention'][number]): string { return a.action.kind === 'approve' ? '去审批' : a.action.kind === 'diagnose' ? '看原因' : '查看'; }
/** 先看失败的，再看要审批、变慢的 */
export function attentionSorted(data: HubData): HubData['attention'] { return [...data.attention].sort((x, y) => (x.tone === 'bad' ? 0 : 1) - (y.tone === 'bad' ? 0 : 1)); }

/**
 * 输入宽容（波斯特法则）：搜索时不计较大小写、全角半角、空格和连字符，版本号前的 v、发布单前的 #。
 * 「华东 银行」「HUADONG」「V2.14」「＃1042」都能找到。
 */
export function loose(text: string | undefined | null): string {
  return String(text ?? '').normalize('NFKC').toLowerCase().replace(/[\s\-_/·.]+/g, '').replace(/^[v#]/, '');
}
export function looseHit(query: string, ...fields: Array<string | undefined | null>): boolean {
  const q = loose(query);
  return !q || fields.some((f) => loose(f).includes(q));
}

/** 用了多久。不到一秒按 1 秒说，不写 0 秒 */
export function spanText(ms: number): string {
  if (ms < 60_000) return `${Math.max(1, Math.round(ms / 1000))} 秒`;
  if (ms < 3_600_000) { const s = Math.round((ms % 60_000) / 1000); return ms < 600_000 && s && s < 60 ? `${Math.floor(ms / 60_000)} 分 ${s} 秒` : `${Math.round(ms / 60_000)} 分钟`; }
  const h = Math.floor(ms / 3_600_000); const m = Math.round((ms % 3_600_000) / 60_000);
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 两个时刻之间多久；缺一头就不算 */
export function spanMs(from?: string, to?: string): number | undefined {
  const ms = from && to ? Date.parse(to) - Date.parse(from) : NaN;
  return Number.isFinite(ms) && ms >= 0 ? ms : undefined;
}
