/**
 * 最近发布：发布最要紧的是「发成了没有」和「以前发过什么」，所以主页面直接列最近几次，
 * 不用先找到右上角的「发布记录」（手机上那个按钮收在菜单里，等于看不见）。
 *   正在发的 → 点开看实时输出；
 *   失败的   → 点开就是排查（哪一步、为什么、关键行、交给智能体、重发 / 回滚）；
 *   成功的   → 点开看那次的执行过程。
 * 头部是近 30 天的次数、失败率和失败后恢复用时（沿用正式发布中心「最近发布」的口径，没样本的项不显示）。
 */
import { Check, ChevronRight, History, XCircle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { calmOpen, SHEET } from './dialogKit';
import { Chip } from '@/pages/release-center/shared';
import { PANEL, RunLog, VersionMark } from './HubParts';
import { envName, orderNumber, relTime, spanText, stepTitle, TRIGGER_LABEL, type HubData, type HubRecentRun } from './hubModel';

const STATUS: Record<string, { label: string; tone: 'warn' | 'ok' | 'bad' | 'muted' }> = {
  running: { label: '发布中', tone: 'warn' }, success: { label: '成功', tone: 'ok' }, failed: { label: '失败', tone: 'bad' }, cancelled: { label: '已取消', tone: 'muted' },
};

export function HubRecent({ data, layout = 'grid', onOpenRun, onOpenLive, onOpenHistory }: {
  data: HubData;
  /** grid：整宽时多列；list：放在矩阵下面那一栏里，一条一行 */
  layout?: 'grid' | 'list';
  onOpenRun: (runId: string) => void;
  onOpenLive: (run: HubRecentRun) => void;
  onOpenHistory: (status?: 'failed') => void;
}): JSX.Element {
  const { stats } = data;
  const now = Date.parse(data.now);
  return (
    <section className={`${PANEL} min-w-0 overflow-hidden`} aria-label="最近发布" data-recent={data.recent.length}>
      <header className="flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-[hsl(var(--hairline))] px-3 py-2">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h2 className="text-sm font-semibold">最近发布</h2>
          {stats.total ? (
            <dl className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-muted-foreground [&_dd]:cds-ident [&_dd]:text-foreground [&_div]:flex [&_div]:gap-1" aria-label={`近 ${stats.windowDays} 天发布`} data-stats>
              <div><dt>近 {stats.windowDays} 天</dt><dd>{stats.total} 次</dd></div>
              {stats.ratio === null ? null : <div><dt>失败率</dt><dd className={stats.ratio > 0.15 ? '!text-bad' : ''}>{(Math.round(stats.ratio * 1000) / 10).toFixed(1)}%</dd></div>}
              {stats.recoveryP50Ms === null ? null : <div><dt>失败后恢复</dt><dd title="中位数">{spanText(stats.recoveryP50Ms)}</dd></div>}
            </dl>
          ) : null}
        </div>
        <div className="flex items-center gap-1">
          {stats.failed ? <Button variant="ghost" size="sm" className="max-sm:h-[3.25rem]" onClick={() => onOpenHistory('failed')} data-action="recent-failed"><XCircle />只看失败</Button> : null}
          <Button variant="ghost" size="sm" className="max-sm:h-[3.25rem]" onClick={() => onOpenHistory()} data-action="recent-all"><History />全部记录</Button>
        </div>
      </header>
      {data.recent.length ? (
        <ul className={layout === 'list' ? 'flex min-w-0 flex-col' : 'grid min-w-0 sm:grid-cols-2 xl:grid-cols-3'}>
          {data.recent.slice(0, 6).map((r, i) => {
            const st = STATUS[r.status] ?? { label: r.status, tone: 'muted' as const };
            const running = r.status === 'running';
            const took = r.finishedAt ? Date.parse(r.finishedAt) - Date.parse(r.startedAt) : now - Date.parse(r.startedAt);
            const what = running ? `${data.environments.find((e) => e.activity?.runId === r.releaseId)?.activity?.progress?.label || stepTitle(r.step)} · 已 ${spanText(took)}` : `${relTime(r.finishedAt, now)} · 用时 ${spanText(took)}`;
            return (
              <li key={r.releaseId} className={`min-w-0 border-b border-[hsl(var(--hairline))] last:border-b-0 ${layout === 'grid' ? 'sm:border-r' : ''} ${i >= 3 ? 'max-sm:hidden' : ''}`}>
                <button type="button" onClick={() => (running ? onOpenLive(r) : onOpenRun(r.releaseId))} data-recent-run={r.releaseId} data-state={r.status}
                  aria-label={`${envName(data, r.targetId)} ${st.label}，${running ? '看实时输出' : r.status === 'failed' ? '排查失败原因' : '看执行过程'}`}
                  className={`flex min-h-14 w-full min-w-0 items-center gap-2.5 px-3 py-2 text-left outline-none hover:bg-[hsl(var(--surface-sunken))]/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${r.status === 'failed' ? 'bg-bad-soft/40' : ''}`}>
                  {/* 成功是常态，只给一个小绿勾；失败、发布中才用小标——一列里不一样的那个才显眼 */}
                  <span className="flex w-[3.25rem] shrink-0">{r.status === 'success' ? <span className="inline-flex items-center gap-1 text-xs text-muted-foreground"><Check className="h-3.5 w-3.5 text-ok" aria-hidden />{st.label}</span> : <Chip tone={st.tone}>{st.label}</Chip>}</span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex min-w-0 items-baseline gap-2">
                      <span className="truncate text-sm font-medium">{envName(data, r.targetId)}</span>
                      <VersionMark data={data} sha={r.commitSha} className="shrink-0" />
                    </span>
                    <span className="truncate text-xs text-muted-foreground">{what} · {r.actor} · {TRIGGER_LABEL[r.trigger]}</span>
                  </span>
                  <span className={`shrink-0 text-xs ${r.status === 'failed' ? 'text-bad' : 'text-muted-foreground'}`}>{running ? '看输出' : r.status === 'failed' ? '排查' : '过程'}</span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                </button>
              </li>
            );
          })}
        </ul>
      ) : <p className="px-3 py-4 text-sm text-muted-foreground">还没有发布过。</p>}
    </section>
  );
}

/** 正在发的那一次：直接看实时输出，不用先进发布单 */
export function LiveRunDialog({ data, run, onOpenOrder, onClose }: { data: HubData; run: HubRecentRun; onOpenOrder: (orderId: string) => void; onClose: () => void }): JSX.Element {
  const name = envName(data, run.targetId);
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-4xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 54rem), 1px)' }}>
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[hsl(var(--hairline))] py-4 pl-5 pr-14" data-live-run={run.releaseId}>
          <Chip tone="warn">发布中</Chip>
          <DialogTitle className="min-w-0 text-lg font-semibold leading-6">{name} · 实时输出</DialogTitle>
          <VersionMark data={data} sha={run.commitSha} />
        </div>
        <DialogBody className="flex min-h-0 flex-col px-3 py-3 sm:px-5 sm:py-4">
          <RunLog runId={run.releaseId} title={name} className="min-h-0 flex-1" />
        </DialogBody>
        <div className="flex shrink-0 justify-end gap-2 border-t border-[hsl(var(--hairline))] px-5 py-3">
          {orderNumber(data, run.orderId) ? <Button variant="outline" size="sm" className="max-sm:h-[3.25rem]" onClick={() => onOpenOrder(run.orderId)} data-action="live-open-order">打开发布单 {orderNumber(data, run.orderId)}</Button> : <Button variant="outline" size="sm" className="max-sm:h-[3.25rem]" onClick={onClose}>关掉</Button>}
        </div>
      </DialogContent>
    </Dialog>
  );
}
