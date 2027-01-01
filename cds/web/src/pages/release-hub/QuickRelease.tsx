/**
 * 发布（两步）：点「发布」→ 看一眼项目、环境、版本 →「发布到 生产」。
 *
 * 从第一性原理出发：一次发布要回答的只有三件事——发什么项目、发到哪、发哪一版。SaaS 日常是把 main 最新发到自己的线上，
 * 所以三件事都有默认值：当前项目、主环境（生产）、main 最新；用户什么都不改也能发。
 * 环境默认主环境；「发到」列表里还有最近发过的几个，每行写清它是谁、现在哪一版、什么时候发过，点一下就选（发客户也是三下）；
 * 其余点「全部 N 个环境」打字搜，最多列 6 个，不出滚动列表。
 * 多个环境、分波、定时、旧版本这些少数情况收进「更多选项」，进完整的新建发布。
 * 点了发布不跳走：同一个框里一步一行地看进度（只往下加，不回滚），原始输出要看再点开。
 * 别的发布单正在发同一个环境要写清；选完环境焦点落到「发布到」上，回车就发；框的位置不随内容跳（桌面顶部固定、手机贴底）。
 */
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { AlertTriangle, ArrowRight, Check, ChevronRight, CircleDot, FileText, GitCommitHorizontal, Rocket, RotateCcw, Search, SlidersHorizontal, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { isReleaseFailed, isReleaseTerminal, type ReleaseLogEntry } from '@/pages/release-center/types';
import { foldReleaseLogs, type FoldedStep } from '@/lib/releaseLogFold';
import { DialogFoot, DialogHead, PADX, Pill, SHEET, TXT, calmOpen } from './dialogKit';
import { activityLabel, actorName, failing, findVersion, latestReleasable, looseHit, newerBy, relTime, shortSha, stepTitle, versionName, type ComposerIntent, type CreatedOrder, type HubData, type HubEnvironment, type PreflightEnv } from './hubModel';

interface RunState { status: string; startedAt?: string; finishedAt?: string; logs: ReleaseLogEntry[]; progress?: { steps: Array<{ id: string; title: string; state: string }> } }
/** 关框时发布还没完：交给页面盯着，完了弹一条提示 */
export interface QuickWatch { orderId: string; envId: string; commitName: string }

/** 主环境：自己的线上（生产的主目标）。没有就退到任一生产，再退到第一个环境。调用前先确认至少有一个环境 */
export function primaryEnv(data: HubData): HubEnvironment {
  return data.environments.find((e) => e.primary) ?? data.environments.find((e) => e.kind === 'production') ?? data.environments[0];
}

/** 最近发过的环境，新的在前（主环境不算在内） */
function recentEnvs(data: HubData, main: HubEnvironment): HubEnvironment[] {
  const ids = [...new Set([...data.recent].sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt)).map((r) => r.targetId))];
  return ids.filter((id) => id !== main.id).map((id) => data.environments.find((e) => e.id === id)).filter((e): e is HubEnvironment => Boolean(e));
}

/** 环境现在的状况：列表每行后面的小标 */
function envState(e: HubEnvironment): { text: string; tone: 'warn' | 'bad' } | null {
  if (e.activity && e.activity.state !== 'scheduled') {
    return { text: `${actorName(e.activity.by)} ${activityLabel(e.activity)}`, tone: 'warn' };
  }
  if (failing(e)) return { text: '上次失败', tone: 'bad' };
  if (e.health.status === 'down') return { text: '不可用', tone: 'bad' };
  if (e.health.status === 'degraded') return { text: '不稳定', tone: 'warn' };
  if (e.approval) return { text: '要审批', tone: 'warn' };
  return null;
}

const ROWS = 6;

/** 检查的提醒 / 拦住原因：正文里的行，前面一个小圆点，不再套左边线的框 */
function Notes({ tone, items, ...rest }: { tone: 'warn' | 'bad'; items: Array<{ id: string; label: string; message: string }> } & Record<`data-${string}`, number | string>): JSX.Element {
  return (
    <ul className="flex flex-col gap-1.5" {...rest}>
      {items.map((i) => (
        <li key={i.id} className={`flex gap-2 leading-5 ${TXT.meta}`} data-warn={i.id}>
          <span className={`mt-[0.4375rem] h-1.5 w-1.5 shrink-0 rounded-full max-sm:mt-2 ${tone === 'bad' ? 'bg-bad' : 'bg-warn'}`} aria-hidden />
          <span className="min-w-0 break-words"><span className="text-muted-foreground">{i.label}：</span>{i.message}</span>
        </li>
      ))}
    </ul>
  );
}
const TAP = 'max-sm:h-[3.25rem]';

export function QuickRelease({ data, intent, onClose, onMore, onOpenRun, onOpenOrder, onSubmitted, onAgain, onProject }: {
  data: HubData; intent: ComposerIntent; onClose: (watch?: QuickWatch) => void; onSubmitted?: () => void;
  /** 发完之后「回到上一版」：用同一个框重新打开（版本、环境预填好），还是两步、能看清再发 */
  onAgain?: (intent: ComposerIntent) => void;
  onMore: (intent: ComposerIntent) => void; onOpenRun: (runId: string) => void; onOpenOrder: (orderId: string) => void;
  /** 换项目：整页换到那个项目，发布框重新打开 */
  onProject: (projectId: string) => void;
}): JSX.Element {
  const main = primaryEnv(data);
  const [envId, setEnvId] = useState(intent.envIds?.[0] ?? main.id);
  const [projects, setProjects] = useState<Array<{ id: string; name: string }>>([{ id: data.project.id, name: data.project.name }]);
  const [checks, setChecks] = useState<{ key: string; env: PreflightEnv } | null>(null);
  const [orderId, setOrderId] = useState('');
  /* 发之前线上是哪一版：发完要说「从 v2.14.0 换到 a7e3d91」、失败要说「线上还是 v2.14.0」 */
  const [from, setFrom] = useState<string | undefined>();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  /* 刚换过环境、或者从格子点进来（环境已经选好了）：检查一出来就把焦点放到「发布到」上，回车就发。
     默认的主环境不这样：点「发布」再回车就发了生产，太容易误发 */
  const [aimSubmit, setAimSubmit] = useState(Boolean(intent.envIds?.[0]));
  const submitRef = useRef<HTMLButtonElement>(null);
  /* 打开时焦点在哪：关掉后要回去；那个按钮要是已经被换掉了（格子变成「发布中」），就回到同一格 */
  const [opener] = useState(() => { const el = document.activeElement as HTMLElement | null; return { el, cell: el?.closest('[data-cell]')?.getAttribute('data-cell') ?? undefined }; });
  /* 打开那一刻的最新版定下来：开着框时又推了新提交，不悄悄换掉用户看到的那一版 */
  const [commit] = useState(intent.commit ?? latestReleasable(data)?.sha ?? data.versions.find((x) => x.onMain)?.sha ?? data.versions[0]?.sha ?? '');
  const reverting = intent.trigger === 'rollback';
  const env = data.environments.find((e) => e.id === envId) ?? main;
  const v = findVersion(data, commit);
  const vName = v?.tag ?? shortSha(commit);
  const main1 = data.versions.find((x) => x.onMain);
  const isLatest = Boolean(commit) && commit === main1?.sha;
  const recents = useMemo(() => recentEnvs(data, main), [data, main]);

  useEffect(() => {
    void apiRequest<{ projects: Array<{ id: string; name: string; aliasName?: string }> }>('/api/projects').then((r) => { if (r.projects?.length) setProjects(r.projects.map((p) => ({ id: p.id, name: p.aliasName || p.name }))); }).catch(() => undefined);
  }, []);

  const key = `${commit}|${envId}`;
  useEffect(() => {
    if (orderId || !commit) return undefined;
    let alive = true; setError('');
    void apiRequest<{ environments: PreflightEnv[] }>('/api/releases/orders/preflight', { method: 'POST', body: { projectId: data.project.id, commit, envIds: [envId], ...(intent.trigger === 'rollback' ? { rollback: true } : {}) } })
      .then((res) => { if (alive && res.environments[0]) setChecks({ key, env: res.environments[0] }); })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    return () => { alive = false; };
  }, [key, commit, envId, orderId, data.project.id, intent.trigger]);
  const pf = checks?.key === key ? checks.env : null;
  const blocking = pf?.items.filter((i) => i.status === 'fail' && i.blocking) ?? [];
  const warns = pf?.items.filter((i) => i.status === 'warn') ?? [];
  const passed = pf?.items.filter((i) => i.status === 'pass').length ?? 0;
  const ahead = newerBy(data, commit, env.commit);
  const canSubmit = Boolean(pf) && !blocking.length && env.commit !== commit && !submitting;

  useEffect(() => {
    if (aimSubmit && pf) { setAimSubmit(false); if (canSubmit) submitRef.current?.focus(); }
  }, [aimSubmit, pf, canSubmit]);
  const choose = (id: string) => { setEnvId(id); setAimSubmit(true); };

  /* 同一次点击重发请求（网络抖动）不会变成两张发布单 */
  const submitKey = useRef(crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`);
  const submit = async () => {
    setSubmitting(true); setError(''); setFrom(env.commit);
    try {
      const note = `${versionName(data, commit)} 发到 ${env.name}`;
      const res = reverting ? await apiRequest<CreatedOrder>(`/api/releases/environments/${encodeURIComponent(env.id)}/rollback`, { method: 'POST', body: { commit, note: `${env.name} 回到 ${versionName(data, commit)}` } })
      : await apiRequest<CreatedOrder>('/api/releases/orders', { method: 'POST', body: {
        projectId: data.project.id, idempotencyKey: submitKey.current, commit, waves: [[env.id]], waveNames: ['发布'], observeMin: 0, scheduleMin: null,
        note, trigger: intent.trigger ?? 'manual', source: intent.source,
      } });
      setOrderId(res.order.id);
      /* 马上刷新，开始执行后（通常不到半秒）再刷一次，不等下一轮 2 秒的轮询：进度早一点出来 */
      onSubmitted?.();
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); }
    setSubmitting(false);
  };

  const order = orderId ? data.orders.find((o) => o.id === orderId) : undefined;
  const item = order?.waves.flatMap((w) => w.items).find((i) => i.envId === env.id);
  const finished = ['success', 'failed', 'cancelled', 'rejected'].includes(item?.state ?? '');
  const close = () => onClose(orderId && !finished ? { orderId, envId: env.id, commitName: vName } : undefined);
  /* 「发到」列表：主环境 + 最近发过的，共 4 个，打开时定下来，点了不换位置（手一抖连点两下也还是同一个）。
     从格子进来的环境不在里面就排第一 */
  const [fixedIds] = useState(() => {
    const base = [main.id, ...recents.map((e) => e.id)];
    return (base.includes(envId) ? base : [envId, ...base]).slice(0, 4);
  });
  const busy = warns.some((i) => i.id === 'rival' || i.id === 'rollout');
  /* 同一个环境还有别的发布单没发完：发完后要说清，线上可能被它换掉 */
  const rival = env.activity && env.activity.orderId !== orderId ? data.orders.find((o) => o.id === env.activity!.orderId) : undefined;
  const after = rival && rival.commit !== commit ? { orderId: rival.id, text: `注意：发布单 ${rival.number}（${actorName(rival.createdBy)}）还没发完，它发完后 ${env.name} 线上会变成 ${versionName(data, rival.commit)}。要留住这一版，去发布单里停下它。`, number: rival.number } : undefined;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      {/* 位置固定：桌面顶部对齐、手机贴底；内容变高只往下长，不上下跳。手机上右上角关闭放大到 3.25rem */}
      <DialogContent frame aria-describedby={undefined}
        className={`${SHEET} cds-surface-raised cds-hairline max-w-[32rem] outline-none sm:!top-[10dvh] sm:!translate-y-0`}
        style={{ width: 'calc(100% - 1rem)', maxHeight: '88dvh' }}
        /* 打开时焦点落在弹窗本身：不让某个控件一打开就亮橙色外圈（键盘按 Tab 进项目、环境…）；从格子进来的会在检查出来后跳到「发布到」 */
        onOpenAutoFocus={calmOpen}
        /* 从格子点进来的：发起后那个格子会换成「发布中」，原来的按钮没了，焦点就退回到同一格上 */
        onCloseAutoFocus={(e) => {
          if (opener.el?.isConnected || !opener.cell) return;
          const cell = document.querySelector<HTMLElement>(`[data-cell="${opener.cell}"]`);
          if (cell) { e.preventDefault(); cell.focus({ preventScroll: true }); }
        }}
        /* 环境搜索开着时 Esc 只收起搜索（弹窗的 Esc 先于输入框收到，要在这里让路） */
        onEscapeKeyDown={(e) => { if ((e.target as HTMLElement | null)?.closest?.('[data-env-picker]')) e.preventDefault(); }}
        data-quick-release={orderId ? (item?.state ?? 'created') : 'setup'}>
        {!orderId ? (
          <>
            <DialogHead title="发布" plain sub={
              <label className={`-ml-1 inline-flex w-fit items-center gap-1 rounded-md px-1 max-sm:min-h-[3.25rem] text-muted-foreground hover:text-foreground ${TXT.meta}`}>
                <span className="sr-only">项目</span>
                <select className="cursor-pointer bg-transparent max-sm:h-[3.25rem] outline-none focus-visible:underline" value={data.project.id} onChange={(e) => { if (e.target.value !== data.project.id) onProject(e.target.value); }} data-quick-project>
                  {projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
            } />
            <DialogBody className={`flex flex-col gap-5 pb-5 pt-1 ${PADX}`}>
              <Field label="版本">
                <div className="flex min-w-0 items-center gap-3 rounded-xl border border-[hsl(var(--hairline))] px-3.5 py-3" data-quick-version={shortSha(commit) || 'none'}>
                  <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-[hsl(var(--surface-sunken))] text-muted-foreground" aria-hidden><GitCommitHorizontal className="h-[1.125rem] w-[1.125rem]" /></span>
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className={`min-w-0 truncate ${TXT.strong}`}>{v?.subject || (commit ? `提交 ${shortSha(commit)}` : `${data.project.mainBranch} 上还没有能发的版本`)}</span>
                    <span className={`flex min-w-0 flex-wrap items-center gap-x-1.5 text-muted-foreground ${TXT.meta}`}>
                      {commit ? <><span className="shrink-0 text-foreground">{isLatest ? `${data.project.mainBranch} 最新` : v?.tag ?? (v?.branch || (intent.commit ? '指定版本' : `${data.project.mainBranch} 上最近能发的`))}</span>
                      <span aria-hidden>·</span><span className="shrink-0 font-mono">{shortSha(commit)}</span></> : <span>{data.versionsNote || '先在分支页把主干部署一次，或在「更多选项」里选别的分支'}</span>}
                      {v?.at ? <><span aria-hidden>·</span><span className="min-w-0">{v.author ? `${actorName(v.author)} ` : ''}{relTime(v.at, Date.parse(data.now) || Date.now())}</span></> : null}
                    </span>
                    {commit && !isLatest && !intent.commit && main1?.blockedReason ? <span className={`break-words text-warn ${TXT.meta}`} data-quick-older>最新的 {main1.tag ?? main1.short} 还不能发：{main1.blockedReason}</span> : null}
                  </span>
                </div>
              </Field>
              <EnvChoice data={data} main={main} fixed={fixedIds} recents={recents} value={envId} onChange={choose} />
              <div className="flex flex-col gap-2.5 rounded-xl bg-[hsl(var(--surface-sunken))] px-3.5 py-3"
                data-quick-check={!commit ? 'none' : !pf ? 'loading' : blocking.length ? 'blocked' : pf.skip ? 'same' : warns.length ? 'ready-warn' : 'ready'}>
                {!commit ? <p className={TXT.body}>现在没有能发的版本。</p> : env.commit === commit ? <p className={TXT.body}>{env.name} 已经是这一版，不用发。</p> : (
                  <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
                    <p className="flex min-w-0 items-baseline gap-2 font-mono text-[0.9375rem] max-sm:text-[1.1rem]">
                      <span className="text-muted-foreground">{versionName(data, env.commit)}</span>
                      <ArrowRight className="h-3.5 w-3.5 shrink-0 self-center text-muted-foreground" aria-label="到" />
                      <span className="font-semibold">{vName}</span>
                    </p>
                    <p className={`text-muted-foreground ${TXT.meta}`}>{env.name}{!env.commit ? ' · 第一次发' : ahead === undefined ? '' : ahead > 0 ? ` · 前进 ${ahead} 个提交` : ` · 回到旧版，撤回 ${-ahead} 个提交`}</p>
                  </div>
                )}
                <div className="flex flex-wrap items-center gap-1.5">
                  {!commit ? null : !pf ? (error ? null : <Pill tone="muted" icon={<CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" />}>正在做发布前检查</Pill>)
                    : blocking.length ? <Pill tone="bad" icon={<X />}>会被拦住</Pill>
                    : pf.skip ? null
                    : warns.length ? <><Pill tone="ok" icon={<Check />}>{passed} 项通过</Pill><Pill tone="warn" icon={<AlertTriangle />}>{warns.length} 条提醒（不拦）</Pill></>
                    : <Pill tone="ok" icon={<Check />}>发布前检查通过 · {passed} 项</Pill>}
                  {env.approval ? <Pill tone="warn">要{env.approval.approver}批准</Pill> : null}
                </div>
                {pf && blocking.length ? <Notes tone="bad" items={blocking} /> : null}
                {pf && !blocking.length && warns.length ? <Notes tone="warn" items={warns} data-quick-warns={warns.length} /> : null}
                {env.approval ? <p className={`text-muted-foreground ${TXT.meta}`}>提交后先进待审批，{env.approval.approver}批了才开始。</p> : null}
              </div>
              {error ? <p role="alert" className={`text-bad ${TXT.meta}`}>{error}</p> : null}
            </DialogBody>
            <DialogFoot className="max-sm:flex-nowrap">
              <Button variant="ghost" size="sm" className={`${TAP} max-sm:px-2 max-sm:text-[0.9375rem]`} onClick={() => onMore({ ...intent, envIds: intent.envIds ?? (envId !== main.id ? [envId] : undefined) })} data-action="more-options"><SlidersHorizontal />更多选项</Button>
              <Button ref={submitRef} className={`${TAP} max-sm:flex-1 max-sm:rounded-xl max-sm:text-[1.1rem]`} onClick={() => void submit()} disabled={!canSubmit} data-action="quick-submit">
                {submitting ? <CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" /> : <Rocket />}{busy ? '仍然发布到' : '发布到'} {env.name}
              </Button>
            </DialogFoot>
          </>
        ) : (
          <>
            <DialogHead title={`${reverting ? '回到旧版：' : '发布到 '}${env.name}`} desc={[data.project.name, vName, v?.subject].filter(Boolean).join(' · ')} plain />
            <QuickProgress orderId={orderId} env={env} state={item?.state} runId={item?.runId} number={order?.number} problem={item?.error || order?.haltedReason} approvalId={item?.approval?.id} commitName={vName}
              fromName={from ? versionName(data, from) : undefined}
              onRetry={onAgain ? () => onAgain({ commit, envIds: [env.id], trigger: intent.trigger, source: intent.source }) : undefined}
              onUndo={from && onAgain ? () => onAgain({ commit: from, envIds: [env.id], trigger: 'rollback', source: orderId }) : undefined}
              after={after} onOpenRun={onOpenRun} onOpenOrder={onOpenOrder} onClose={close} />
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** 正文里的一段：上面一行小字标题（右边可放一个操作），下面是内容 */
function Field({ label, aside, children, id }: { label: string; aside?: ReactNode; children: ReactNode; id?: string }): JSX.Element {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <div className="flex min-h-6 items-center justify-between gap-2">
        <h3 id={id} className={TXT.label}>{label}</h3>
        {aside}
      </div>
      {children}
    </section>
  );
}

/** 一步一行：取这一步最能说明进展的那句，不搬原始输出（原始输出在「完整输出」） */
function stepLine(id: string, step: FoldedStep | undefined, state: string): string {
  const texts = (step?.lines ?? []).map((l) => l.text.split('\n')[0].trim()).filter(Boolean);
  const find = (re: RegExp) => texts.find((t) => re.test(t));
  if (state === 'failed') {
    const bad = [...(step?.lines ?? [])].reverse().find((l) => l.tone === 'error');
    return bad ? bad.text.split('\n')[0].replace(/^\S*失败[:：]\s*/, '') : '这一步失败了';
  }
  /* 只认服务端自己写的几句话和 docker compose 的通用输出；项目脚本说了什么就照抄最后一句，不猜 */
  const last = [...(step?.lines ?? [])].reverse().find((l) => !l.live && l.tone !== 'command')?.text.split('\n')[0].trim();
  switch (id) {
    case 'connect': { const t = find(/^连接目标 /); return `${state === 'done' ? '已连接' : '正在连接'} ${t ? t.replace(/^连接目标 /, '').replace(/:22$/, '') : ''}`.trim(); }
    case 'prepare': return state === 'done' ? (find(/^进入站点目录 /)?.replace(/^进入站点目录 /, '目录 ') ?? '已完成') : '正在准备站点目录';
    case 'plan': return state === 'done' ? '发布脚本已核对' : '正在核对发布脚本';
    case 'healthcheck': return state === 'done' ? (texts.at(-1) && !/^健康检查 /.test(texts.at(-1)!) ? texts.at(-1)! : '入口访问正常') : '正在访问健康检查地址';
    case 'record': return state === 'done' ? '已记录线上版本' : '正在记录';
    default: {
      if (state !== 'done' && step?.progress && step.progress.done < step.progress.total) return `${step.progress.label} ${step.progress.done}/${step.progress.total}`;
      const started = new Set(texts.filter((t) => /Container .+ Started/.test(t))).size;
      if (started) return `容器已启动 ${started} 个`;
      return last || '正在执行发布脚本';
    }
  }
}

const secs = (ms: number) => `${Math.max(0, Math.round(ms / 1000))} 秒`;

/** 发起之后：第几步、已用多久、一步一行；行只往下加，不回滚 */
function QuickProgress({ orderId, env, state, runId, number, problem, approvalId, commitName, fromName, onUndo, onRetry, after, onOpenRun, onOpenOrder, onClose }: {
  after?: { orderId: string; text: string; number: string }; orderId: string; env: HubEnvironment; state?: string; runId?: string; commitName: string;
  number?: string; problem?: string; approvalId?: string; fromName?: string; onUndo?: () => void; onRetry?: () => void;
  onOpenRun: (runId: string) => void; onOpenOrder: (orderId: string) => void; onClose: () => void;
}): JSX.Element {
  const [run, setRun] = useState<RunState | null>(null);
  const [now, setNow] = useState(Date.now());
  /* 「发布到」按钮提交后就没了，焦点落到状态那一行（读屏会念出进度），不落到整个弹窗上 */
  const headRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => { headRef.current?.focus(); }, []);
  useEffect(() => {
    if (!runId) return undefined;
    let alive = true; let timer = 0; let last = '';
    const tick = async () => {
      try {
        if (document.hidden) { timer = window.setTimeout(tick, 2000); return; }
        const res = await apiRequest<{ run: RunState }>(`/api/releases/runs/${encodeURIComponent(runId)}`);
        if (!alive) return;
        const next = { status: res.run.status, startedAt: res.run.startedAt, finishedAt: res.run.finishedAt, logs: res.run.logs, progress: res.run.progress };
        const k = JSON.stringify([next.status, next.logs.length, next.logs.at(-1)?.seq, next.progress]); if (k !== last) { last = k; setRun(next); }
        if (!isReleaseTerminal(res.run.status)) timer = window.setTimeout(tick, 2000);
      } catch { if (alive) timer = window.setTimeout(tick, 3000); }
    };
    void tick();
    return () => { alive = false; window.clearTimeout(timer); };
  }, [runId, state]);
  const status = run?.status ?? state ?? 'queued';
  const ok = isReleaseTerminal(status) && !isReleaseFailed(status);
  /* 没开始就停下的（被驳回、被取消、起不来）也是没发上去 */
  const stopped = !run && ['failed', 'cancelled', 'rejected', 'paused'].includes(state ?? '');
  const bad = isReleaseFailed(status) || stopped;
  useEffect(() => {
    if (ok || bad) return undefined;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [ok, bad]);

  const steps = useMemo(() => run?.progress?.steps ?? [], [run?.progress]);
  const folded = useMemo(() => foldReleaseLogs(run?.logs ?? [], steps.map((s) => s.id)), [run?.logs, steps]);
  /* 走到过的步骤才出现，按步骤顺序一步一行：只会往下加 */
  /* 日志只留最近几百行，发完再取时前几步的原文可能已经被截掉：做完的步骤记住它当时那句话，不退回「正在…」 */
  const said = useRef(new Map<string, string>());
  const lines = steps.filter((s) => s.state !== 'pending').map((s) => {
    const fresh = stepLine(s.id, folded.steps.find((f) => f.id === s.id), s.state);
    const keep = said.current.get(s.id);
    const text = s.state === 'done' && /^正在/.test(fresh) ? keep ?? '已完成' : fresh;
    if (!/^正在/.test(text)) said.current.set(s.id, text);
    return { id: s.id, state: s.state, title: stepTitle(s.id, s.title), text };
  });
  const at = steps.findIndex((s) => s.state === 'running' || s.state === 'failed');
  const current = at >= 0 ? steps[at] : undefined;
  const typical = env.typicalSec;
  const started = run?.startedAt ? Date.parse(run.startedAt) : undefined;
  const used = started ? (run?.finishedAt ? Date.parse(run.finishedAt) : now) - started : 0;
  const pct = ok ? 100 : started && typical ? Math.min(95, Math.max(3, (used / 1000 / typical) * 100)) : 3;
  const head = bad ? (stopped ? ({ rejected: '被驳回', cancelled: '被取消了', paused: '已暂停' } as Record<string, string>)[state ?? ''] ?? '没能开始'
      : current ? `失败在 第 ${at + 1}/${steps.length} 步 · ${stepTitle(current.id, current.title)}` : '执行中断')
    : state === 'awaiting-approval' ? '等另一位成员批准：批了才开始' : current ? `第 ${at + 1}/${steps.length} 步 · ${stepTitle(current.id, current.title)}` : run ? '正在开始…' : '正在排队…';
  const usedSec = Math.round(used / 1000);
  /* 结尾那一屏只说用户关心的：成了没有、现在线上是哪一版、花了多久；比平时快才提一句（慢了不拿来邀功也不吓人） */
  const faster = ok && typical && usedSec < typical * 0.9 ? `，比平时快 ${typical - usedSec} 秒` : '';
  const timing = !started ? '' : ok || bad ? `用时 ${secs(used)}${faster}` : `已用 ${secs(used)}${typical ? ` · 一般 ${typical} 秒左右` : ''}`;
  const verified = lines.some((l) => l.id === 'healthcheck' && l.state === 'done');
  const failedLine = lines.find((l) => l.state === 'failed');
  const stepList = (
    <ol className="flex flex-col" aria-label="每一步" data-quick-log={lines.length}>
      {lines.length ? lines.map((l, i) => (
        <li key={l.id} className="relative flex min-w-0 gap-3 pb-3.5 last:pb-0" data-quick-step={l.id} data-state={l.state}>
          {i < lines.length - 1 ? <span aria-hidden className="absolute bottom-0 left-[0.5625rem] top-6 w-px bg-[hsl(var(--hairline-strong))]" /> : null}
          <span aria-hidden className={`relative mt-0.5 flex h-[1.125rem] w-[1.125rem] shrink-0 items-center justify-center rounded-full ${l.state === 'done' ? 'bg-ok/15 text-ok' : l.state === 'failed' ? 'bg-bad/15 text-bad' : 'bg-warn/15 text-warn'}`}>
            {l.state === 'done' ? <Check className="h-3 w-3" strokeWidth={3} /> : l.state === 'failed' ? <X className="h-3 w-3" strokeWidth={3} /> : <CircleDot className="h-3 w-3 animate-spin [animation-timing-function:steps(12,end)]" />}
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className={`${TXT.body} ${l.state === 'running' ? 'font-medium' : ''} ${l.state === 'failed' ? 'font-medium text-bad' : ''}`}>{l.title}</span>
            <span className={`break-words text-muted-foreground ${TXT.meta}`}>{l.text}</span>
          </span>
        </li>
      )) : stopped ? null : <li className={`text-muted-foreground ${TXT.meta}`}>{runId ? '正在连接…' : '开始后这里一步一行'}</li>}
    </ol>
  );
  return (
    <>
      <DialogBody className={`flex flex-col gap-5 pb-5 pt-1 ${PADX}`} data-quick-progress={status}>
        {ok ? (
          /* 峰终：发成了是这一趟最好的那一下，单独给一屏——大对勾、现在线上是哪一版、用了多久、入口验过了；
             做完的步骤收起来（还能点开），再给一条退路：出问题一键回到上一版（还是两步确认） */
          <div className="flex flex-col items-center gap-2 px-2 pb-1 pt-3 text-center" data-quick-result="success">
            <span className="flex h-14 w-14 items-center justify-center rounded-full bg-ok/15 text-ok motion-safe:animate-[quick-pop_420ms_cubic-bezier(.2,.9,.3,1.3)]" aria-hidden>
              <Check className="h-7 w-7" strokeWidth={2.75} />
            </span>
            <p ref={headRef} tabIndex={-1} aria-live="polite" className="text-xl font-semibold leading-7 outline-none max-sm:text-[1.375rem]">
              {env.name} 现在是 <span className="font-mono">{commitName}</span>
            </p>
            <p className={`text-muted-foreground ${TXT.meta}`} data-quick-time>
              {fromName ? <>从 <span className="font-mono">{fromName}</span> 换过来 · </> : null}{timing}{verified ? ' · 入口验过了' : ''}
            </p>
            {onUndo ? (
              <p className={`mt-1 text-muted-foreground ${TXT.meta}`}>
                出了问题？<button type="button" onClick={onUndo} className="rounded underline decoration-[hsl(var(--hairline-strong))] underline-offset-4 outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-primary/60 max-sm:inline-flex max-sm:min-h-11 max-sm:items-center" data-action="quick-undo">回到 <span className="font-mono">{fromName}</span></button>
              </p>
            ) : null}
          </div>
        ) : bad ? (
          /* 失败也是会被记住的那一下：先说清坏在哪、线上有没有受影响，主按钮直接是「排查」 */
          <div className="flex flex-col gap-2 rounded-xl bg-bad-soft/60 px-3.5 py-3" data-quick-result="failed">
            <p ref={headRef} tabIndex={-1} aria-live="polite" className={`flex min-w-0 items-center gap-2 text-bad outline-none ${TXT.strong}`}>
              <X className="h-4 w-4 shrink-0" /><span className="min-w-0">没发上去：{head}</span>
            </p>
            {failedLine || problem ? <p className={`break-words ${TXT.meta}`}>{failedLine?.text ?? problem}</p> : null}
            <p className={`flex items-center gap-1.5 text-muted-foreground ${TXT.meta}`} data-quick-time>
              <Check className="h-3.5 w-3.5 shrink-0 text-ok" aria-hidden />{env.name} {stopped ? <>线上没有动，{fromName ? <>还是 <span className="font-mono text-foreground">{fromName}</span></> : '还没发过'}</> : <>这次没有成功，页面记录的线上版本还是 <span className="font-mono text-foreground">{fromName ?? '空的'}</span></>}{timing ? ` · ${timing}` : ''}
            </p>
          </div>
        ) : (
          <div className="flex flex-col gap-2.5 rounded-xl bg-[hsl(var(--surface-sunken))] px-3.5 py-3">
            <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5">
              <p ref={headRef} tabIndex={-1} aria-live="polite" className={`flex min-w-0 items-center gap-2 outline-none ${TXT.strong}`}>
                <CircleDot className="h-4 w-4 shrink-0 animate-spin text-warn [animation-timing-function:steps(12,end)]" /><span className="min-w-0">{head}</span>
              </p>
              {timing ? <p className={`shrink-0 tabular-nums text-muted-foreground ${TXT.meta}`} data-quick-time>{timing}</p> : null}
            </div>
            {/* 进度按时间走：已用 / 一般用时（到 95% 停住等结果），不按步骤平分——拉镜像这一步占了大部分时间 */}
            <div className="h-1.5 overflow-hidden rounded-full bg-[hsl(var(--hairline))]" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(pct)} aria-label="发布进度" data-quick-bar={Math.round(pct)}>
              <div className="h-full rounded-full bg-primary transition-[width] duration-700" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}
        {/* 一步一段：左边一根竖线串起来，步骤名在上、这一步说了什么在下。发成了就收起来，失败和进行中摊开 */}
        {ok ? (
          <details className="group rounded-xl border border-[hsl(var(--hairline))]" data-quick-steps="folded">
            <summary className={`flex min-h-11 cursor-pointer list-none items-center gap-2 px-3.5 text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] [&::-webkit-details-marker]:hidden ${TXT.meta}`}>
              <ChevronRight className="h-4 w-4 shrink-0 transition-transform group-open:rotate-90" aria-hidden />{lines.length} 步都完成了 · 看每一步
            </summary>
            <div className="px-3.5 pb-3.5 pt-1">{stepList}</div>
          </details>
        ) : stepList}
        {!ok && !bad && state === 'awaiting-approval' && approvalId ? (
          <p className={`text-muted-foreground ${TXT.meta}`}>不能批准自己发起的发布。<Link className="text-primary underline" to={`/release-center/approval/${encodeURIComponent(approvalId)}`} data-action="quick-approval">打开审批页</Link>，把链接发给另一位成员；批了会自动开始，这个框可以先关。</p>
        ) : null}
        {after ? (
          <div role="alert" className="flex flex-col items-start gap-2 rounded-xl border border-l-4 border-[hsl(var(--hairline))] border-l-warn px-3.5 py-3" data-quick-after={after.orderId}>
            <Pill tone="warn" icon={<AlertTriangle />}>线上可能被换掉</Pill>
            <p className={`leading-5 ${TXT.meta}`}>{after.text}</p>
            <Button size="sm" variant="outline" className={TAP} onClick={() => onOpenOrder(after.orderId)} data-action="quick-open-rival">打开发布单 {after.number}</Button>
          </div>
        ) : null}
      </DialogBody>
      {/* 底栏只有一个实心按钮：进行中是「收起」（描边），成了是「完成」，失败是「排查」 */}
      <DialogFoot className="max-sm:flex-col max-sm:items-stretch">
        <span className="flex gap-1 max-sm:grid max-sm:grid-cols-2 max-sm:gap-2">
          {runId && !bad ? <Button variant="ghost" size="sm" className={`${TAP} max-sm:text-[0.9375rem]`} onClick={() => onOpenRun(runId)} data-action="quick-full-log"><FileText />完整输出</Button> : null}
          {bad ? <Button variant="ghost" size="sm" className={`${TAP} max-sm:text-[0.9375rem]`} onClick={onClose} data-action="quick-close">关闭</Button> : null}
          <Button variant="ghost" size="sm" className={`${TAP} max-sm:text-[0.9375rem]`} onClick={() => onOpenOrder(orderId)}>发布单 {number ? <span className="font-mono">{number}</span> : null}</Button>
        </span>
        {bad && runId ? <Button className={`${TAP} max-sm:w-full max-sm:rounded-xl max-sm:text-[1.1rem]`} onClick={() => onOpenRun(runId)} data-action="quick-full-log"><FileText />排查</Button>
          : bad && onRetry ? <Button className={`${TAP} max-sm:w-full max-sm:rounded-xl max-sm:text-[1.1rem]`} onClick={onRetry} data-action="quick-retry"><RotateCcw />再试一次</Button>
          : <Button variant={ok ? 'default' : 'outline'} className={`${TAP} max-sm:w-full max-sm:rounded-xl max-sm:text-[1.1rem]`} onClick={onClose} data-action="quick-close">{ok || bad ? '完成' : '收起，后台继续发'}</Button>}
      </DialogFoot>
    </>
  );
}

/** 环境下面那行小字：它是谁、现在跑哪一版、最近什么时候发过——说清它为什么排在这里 */
function envMeta(data: HubData, e: HubEnvironment, main: HubEnvironment): string {
  const role = e.id === main.id && e.kind === 'production' ? '自己的线上' : e.group === 'customer' ? '客户' : { staging: '预发', production: '生产', other: '内部', customer: '客户' }[e.kind];
  const last = [...data.recent].filter((r) => r.targetId === e.id).sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0];
  const when = last && e.id !== main.id ? ` · ${relTime(last.startedAt, Date.parse(data.now) || Date.now())}发过` : '';
  return `${role} · 现在 ${versionName(data, e.commit)}${when}`;
}

/** 单选圆点：选中是实心环 */
function Radio({ on }: { on: boolean }): JSX.Element {
  return <span aria-hidden className={`flex h-[1.125rem] w-[1.125rem] shrink-0 items-center justify-center rounded-full border-[1.5px] transition-colors ${on ? 'border-primary' : 'border-[hsl(var(--hairline-strong))]'}`}>{on ? <span className="h-2 w-2 rounded-full bg-primary" /> : null}</span>;
}

/**
 * 发到哪：默认主环境（自己的线上），下面是最近发过的几个环境，一眼看全、点一下就选——不再有「常发」这种要解释的词。
 * 其余环境点「全部 N 个环境」打字搜：没输字先列 6 个，多了提示再输几个字，不出滚动列表。每行带它现在的状况。
 */
function EnvChoice({ data, main, fixed, recents, value, onChange }: { data: HubData; main: HubEnvironment; fixed: string[]; recents: HubEnvironment[]; value: string; onChange: (id: string) => void }): JSX.Element {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState('');
  const [hi, setHi] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const more = useRef<HTMLButtonElement>(null);
  const label = (e: HubEnvironment) => e.name;
  const byId = (id: string) => data.environments.find((e) => e.id === id);
  /* 搜出来的环境不在列表里：临时加在最后一行（选中），下次打开再回到原样 */
  const rows = [...fixed, ...(fixed.includes(value) ? [] : [value])].map(byId).filter((e): e is HubEnvironment => Boolean(e));
  /* 搜索列表的顺序：先是上面那几个，再按最近发过的，最后是没发过的 */
  const order = [...new Set([...fixed, ...recents.map((e) => e.id), ...data.environments.map((e) => e.id)])];
  const all = order.map(byId).filter((e): e is HubEnvironment => Boolean(e));
  const term = q.trim().toLowerCase();
  const hits = term ? all.filter((e) => looseHit(term, e.name, e.short, e.host, e.url)) : all;
  const shown = hits.slice(0, ROWS);
  const back = () => window.setTimeout(() => document.querySelector<HTMLElement>(`[data-env-chip="${value}"]`)?.focus() ?? more.current?.focus(), 0);
  const pick = (id: string) => { setOpen(false); setQ(''); onChange(id); window.setTimeout(() => { if (!document.activeElement || document.activeElement === document.body || document.activeElement === input.current) document.querySelector<HTMLElement>(`[data-env-chip="${id}"]`)?.focus(); }, 0); };
  useEffect(() => { if (open) input.current?.focus(); }, [open]);
  useEffect(() => { setHi(0); }, [q]);
  /* 单选组：上下键在行之间移动并选中（和系统单选一样） */
  const onKey = (e: KeyboardEvent, i: number) => {
    const d = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
    if (!d) return;
    e.preventDefault();
    const next = rows[(i + d + rows.length) % rows.length];
    onChange(next.id);
    window.setTimeout(() => document.querySelector<HTMLElement>(`[data-env-chip="${next.id}"]`)?.focus(), 0);
  };

  return (
    <Field label="发到" id="quick-env-label" aside={open ? (
      <button type="button" className={`-mr-1 inline-flex min-h-6 items-center rounded-md px-1 text-muted-foreground hover:text-foreground ${TXT.meta} max-sm:min-h-[3.25rem]`} onClick={() => { setOpen(false); setQ(''); back(); }}>收起</button>
    ) : (
      <button ref={more} type="button" className={`-mr-1 inline-flex min-h-6 items-center gap-0.5 rounded-md px-1 text-primary hover:underline ${TXT.meta} max-sm:min-h-[3.25rem]`} aria-haspopup="listbox" onClick={() => setOpen(true)} data-action="quick-all-envs">
        全部 {data.environments.length} 个环境<ChevronRight className="h-3.5 w-3.5" aria-hidden />
      </button>
    )}>
      {!open ? (
        <div role="radiogroup" aria-labelledby="quick-env-label" className="flex flex-col divide-y divide-[hsl(var(--hairline))] overflow-hidden rounded-xl border border-[hsl(var(--hairline))]" data-quick-env={value}>
          {rows.map((e, i) => {
            const on = e.id === value; const st = envState(e);
            return (
              <button key={e.id} type="button" role="radio" aria-checked={on} tabIndex={on ? 0 : -1} onClick={() => onChange(e.id)} onKeyDown={(ev) => onKey(ev, i)} data-env-chip={e.id}
                className={`flex min-h-[3.25rem] w-full min-w-0 items-center gap-3 px-3.5 py-2 text-left outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.75rem] ${on ? 'bg-primary/[0.06]' : 'hover:bg-[hsl(var(--surface-sunken))]'}`}>
                <Radio on={on} />
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className={`truncate ${TXT.strong}`}>{label(e)}</span>
                  <span className={`break-words text-muted-foreground ${TXT.meta}`}>{envMeta(data, e, main)}</span>
                </span>
                {st ? <span data-env-state><Pill tone={st.tone}>{st.text}</Pill></span> : null}
              </button>
            );
          })}
        </div>
      ) : (
        <div className="flex flex-col overflow-hidden rounded-xl border border-[hsl(var(--hairline))]" data-env-picker="open">
          <div className="relative border-b border-[hsl(var(--hairline))]">
            <Search className="pointer-events-none absolute left-3.5 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <input ref={input} type="search" enterKeyHint="go" className="h-11 w-full min-w-0 bg-transparent pl-10 pr-3 text-sm outline-none placeholder:text-muted-foreground max-sm:h-[3.25rem] max-sm:text-[1.1765rem]" placeholder="打字搜环境或客户名" value={q}
              role="combobox" aria-expanded aria-controls="quick-env-list" aria-labelledby="quick-env-label" aria-activedescendant={shown[hi] ? `quick-env-${shown[hi].id}` : undefined} data-env-query
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(shown.length - 1, h + 1)); }
                else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
                else if (e.key === 'Enter' && shown[hi]) { e.preventDefault(); pick(shown[hi].id); }
                else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setOpen(false); setQ(''); back(); }
              }} />
          </div>
          <ul id="quick-env-list" role="listbox" aria-labelledby="quick-env-label" className="flex flex-col p-1">
            {shown.map((e, i) => {
              const s2 = envState(e);
              return (
                <li key={e.id} id={`quick-env-${e.id}`} role="option" aria-selected={e.id === value}>
                  <button type="button" tabIndex={-1} className={`flex min-h-11 w-full min-w-0 items-center gap-3 rounded-lg px-2.5 py-1.5 text-left max-sm:min-h-[3.5rem] ${i === hi ? 'bg-[hsl(var(--surface-sunken))]' : ''}`}
                    onMouseEnter={() => setHi(i)} onClick={() => pick(e.id)} data-env-option={e.id}>
                    <span className="flex min-w-0 flex-1 flex-col">
                      <span className={`truncate ${TXT.body} font-medium`}>{label(e)}</span>
                      <span className={`break-words text-muted-foreground ${TXT.meta}`}>{envMeta(data, e, main)}</span>
                    </span>
                    {s2 ? <span data-env-state><Pill tone={s2.tone}>{s2.text}</Pill></span> : null}
                    <Check className={`h-4 w-4 shrink-0 ${e.id === value ? 'text-primary' : 'invisible'}`} />
                  </button>
                </li>
              );
            })}
            {!shown.length ? <li className={`px-2.5 py-2 text-muted-foreground ${TXT.meta}`}>没有叫「{q}」的环境</li> : null}
            {hits.length > ROWS ? <li className={`px-2.5 pb-1.5 pt-1 text-muted-foreground ${TXT.meta}`} data-env-more={hits.length - ROWS}>还有 {hits.length - ROWS} 个，打几个字就能找到</li> : null}
          </ul>
        </div>
      )}
    </Field>
  );
}
