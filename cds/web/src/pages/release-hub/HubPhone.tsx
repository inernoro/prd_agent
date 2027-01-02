/**
 * 手机概览：管住注意力。拿着手机打开的人只想知道三件事：main 和正式环境各是哪一版、有没有事在等我、有没有正在发的；
 * 要做的只有一件：发布。所以就放这些，主按钮（跟着现状变）固定在拇指够得着的底部。
 * 版本、环境、发布单在顶上那排切换里，发布记录和规则在右上角菜单里，这里不再各放一行入口。
 */
import { useState, type ReactNode } from 'react';
import { AlertTriangle, ChevronRight, CircleDot, ShieldCheck } from 'lucide-react';
import { PANEL } from './HubParts';
import { MainToProd, NextButton } from './MainToProd';
import { actorName, attentionAction, attentionDetail, attentionSorted, attentionTitle, envName, failing, nextStep, productionEnv, stepTitle, versionName, type ComposerIntent, type HubData, type HubEnvironment, type HubRecentRun } from './hubModel';

/** 这个环境有没有要人管的事：上次失败没处理、变慢 / 不可用、等审批 */
function troubled(data: HubData, e: HubEnvironment): boolean {
  if (failing(e)) return true;
  if (e.health.status === 'degraded' || e.health.status === 'down') return true;
  return data.attention.some((a) => a.action.envId === e.id);
}

const FIRST = 3;

export function PhoneHome({ data, onAttention, onOpenLive, onEnvironments, onRelease, onConnect, onOpenEnv, onOpenOrder }: {
  data: HubData;
  onAttention: (a: HubData['attention'][number]) => void;
  onOpenLive: (run: HubRecentRun) => void;
  onEnvironments: () => void;
  onRelease: (intent: ComposerIntent) => void; onConnect: () => void; onOpenEnv: (id: string) => void; onOpenOrder: (id: string) => void;
}): JSX.Element {
  const [showAll, setShowAll] = useState(false);
  const main = productionEnv(data);
  const others = data.environments.filter((e) => e.id !== main?.id);
  /* 正式环境的失败主卡片里已经说了，这里不重复 */
  const todo = attentionSorted(data).filter((a) => !(nextStep(data).kind === 'retry' && a.action.kind === 'diagnose' && a.action.envId === main?.id));
  /* 有事要看的优先算（变慢的就算也在排队，也先算要看）；其次是在发的；剩下的才算正常 */
  const trouble = others.filter((e) => troubled(data, e)).length;
  const flying = others.filter((e) => !troubled(data, e) && e.activity && e.activity.state !== 'scheduled').length;
  /* 没监测、没发过的不能算正常：单独数，不混进绿色 */
  const fine = others.filter((e) => !troubled(data, e) && !(e.activity && e.activity.state !== 'scheduled') && e.health.status === 'healthy').length;
  const unknown = others.length - flying - trouble - fine;
  const running = data.recent.filter((r) => r.status === 'running');
  /* 有事可做才固定底部按钮；没有要发的就不占地方 */
  const bar = nextStep(data).kind !== 'none';

  const row = 'rh-row flex min-h-[3.25rem] min-w-0 items-center gap-3 px-3 py-2';

  return (
    <div className="flex min-w-0 flex-col gap-3" data-phone-home data-hub-view="home">
      {/* 1. main → 正式环境 */}
      <MainToProd data={data} bare onRelease={onRelease} onConnect={onConnect} onOpenEnv={onOpenEnv} onOpenOrder={onOpenOrder} />

      {/* 2. 等你处理的：有才出现 */}
      {todo.length ? (
        <Group title="要你处理">
          {todo.slice(0, showAll ? undefined : FIRST).map((a) => (
            <li key={a.id} className={row} data-attention-item={a.action.kind}>
              <span className={a.tone === 'bad' ? 'text-bad' : 'text-warn'} aria-hidden>{a.action.kind === 'approve' ? <ShieldCheck className="h-4 w-4" /> : <AlertTriangle className="h-4 w-4" />}</span>
              <span className="flex min-w-0 flex-1 flex-col">
                <button type="button" onClick={() => onAttention(a)} className="rh-hit truncate text-sm font-medium">{attentionTitle(data, a)}</button>
                <span className="truncate text-xs text-muted-foreground">{attentionDetail(a)}</span>
              </span>
              <span className="flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">{attentionAction(a)}<ChevronRight className="h-4 w-4" aria-hidden /></span>
            </li>
          ))}
          {todo.length > FIRST && !showAll ? <li className="px-3 py-1.5"><button type="button" onClick={() => setShowAll(true)} data-attention-more={todo.length - FIRST} className="rh-link text-xs text-muted-foreground">还有 {todo.length - FIRST} 件</button></li> : null}
        </Group>
      ) : null}

      {/* 3. 正在发的：一行一个，带进度；点开看实时输出 */}
      {running.length ? (
        <Group title="正在发">
          {running.map((r) => {
            const p = data.environments.find((e) => e.id === r.targetId)?.activity?.progress;
            return (
              <li key={r.releaseId} className={row}>
                <CircleDot className="h-4 w-4 shrink-0 animate-spin text-warn [animation-timing-function:steps(12,end)]" aria-hidden />
                <span className="flex min-w-0 flex-1 flex-col">
                  <button type="button" onClick={() => onOpenLive(r)} data-recent-run={r.releaseId} data-state={r.status} className="rh-hit truncate text-sm font-medium">{envName(data, r.targetId)} <span className="font-mono font-normal text-muted-foreground">{versionName(data, r.commitSha)}</span></button>
                  <span className="truncate text-xs text-muted-foreground">{p ? `${p.done}/${p.total} · ` : ''}{p?.label || stepTitle(r.step)} · {actorName(r.actor)}</span>
                  {p ? <span className="mt-1 h-1 overflow-hidden rounded-full bg-[hsl(var(--surface-sunken))]" aria-hidden><span className="block h-full rounded-full bg-warn" style={{ width: `${Math.round((p.done / p.total) * 100)}%` }} /></span> : null}
                </span>
                <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
              </li>
            );
          })}
        </Group>
      ) : null}

      {/* 4. 其余环境一行带过 */}
      {others.length ? (
        <ul className={`${PANEL} p-2`}><li className={row}>
          <button type="button" onClick={onEnvironments} className="rh-hit min-w-0 flex-1 text-sm" data-phone-go="environments">其他 {others.length} 个环境</button>
          <span className="flex shrink-0 items-center gap-2.5 text-xs text-muted-foreground">
            {fine ? <Dot tone="ok">{fine}</Dot> : null}
            {flying ? <Dot tone="warn" ring>{flying}</Dot> : null}
            {trouble ? <Dot tone="bad">{trouble}</Dot> : null}
            {unknown ? <Dot tone="muted">{unknown}</Dot> : null}
          </span>
          <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
        </li></ul>
      ) : null}

      {/* 主按钮固定在屏幕底部，拇指够得着；页面最后留一段同样高的空白，最后一行不会被它盖住 */}
      {bar ? <>
        <div aria-hidden className="h-[calc(3.5rem+env(safe-area-inset-bottom))] shrink-0" />
        <div className="fixed inset-x-0 bottom-0 z-20 bg-[hsl(var(--surface-base)/0.92)] px-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] pt-2.5 backdrop-blur" data-phone-bar>
          <NextButton data={data} wide onRelease={onRelease} onConnect={onConnect} onOpenOrder={onOpenOrder} onOpenEnv={onOpenEnv} />
        </div>
      </> : null}
    </div>
  );
}

function Group({ title, children }: { title: string; children: ReactNode }): JSX.Element {
  return (
    <section aria-label={title} className={`${PANEL} p-2`}>
      <h2 className="mx-3 pb-0.5 pt-1.5 text-sm font-semibold">{title}</h2>
      <ul className="flex flex-col gap-0.5">{children}</ul>
    </section>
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
