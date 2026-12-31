/**
 * 手机首页：管住注意力。
 *
 * 手机上打开发布中心的人（项目负责人、值班的开发，不在电脑前）想知道的只有三件事：
 *   1. 自己的线上（生产）现在好不好、是哪一版；
 *   2. 有没有事在等我（审批、失败、变慢）；
 *   3. 有没有正在发的。
 * 要做的事只有一件：发布（默认 main 最新到生产）。
 * 所以首页只放这些，主按钮放在拇指够得着的底部。一版一版的提交历史（大多写着「没有环境在跑」）、近 30 天统计、
 * 三种看法的切换、筛选、加环境都往后放：收成下面四行入口，点进去还在，什么功能都没删。电脑上不用这一页。
 */
import { useState, type ReactNode } from 'react';
import { ChevronLeft, ChevronRight, CircleDot, Rocket, ShieldCheck, AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Pill } from './dialogKit';
import { primaryEnv } from './QuickRelease';
import { actorName, attentionAction, attentionDetail, attentionSorted, attentionTitle, envName, failing, HEALTH_LABEL, healthTone, newerBy, relTime, stepTitle, versionName, type HubData, type HubEnvironment, type HubRecentRun } from './hubModel';

export type PhonePage = 'home' | 'versions' | 'environments' | 'orders';
const PAGE_TITLE: Record<Exclude<PhonePage, 'home'>, string> = { versions: '全部版本', environments: '环境', orders: '发布单' };

/** 这个环境有没有要人管的事：上次失败没处理、变慢 / 不可用、等审批 */
function troubled(data: HubData, e: HubEnvironment): boolean {
  if (failing(e)) return true;
  if (e.health.status === 'degraded' || e.health.status === 'down') return true;
  return data.attention.some((a) => a.action.envId === e.id);
}

const FIRST = 3;

export function PhoneHome({ data, onAttention, onOpenLive, onGo, onHistory, onRelease }: {
  data: HubData;
  onAttention: (a: HubData['attention'][number]) => void;
  onOpenLive: (run: HubRecentRun) => void;
  onGo: (page: Exclude<PhonePage, 'home'>) => void;
  onHistory: () => void;
  onRelease: () => void;
}): JSX.Element {
  const now = Date.parse(data.now);
  const [showAll, setShowAll] = useState(false);
  const main = primaryEnv(data);
  const latest = data.versions.find((v) => v.onMain);
  const behind = main.behind ?? newerBy(data, latest?.sha, main.commit);
  const branch = data.project.mainBranch;
  const others = data.environments.filter((e) => e.id !== main.id);
  /* 有事要看的优先算（变慢的就算也在排队，也先算要看）；其次是在发的；剩下的才算正常 */
  const trouble = others.filter((e) => troubled(data, e)).length;
  const flying = others.filter((e) => !troubled(data, e) && e.activity && e.activity.state !== 'scheduled').length;
  /* 没监测、没发过的不能算正常：单独数，不混进绿色 */
  const fine = others.filter((e) => !troubled(data, e) && !(e.activity && e.activity.state !== 'scheduled') && e.health.status === 'healthy').length;
  const unknown = others.length - flying - trouble - fine;
  const running = data.recent.filter((r) => r.status === 'running');
  const openOrders = data.orders.filter((o) => o.status === 'running' || o.status === 'awaiting-approval' || o.status === 'scheduled').length;
  const t = healthTone(main.health.status); const tone = t === 'live' ? 'ok' : t;

  return (
    <div className="flex min-w-0 flex-col gap-6" data-phone-home data-hub-view="versions">
      <h1 className="text-[1.75rem] font-semibold leading-9 tracking-tight">{data.project.name}</h1>

      {/* 1. 自己的线上：最大的一块，一眼看清是哪一版、好不好 */}
      <section aria-label={main.kind === 'production' ? '自己的线上' : main.name} className="flex flex-col overflow-hidden rounded-2xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]" data-phone-prod={main.id}>
        <button type="button" onClick={() => onGo('environments')} className="flex flex-col gap-1 px-4 pb-3.5 pt-4 text-left outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
          <span className="flex items-center justify-between gap-2">
            <span className="text-[0.9375rem] text-muted-foreground">{main.kind === 'production' ? '自己的线上 · ' : ''}{main.name}</span>
            <Pill tone={tone}>{HEALTH_LABEL[main.health.status]}</Pill>
          </span>
          <span className="font-mono text-[2rem] font-semibold leading-10 tracking-tight">{versionName(data, main.commit)}</span>
          <span className="text-[0.9375rem] text-muted-foreground">
            {main.commit ? `${relTime(main.releasedAt, now)} ${actorName(main.releasedBy)} 发的` : '还没发过'}{!main.commit || behind === undefined || behind < 0 ? '' : behind > 0 ? ` · ${branch} 比它新 ${behind} 个提交` : ` · 已是 ${branch} 最新`}
          </span>
        </button>
        <button type="button" onClick={() => onGo('environments')} className="flex min-h-[3.25rem] items-center gap-3 border-t border-[hsl(var(--hairline))] px-4 text-left text-[0.9375rem] outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60" data-phone-others>
          <span className="min-w-0 flex-1">{others.length ? `其余 ${others.length} 个环境` : '环境详情'}</span>
          <span className="flex shrink-0 items-center gap-3 text-muted-foreground">
            {fine ? <Dot tone="ok">{fine}</Dot> : null}
            {flying ? <Dot tone="warn" ring>{flying}</Dot> : null}
            {trouble ? <Dot tone="bad">{trouble}</Dot> : null}
            {unknown ? <Dot tone="muted">{unknown}</Dot> : null}
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/70" aria-hidden />
        </button>
      </section>

      {/* 2. 等你处理的：有才出现，直接摊开（这是这页最该看的），每条一个去处 */}
      {data.attention.length ? (
        <Group title="要你处理" aside={`${data.attention.length} 件`} label="要你处理">
          {attentionSorted(data).slice(0, showAll ? undefined : FIRST).map((a) => (
            <button key={a.id} type="button" onClick={() => onAttention(a)} data-attention-item={a.action.kind}
              className="flex min-h-[3.75rem] w-full min-w-0 items-start gap-3 px-4 py-3 text-left outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
              <span className={`mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full ${a.tone === 'bad' ? 'bg-bad/10 text-bad' : 'bg-warn/10 text-warn'}`} aria-hidden>
                {a.action.kind === 'approve' ? <ShieldCheck className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="text-[1.1rem] font-medium leading-6">{attentionTitle(data, a)}</span>
                <span className="line-clamp-2 text-[0.9375rem] leading-5 text-muted-foreground">{attentionDetail(a)}</span>
              </span>
              {/* 去处用灰字加箭头：整页只有底部「发布」是橙色，不和它抢 */}
              <span className="mt-0.5 flex shrink-0 items-center gap-0.5 text-[0.9375rem] text-muted-foreground">{attentionAction(a)}<ChevronRight className="h-4 w-4 text-muted-foreground/70" aria-hidden /></span>
            </button>
          ))}
          {/* 一次最多摊开 3 件，再多先收起来：人一眼看得过来的就这么多 */}
          {data.attention.length > FIRST && !showAll ? (
            <button type="button" onClick={() => setShowAll(true)} data-attention-more={data.attention.length - FIRST}
              className="flex min-h-[3.25rem] w-full items-center justify-center text-[0.9375rem] text-muted-foreground outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
              还有 {data.attention.length - FIRST} 件
            </button>
          ) : null}
        </Group>
      ) : (
        <p className="rounded-2xl border border-[hsl(var(--hairline))] px-4 py-3.5 text-[0.9375rem] text-muted-foreground">没有要你处理的事。</p>
      )}

      {/* 3. 正在发的：一行一个，带进度；点开看实时输出 */}
      {running.length ? (
        <Group title="正在发" aside={`${running.length} 个`} label="正在发">
          {running.map((r) => {
            const env = data.environments.find((e) => e.id === r.targetId);
            const p = env?.activity?.progress;
            return (
              <button key={r.releaseId} type="button" onClick={() => onOpenLive(r)} data-recent-run={r.releaseId} data-state={r.status}
                className="flex min-h-[3.75rem] w-full min-w-0 flex-col gap-1.5 px-4 py-3 text-left outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
                <span className="flex w-full min-w-0 items-center gap-2">
                  <CircleDot className="h-4 w-4 shrink-0 animate-spin text-warn [animation-timing-function:steps(12,end)]" aria-hidden />
                  <span className="min-w-0 flex-1 truncate text-[1.1rem] font-medium">{envName(data, r.targetId)} <span className="font-mono font-normal text-muted-foreground">{versionName(data, r.commitSha)}</span></span>
                  <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/70" aria-hidden />
                </span>
                <span className="pl-6 text-[0.9375rem] text-muted-foreground">{p ? `${p.done}/${p.total} · ` : ''}{p?.label || stepTitle(r.step)} · {actorName(r.actor)}</span>
                {p ? <span className="ml-6 h-1 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]" aria-hidden><span className="block h-full rounded-full bg-warn" style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} /></span> : null}
              </button>
            );
          })}
        </Group>
      ) : null}

      {/* 4. 其余的都往后放：四行入口，点进去还在 */}
      <Group label="更多">
        <Entry title="全部版本" detail={`${data.versions.length} 个${latest ? ` · ${branch} 最新 ${latest.tag ?? latest.short}` : ''}`} onClick={() => onGo('versions')} go="versions" />
        <Entry title="环境" detail={`${data.environments.length} 个${trouble ? ` · ${trouble} 个要看` : ''}`} onClick={() => onGo('environments')} go="environments" />
        <Entry title="发布单" detail={openOrders ? `${openOrders} 张没完成` : '都完成了'} onClick={() => onGo('orders')} go="orders" />
        <Entry title="发布记录" detail={`近 ${data.stats.windowDays} 天 ${data.stats.total} 次`} onClick={onHistory} go="history" />
      </Group>

      {/* 主按钮固定在屏幕底部，拇指够得着；下面留出安全区。页面最后留一段同样高的空白，最后一行不会被它盖住 */}
      <div aria-hidden className="h-[calc(3.25rem+env(safe-area-inset-bottom))] shrink-0" />
      <div className="fixed inset-x-0 bottom-0 z-20 border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base)/0.92)] px-4 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-3 backdrop-blur">
        <Button className="h-[3.25rem] w-full rounded-xl text-[1.1rem]" onClick={onRelease} data-action="release-phone"><Rocket />发布</Button>
      </div>
    </div>
  );
}

/** 手机二级页的顶栏：返回 + 标题（右边可放一个操作） */
export function PhoneBack({ page, onBack, right }: { page: Exclude<PhonePage, 'home'>; onBack: () => void; right?: ReactNode }): JSX.Element {
  return (
    <div className="-mx-1 flex min-h-[3.25rem] items-center gap-1" data-phone-page={page}>
      <button type="button" onClick={onBack} className="flex min-h-[3.25rem] items-center gap-0.5 rounded-lg pl-1 pr-2 text-[1.1rem] text-primary outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60" data-action="phone-back">
        <ChevronLeft className="h-5 w-5" aria-hidden />发布中心
      </button>
      <h1 className="min-w-0 flex-1 truncate text-center text-[1.1rem] font-semibold">{PAGE_TITLE[page]}</h1>
      <span className="flex min-w-[6.5rem] justify-end">{right}</span>
    </div>
  );
}

function Group({ title, aside, label, children }: { title?: string; aside?: string; label: string; children: ReactNode }): JSX.Element {
  return (
    <section aria-label={label} className="flex flex-col gap-2">
      {title ? <h2 className="flex items-baseline justify-between px-1 text-[0.9375rem] font-medium text-muted-foreground">{title}{aside ? <span className="font-normal">{aside}</span> : null}</h2> : null}
      <div className="flex flex-col divide-y divide-[hsl(var(--hairline))] overflow-hidden rounded-2xl border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]">{children}</div>
    </section>
  );
}

function Entry({ title, detail, onClick, go }: { title: string; detail: string; onClick: () => void; go: string }): JSX.Element {
  return (
    <button type="button" onClick={onClick} data-phone-go={go}
      className="flex min-h-[3.25rem] w-full items-center gap-3 px-4 text-left outline-none active:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60">
      <span className="min-w-0 flex-1 text-[1.1rem]">{title}</span>
      <span className="min-w-0 truncate text-[0.9375rem] text-muted-foreground">{detail}</span>
      <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground/70" aria-hidden />
    </button>
  );
}

function Dot({ tone, ring = false, children }: { tone: 'ok' | 'warn' | 'bad' | 'muted'; ring?: boolean; children: ReactNode }): JSX.Element {
  const c = tone === 'ok' ? 'bg-ok' : tone === 'bad' ? 'bg-bad' : tone === 'muted' ? 'bg-muted-foreground/50' : 'bg-warn';
  const label = tone === 'ok' ? '正常' : tone === 'bad' ? '要看' : tone === 'muted' ? '未监测' : '在发';
  return (
    <span className="inline-flex items-center gap-1.5" aria-label={`${children} 个${label}`}>
      <span aria-hidden className={`h-2 w-2 rounded-full ${ring ? 'border-[1.5px] border-warn' : c}`} />
      <span aria-hidden className="tabular-nums">{children}</span>
      <span aria-hidden>{label}</span>
    </span>
  );
}
