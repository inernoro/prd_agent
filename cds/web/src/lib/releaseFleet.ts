/**
 * 发布中心「全部环境」的取数与判据。纯函数，能单测，不散进 JSX 里各写一份。
 *
 * 1. **缺数据明说缺什么**：未监测 / 样本不足 / 无法计算 / 未发布过，绝不渲染成 0 或 100%。
 * 2. **极端值换量纲**：时长不足 1 小时写分钟，占比小于 0.1% 写「不足 0.1%」。
 * 3. 面板只给状态和数字，不拼整句判断。
 */

import { isReleaseFailed, isReleaseTerminal, type CenterRow } from '@/pages/release-center/types';
import { releaseActorLabel } from './releaseProvenance';

export type FleetHealth = 'healthy' | 'failed' | 'unmonitored';
export type FleetType = 'production' | 'staging' | 'other';

export interface FleetLastRelease {
  atMs: number;
  by: string;
  durationSec: number | null;
  /**
   * 这条记录的**原始状态**，不做二分。
   *
   * 原来这里是 `ok: boolean`，等价于「不是 success 就算失败」——于是发布进行中
   * （queued / running / healthchecking / rollback_running）的环境在矩阵里全都
   * 显示成红色「失败」。每一次正常发布的过程中，生产那一行都在报假故障。
   *
   * 没有 run 记录、只有一个历史时间戳时给空串：那种情况下我们**不知道**它成没成，
   * 不许替它宣布成功（原来那一档硬写 `ok: true`）。
   */
  status: string;
}

export interface FleetDora {
  deploys: number;
  /** 0..1；样本不足时后端给 null，这里原样保留。 */
  changeFailureRatio: number | null;
  medianRecoveryMin: number | null;
}

/** 矩阵一行需要的全部字段。只从 CenterRow 取，不发明。 */
export interface FleetEnv {
  id: string;
  name: string;
  host: string;
  type: FleetType;
  isPrimary: boolean;
  enabled: boolean;
  liveSha: string;
  /** 落后主干几个提交。后端算不出时缺席（null），不是 0。 */
  behindMain: number | null;
  /** 算不出落后数时后端给的原因。 */
  behindReason: string;
  health: FleetHealth;
  /**
   * 近 24 小时可用率，**百分数 0..100**。没接探测时是 null。
   *
   * 后端 `ReleaseHealthProbe.availability24h` 是**比率 0..1**（见
   * release-health-snapshot.ts，shared.tsx 的 formatAvailability 也是 ×100）。
   * 这里在入口处一次换算成百分数，页面里就不用记「这个字段是哪种量纲」——
   * 记错的代价是 100% 显示成 1.00%，而且看着像个正常数字，没人会怀疑。
   */
  availability24h: number | null;
  lastRelease: FleetLastRelease | null;
  canRollback: boolean;
  /** 可提升到这个环境的候选版本 sha。 */
  promotableSha: string | null;
  /**
   * 这个候选**现在**能不能真发出去。false = 源环境那一版已经不是分支 tip，
   * 点下去必然吃一句「分支已前进…已拒绝发布」。
   *
   * 后端早就算好了（`row.promotion.executable`），概览卡也一直在用；矩阵这一层
   * 原来只取了 sha，于是同一个候选在概览里是「灰按钮 + 原因」，在矩阵里是
   * 「亮按钮 + 点了必失败」。没有候选时为 null。
   */
  promotableExecutable: boolean | null;
  /** executable=false 时的人话原因，直接给按钮当 title。 */
  promotableBlockedReason: string | null;
  dora: FleetDora | null;
}

/* ── 量纲 ──────────────────────────────────────────────────────────── */

/** 占比。小于 0.1% 不写 `0.05%`，写「不足 0.1%」——那个量级下小数点后两位是噪音。 */
export function formatFleetPercent(value: number | null | undefined): string | null {
  if (value === null || value === undefined || Number.isNaN(value)) return null;
  if (value > 0 && value < 0.1) return '不足 0.1%';
  return `${Number(value.toFixed(2))}%`;
}

/** 时长（分钟）。不足 1 小时写分钟，不写「0 小时」。 */
export function formatFleetMinutes(min: number | null | undefined): string | null {
  if (min === null || min === undefined || Number.isNaN(min)) return null;
  const whole = Math.round(min);
  if (whole < 60) return `${whole} 分钟`;
  const h = Math.floor(whole / 60);
  const m = whole % 60;
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 耗时（秒）。 */
export function formatFleetDuration(sec: number | null | undefined): string | null {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return null;
  const whole = Math.round(sec);
  if (whole < 60) return `${whole} 秒`;
  if (whole < 3600) {
    const m = Math.floor(whole / 60);
    const s = whole % 60;
    return s ? `${m} 分 ${s} 秒` : `${m} 分钟`;
  }
  const h = Math.floor(whole / 3600);
  const m = Math.round((whole % 3600) / 60);
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`;
}

/** 相对时间。 */
export function formatFleetAgo(atMs: number | null, nowMs: number): string {
  if (atMs === null) return '从未发布';
  const min = Math.max(0, Math.round((nowMs - atMs) / 60_000));
  if (min < 60) return `${min} 分钟前`;
  if (min < 1440) return `${Math.floor(min / 60)} 小时前`;
  return `${Math.floor(min / 1440)} 天前`;
}

/* ── CenterRow → FleetEnv ─────────────────────────────────────────── */

export function toFleetEnv(row: CenterRow): FleetEnv {
  const probe = row.health;
  // 后端 status 只有 healthy / failed / unknown；unknown 与「压根没有探测记录」
  // 都归成「未监测」——它们对用户是同一件事：这一格算不出来。
  const health: FleetHealth = probe?.status === 'healthy'
    ? 'healthy'
    : probe?.status === 'failed' ? 'failed' : 'unmonitored';

  const run = row.latestRun;
  const startedMs = run?.startedAt ? Date.parse(run.startedAt) : NaN;
  const finishedMs = run?.finishedAt ? Date.parse(run.finishedAt) : NaN;
  const lastAtMs = Number.isFinite(startedMs)
    ? startedMs
    : (row.lastReleasedAt ? Date.parse(row.lastReleasedAt) : NaN);

  const lastRelease: FleetLastRelease | null = Number.isFinite(lastAtMs)
    ? {
      atMs: lastAtMs,
      by: releaseActorLabel(run ? run.operator : row.lastOperator),
      durationSec: Number.isFinite(startedMs) && Number.isFinite(finishedMs)
        ? Math.max(0, Math.round((finishedMs - startedMs) / 1000))
        : null,
      status: run?.status || '',
    }
    : null;

  const dora: FleetDora | null = row.dora
    ? {
      deploys: row.dora.frequency.successCount,
      changeFailureRatio: row.dora.changeFailure.ratio,
      medianRecoveryMin: row.dora.recovery.p50Ms === null ? null : row.dora.recovery.p50Ms / 60_000,
    }
    : null;

  const environment = row.target.environment;
  return {
    id: row.target.id,
    name: row.target.name,
    host: row.target.ssh?.host || row.target.type || '',
    type: environment === 'production' || environment === 'staging' ? environment : 'other',
    isPrimary: Boolean(row.target.isCanonical),
    enabled: row.target.isEnabled !== false,
    liveSha: row.currentCommit || '',
    behindMain: typeof row.commitPosition?.behindCount === 'number' ? row.commitPosition.behindCount : null,
    behindReason: row.commitPosition?.reason || '',
    health,
    // ×100：后端给的是比率，这一层统一成百分数（漏乘会把 100% 显示成 1.00%）
    availability24h: typeof probe?.availability24h === 'number' ? probe.availability24h * 100 : null,
    lastRelease,
    canRollback: Boolean(row.canRollback),
    promotableSha: row.promotion?.commitSha || null,
    promotableExecutable: row.promotion ? row.promotion.executable !== false : null,
    promotableBlockedReason: row.promotion?.blockedReason || null,
    dora,
  };
}

/* ── 状态筛选 ──────────────────────────────────────────────────────── */

export type FleetStatusKey = 'failed' | 'releaseFailed' | 'releasing' | 'behind' | 'healthy' | 'unmonitored';

/** 列表上方可点的状态数。要处理的排前面；一个环境可以同时占几项（例如健康但落后）。 */
export const FLEET_STATUSES: Array<{ key: FleetStatusKey; label: string }> = [
  { key: 'failed', label: '异常' },
  { key: 'releaseFailed', label: '发布失败' },
  { key: 'releasing', label: '发布中' },
  { key: 'behind', label: '落后主干' },
  { key: 'healthy', label: '健康' },
  { key: 'unmonitored', label: '未监测' },
];

/** 在途状态既不是成功也不是失败；没有 run 记录时状态为空，不算在途。 */
export function fleetReleasing(env: FleetEnv): boolean {
  const status = env.lastRelease?.status || '';
  return Boolean(status) && !isReleaseTerminal(status);
}

export function fleetHasStatus(env: FleetEnv, key: FleetStatusKey): boolean {
  switch (key) {
    case 'releaseFailed': return isReleaseFailed(env.lastRelease?.status || '');
    case 'releasing': return fleetReleasing(env);
    case 'behind': return env.enabled && (env.behindMain || 0) > 0;
    default: return env.health === key;
  }
}

/* ── 排序 ──────────────────────────────────────────────────────────── */

export type FleetSortKey = 'severity' | 'name' | 'type' | 'behind' | 'last';

export const FLEET_SORTS: Array<{ key: FleetSortKey; label: string }> = [
  { key: 'severity', label: '严重度' },
  { key: 'name', label: '名称' },
  { key: 'type', label: '类型' },
  { key: 'behind', label: '落后提交' },
  { key: 'last', label: '最近发布' },
];

const SEVERITY: Record<FleetHealth, number> = { failed: 0, healthy: 1, unmonitored: 2 };
const TYPE_ORDER: FleetType[] = ['production', 'staging', 'other'];

/** 默认严重度：失败 → 健康 → 未监测，同档再按落后数降序。 */
export function sortFleet(envs: FleetEnv[], key: FleetSortKey): FleetEnv[] {
  const list = envs.slice();
  switch (key) {
    case 'name':
      return list.sort((a, b) => a.name.localeCompare(b.name));
    case 'type':
      return list.sort((a, b) => TYPE_ORDER.indexOf(a.type) - TYPE_ORDER.indexOf(b.type));
    case 'behind':
      // 算不出的排最后：它不是「落后 0」，不该混进最新那一头。
      return list.sort((a, b) => (b.behindMain ?? -1) - (a.behindMain ?? -1));
    case 'last':
      return list.sort((a, b) => (b.lastRelease?.atMs ?? -1) - (a.lastRelease?.atMs ?? -1));
    default:
      return list.sort((a, b) => SEVERITY[a.health] - SEVERITY[b.health] || (b.behindMain || 0) - (a.behindMain || 0));
  }
}

/* ── 单元格文案 ────────────────────────────────────────────────────── */

export function fleetTypeText(type: FleetType): string {
  return type === 'production' ? '生产' : type === 'staging' ? '预发' : '其它';
}

export function fleetHealthText(health: FleetHealth): string {
  return health === 'healthy' ? '健康' : health === 'failed' ? '异常' : '未监测';
}

/** 可用率格。未监测就写「未监测」——**绝不写 0% 或 100%**。 */
export function fleetAvailabilityText(env: FleetEnv): string {
  if (env.availability24h === null) return env.health === 'unmonitored' ? '未监测' : '无数据';
  return formatFleetPercent(env.availability24h) || '无数据';
}

export function fleetBehindText(env: FleetEnv): string {
  if (env.behindMain === null) return '无法计算';
  return env.behindMain === 0 ? '已是最新' : `落后 ${env.behindMain} 个`;
}
