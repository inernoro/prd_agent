/**
 * 版本视图（主视图）：版本 × 环境的矩阵。一行一个版本（新的在上），一列一个环境。
 *
 *   - 列头不只是名字：健康灯 + 简称 + 它现在跑的版本，等审批 / 上次失败直接标在列头；
 *   - 每个格子（包括空格子）都能点开操作：线上的看那次记录，发布中的看输出，失败的排查 / 重发，
 *     曾上线的回到这版，空格子比环境新的点了直接打开发布框，比环境旧的「回到这版」——矩阵本身就是发布入口；
 *   - 每行末尾写覆盖了几个环境；
 *   - 右侧详情把「在哪」和健康合成一张表，加上这一版的全部发布记录（失败的点开就是排查）和相关发布单；
 *   - 手机上点版本弹出详情，不用滚到列表底下。
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ArrowUpRight, Check, ChevronDown, ChevronRight, CircleDot, Clock3, Plus, Rocket, ShieldCheck, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent } from '@/components/ui/dialog';
import { calmOpen, DialogHead, SHEET } from './dialogKit';
import { DropdownDivider, DropdownItem, DropdownLabel, DropdownMenu } from '@/components/ui/dropdown-menu';
import { Chip, Led } from '@/pages/release-center/shared';
import { actorName, envName, failing, findVersion, healthTone, newerBy, HEALTH_LABEL, relTime, TRIGGER_LABEL, type ComposerIntent, type HubData, type HubEnvironment, type HubVersion } from './hubModel';
import { PANEL } from './HubParts';

type CellKind = 'live' | 'rolling' | 'queued' | 'approval' | 'failed' | 'past' | 'none';
type Cell = { kind: CellKind; runId?: string; orderId?: string };

function cellOf(env: HubEnvironment, v: HubVersion): Cell {
  if (env.activity && env.activity.commit === v.sha && env.activity.state !== 'scheduled') {
    return { kind: env.activity.state === 'running' ? 'rolling' : env.activity.state === 'awaiting-approval' ? 'approval' : 'queued', orderId: env.activity.orderId };
  }
  if (env.commit === v.sha) return { kind: 'live', runId: env.trail.find((t) => t.commit === v.sha && t.status === 'success')?.runId };
  if (v.failed.includes(env.id)) return { kind: 'failed', runId: env.lastFailure?.runId };
  const past = env.trail.find((t) => t.commit === v.sha && t.status === 'success');
  if (past) return { kind: 'past', runId: past.runId };
  return { kind: 'none' };
}

const CELL_TEXT: Record<CellKind, string> = { live: '线上', rolling: '发布中', queued: '排队', approval: '等审批', failed: '失败', past: '曾上线', none: '' };
const IN_FLIGHT: CellKind[] = ['rolling', 'queued', 'approval'];

function CellMark({ cell, env }: { cell: Cell; env: HubEnvironment }): JSX.Element {
  if (cell.kind === 'none') return <span className="inline-flex h-6 w-6 items-center justify-center rounded-full text-muted-foreground group-hover:bg-primary/10 group-hover:text-primary group-focus-visible:text-primary"><Plus className="h-3 w-3 opacity-50 group-hover:opacity-100 group-focus-visible:opacity-100" /></span>;
  /* 线上用浅底（一整列实心绿会把页面染满，把唯一的实心「发布」和失败的那格淹掉）；失败是浅红底加红边，一眼能挑出来 */
  const tone = cell.kind === 'live' ? (env.health.status === 'degraded' ? 'bg-warn-soft text-warn' : env.health.status === 'unknown' ? 'bg-[hsl(var(--surface-sunken))] text-foreground' : 'bg-ok-soft text-ok')
    : cell.kind === 'failed' ? 'border border-bad/60 bg-bad-soft text-bad' : cell.kind === 'past' ? 'text-muted-foreground' : 'border border-warn/60 text-warn';
  const icon = cell.kind === 'live' ? <Check className="h-3 w-3" /> : cell.kind === 'failed' ? <X className="h-3 w-3" /> : cell.kind === 'rolling' ? <CircleDot className="h-3 w-3" /> : cell.kind === 'approval' ? <ShieldCheck className="h-3 w-3" /> : cell.kind === 'queued' ? <Clock3 className="h-3 w-3" /> : <span className="h-1.5 w-1.5 rounded-full border border-current" />;
  return <span className={`inline-flex h-6 items-center gap-1 rounded-full px-1.5 text-[0.6875rem] font-medium ${tone}`}>{icon}<span className="max-xl:sr-only">{CELL_TEXT[cell.kind]}</span></span>;
}

export interface VersionActions {
  onCompose: (intent: ComposerIntent) => void;
  onOpenOrder: (id: string) => void;
  onOpenRun: (id: string) => void;
  onOpenEnv: (id: string) => void;
  onRollback: (env: HubEnvironment, commit: string) => void;
}

function useNarrow(): boolean {
  const query = '(max-width: 47.9988rem)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => { const m = window.matchMedia(query); const on = () => setNarrow(m.matches); m.addEventListener('change', on); return () => m.removeEventListener('change', on); }, []);
  return narrow;
}

/** below：放在矩阵下面的内容（最近发布），和矩阵同一栏，补上左下的空白 */
/**
 * 格子菜单开着时页面被滚走（触控板惯性、键盘、页面自己滚动），菜单会跟着格子飘出窗口、悬在半空。
 * 格子离开它所在的滚动区就把菜单收起来（Esc 交给菜单自己关），页面停在用户滚到的地方。
 */
function useCloseDetachedCellMenu(): void {
  useEffect(() => {
    const check = () => {
      const trigger = document.querySelector<HTMLElement>('[data-cell][aria-expanded="true"], [data-where-cell][aria-expanded="true"]');
      if (!trigger) return;
      const r = trigger.getBoundingClientRect();
      let top = 0, bottom = window.innerHeight, left = 0, right = window.innerWidth;
      for (let at = trigger.parentElement; at; at = at.parentElement) {
        const st = getComputedStyle(at);
        if (/auto|scroll|hidden|clip/.test(st.overflowY + st.overflowX)) { const c = at.getBoundingClientRect(); top = Math.max(top, c.top); bottom = Math.min(bottom, c.bottom); left = Math.max(left, c.left); right = Math.min(right, c.right); }
      }
      if (r.bottom >= top && r.top <= bottom && r.right >= left && r.left <= right) return;
      /* 菜单关时会把焦点还给格子，浏览器顺手把格子滚回来；记下用户滚到的位置，关完放回去 */
      const kept: Array<[HTMLElement, number]> = [];
      for (let at = trigger.parentElement; at; at = at.parentElement) if (at.scrollTop) kept.push([at, at.scrollTop]);
      const put = () => { for (const [at, y] of kept) at.scrollTop = y; };
      /* 焦点要等菜单的收起动画放完才回到格子：等它回来时再放一次 */
      const back = () => { put(); requestAnimationFrame(put); };
      trigger.addEventListener('focus', back, { once: true });
      window.setTimeout(() => trigger.removeEventListener('focus', back), 1500);
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    };
    document.addEventListener('scroll', check, { capture: true, passive: true });
    return () => document.removeEventListener('scroll', check, { capture: true });
  }, []);
}

export function HubVersions({ data, below, ...actions }: { data: HubData; below?: ReactNode } & VersionActions): JSX.Element {
  const [selected, setSelected] = useState(data.versions[0]?.sha);
  const [phoneDetail, setPhoneDetail] = useState(false);
  const narrow = useNarrow();
  useCloseDetachedCellMenu();
  const v = data.versions.find((x) => x.sha === selected) ?? data.versions[0];
  const envs = [...data.environments.filter((e) => e.group === 'internal'), ...data.environments.filter((e) => e.group === 'customer')];
  const internal = envs.filter((e) => e.group === 'internal').length;
  if (!v) return (
    <div className="flex min-w-0 flex-col gap-3" data-hub-view="versions">
      <p className={`${PANEL} px-4 py-8 text-center text-sm text-muted-foreground`} data-versions-empty>{data.versionsNote || '还没有版本：先在分支页把主干部署一次。'}</p>
      {below}
    </div>
  );
  const pick = (sha: string) => { setSelected(sha); if (narrow) setPhoneDetail(true); };

  return (
    <div className="grid min-w-0 items-start gap-3 xl:grid-cols-[minmax(0,1fr)_24rem]" data-hub-view="versions">
      <div className="flex min-w-0 flex-col gap-3">
      <div className={`${PANEL} min-w-0 overflow-hidden`}>
        {data.versionsNote ? <p className="border-b border-[hsl(var(--hairline))] bg-warn-soft/50 px-3 py-2 text-xs text-warn">{data.versionsNote}</p> : null}
        <div className="overflow-x-auto">
          <table className="w-full min-w-[50rem] border-collapse text-xs max-md:hidden" aria-label="版本与环境">
            <thead>
              <tr className="text-[0.6875rem] text-muted-foreground">
                <th className="px-3 pb-1 pt-2 text-left font-normal" rowSpan={2}>版本</th>
                {internal ? <th className="border-l border-[hsl(var(--hairline))] px-2 pt-2 text-center font-normal" colSpan={internal}>内部</th> : null}
                {envs.length > internal ? <th className="border-l border-[hsl(var(--hairline))] px-2 pt-2 text-center font-normal" colSpan={envs.length - internal}>客户</th> : null}
                <th className="px-2 pt-2 text-right font-normal" rowSpan={2}>覆盖</th>
              </tr>
              <tr className="border-b border-[hsl(var(--hairline))]">
                {envs.map((e, i) => <EnvHead key={e.id} data={data} env={e} edge={i === 0 || i === internal} onOpen={() => actions.onOpenEnv(e.id)} />)}
              </tr>
            </thead>
            <tbody>
              {data.versions.map((ver) => {
                const live = envs.filter((e) => cellOf(e, ver).kind === 'live').length;
                return (
                  <tr key={ver.sha} data-version-row={ver.short} className={`border-b border-[hsl(var(--hairline)/0.6)] ${ver.sha === v.sha ? 'bg-primary/5' : 'hover:bg-[hsl(var(--surface-sunken))]/50'}`}>
                    <td className="px-3 py-1.5">
                      <button type="button" onClick={() => pick(ver.sha)} aria-pressed={ver.sha === v.sha} data-action="select-version" className="flex min-h-8 min-w-0 max-w-[20rem] items-center gap-2 rounded-sm text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
                        <span className={`w-14 shrink-0 ${ver.tag ? 'text-sm font-semibold' : 'text-muted-foreground'}`}>{ver.tag ?? '提交'}</span>
                        <span className="cds-ident shrink-0 text-[0.6875rem] text-muted-foreground">{ver.short}</span>
                        <span className={`min-w-0 truncate ${ver.tag ? '' : 'text-muted-foreground'}`}>{ver.subject || '（没有说明）'}{ver.onMain ? '' : ' · 不在主干上'}</span>
                      </button>
                    </td>
                    {envs.map((e, i) => (
                      <td key={e.id} className={`px-1 py-1.5 text-center ${i === 0 || i === internal ? 'border-l border-[hsl(var(--hairline))]' : ''}`}>
                        <CellMenu data={data} env={e} ver={ver} actions={actions} />
                      </td>
                    ))}
                    <td className="px-3 py-1.5 text-right"><span className="cds-ident text-[0.6875rem] text-muted-foreground" aria-label={`${live} 个环境线上是这一版`} data-coverage={live}>{live ? `${live}/${envs.length}` : '-'}</span></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <ul className="flex flex-col divide-y divide-[hsl(var(--hairline)/0.6)] pb-1 md:hidden" aria-label="版本">
            {data.versions.map((ver) => {
              const marks = envs.map((e) => [e, cellOf(e, ver)] as const).filter(([, c]) => c.kind !== 'none' && c.kind !== 'past');
              return (
                <li key={ver.sha} data-version-row={ver.short} className="flex min-w-0 items-start">
                  {/* 手机一行：版本号（没有版本号就是短哈希）+ 说明，下面是在哪些环境——一个小圆点加名字，不再一排彩色胶囊 */}
                  <button type="button" onClick={() => pick(ver.sha)} aria-haspopup="dialog" className="flex min-h-14 min-w-0 flex-1 items-center gap-3 px-4 py-3 text-left outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
                    <span className="flex min-w-0 flex-1 flex-col gap-1.5">
                      <span className="flex min-w-0 items-baseline gap-2">
                        <span className={`shrink-0 ${ver.tag ? 'text-[1.1rem] font-semibold' : 'cds-ident text-[0.9375rem] text-muted-foreground'}`}>{ver.tag ?? ver.short}</span>
                        <span className="min-w-0 truncate text-[0.9375rem] text-muted-foreground">{ver.subject}</span>
                      </span>
                      {marks.length ? (
                        <span className="flex flex-wrap gap-x-3.5 gap-y-1">
                          {marks.map(([e, c]) => (
                            <span key={e.id} className="inline-flex items-center gap-1.5 text-[0.9375rem]">
                              <span aria-hidden className={`h-2 w-2 rounded-full ${c.kind === 'live' ? 'bg-ok' : c.kind === 'failed' ? 'bg-bad' : 'border-[1.5px] border-warn'}`} />
                              {e.short}<span className={c.kind === 'live' ? 'text-muted-foreground' : c.kind === 'failed' ? 'text-bad' : 'text-warn'}>{CELL_TEXT[c.kind]}</span>
                            </span>
                          ))}
                        </span>
                      ) : <span className="text-[0.9375rem] text-muted-foreground/80">没有环境在跑</span>}
                    </span>
                    <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/70" aria-hidden />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        <p className="flex flex-wrap gap-x-4 gap-y-1 border-t border-[hsl(var(--hairline))] px-3 py-2 text-[0.6875rem] text-muted-foreground max-md:hidden">
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full bg-ok" />线上（颜色跟健康走）</span>
          <span className="inline-flex items-center gap-1"><span className="h-2 w-2 rounded-full border border-warn" />发布中 / 排队 / 等审批</span>
          <span className="inline-flex items-center gap-1"><X className="h-3 w-3 text-bad" />发它失败过</span>
          <span className="inline-flex items-center gap-1"><span className="h-1.5 w-1.5 rounded-full border border-current" />曾上线（可回到这版）</span>
          <span className="inline-flex items-center gap-1"><Plus className="h-3 w-3" />点格子发到那个环境；日常发布用右上角「发布」</span>
        </p>
      </div>

      {below}
      </div>

      {narrow ? null : (
        <aside className={`${PANEL} min-w-0 p-3`} aria-label="版本详情">
          <VersionDetail data={data} v={v} envs={envs} actions={actions} />
        </aside>
      )}

      {narrow && phoneDetail ? (
        <Dialog open onOpenChange={(open) => { if (!open) setPhoneDetail(false); }}>
          <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-lg`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 50rem), 1px)' }}>
            <DialogHead title={<span className="flex items-baseline gap-2">{v.tag ?? v.short}{v.tag ? <span className="cds-ident text-[0.9375rem] font-normal text-muted-foreground">{v.short}</span> : null}</span>} desc={`${v.subject} · ${actorName(v.author)} ${relTime(v.at, Date.parse(data.now))}`} />
            <DialogBody className="scroll-py-3 px-4 py-4"><VersionDetail bare data={data} v={v} envs={envs} actions={{ ...actions, onCompose: (i) => { setPhoneDetail(false); actions.onCompose(i); } }} /></DialogBody>
          </DialogContent>
        </Dialog>
      ) : null}
    </div>
  );
}

/** 列头：健康灯 + 简称 + 现在跑的版本；等审批、上次失败直接标出来 */
function EnvHead({ data, env, edge, onOpen }: { data: HubData; env: HubEnvironment; edge: boolean; onOpen: () => void }): JSX.Element {
  const ver = findVersion(data, env.commit);
  const failed = failing(env);
  const approval = env.activity?.state === 'awaiting-approval' || data.attention.some((a) => a.action.kind === 'approve' && a.action.envId === env.id);
  return (
    <th className={`px-1 pb-2 pt-1 text-center font-medium ${edge ? 'border-l border-[hsl(var(--hairline))]' : ''}`}>
      <button type="button" onClick={onOpen} data-env-head={env.id} title={`${env.name} · ${HEALTH_LABEL[env.health.status]}`}
        aria-label={`${env.name}，${HEALTH_LABEL[env.health.status]}，线上 ${ver?.tag ?? ver?.short ?? '未发布'}${failed ? '，上次发布失败' : ''}${approval ? '，要审批' : ''}`}
        className="flex min-h-10 w-full flex-col items-center gap-0.5 rounded px-1 outline-none hover:bg-[hsl(var(--surface-sunken))]/60 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
        <span className="flex items-center gap-1.5"><Led tone={healthTone(env.health.status)} /><span>{env.short}</span>
          {failed ? <X className="h-3 w-3 text-bad" aria-hidden /> : null}{approval ? <ShieldCheck className="h-3 w-3 text-warn" aria-hidden /> : null}</span>
        <span className="cds-ident text-[0.6875rem] font-normal text-muted-foreground">{ver?.tag ?? ver?.short ?? '-'}</span>
      </button>
    </th>
  );
}

/** 一个格子的操作：按格子状态给出能做的事，空格子也能发 */
/** 矩阵格子的菜单；row 用在版本详情的「在哪」里（手机上没有矩阵，靠它在每个环境上操作） */
function CellMenu({ data, env, ver, actions, row }: { data: HubData; env: HubEnvironment; ver: HubVersion; actions: VersionActions; row?: { label: string; tone: string } }): JSX.Element {
  const cell = cellOf(env, ver);
  const name = ver.tag ?? ver.short;
  const behind = newerBy(data, env.commit, ver.sha) ?? 0;
  const older = behind > 0;
  /* 空格子而且比环境新：能做的就是「发到这里」，点了直接打开发布框（试用时中间那层小菜单多算一次操作）；环境详情点列头 */
  if (!row && cell.kind === 'none' && !ver.releasable) {
    return <span role="img" className="inline-flex h-6 w-6 items-center justify-center text-muted-foreground/50" title={ver.blockedReason} aria-label={`${env.name} · ${name} · 不能发：${ver.blockedReason ?? ''}`} data-cell={`${ver.short}:${env.id}`} data-cell-kind="blocked">·</span>;
  }
  if (!row && cell.kind === 'none' && !older) {
    return (
      <button type="button" data-cell={`${ver.short}:${env.id}`} data-cell-kind={cell.kind} onClick={() => actions.onCompose({ commit: ver.sha, envIds: [env.id] })}
        aria-label={`${env.name} · ${name} · 没发过，点了发到这里`} title={`发到 ${env.name}`}
        className="group rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60"><CellMark cell={cell} env={env} /></button>
    );
  }
  return (
    <DropdownMenu width={232} align={row ? 'end' : 'start'} trigger={row ? (
      <button type="button" data-where-cell={`${ver.short}:${env.id}`} aria-label={`${env.name} · ${name} · ${row.label}，可操作`}
        className={`inline-flex min-h-8 shrink-0 items-center gap-0.5 rounded-sm px-1 max-sm:min-h-[3.25rem] max-sm:px-2 outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${row.tone}`}>{row.label}<ChevronDown className="size-3.5 opacity-70" /></button>
    ) :
      <button type="button" data-cell={`${ver.short}:${env.id}`} data-cell-kind={cell.kind}
        aria-label={`${env.name} · ${name} · ${cell.kind === 'none' ? (older ? '可回到这版' : '没发过，可发到这里') : CELL_TEXT[cell.kind]}`}
        className="group rounded-full outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60"><CellMark cell={cell} env={env} /></button>
    }>
      <DropdownLabel><span className="normal-case tracking-normal">{env.name} · {name}</span></DropdownLabel>
      {cell.kind === 'live' && cell.runId ? <DropdownItem onSelect={() => actions.onOpenRun(cell.runId!)}>看这次上线的记录</DropdownItem> : null}
      {IN_FLIGHT.includes(cell.kind) && cell.orderId ? <DropdownItem onSelect={() => actions.onOpenOrder(cell.orderId!)}>{cell.kind === 'rolling' ? '看实时输出（发布单）' : cell.kind === 'approval' ? '去审批' : '打开发布单'}</DropdownItem> : null}
      {cell.kind === 'failed' && cell.runId ? <DropdownItem onSelect={() => actions.onOpenRun(cell.runId!)}><span data-cell-action="troubleshoot">排查这次失败</span></DropdownItem> : null}
      {cell.kind === 'failed' ? <DropdownItem onSelect={() => actions.onCompose({ commit: ver.sha, envIds: [env.id], trigger: 'retry', note: `重发 ${name} 到 ${env.name}` })}><span data-cell-action="retry">处理完重发</span></DropdownItem> : null}
      {cell.kind === 'past' && cell.runId ? <DropdownItem onSelect={() => actions.onOpenRun(cell.runId!)}>看那次的记录</DropdownItem> : null}
      {cell.kind === 'past' ? <DropdownItem onSelect={() => actions.onRollback(env, ver.sha)}><span data-cell-action="rollback">回到这版（回滚）</span></DropdownItem> : null}
      {cell.kind === 'none' && !ver.releasable ? <DropdownLabel><span className="normal-case tracking-normal">不能发：{ver.blockedReason}</span></DropdownLabel> : null}
      {cell.kind === 'none' && ver.releasable ? (older
        ? <DropdownItem onSelect={() => actions.onCompose({ commit: ver.sha, envIds: [env.id], note: `${env.name} 回到 ${name}` })}><span data-cell-action="back">回到这版（撤回 {behind} 个提交）</span></DropdownItem>
        : <DropdownItem onSelect={() => actions.onCompose({ commit: ver.sha, envIds: [env.id] })}><span data-cell-action="send">发到 {env.name}</span></DropdownItem>) : null}
      <DropdownDivider />
      <DropdownItem onSelect={() => actions.onOpenEnv(env.id)}>{env.name} 的详情</DropdownItem>
    </DropdownMenu>
  );
}

function VersionDetail({ data, v, envs, actions, bare = false }: { data: HubData; v: HubVersion; envs: HubEnvironment[]; actions: VersionActions; bare?: boolean }): JSX.Element {
  const now = Date.parse(data.now);
  const idx = data.versions.findIndex((x) => x.sha === v.sha);
  const line = data.versions.filter((x) => x.onMain);
  const nextTag = v.onMain ? line.slice(idx + 1).find((x) => x.tag) : undefined;
  const changes = v.onMain ? line.slice(idx, nextTag ? line.indexOf(nextTag) : idx + 1) : [v];
  const newer = (e: HubEnvironment) => (newerBy(data, e.commit, v.sha) ?? 0) > 0;
  /* 提升只预选确定比它旧的：比不出先后的不替用户决定 */
  const promote = envs.filter((e) => { const k = cellOf(e, v).kind; return k !== 'live' && !IN_FLIGHT.includes(k) && (!e.commit || (newerBy(data, v.sha, e.commit) ?? 0) > 0); });
  const stage = envs.find((e) => e.kind === 'staging' && e.commit === v.sha);
  const runs = envs.flatMap((e) => e.trail.filter((t) => t.commit === v.sha).map((t) => ({ ...t, env: e }))).sort((a, b) => Date.parse(b.at ?? '') - Date.parse(a.at ?? ''));
  const orders = data.orders.filter((o) => o.commit === v.sha);
  const tagOf = (sha?: string) => (sha ? findVersion(data, sha)?.tag ?? sha.slice(0, 7) : '未发布');
  /* 在哪：线上 → 在发 → 失败 排前面一直摊开；曾上线、已更新、还没到收起来 */
  const RANK: Record<CellKind, number> = { live: 0, rolling: 1, queued: 1, approval: 1, failed: 2, past: 3, none: 4 };
  const where = envs.map((e) => ({ e, cell: cellOf(e, v) })).sort((x, y) => RANK[x.cell.kind] - RANK[y.cell.kind]);
  const shown = where.filter((w) => RANK[w.cell.kind] <= 2);
  const rest = where.filter((w) => RANK[w.cell.kind] > 2);
  const [restFor, setRestFor] = useState('');
  const showRest = restFor === v.sha || rest.length <= 1;
  const setShowRest = (on: boolean) => setRestFor(on ? v.sha : '');
  const count = (pred: (w: (typeof where)[number]) => boolean, label: string) => { const n = rest.filter(pred).length; return n ? `${label} ${n}` : ''; };
  const restParts = [count((w) => w.cell.kind === 'past', '曾上线'), count((w) => w.cell.kind === 'none' && newer(w.e), '已更新'), count((w) => w.cell.kind === 'none' && !newer(w.e), '还没到')].filter(Boolean);
  /* 只有一种情况就说「都还没到」，不写「8 个环境：还没到 8」这种重复的数 */
  const restSummary = restParts.length === 1 ? `都${restParts[0].replace(/ \d+$/, '')}` : restParts.join(' · ');
  const liveN = where.filter((w) => w.cell.kind === 'live').length;
  const whereSummary = liveN ? `${liveN} 个环境在跑` : shown.length ? '' : '还没上过线';

  return (
    <div className="flex min-w-0 flex-col gap-3 max-sm:gap-5" data-version-detail={v.short}>
      {/* 手机抽屉里标题已经写了版本号和说明，这里不再重复 */}
      <div className={bare ? 'hidden' : ''}>
        <div className="flex flex-wrap items-baseline gap-2"><span className="text-base font-semibold">{v.tag ?? v.short}</span>{v.tag ? <span className="cds-ident text-[0.6875rem] text-muted-foreground">{v.short}</span> : null}</div>
        <p className="mt-0.5 break-words text-sm">{v.subject}</p>
        <p className="text-[0.6875rem] text-muted-foreground">{v.author} · {relTime(v.at, now)}</p>
      </div>
      <div className="flex flex-wrap gap-2 max-sm:grid max-sm:grid-cols-1">
        {promote.length && v.releasable ? (
          <Button size="sm" variant="outline" className="max-sm:h-[3.25rem] max-sm:rounded-xl max-sm:text-[1.1rem]" onClick={() => actions.onCompose({ commit: v.sha, envIds: promote.map((e) => e.id), trigger: 'promote', source: stage?.id })} data-action="promote">
            <ArrowUpRight />提升到 {promote.length} 个环境…
          </Button>
        ) : null}
        <Button size="sm" variant="outline" className="max-sm:h-[3.25rem] max-sm:rounded-xl max-sm:text-[1.1rem]" disabled={!v.releasable} onClick={() => actions.onCompose({ commit: v.sha })} data-action="compose-version"><Rocket />发布这一版…</Button>
      </div>
      {!v.releasable ? <p className="rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs text-muted-foreground" data-version-blocked>现在不能发：{v.blockedReason}</p>
        : !promote.length ? <p className="rounded-md bg-[hsl(var(--surface-sunken))] px-3 py-2 text-xs text-muted-foreground">没有比它更旧的环境了。</p> : null}

      <section>
        <h3 className="mb-1 flex items-baseline justify-between gap-2 text-xs font-semibold max-sm:mb-1.5 max-sm:text-[0.9375rem] max-sm:font-medium max-sm:text-muted-foreground">
          在哪<span className="font-normal text-muted-foreground">{whereSummary}</span>
        </h3>
        {/* 先列和这一版有关的（线上、在发、失败），其余（曾上线、已更新、还没到）收成一行，点开再看：8 行灰字没人读 */}
        <ul className="flex flex-col divide-y divide-[hsl(var(--hairline)/0.5)]" data-where-list={shown.length}>
          {(showRest ? where : shown).map(({ e, cell }) => {
            const label = cell.kind === 'none' ? (newer(e) ? `已经更新（${tagOf(e.commit)}）` : `还没到（在 ${tagOf(e.commit)}）`) : CELL_TEXT[cell.kind];
            return (
              <li key={e.id} className="flex min-h-9 min-w-0 items-center justify-between gap-2 text-xs max-sm:min-h-[3.25rem] max-sm:text-[1.1rem]" data-where={e.id}>
                <button type="button" onClick={() => actions.onOpenEnv(e.id)} className="flex min-h-8 min-w-0 max-sm:min-h-[3.25rem] items-center gap-2 rounded-sm text-left outline-none hover:underline focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
                  <Led tone={healthTone(e.health.status)} /><span className="truncate">{e.name}</span>
                  {cell.kind === 'live' && e.health.status !== 'healthy' ? <span className="shrink-0 text-muted-foreground">{HEALTH_LABEL[e.health.status]}</span> : null}
                </button>
                <CellMenu data={data} env={e} ver={v} actions={actions} row={{ label, tone: cell.kind === 'live' ? 'text-ok' : cell.kind === 'failed' ? 'text-bad' : IN_FLIGHT.includes(cell.kind) ? 'text-warn' : 'text-muted-foreground' }} />
              </li>
            );
          })}
          {rest.length && !showRest ? (
            <li>
              <button type="button" onClick={() => setShowRest(true)} aria-expanded={false} data-where-more={rest.length}
                className="flex min-h-9 w-full min-w-0 items-center gap-2 rounded-sm text-left text-xs text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] max-sm:text-[1.1rem]">
                <ChevronRight className="h-3.5 w-3.5 shrink-0" aria-hidden />
                <span className="min-w-0 truncate">{shown.length ? `其余 ${rest.length} 个` : `${rest.length} 个环境`}{restParts.length === 1 ? '' : '：'}{restSummary}</span>
              </button>
            </li>
          ) : null}
        </ul>
      </section>

      <section>
        <h3 className="mb-1 text-xs font-semibold max-sm:mb-1.5 max-sm:text-[0.9375rem] max-sm:font-medium max-sm:text-muted-foreground">这一版的发布记录 <span className="font-normal text-muted-foreground">{runs.length} 次</span></h3>
        {runs.length ? (
          <ul className="flex flex-col gap-1">
            {runs.map((r) => (
              <li key={r.runId}>
                <button type="button" onClick={() => actions.onOpenRun(r.runId)} data-version-run={r.runId} data-state={r.status}
                  className={`flex min-h-9 w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-xs outline-none max-sm:min-h-[3.25rem] max-sm:text-[0.9375rem] hover:bg-[hsl(var(--surface-sunken))]/70 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 ${r.status === 'failed' ? 'bg-bad-soft/40' : ''}`}>
                  <span className="flex w-[3.25rem] shrink-0 max-sm:w-[3.75rem]">{r.status === 'success' ? <span className="inline-flex items-center gap-1 text-muted-foreground"><Check className="h-3.5 w-3.5 text-ok" aria-hidden />成功</span> : <Chip tone={r.status === 'failed' ? 'bad' : 'warn'}>{r.status === 'failed' ? '失败' : '发布中'}</Chip>}</span>
                  <span className="min-w-0 flex-1 truncate">{r.env.name} · {actorName(r.by)} · {relTime(r.at, now)} · {TRIGGER_LABEL[r.trigger]}</span>
                  <span className={`shrink-0 ${r.status === 'failed' ? 'text-bad' : 'text-muted-foreground'}`}>{r.status === 'failed' ? '排查' : '过程'}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : <p className="text-xs text-muted-foreground">还没发过这一版。</p>}
      </section>

      {orders.length ? (
        <section>
          <h3 className="mb-1 text-xs font-semibold max-sm:mb-1.5 max-sm:text-[0.9375rem] max-sm:font-medium max-sm:text-muted-foreground">相关发布单</h3>
          <ul className="flex flex-wrap gap-1.5">
            {orders.map((o) => <li key={o.id}><Button size="sm" variant="outline" className="max-sm:h-[3.25rem]" onClick={() => actions.onOpenOrder(o.id)}>{o.number} · {TRIGGER_LABEL[o.trigger]}</Button></li>)}
          </ul>
        </section>
      ) : null}

      <section>
        <h3 className="mb-1 text-xs font-semibold max-sm:mb-1.5 max-sm:text-[0.9375rem] max-sm:font-medium max-sm:text-muted-foreground">{nextTag ? `带了什么（到 ${nextTag.tag} 为止）` : '带了什么'}</h3>
        <ol className="flex flex-col gap-1">
          {changes.map((c) => <li key={c.sha} className="min-w-0 text-xs max-sm:text-[0.9375rem]"><span className="cds-ident mr-1.5 text-[0.6875rem] text-muted-foreground">{c.short}</span><span className="break-words">{c.subject}</span><span className="text-muted-foreground"> · {c.author}</span></li>)}
        </ol>
      </section>

      {v.failed.length ? (
        <section className="rounded-lg border border-l-4 border-[hsl(var(--hairline))] border-l-bad bg-[hsl(var(--surface-raised))] p-2.5 text-xs">
          {v.failed.map((id) => { const e = data.environments.find((x) => x.id === id)!; return <p key={id} className="break-words"><span className="font-medium text-bad">{envName(data, id)}</span> 发它失败：{e.lastFailure?.reason}（{actorName(e.trail.find((t) => t.runId === e.lastFailure?.runId)?.by)} · {relTime(e.lastFailure?.at, now)}）</p>; })}
        </section>
      ) : null}
    </div>
  );
}
