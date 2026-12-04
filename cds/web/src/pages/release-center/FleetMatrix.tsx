/**
 * 全环境矩阵——发布中心的第一屏主体。
 *
 * 视角与发布控制台相反：控制台一次看一个目标，这里**横着比所有环境**。
 * 谁停在哪个版本、谁落后主干多少、谁没接健康检查、谁最近失败了没人管，
 * 一行扫下来就完。
 *
 * 列宽、行高、圆角、字号照设计稿 design_handoff_release_center 的标注取值。
 * 三条纪律来自设计稿「硬性约束」，判据都在 lib/releaseFleet.ts 里（可单测）：
 *   - 缺数据明说缺什么，绝不渲染成 0 或 100%
 *   - 极端值换量纲
 *   - 发布中心不执行**普通**发布，发布/回滚都跳发布控制台；提升是例外，
 *     它带着钉死的 commit，必须留在本页走 StartReleaseDialog（见 RowActions）
 */

import { useState } from 'react';
import { ArrowUpCircle, ListChecks, RotateCcw, Rocket, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { runTone, statusLabel } from './shared';
import {
  FLEET_SORTS,
  fleetAvailabilityText,
  fleetBehindText,
  fleetHealthText,
  fleetTypeText,
  formatFleetAgo,
  formatFleetDuration,
  formatFleetMinutes,
  formatFleetPercent,
  sortFleet,
  type FleetEnv,
  type FleetSortKey,
} from '@/lib/releaseFleet';

export interface FleetMatrixProps {
  envs: FleetEnv[];
  sort: FleetSortKey;
  onSort: (key: FleetSortKey) => void;
  nowMs: number;
  /** 宽屏（≥1264px 实测宽度）走表格，窄屏走单列卡片。 */
  wide: boolean;
  /** 下钻到「环境与配置」。 */
  onInspect: (envId: string) => void;
  /** 行内动作。deploy/rollback 跳发布控制台，promote 留在发布中心本页。 */
  onExecute: (envId: string, intent: 'deploy' | 'promote' | 'rollback') => void;
  /** 打开最近一次发布的日志。 */
  onOpenLogs: (envId: string) => void;
}

/** 环境不多时搜索和筛选只是占地方；一套系统发给很多客户时没有它们就找不到。 */
const FILTER_THRESHOLD = 6;
const TYPE_FILTERS: Array<{ key: 'all' | FleetEnv['type']; label: string }> = [
  { key: 'all', label: '全部' }, { key: 'production', label: '生产' }, { key: 'staging', label: '预发' }, { key: 'other', label: '其它' },
];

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
  healthy: 'text-ok font-medium',
  failed: 'text-bad font-bold',
  unmonitored: 'text-muted-foreground',
};

/** 表头与单元格共用同一套列宽，改一处就够——两处各写一份必然漂移。 */
const COLUMNS = 'minmax(12.5rem,1fr) 4.75rem 6.5rem 5.75rem 5.75rem 7.25rem 10.625rem 10.625rem 6.875rem 12rem';

function LastReleaseCell({ env, nowMs, onOpenLogs }: { env: FleetEnv; nowMs: number; onOpenLogs: (envId: string) => void }): JSX.Element {
  if (!env.lastRelease) return <span className="text-muted-foreground">从未发布</span>;
  const duration = formatFleetDuration(env.lastRelease.durationSec);
  // 状态走 shared 那份唯一映射。原来这里按布尔二分，发布进行中的环境一律红字
  // 「失败」——每次正常发布途中矩阵都在报假故障。状态为空（只有历史时间戳、没有
  // run 记录）时只显示耗时，不替它宣布成败。
  const status = env.lastRelease.status;
  const tone = status ? runTone(status) : 'muted';
  const label = status ? statusLabel(status) : '';
  const toneClass = tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-muted-foreground';
  const tail = [duration, label].filter(Boolean).join(' · ');
  return (
    <button
      type="button"
      title={`查看日志：${formatFleetAgo(env.lastRelease.atMs, nowMs)} · ${env.lastRelease.by}`}
      disabled={!status}
      onClick={(event) => { event.stopPropagation(); onOpenLogs(env.id); }}
      className="block w-full min-w-0 text-left enabled:hover:underline"
    >
      <span className="block truncate text-xs">
        {formatFleetAgo(env.lastRelease.atMs, nowMs)} · {env.lastRelease.by}
      </span>
      <span className={`block truncate cds-ident text-[0.6562rem] ${toneClass}`}>{tail}</span>
    </button>
  );
}

function DoraCell({ env }: { env: FleetEnv }): JSX.Element {
  if (!env.dora) {
    return (
      <span className="block min-w-0">
        <span className="block text-xs text-muted-foreground">样本不足</span>
        <span className="block truncate text-[0.6562rem] text-muted-foreground">近 30 天不足 3 次发布</span>
      </span>
    );
  }
  const cfr = env.dora.changeFailureRatio === null
    ? '样本不足'
    : formatFleetPercent(Math.round(env.dora.changeFailureRatio * 10000) / 100);
  const mttr = formatFleetMinutes(env.dora.medianRecoveryMin) || '样本不足';
  return (
    <span className="block min-w-0">
      <span className="block truncate cds-ident text-xs">{env.dora.deploys} 次 / {cfr} / {mttr}</span>
      <span className="block truncate text-[0.6562rem] text-muted-foreground">发布 / 变更失败率 / 恢复</span>
    </span>
  );
}

function CapabilityCell({ env }: { env: FleetEnv }): JSX.Element {
  const chips: Array<{ text: string; className: string }> = [];
  if (env.canRollback) chips.push({ text: '可回滚', className: 'bg-[hsl(var(--surface-sunken))] text-muted-foreground' });
  if (env.promotableSha) {
    chips.push({ text: `可提升 ${env.promotableSha.slice(0, 7)}`, className: 'bg-primary/[0.12] text-primary' });
  }
  if (chips.length === 0) return <span className="text-muted-foreground">无</span>;
  return (
    <span className="flex flex-wrap gap-1">
      {chips.map((chip) => (
        <span key={chip.text} className={`rounded-[0.3125rem] px-1.5 py-0.5 cds-ident text-[0.625rem] ${chip.className}`}>{chip.text}</span>
      ))}
    </span>
  );
}

/**
 * 行内三个动作。
 *
 * 发布 / 回滚跳发布控制台（发布中心自己不执行普通发布）；**提升是例外**——它带着
 * 一个钉死的 commit，必须走本页那套会传 `expectedCommitSha` 的确认弹窗。
 * 原来三个动作一律 navigate 到控制台，intent=promote 在路上就被丢掉了：控制台
 * 收不到候选 sha，只会按它自己默认选中的分支发一版（Codex review P1，2026-08-16）。
 */
function RowActions({ env, onInspect, onExecute, tall }: {
  env: FleetEnv;
  onInspect: FleetMatrixProps['onInspect'];
  onExecute: FleetMatrixProps['onExecute'];
  tall: boolean;
}): JSX.Element {
  // 操作列 192px 要装下三个控件：发布 76 + 回滚 68 + 图标 34 + 两个 4px 间隔 = 186。
  // 之前 gap-1.5 + 默认内边距一共 200+，第三个按钮被挤到第二行。
  const size = tall ? 'h-11' : 'h-[1.875rem]';
  const promote = Boolean(env.promotableSha);
  // 候选已经不是分支 tip 时后端必然拒发。概览卡一直是「灰按钮 + 原因」，
  // 矩阵这里原来照样亮着——让人点一次才知道发不出去。
  const promoteBlocked = promote && env.promotableExecutable === false;
  const actionDisabled = !env.enabled || promoteBlocked;
  const actionTitle = !env.enabled
    ? '该环境已停用，启用后才能发布'
    : promoteBlocked
      ? (env.promotableBlockedReason || '这个候选版本现在提升不了')
      : undefined;
  return (
    <span className={`flex flex-nowrap items-center justify-end gap-1 [&_button]:${size} [&_button]:rounded-lg [&_button]:px-2.5 ${tall ? 'flex-wrap' : ''}`}>
      <Button
        size="sm"
        disabled={actionDisabled}
        title={actionTitle}
        onClick={(event) => { event.stopPropagation(); onExecute(env.id, promote ? 'promote' : 'deploy'); }}
        className={actionDisabled ? 'opacity-45' : undefined}
      >
        {promote ? <ArrowUpCircle /> : <Rocket />}
        {promote ? '提升版本' : '发布'}
      </Button>
      <Button
        variant="outline"
        size="sm"
        disabled={!env.canRollback}
        title={env.canRollback ? undefined : '这个环境没有可回滚的历史版本'}
        onClick={(event) => { event.stopPropagation(); onExecute(env.id, 'rollback'); }}
        className={env.canRollback ? undefined : 'opacity-40'}
      >
        <RotateCcw />
        回滚
      </Button>
      <Button
        variant="outline"
        size="sm"
        aria-label={`${env.name} 的环境与配置`}
        title="环境与配置"
        onClick={(event) => { event.stopPropagation(); onInspect(env.id); }}
      >
        <ListChecks />
      </Button>
    </span>
  );
}

export function FleetMatrix({ envs, sort, onSort, nowMs, wide, onInspect, onExecute, onOpenLogs }: FleetMatrixProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [type, setType] = useState<'all' | FleetEnv['type']>('all');
  const filterable = envs.length > FILTER_THRESHOLD;
  const keyword = filterable ? query.trim().toLowerCase() : '';
  const sorted = sortFleet(envs, sort).filter((env) => (!filterable || type === 'all' || env.type === type)
    && (!keyword || `${env.name} ${env.host} ${env.liveSha} ${env.lastRelease?.by || ''}`.toLowerCase().includes(keyword)));
  const enabled = envs.filter((env) => env.enabled).length;
  const failing = envs.filter((env) => env.health === 'failed').length;

  return (
    <section className="cds-surface-raised cds-hairline overflow-hidden rounded-[0.875rem] border">
      <div className="flex flex-wrap items-center justify-between gap-3 px-[1.125rem] py-4">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-sm font-bold">全环境矩阵</h2>
          <span className="cds-ident text-[0.7188rem] text-muted-foreground">
            {envs.length} 个环境 · {enabled} 启用 · {failing} 失败
          </span>
        </div>
        {filterable ? (
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2 max-lg:basis-full">
            <label className="flex h-8 min-w-0 max-w-[18rem] flex-1 items-center gap-2 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-2.5 text-[0.7812rem] focus-within:border-[hsl(var(--hairline-strong))]">
              <Search className="h-4 w-4 shrink-0 text-muted-foreground" />
              <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="环境、主机、版本或发布人" aria-label="搜索环境" className="min-w-0 flex-1 bg-transparent outline-none" />
            </label>
            <span className="flex items-center gap-1" aria-label="环境类型">
              {TYPE_FILTERS.filter((item) => item.key === 'all' || envs.some((env) => env.type === item.key)).map((item) => (
                <button
                  key={item.key}
                  type="button"
                  aria-pressed={type === item.key}
                  onClick={() => setType(item.key)}
                  className={`h-7 rounded-lg px-2.5 text-[0.7188rem] ${type === item.key ? 'bg-[hsl(var(--surface-sunken))] font-semibold' : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'}`}
                >
                  {item.label} {item.key === 'all' ? envs.length : envs.filter((env) => env.type === item.key).length}
                </button>
              ))}
            </span>
          </div>
        ) : null}
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[0.6875rem] text-muted-foreground">排序</span>
          {FLEET_SORTS.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={sort === item.key}
              onClick={() => onSort(item.key)}
              className={`h-7 rounded-lg px-2.5 text-[0.7188rem] transition-colors duration-150 ${
                sort === item.key
                  ? 'bg-primary/[0.12] font-semibold text-primary'
                  : 'text-muted-foreground hover:bg-[hsl(var(--surface-sunken))]'
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      </div>

      {envs.length === 0 ? (
        <p className="border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-6 text-xs text-muted-foreground">
          这个项目还没有发布环境。用右上角「新建环境」加一个。
        </p>
      ) : sorted.length === 0 ? (
        <p className="border-t border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-6 text-xs text-muted-foreground">
          没有符合条件的环境。
          <button type="button" className="ml-2 text-primary underline" onClick={() => { setQuery(''); setType('all'); }}>清除筛选</button>
        </p>
      ) : wide ? (
        <>
          <div
            className="grid gap-3 border-y border-[hsl(var(--hairline)/0.6)] bg-[hsl(var(--surface-sunken))] px-[1.125rem] py-2.5 cds-ident text-[0.6875rem] uppercase tracking-[0.09em] text-muted-foreground"
            style={{ gridTemplateColumns: COLUMNS }}
          >
            <span>环境</span><span>类型</span><span>健康</span><span>可用率 24H</span><span>线上 SHA</span>
            <span>落后主干</span><span>最近一次发布</span><span>DORA 30D</span><span>能力</span><span className="text-right">操作</span>
          </div>
          <div>
            {sorted.map((env) => (
              <div
                key={env.id}
                role="button"
                tabIndex={0}
                onClick={() => onInspect(env.id)}
                onKeyDown={(event) => { if (event.key === 'Enter') onInspect(env.id); }}
                className={`grid cursor-pointer items-center gap-3 border-b border-[hsl(var(--hairline)/0.6)] px-[1.125rem] py-[0.8125rem] text-[0.7812rem] transition-colors duration-150 hover:bg-[hsl(var(--surface-sunken))] ${
                  env.health === 'failed' ? 'bg-bad-soft' : ''
                } ${env.enabled ? '' : 'opacity-55'}`}
                style={{ gridTemplateColumns: COLUMNS }}
              >
                <span className="block min-w-0">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[0.8438rem] font-semibold">{env.name}</span>
                    {env.isPrimary ? <span className="shrink-0 rounded-[0.3125rem] bg-primary/[0.12] px-1.5 py-0.5 text-[0.625rem] text-primary">主目标</span> : null}
                    {env.enabled ? null : <span className="shrink-0 rounded-[0.3125rem] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 text-[0.625rem] text-muted-foreground">未启用</span>}
                  </span>
                  <span className="block truncate cds-ident text-[0.6875rem] text-muted-foreground">{env.host}</span>
                </span>
                <span className={`text-xs font-semibold ${TYPE_CLASS[env.type]}`}>{fleetTypeText(env.type)}</span>
                <span className="flex items-center gap-1.5">
                  <span className={`h-[0.4375rem] w-[0.4375rem] shrink-0 rounded-full ${HEALTH_DOT[env.health]}`} />
                  <span className={`text-xs ${HEALTH_TEXT[env.health]}`}>{fleetHealthText(env.health)}</span>
                </span>
                <span className={`cds-ident text-[0.7812rem] ${env.availability24h !== null && env.availability24h < 99 ? 'text-bad' : env.availability24h === null ? 'text-muted-foreground' : ''}`}>
                  {fleetAvailabilityText(env)}
                </span>
                <span className="cds-ident text-[0.7812rem]">{env.liveSha ? env.liveSha.slice(0, 7) : <span className="text-muted-foreground">未发布过</span>}</span>
                <span title={env.behindReason || undefined} className={`text-xs ${
                  env.behindMain === null ? 'text-muted-foreground'
                    : env.behindMain === 0 ? 'text-ok'
                    : env.behindMain >= 12 ? 'font-bold text-bad' : ''
                }`}>
                  {fleetBehindText(env)}
                </span>
                <LastReleaseCell env={env} nowMs={nowMs} onOpenLogs={onOpenLogs} />
                <DoraCell env={env} />
                <CapabilityCell env={env} />
                <RowActions env={env} onInspect={onInspect} onExecute={onExecute} tall={false} />
              </div>
            ))}
          </div>
        </>
      ) : (
        /* 窄屏：表格塌成单列卡片（标签 + 值两列），操作按钮 44px 命中区。
           设计稿明确要求不横向滚动、不区块重叠。 */
        <div className="flex flex-col gap-3 border-t border-[hsl(var(--hairline)/0.6)] p-3.5">
          {sorted.map((env) => (
            <div
              key={env.id}
              className={`rounded-[0.625rem] border p-3 ${
                env.health === 'failed' ? 'border-bad/30 bg-bad-soft' : 'border-[hsl(var(--hairline))]'
              } ${env.enabled ? '' : 'opacity-55'}`}
            >
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="truncate text-[0.8438rem] font-semibold">{env.name}</span>
                {env.isPrimary ? <span className="rounded-[0.3125rem] bg-primary/[0.12] px-1.5 py-0.5 text-[0.625rem] text-primary">主目标</span> : null}
                <span className={`text-xs font-semibold ${TYPE_CLASS[env.type]}`}>{fleetTypeText(env.type)}</span>
              </div>
              <div className="mt-0.5 truncate cds-ident text-[0.6875rem] text-muted-foreground">{env.host}</div>
              <dl className="mt-2.5 grid grid-cols-[5.75rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-xs">
                <dt className="text-[0.7188rem] text-muted-foreground">健康</dt>
                <dd className={HEALTH_TEXT[env.health]}>{fleetHealthText(env.health)}</dd>
                <dt className="text-[0.7188rem] text-muted-foreground">可用率 24H</dt>
                <dd className="cds-ident">{fleetAvailabilityText(env)}</dd>
                <dt className="text-[0.7188rem] text-muted-foreground">线上 SHA</dt>
                <dd className="cds-ident">{env.liveSha ? env.liveSha.slice(0, 7) : '未发布过'}</dd>
                <dt className="text-[0.7188rem] text-muted-foreground">落后主干</dt>
                <dd>{fleetBehindText(env)}</dd>
                <dt className="text-[0.7188rem] text-muted-foreground">最近发布</dt>
                <dd><LastReleaseCell env={env} nowMs={nowMs} onOpenLogs={onOpenLogs} /></dd>
                <dt className="text-[0.7188rem] text-muted-foreground">DORA 30D</dt>
                <dd><DoraCell env={env} /></dd>
                <dt className="text-[0.7188rem] text-muted-foreground">能力</dt>
                <dd><CapabilityCell env={env} /></dd>
              </dl>
              <div className="mt-3">
                <RowActions env={env} onInspect={onInspect} onExecute={onExecute} tall />
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
