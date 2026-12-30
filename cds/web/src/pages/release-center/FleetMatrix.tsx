/**
 * 全部环境——发布中心的第一屏。
 *
 * 一套系统常要发到很多环境（例如很多客户），所以这里横着比：每个环境线上是哪一版、
 * 健不健康、落后多少、谁在什么时候发的、下次什么时候自动发。顶上的状态数可以点，点了就筛。
 * 这是操作面板：只放状态和操作，不写整句判断。
 *
 * 判据都在 lib/releaseFleet.ts（可单测）：
 *   - 缺数据明说缺什么，绝不渲染成 0 或 100%
 *   - 发布中心不执行**普通**发布，发布/回滚都跳发布工作台；提升是例外，
 *     它带着钉死的 commit，必须留在本页走 StartReleaseDialog（见 RowActions）
 */

import { useState } from 'react';
import { ArrowUpCircle, CalendarClock, ListChecks, Loader2, RotateCcw, Rocket, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { runTone, statusLabel } from './shared';
import {
  FLEET_SORTS,
  FLEET_STATUSES,
  fleetAvailabilityText,
  fleetBehindText,
  fleetHealthText,
  fleetHasStatus,
  fleetReleasing,
  fleetTypeText,
  formatFleetAgo,
  formatFleetDuration,
  formatFleetMinutes,
  formatFleetPercent,
  sortFleet,
  type FleetEnv,
  type FleetSortKey,
  type FleetStatusKey,
} from '@/lib/releaseFleet';

export interface FleetMatrixProps {
  envs: FleetEnv[];
  sort: FleetSortKey;
  onSort: (key: FleetSortKey) => void;
  nowMs: number;
  /** 实测宽度放得下七列走表格，否则走卡片。 */
  wide: boolean;
  /** 提交号 → 提交说明。版本号没人认得，说明才看得出线上是什么。 */
  subjects?: Record<string, string | undefined>;
  /** 环境 id → 下次自动发布，例如「今天 22:00」。没有就不显示。 */
  nextRelease?: Record<string, string | undefined>;
  /** 下钻到「环境与配置」。 */
  onInspect: (envId: string) => void;
  /** 行内动作。deploy/rollback 跳发布工作台，promote 留在发布中心本页。 */
  onExecute: (envId: string, intent: 'deploy' | 'promote' | 'rollback') => void;
  /** 打开最近一次发布的日志。 */
  onOpenLogs: (envId: string) => void;
}

/** 环境不多时搜索只是占地方；一套系统发给很多客户时没有它就找不到。 */
const SEARCH_THRESHOLD = 6;

const TYPE_CLASS: Record<FleetEnv['type'], string> = {
  production: 'text-bad',
  staging: 'text-warn',
  other: 'text-muted-foreground',
};

const HEALTH_DOT: Record<FleetEnv['health'], string> = {
  healthy: 'bg-ok',
  failed: 'bg-bad',
  unmonitored: 'bg-[hsl(var(--hairline-strong))]',
};

const HEALTH_TEXT: Record<FleetEnv['health'], string> = {
  healthy: 'text-ok',
  failed: 'text-bad font-bold',
  unmonitored: 'text-muted-foreground',
};

const STATUS_DOT: Record<FleetStatusKey, string> = {
  healthy: 'bg-ok', failed: 'bg-bad', unmonitored: 'bg-[hsl(var(--hairline-strong))]',
  behind: 'bg-warn', releasing: 'bg-primary', releaseFailed: 'bg-bad',
};

/** 表头与单元格共用同一套列宽，改一处就够——两处各写一份必然漂移。 */
const COLUMNS = 'minmax(11rem,1.1fr) 5.5rem minmax(11rem,1.5fr) 10.5rem 7.5rem 9rem 12.75rem';

function VersionCell({ env, subject }: { env: FleetEnv; subject?: string }): JSX.Element {
  if (!env.liveSha) return <span className="text-xs text-muted-foreground">未发布过</span>;
  return (
    <span className="block min-w-0">
      <span className="block truncate text-[0.7812rem]" title={subject}>{subject || '没有提交说明'}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-[0.6875rem]">
        <span className="cds-ident text-muted-foreground">{env.liveSha.slice(0, 7)}</span>
        <span
          title={env.behindReason || undefined}
          className={`truncate ${env.behindMain === null ? 'text-muted-foreground' : env.behindMain === 0 ? 'text-ok' : env.behindMain >= 12 ? 'font-bold text-bad' : 'text-warn'}`}
        >
          {fleetBehindText(env)}
        </span>
        {env.promotableSha ? (
          <span className="shrink-0 rounded-[0.3125rem] bg-primary/[0.12] px-1.5 cds-ident text-[0.625rem] text-primary">可提升 {env.promotableSha.slice(0, 7)}</span>
        ) : null}
      </span>
    </span>
  );
}

function LastReleaseCell({ env, nowMs, onOpenLogs }: { env: FleetEnv; nowMs: number; onOpenLogs: (envId: string) => void }): JSX.Element {
  if (!env.lastRelease) return <span className="text-xs text-muted-foreground">从未发布</span>;
  const duration = formatFleetDuration(env.lastRelease.durationSec);
  // 状态走 shared 那份唯一映射，不按布尔二分：发布进行中既不是成功也不是失败。
  // 状态为空（只有历史时间戳、没有 run 记录）时只显示耗时，不替它宣布成败。
  const status = env.lastRelease.status;
  const tone = status ? runTone(status) : 'muted';
  const toneClass = tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-muted-foreground';
  return (
    <button
      type="button"
      title="查看日志"
      disabled={!status}
      onClick={(event) => { event.stopPropagation(); onOpenLogs(env.id); }}
      className="block w-full min-w-0 text-left enabled:hover:underline"
    >
      <span className="block truncate text-xs">{env.lastRelease.by} · {formatFleetAgo(env.lastRelease.atMs, nowMs)}</span>
      <span className={`block truncate text-[0.6875rem] ${toneClass}`}>{[status ? statusLabel(status) : '', duration].filter(Boolean).join(' · ')}</span>
    </button>
  );
}

function ActivityCell({ env }: { env: FleetEnv }): JSX.Element {
  if (!env.dora) return <span className="text-xs text-muted-foreground">样本不足</span>;
  const failure = env.dora.changeFailureRatio === null ? null : formatFleetPercent(Math.round(env.dora.changeFailureRatio * 10000) / 100);
  const recovery = formatFleetMinutes(env.dora.medianRecoveryMin);
  return (
    <span className="block min-w-0">
      <span className="block truncate text-xs">发布 {env.dora.deploys} 次</span>
      <span className="block truncate text-[0.6875rem] text-muted-foreground">
        {[failure ? `失败率 ${failure}` : '', recovery ? `恢复 ${recovery}` : ''].filter(Boolean).join(' · ') || '样本不足'}
      </span>
    </span>
  );
}

/**
 * 行内动作。
 *
 * 发布 / 回滚跳发布工作台（发布中心自己不执行普通发布）；**提升是例外**——它带着
 * 一个钉死的 commit，必须走本页那套会传 `expectedCommitSha` 的确认弹窗。
 *
 * 主色只给「现在该发」的行：落后主干、从没发过、上次没发成功，或有版本可提升。
 * 每一行都是主色等于没有重点。
 */
function isEnvDueForRelease(env: FleetEnv): boolean {
  return Boolean(env.promotableSha) || !env.liveSha || (env.behindMain || 0) > 0 || fleetHasStatus(env, 'releaseFailed');
}

function RowActions({ env, onInspect, onExecute, onOpenLogs, tall, allowSolidPrimary = true }: {
  env: FleetEnv;
  onInspect: FleetMatrixProps['onInspect'];
  onExecute: FleetMatrixProps['onExecute'];
  onOpenLogs: FleetMatrixProps['onOpenLogs'];
  tall: boolean;
  /** 窄屏卡片模式下每屏只保留一个实心主按钮（M-09），其余待发环境改用柔底主色描边按钮。 */
  allowSolidPrimary?: boolean;
}): JSX.Element {
  const size = tall ? '[&_button]:h-11' : '[&_button]:h-[1.875rem]';
  const promote = Boolean(env.promotableSha);
  // 候选已经不是分支 tip 时后端必然拒发，按钮直接禁用并说明原因。
  const promoteBlocked = promote && env.promotableExecutable === false;
  const actionDisabled = !env.enabled || promoteBlocked;
  const actionTitle = !env.enabled
    ? '该环境已停用，启用后才能发布'
    : promoteBlocked
      ? (env.promotableBlockedReason || '这个候选版本现在提升不了')
      : undefined;
  const due = isEnvDueForRelease(env);
  const useSolidPrimary = due && allowSolidPrimary;
  const useTintedPrimary = due && !allowSolidPrimary;
  return (
    <span className={`flex flex-nowrap items-center justify-end gap-1.5 ${size} [&_button]:rounded-lg [&_button]:px-2.5 ${tall ? 'flex-wrap' : ''}`}>
      {fleetReleasing(env) ? (
        <Button variant="outline" size="sm" className={tall ? 'cds-touch-target' : undefined} onClick={(event) => { event.stopPropagation(); onOpenLogs(env.id); }}>
          <Loader2 className="animate-spin" />
          发布中
        </Button>
      ) : (
        <Button
          size="sm"
          variant={useSolidPrimary ? 'default' : 'outline'}
          disabled={actionDisabled}
          title={actionTitle}
          onClick={(event) => { event.stopPropagation(); onExecute(env.id, promote ? 'promote' : 'deploy'); }}
          className={[
            tall ? 'cds-touch-target' : '',
            useTintedPrimary ? 'border-primary/40 bg-primary/10 text-primary hover:bg-primary/15' : '',
            actionDisabled ? 'opacity-45' : '',
          ].filter(Boolean).join(' ') || undefined}
        >
          {promote ? <ArrowUpCircle /> : <Rocket />}
          {promote ? '提升版本' : '发布'}
        </Button>
      )}
      <Button
        variant="outline"
        size="sm"
        disabled={!env.canRollback}
        title={env.canRollback ? undefined : '这个环境没有可回滚的历史版本'}
        onClick={(event) => { event.stopPropagation(); onExecute(env.id, 'rollback'); }}
        className={[tall ? 'cds-touch-target' : '', env.canRollback ? '' : 'opacity-40'].filter(Boolean).join(' ') || undefined}
      >
        <RotateCcw />
        回滚
      </Button>
      <Button
        variant="outline"
        size="sm"
        aria-label={`${env.name} 的环境与配置`}
        title="环境与配置"
        className={tall ? 'cds-touch-target' : undefined}
        onClick={(event) => { event.stopPropagation(); onInspect(env.id); }}
      >
        <ListChecks />
      </Button>
    </span>
  );
}

function EnvName({ env }: { env: FleetEnv }): JSX.Element {
  return (
    <span className="block min-w-0">
      <span className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-[0.8438rem] font-semibold" title={env.name}>{env.name}</span>
        {env.isPrimary ? <span className="shrink-0 rounded-[0.3125rem] bg-primary/[0.12] px-1.5 py-0.5 text-[0.625rem] text-primary">主目标</span> : null}
        {env.enabled ? null : <span className="shrink-0 rounded-[0.3125rem] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">未启用</span>}
      </span>
      <span className="flex min-w-0 items-center gap-1.5 text-[0.6875rem]">
        <span className={`shrink-0 font-semibold ${TYPE_CLASS[env.type]}`}>{fleetTypeText(env.type)}</span>
        <span className="truncate cds-ident text-muted-foreground">{env.host}</span>
      </span>
    </span>
  );
}

function HealthCell({ env }: { env: FleetEnv }): JSX.Element {
  return (
    <span className="block min-w-0">
      <span className="flex items-center gap-1.5">
        <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${HEALTH_DOT[env.health]}`} />
        <span className={`text-xs ${HEALTH_TEXT[env.health]}`}>{fleetHealthText(env.health)}</span>
      </span>
      {env.health === 'unmonitored' ? null : (
        <span title="近 24 小时可用率" className={`block pl-[0.8125rem] cds-ident text-[0.6875rem] ${env.availability24h !== null && env.availability24h < 99 ? 'text-bad' : 'text-muted-foreground'}`}>
          {fleetAvailabilityText(env)}
        </span>
      )}
    </span>
  );
}

function NextReleaseCell({ text }: { text?: string }): JSX.Element {
  if (!text) return <span className="text-xs text-muted-foreground">—</span>;
  return <span className="flex items-center gap-1.5 text-xs"><CalendarClock className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />{text}</span>;
}

export function FleetMatrix({
  envs, sort, onSort, nowMs, wide, subjects = {}, nextRelease = {}, onInspect, onExecute, onOpenLogs,
}: FleetMatrixProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | FleetEnv['type']>('all');
  const [status, setStatus] = useState<FleetStatusKey | null>(null);
  const searchable = envs.length > SEARCH_THRESHOLD;
  const types = (['production', 'staging', 'other'] as const).filter((item) => envs.some((env) => env.type === item));
  const scoped = envs.filter((env) => type === 'all' || env.type === type);
  const keyword = searchable ? query.trim().toLowerCase() : '';
  const visible = sortFleet(scoped, sort).filter((env) => (!status || fleetHasStatus(env, status))
    && (!keyword || `${env.name} ${env.host} ${env.liveSha} ${env.lastRelease?.by || ''} ${subjects[env.liveSha] || ''}`.toLowerCase().includes(keyword)));
  const SELECT = 'h-8 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-[0.75rem]';

  return (
    <section className="cds-surface-raised cds-hairline overflow-hidden rounded-[0.875rem] border" aria-label="全部环境">
      <div className="flex flex-wrap items-center gap-2 px-[1.125rem] py-3">
        <button
          type="button"
          aria-pressed={status === null}
          onClick={() => setStatus(null)}
          className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[0.7812rem] ${status === null ? 'bg-[hsl(var(--surface-sunken))] font-semibold' : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'}`}
        >
          环境 <span className="cds-ident">{scoped.length}</span>
        </button>
        {FLEET_STATUSES.map((item) => {
          const count = scoped.filter((env) => fleetHasStatus(env, item.key)).length;
          if (count === 0 && status !== item.key) return null;
          return (
            <button
              key={item.key}
              type="button"
              data-fleet-status={item.key}
              aria-pressed={status === item.key}
              onClick={() => setStatus(status === item.key ? null : item.key)}
              className={`flex h-8 items-center gap-1.5 rounded-lg px-2.5 text-[0.7812rem] ${status === item.key ? 'bg-[hsl(var(--surface-sunken))] font-semibold' : 'hover:bg-[hsl(var(--surface-sunken))]'}`}
            >
              <span className={`h-2 w-2 shrink-0 rounded-full ${STATUS_DOT[item.key]}`} />
              {item.label} <span className="cds-ident">{count}</span>
            </button>
          );
        })}
        <span className="flex-1" />
        {searchable ? (
          <label className="flex h-8 w-[15rem] min-w-0 items-center gap-2 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-[0.7812rem] focus-within:border-[hsl(var(--hairline-strong))] max-lg:w-full">
            <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="环境、主机、版本、发布人" aria-label="搜索环境" className="min-w-0 flex-1 bg-transparent outline-none" />
          </label>
        ) : null}
        {types.length > 1 ? (
          <select aria-label="环境类型" value={type} onChange={(event) => setType(event.target.value as typeof type)} className={SELECT}>
            <option value="all">全部类型</option>
            {types.map((item) => <option key={item} value={item}>{fleetTypeText(item)}</option>)}
          </select>
        ) : null}
        {envs.length > 1 ? (
          <select aria-label="排序" value={sort} onChange={(event) => onSort(event.target.value as FleetSortKey)} className={SELECT}>
            {FLEET_SORTS.map((item) => <option key={item.key} value={item.key}>按{item.label}</option>)}
          </select>
        ) : null}
      </div>

      {visible.length === 0 ? (
        <p className="border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-6 text-xs text-muted-foreground">
          没有符合条件的环境
          <button type="button" className="ml-3 text-primary underline" onClick={() => { setQuery(''); setType('all'); setStatus(null); }}>清除筛选</button>
        </p>
      ) : wide ? (
        <>
          <div
            className="grid gap-3 border-y border-[hsl(var(--hairline)/0.6)] bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2 text-[0.6875rem] text-muted-foreground"
            style={{ gridTemplateColumns: COLUMNS }}
          >
            <span>环境</span><span>健康</span><span>线上版本</span><span>最近发布</span><span>下次自动发布</span><span>近 30 天</span><span className="text-right">操作</span>
          </div>
          <div>
            {visible.map((env) => (
              <div
                key={env.id}
                role="button"
                tabIndex={0}
                onClick={() => onInspect(env.id)}
                onKeyDown={(event) => { if (event.key === 'Enter' && event.target === event.currentTarget) onInspect(env.id); }}
                className={`grid cursor-pointer items-center gap-3 border-b border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-2.5 text-[0.7812rem] transition-colors duration-150 last:border-b-0 hover:bg-[hsl(var(--surface-sunken))] ${
                  env.health === 'failed' ? 'bg-bad-soft' : ''
                } ${env.enabled ? '' : 'opacity-55'}`}
                style={{ gridTemplateColumns: COLUMNS }}
              >
                <EnvName env={env} />
                <HealthCell env={env} />
                <VersionCell env={env} subject={subjects[env.liveSha]} />
                <LastReleaseCell env={env} nowMs={nowMs} onOpenLogs={onOpenLogs} />
                <NextReleaseCell text={nextRelease[env.id]} />
                <ActivityCell env={env} />
                <RowActions env={env} onInspect={onInspect} onExecute={onExecute} onOpenLogs={onOpenLogs} tall={false} />
              </div>
            ))}
          </div>
        </>
      ) : (
        /* 放不下表格时改成卡片（标签 + 值两列），平板两列、手机一列。不横向滚动。 */
        <div className="grid gap-3 border-t border-[hsl(var(--hairline)/0.6)] p-3 md:grid-cols-2 md:p-3.5">
          {(() => {
            const firstActionableId = visible.find((item) => item.enabled && !fleetReleasing(item) && isEnvDueForRelease(item) && !(item.promotableSha && item.promotableExecutable === false))?.id;
            return visible.map((env) => (
            <div
              key={env.id}
              className={`flex min-w-0 flex-col rounded-[0.625rem] border p-3 ${
                env.health === 'failed' ? 'border-bad/30 bg-bad-soft' : 'border-[hsl(var(--hairline))]'
              } ${env.enabled ? '' : 'opacity-55'}`}
            >
              <div className="flex items-start justify-between gap-3">
                <EnvName env={env} />
                <span className="shrink-0"><HealthCell env={env} /></span>
              </div>
              <dl className="mt-2.5 grid grid-cols-[5.75rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1.5 text-xs">
                <dt className="text-[0.7188rem] text-muted-foreground">线上版本</dt>
                <dd className="min-w-0"><VersionCell env={env} subject={subjects[env.liveSha]} /></dd>
                <dt className="text-[0.7188rem] text-muted-foreground">最近发布</dt>
                <dd className="min-w-0"><LastReleaseCell env={env} nowMs={nowMs} onOpenLogs={onOpenLogs} /></dd>
                {nextRelease[env.id] ? <>
                  <dt className="text-[0.7188rem] text-muted-foreground">自动发布</dt>
                  <dd><NextReleaseCell text={nextRelease[env.id]} /></dd>
                </> : null}
                <dt className="text-[0.7188rem] text-muted-foreground">近 30 天</dt>
                <dd className="min-w-0"><ActivityCell env={env} /></dd>
              </dl>
              <div className="mt-auto pt-3">
                <RowActions env={env} onInspect={onInspect} onExecute={onExecute} onOpenLogs={onOpenLogs} tall allowSolidPrimary={env.id === firstActionableId} />
              </div>
            </div>
            ));
          })()}
        </div>
      )}
    </section>
  );
}
