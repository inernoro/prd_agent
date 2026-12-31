/**
 * 发布中心：一个页面管多环境发布和追溯。
 *
 * 第一屏只讲一件事：main 环境 → 正式环境，一个按钮（MainToProd）。没接上就先接上（ConnectProd）。
 * 版本对照、环境列表、发布单是另外三种看法，读同一份数据（GET /api/releases/hub），要细看时再切过去。
 * 没选项目时是全部项目，每个项目一行 main → 正式环境（HubAllProjects）。
 * 这里没有的（发布方式、定时规则、审批策略、健康明细、主干追溯）在「规则与配置」里，见 ReleaseCenterPage。
 */
import { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Link, Navigate, useSearchParams } from 'react-router-dom';
import { CheckCircle2, History, Plus, Rocket, SlidersHorizontal, X, XCircle } from 'lucide-react';
import { AppShell, ConsoleAuthContext, Crumb, TopBar, Workspace } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { ReleaseHubSkeleton } from '@/components/skeletons/ReleaseHubSkeleton';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { readGlobalProjectScope, writeGlobalProjectScope } from '@/lib/globalProjectScope';
import { releaseCenterDeepLink, rememberReleaseCenterProject } from '@/lib/releaseCenter';
import { PendingIndexReminder } from '@/pages/release-center/PendingIndexReminder';
import { ReleaseHistorySheet } from '@/pages/release-center/ReleaseHistorySheet';
import { RunPreview, type ArchivedReleaseRun } from '@/pages/release-center/RunPreview';
import type { ProjectLite } from '@/pages/release-center/types';
import { SHEET } from './dialogKit';
import { ConnectProd } from './ConnectProd';
import { EnvWizard, type EnvPayload } from './EnvWizard';
import { HubAllProjects } from './HubAllProjects';
import { HubEnvironments } from './HubEnvironments';
import { HubOrders } from './HubOrders';
import { HubRecent, LiveRunDialog } from './HubRecent';
import { AttentionStrip, EnvSheet, OrderDialog, type OrderActions } from './HubParts';
import { PhoneBack, PhoneHome, type PhonePage } from './HubPhone';
import { HubVersions } from './HubVersions';
import { MainToProd, OtherEnvironments } from './MainToProd';
import { ReleaseComposer } from './ReleaseComposer';
import { QuickRelease, type QuickWatch } from './QuickRelease';
import { envName, nextStep, productionEnv, useReleaseHub, versionName, type ComposerIntent, type CreatedOrder, type HubEnvironment, type HubOrder, type HubRecentRun } from './hubModel';

export type HubView = 'home' | 'versions' | 'environments' | 'orders';

const PHONE_SCOPE = ['[data-hub-root]', '[role="dialog"]', '[data-toast]'];
const scoped = (cls: string) => PHONE_SCOPE.map((s) => `${s} ${cls}`).join(',');
const PHONE_TYPE = `@media (max-width: 639.98px){${[
  [String.raw`.text-\[0\.6875rem\]`, '0.875rem'], [String.raw`.text-\[0\.7188rem\]`, '0.875rem'], ['.text-xs', '0.9375rem'],
  ['.text-sm', '1.0625rem'], ['.text-base', '1.125rem'], ['.text-lg', '1.25rem'], ['.cds-log-line', '0.875rem'],
].map(([cls, size]) => `${scoped(cls)}{font-size:${size};line-height:1.5}`).join('')}}`;

/** 发成了那个大对勾：轻轻弹一下（系统设置了减少动效就不弹） */
const POP = '@keyframes quick-pop{0%{transform:scale(.6);opacity:0}100%{transform:scale(1);opacity:1}}';

const VIEWS: Array<[HubView, string, string]> = [['home', '概览', 'main 和正式环境各是哪一版'], ['versions', '版本对照', '每一版在哪些环境上、还差哪'], ['environments', '环境', '按环境列表：现在跑什么、健康、批量发'], ['orders', '发布单', '按发布单：分波、审批、实时输出']];
function viewOf(params: URLSearchParams): HubView {
  const v = params.get('view');
  return v === 'environments' || v === 'orders' || v === 'versions' ? v : 'home';
}

/** 手机宽度（和 Tailwind 的 sm 断点一致）：手机上首页换成只放要紧事的那一页 */
function usePhone(): boolean {
  const query = '(max-width: 39.9988rem)';
  const [phone, setPhone] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const m = window.matchMedia(query); const on = () => setPhone(m.matches);
    m.addEventListener('change', on); return () => m.removeEventListener('change', on);
  }, []);
  return phone;
}

/**
 * 旧链接分流：带 section 的（站内其他页、历史通知里都有）说的是「规则与配置」里的分区，带着原参数过去。
 */
export function ReleaseHubPage(): JSX.Element {
  const [params] = useSearchParams();
  if (params.get('section') && params.get('section') !== 'fleet') return <Navigate replace to={`/release-center/advanced?${params}`} />;
  return <ReleaseHubShell />;
}

/** 先定是哪个项目：链接里写了的优先，其次是全站正在看的项目；都没有就列出全部项目 */
function ReleaseHubShell(): JSX.Element {
  const [params, setParams] = useSearchParams();
  const [projects, setProjects] = useState<ProjectLite[] | null>(null);
  const [error, setError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const wanted = params.get('project')?.trim() || readGlobalProjectScope();
  useEffect(() => {
    let alive = true;
    apiRequest<{ projects?: ProjectLite[] }>('/api/projects')
      .then((r) => { if (alive) { setProjects(r.projects ?? []); setError(''); } })
      .catch((err) => { if (alive) setError(err instanceof Error ? err.message : '项目列表读取失败'); });
    return () => { alive = false; };
  }, [attempt]);
  const known = projects?.some((p) => p.id === wanted) ? wanted : '';
  useEffect(() => { if (known) rememberReleaseCenterProject(known, window.localStorage); }, [known]);
  const choose = useCallback((id: string, extra: Record<string, string> = {}) => {
    writeGlobalProjectScope(id);
    setParams(new URLSearchParams({ ...(id ? { project: id } : {}), ...extra }), { replace: true });
  }, [setParams]);
  const crumb = (
    <Crumb items={[{ label: 'CDS', href: '/project-list' }, { label: '发布中心' }, { label: '', dropdown: (
      <TopBarProjectSwitcher ariaLabel="项目" value={known} projects={projects ?? []} loading={!projects} unavailableValue={Boolean(projects && wanted && !known)}
        placeholderLabel="请选择当前实例中的项目" onChange={(id) => choose(id)} />
    ) }]} />
  );

  if (known) return <ReleaseHub key={known} projectId={known} crumb={crumb} onProject={choose} />;
  return (
    <AppShell active="release-center" wide topbar={<TopBar left={crumb} />}>
      <Workspace fluid className="cds-workspace--bleed">
        <div className="flex min-w-0 flex-col gap-3 px-3 py-3 sm:px-5 max-sm:px-4 max-sm:py-4" aria-busy={!projects && !error ? true : undefined}>
          {error ? <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-bad">项目列表读取失败：{error}<Button size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>重试</Button></p>
            : !projects ? <ReleaseHubSkeleton />
            : !projects.length ? <p className="rounded-md border border-warn/30 bg-warn-soft p-5 text-sm">当前实例还没有可用项目，请先创建项目。</p>
            : <>
              {wanted ? <p role="alert" className="rounded-md border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-sm" data-project-missing>链接里的项目不在这个实例里，或者你没有权限看。下面是能看的项目。</p> : null}
              <HubAllProjects onEnter={choose} />
            </>}
        </div>
      </Workspace>
    </AppShell>
  );
}

function ReleaseHub({ projectId, crumb, onProject }: { projectId: string; crumb: JSX.Element; onProject: (id: string, extra?: Record<string, string>) => void }): JSX.Element {
  const auth = useContext(ConsoleAuthContext);
  const [params, setParams] = useSearchParams();
  const view = viewOf(params);
  /* 看法写进链接：发给同事打开就是同一屏。换看法不是导航，不在后退键上堆历史 */
  const setView = (next: HubView) => setParams((cur) => { const p = new URLSearchParams(cur); p.set('project', projectId); if (next === 'home') p.delete('view'); else p.set('view', next); return p; }, { replace: true });
  /* 手机：默认是首页（状态、要处理的、正在发的）；链接里指明了环境 / 发布单看法的，直接进那一页 */
  const phone = usePhone();
  const [quickKey, setQuickKey] = useState(0);
  const [phonePage, setPhonePage] = useState<PhonePage>(view);
  const go = (page: PhonePage) => { setPhonePage(page); document.querySelector('[data-hub-root]')?.scrollIntoView({ block: 'start' }); };
  /* 发布单在右栏看（C 看法）还是弹出来看：手机上只有在「发布单」那一页才是前者 */
  const inC = phone ? phonePage === 'orders' : view === 'orders';
  /* 手机首页底部固定着「发布」：提示条浮在它上面，不盖住它 */
  const barUp = phone && phonePage === 'home' ? 'max-sm:bottom-[calc(5rem+env(safe-area-inset-bottom))]' : 'max-sm:bottom-2';
  const { data, error, act, reload } = useReleaseHub(projectId);
  const [composer, setComposer] = useState<ComposerIntent | null>(null);
  const [quick, setQuick] = useState<ComposerIntent | null>(null);
  /* 发一个环境走两步的「发布」；多个环境、提升走完整的新建发布 */
  const release = (intent: ComposerIntent) => { if (intent.trigger === 'promote' || (intent.envIds?.length ?? 0) > 1) setComposer(intent); else setQuick(intent); };
  const [envId, setEnvId] = useState<string>();
  const [orderId, setOrderId] = useState<string>();
  const [focusOrder, setFocusOrder] = useState<string>();
  const [run, setRun] = useState<ArchivedReleaseRun | null>(null);
  const [history, setHistory] = useState<false | { status?: 'failed' }>(false);
  const [liveRun, setLiveRun] = useState<HubRecentRun | null>(null);
  const [wizard, setWizard] = useState<{ env?: HubEnvironment } | null>(null);
  const [connect, setConnect] = useState(false);
  const [reject, setReject] = useState<{ order: HubOrder; envId: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState('');
  /* 刚创建的发布单还没进列表时，先记着等它出来再打开 */
  const linked = useRef(false);
  /* 两步发布的框关了但还在发：盯着它，发完弹一条结果（可以点开看记录） */
  const [watch, setWatch] = useState<QuickWatch | null>(null);
  const [notice, setNotice] = useState<{ text: string; tone: 'ok' | 'bad'; runId?: string } | null>(null);

  useEffect(() => {
    if (!watch || !data) return;
    const it = data.orders.find((o) => o.id === watch.orderId)?.waves.flatMap((w) => w.items).find((i) => i.envId === watch.envId);
    if (!it || !['success', 'failed', 'cancelled', 'rejected'].includes(it.state)) return;
    const used = it.startedAt && it.finishedAt ? ` · 用时 ${Math.round((Date.parse(it.finishedAt) - Date.parse(it.startedAt)) / 1000)} 秒` : '';
    const name = envName(data, watch.envId);
    setNotice(it.state === 'success' ? { text: `${name} 已更新到 ${watch.commitName}${used}`, tone: 'ok', runId: it.runId } : { text: `${name} 发布${it.state === 'failed' ? '失败' : it.state === 'rejected' ? '被驳回' : '没有完成'}${used}`, tone: 'bad', runId: it.runId });
    setWatch(null);
  }, [watch, data]);
  /* 成功的提示 20 秒后自己收起；失败的留着，等人点「排查」或关掉 */
  useEffect(() => { if (notice?.tone !== 'ok') return undefined; const t = window.setTimeout(() => setNotice(null), 20_000); return () => window.clearTimeout(t); }, [notice]);
  const say = useCallback((text: string) => { setToast(text); window.setTimeout(() => setToast((t) => (t === text ? '' : t)), 3200); }, []);
  const run1 = useCallback(async (fn: () => Promise<unknown>, done?: string) => {
    setBusy(true);
    try { await fn(); if (done) say(done); } catch (err) { say(err instanceof Error ? err.message : String(err)); } finally { setBusy(false); }
  }, [say]);

  const openRun = useCallback(async (runId: string) => {
    try { const res = await apiRequest<{ run: ArchivedReleaseRun }>(`/api/releases/runs/${encodeURIComponent(runId)}`); setRun(res.run); }
    catch (err) { say(err instanceof Error ? err.message : String(err)); }
  }, [say]);
  const openOrder = useCallback((id: string) => { if (inC) { setFocusOrder(undefined); window.setTimeout(() => setFocusOrder(id), 0); setEnvId(undefined); } else setOrderId(id); }, [inC]);

  /* 深链：run 打开一次发布，order 打开发布单，target 打开环境，commit 直接带着那一版打开发布框。
     等数据到了再开（环境、发布单都要在数据里找）；查不到就当没带，不停在空白。用过就从链接里去掉，刷新不重复弹 */
  useEffect(() => {
    if (!data || linked.current) return;
    linked.current = true;
    const { targetId, runId, commitSha } = releaseCenterDeepLink(params);
    const order = params.get('order') ?? undefined;
    const isEnv = data.environments.some((e) => e.id === targetId);
    if (runId) void openRun(runId);
    else if (order && data.orders.some((o) => o.id === order)) openOrder(order);
    else if (commitSha) setQuick({ commit: commitSha, ...(isEnv ? { envIds: [targetId!] } : {}) });
    else if (targetId && isEnv) setEnvId(targetId);
    else if (params.get('release')) { const step = nextStep(data); const prod = productionEnv(data); if (prod && step.commit) setQuick({ commit: step.commit, envIds: [prod.id] }); else if (data.environments.length) setQuick({}); }
    else if (params.get('connect') && !productionEnv(data)) setConnect(true);
    if (['run', 'order', 'target', 'commit', 'branch', 'release', 'connect', 'section'].some((k) => params.has(k)) || !params.get('project')) {
      setParams((cur) => { const p = new URLSearchParams(cur); for (const k of ['run', 'order', 'target', 'commit', 'branch', 'release', 'connect', 'section']) p.delete(k); p.set('project', projectId); return p; }, { replace: true });
    }
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  const actions: OrderActions = useMemo(() => ({
    approve: (order, id) => void run1(() => act(`/api/releases/orders/${order.id}/approve`, { envId: id }), `已批准 ${envName(data, id)}`),
    reject: (order, id) => setReject({ order, envId: id }),
    cancel: (order, alsoRunning) => void run1(() => act(`/api/releases/orders/${order.id}/cancel`, { alsoRunning }), order.status === 'scheduled' ? '已取消计划' : alsoRunning ? '已停下，正在发的会在当前这一步之后结束' : '没开始的环境已停下，正在发的会发完'),
    retry: (order, id) => {
      /* 回滚单重发还是回滚，走服务端的重发；其余的重新检查一遍再发 */
      if (order.trigger === 'rollback') void run1(async () => { const res = await act<CreatedOrder>(`/api/releases/orders/${order.id}/items/${id}/retry`); openOrder(res.order.id); }, `已重发 ${envName(data, id)}`);
      else setComposer({ commit: order.commit, envIds: [id], trigger: 'retry', source: order.id, note: `重发 ${order.number} 里的 ${envName(data, id)}` });
    },
    openRun: (id) => void openRun(id),
    openEnv: (id) => setEnvId(id),
  }), [act, data, openRun, openOrder, run1]);

  const created = (order: CreatedOrder['order']) => { setComposer(null); setEnvId(undefined); setRun(null); say(`已创建发布单 #${order.number}`); void reload().then(() => openOrder(order.id)); };
  /* 回到旧版也走两步的发布框：先看清回到哪一版、撤回几个提交，再确认 */
  const rollback = (env: HubEnvironment, commit: string) => { setEnvId(undefined); setRun(null); setOrderId(undefined); setQuickKey((k) => k + 1); setQuick({ commit, envIds: [env.id], trigger: 'rollback' }); };
  const saveEnv = async (payload: EnvPayload) => {
    if (wizard?.env) await act(`/api/releases/targets/${encodeURIComponent(wizard.env.id)}`, payload, 'PATCH');
    else await act('/api/releases/targets', payload);
    say(wizard?.env ? '配置已保存，下次发布生效' : `已加入 ${payload.name}，点「发布」就能发，要另一位成员批准`);
    setWizard(null);
  };
  /* 接正式环境：接完要留在框里看连没连通，所以不关框，把环境编号交回去 */
  const saveProd = async (payload: EnvPayload, id?: string): Promise<string> => {
    const res = await act<{ target: { id: string } }>(id ? `/api/releases/targets/${encodeURIComponent(id)}` : '/api/releases/targets', payload, id ? 'PATCH' : 'POST');
    return res.target.id;
  };
  const onAttention = (a: NonNullable<typeof data>['attention'][number]) => {
    if (a.action.kind === 'approve' && a.action.orderId) openOrder(a.action.orderId);
    else if (a.action.kind === 'diagnose' && a.action.envId) setEnvId(a.action.envId);
    else if (a.action.envId) setEnvId(a.action.envId);
  };

  const env = data?.environments.find((e) => e.id === envId);
  const order = data?.orders.find((o) => o.id === orderId);
  const live = data ? new Set(data.environments.map((e) => e.trail.find((t) => t.status === 'success' && t.commit === e.commit)?.runId).filter((x): x is string => Boolean(x))) : new Set<string>();
  const commitMeta = useMemo(() => Object.fromEntries([...(data?.branches ?? []), ...(data?.versions ?? [])].map((v) => [v.sha, { sha: v.sha, subject: `${v.tag ? `${v.tag} · ` : ''}${v.subject}`, authorName: v.author, committedAt: v.at }])), [data?.versions, data?.branches]);
  const running = data?.orders.filter((o) => o.status === 'running' || o.status === 'awaiting-approval').length ?? 0;

  const topbar = (
    <TopBar
      left={crumb}
      right={<div className="flex items-center gap-2">
        <Button variant="ghost" size="sm" onClick={() => setHistory({})} disabled={!data} data-action="open-history"><History />发布记录</Button>
        <Button variant="ghost" size="sm" asChild><Link to={`/release-center/advanced?${new URLSearchParams({ project: projectId, section: 'rules' })}`} data-action="open-advanced"><SlidersHorizontal />规则与配置</Link></Button>
        {/* 概览页主卡片里已经有「发布到正式环境」，不放两个橙色按钮抢 */}
        {view !== 'home' ? <Button size="sm" onClick={() => setQuick({})} disabled={!data?.environments.length} data-action="new-release"><Rocket />发布</Button> : null}
      </div>}
    />
  );

  return (
    <AppShell active="release-center" wide topbar={topbar}>
      <Workspace fluid className="cds-workspace--bleed">
        <div className="flex min-w-0 flex-col gap-3 px-3 py-3 sm:px-5 max-sm:gap-4 max-sm:px-4 max-sm:py-4" data-hub-root aria-busy={!data && !error ? true : undefined} data-hub-ready={data ? view : undefined}>
          {/* 浮层盖住页面时，壳体品牌宝石的常驻流光被遮住却还在重画：没有显卡的机器上整块蒙层跟着重合成，空转占处理器。浮层开着就暂停（建议并进壳体 index.css） */}
          <style>{'html:has([role="dialog"][data-state="open"]) .cds-gem-facet{animation-play-state:paused}'}</style>
          {/* 手机上字号整体放大一档：这套界面根字号 13.6 像素，桌面的 0.6875rem 到手机上只有 9 像素多，看不清 */}
          <style>{PHONE_TYPE + POP}</style>
          {!auth.pending && !auth.status?.user ? <p role="alert" className="text-sm">尚未确认身份，发布中心只读。<button type="button" className="ml-2 underline" onClick={auth.retry}>重新确认</button></p> : null}
          {error ? <p role="alert" className="flex flex-wrap items-center gap-2 text-sm text-bad" data-hub-error>{data ? '刷新失败，下面是上一次读到的内容：' : '读不到发布中心：'}{error}<Button size="sm" variant="outline" onClick={() => void reload()}>重试</Button></p> : null}
          <PendingIndexReminder projectId={projectId} />
          {!data ? (error ? null : <ReleaseHubSkeleton />) : phone ? (
            phonePage === 'home' ? (
              <PhoneHome data={data} onAttention={onAttention} onOpenLive={setLiveRun} onGo={go} onHistory={() => setHistory({})} onRelease={release} onConnect={() => setConnect(true)} onOpenEnv={setEnvId} onOpenOrder={openOrder} />
            ) : (<>
              <PhoneBack page={phonePage} onBack={() => go('home')} />
              {phonePage === 'environments' ? <HubEnvironments data={data} onOpenEnv={setEnvId} onCompose={release} onAddEnv={() => setWizard({})} /> : null}
              {phonePage === 'versions' ? <HubVersions data={data} onCompose={release} onOpenOrder={openOrder} onOpenRun={(id) => void openRun(id)} onOpenEnv={setEnvId} onRollback={rollback} /> : null}
              {phonePage === 'orders' ? <HubOrders data={data} actions={actions} busy={busy} focusOrderId={focusOrder} onOpenEnv={setEnvId} /> : null}
            </>)
          ) : (<>
            <header className="flex min-w-0 flex-wrap items-end justify-between gap-2">
              <div className="min-w-0">
                <h1 className="text-[1.375rem] font-semibold leading-8 tracking-tight max-sm:text-[1.5rem]">{data.project.name}</h1>
                {running ? <p className="text-xs text-muted-foreground">{running} 张发布单进行中</p> : null}
              </div>
              {/* 一个环境都没有时，另外三种看法是空的，先不摆出来 */}
              {data.environments.length ? <div className="flex flex-wrap items-center gap-2 max-sm:w-full max-sm:flex-nowrap">
                <div role="radiogroup" aria-label="看法" data-view-switch={view} className="flex items-center gap-0.5 max-sm:flex-1 rounded-lg border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/60 p-0.5">
                  {VIEWS.map(([id, name, hint]) => (
                    <button key={id} type="button" role="radio" aria-checked={view === id} title={hint} data-view={id} onClick={() => setView(id)}
                      className={`min-h-8 rounded-md px-3 text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 max-sm:min-h-[3.25rem] max-sm:flex-1 ${view === id ? 'bg-[hsl(var(--surface-raised))] font-medium text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'}`}>{name}</button>
                  ))}
                </div>
                {view === 'versions' || view === 'orders' ? <Button variant="outline" size="sm" className="max-sm:h-[3.25rem] max-sm:w-[3.25rem] max-sm:shrink-0 max-sm:px-0" aria-label="加环境" onClick={() => setWizard({})} data-action="add-env"><Plus /><span className="max-sm:sr-only">加环境</span></Button> : null}
              </div> : null}
            </header>
            {view === 'home' ? <>
              <MainToProd data={data} onRelease={release} onConnect={() => setConnect(true)} onOpenEnv={setEnvId} onOpenOrder={openOrder} />
              {/* 正式环境的失败主卡片已经说了，这里只提醒别的环境 */}
              <AttentionStrip data={{ ...data, attention: data.attention.filter((a) => !(nextStep(data).kind === 'retry' && a.action.kind === 'diagnose' && a.action.envId === productionEnv(data)?.id)) }} onAct={onAttention} />
              <OtherEnvironments data={data} onOpenEnv={setEnvId} onRelease={release} onAdd={() => setWizard({})} onAll={() => setView('environments')} />
            </> : <AttentionStrip data={data} onAct={onAttention} />}
            {view === 'environments' ? <HubEnvironments data={data} onOpenEnv={setEnvId} onCompose={release} onAddEnv={() => setWizard({})} /> : null}
            {view === 'versions' ? <HubVersions data={data} onCompose={release} onOpenOrder={openOrder} onOpenRun={(id) => void openRun(id)} onOpenEnv={setEnvId} onRollback={rollback}
              below={<HubRecent data={data} layout="list" onOpenRun={(id) => void openRun(id)} onOpenLive={setLiveRun} onOpenHistory={(status) => setHistory({ status })} />} /> : null}
            {view === 'orders' ? <HubOrders data={data} actions={actions} busy={busy} focusOrderId={focusOrder} onOpenEnv={setEnvId} /> : null}
            {view !== 'versions' && (view !== 'home' || data.recent.length) ? <HubRecent data={data} onOpenRun={(id) => void openRun(id)} onOpenLive={setLiveRun} onOpenHistory={(status) => setHistory({ status })} /> : null}

          </>)}
        </div>
      </Workspace>

      {data && quick ? <QuickRelease key={quickKey} data={data} intent={quick} onClose={(w) => { setQuick(null); if (w) setWatch(w); }} onAgain={(next) => { setQuickKey((k) => k + 1); setQuick(next); }} onSubmitted={() => { void reload(); window.setTimeout(() => void reload(), 400); }} onProject={(id) => { setQuick(null); onProject(id, { release: '1' }); }} onMore={(intent) => { setQuick(null); setComposer(intent); }}
        onOpenRun={(id) => void openRun(id)} onOpenOrder={(id) => { setQuick(null); openOrder(id); }} /> : null}
      {data && composer ? <ReleaseComposer data={data} intent={composer} onClose={() => setComposer(null)} onCreated={created} /> : null}
      {data && env ? <EnvSheet data={data} env={env} busy={busy} onClose={() => setEnvId(undefined)} onCompose={release} onOpenOrder={(id) => { setEnvId(undefined); openOrder(id); }}
        onOpenRun={(id) => void openRun(id)} onRollback={rollback} onEdit={(e) => setWizard({ env: e })}
        onToggleRule={(id, enabled) => void run1(() => act(`/api/scheduled-jobs/${encodeURIComponent(id)}`, { enabled }, 'PATCH'), enabled ? '自动发布已启用' : '自动发布已暂停，到点不会再发')}
        onRecheckIndex={(e) => void run1(async () => { const res = await act<{ ok: boolean; message: string }>(`/api/releases/environments/${e.id}/index-recheck`); say(res.ok ? res.message : `还没好：${res.message}`); })} /> : null}
      {data && order && !inC ? <OrderDialog data={data} order={order} actions={actions} busy={busy} onClose={() => setOrderId(undefined)} /> : null}
      {data && liveRun ? <LiveRunDialog data={data} run={liveRun} onClose={() => setLiveRun(null)} onOpenOrder={(id) => { setLiveRun(null); openOrder(id); }} /> : null}
      {data && history ? <ReleaseHistorySheet projectId={projectId} initialStatus={history.status} targets={data.environments.map((e) => ({ id: e.id, name: e.name }))} liveReleaseIds={live} commitMeta={commitMeta}
        onPreview={(r) => setRun(r)} onClose={() => setHistory(false)} /> : null}
      {data && run ? (() => {
        const target = data.environments.find((e) => e.id === run.targetId);
        const isLive = live.has(run.releaseId);
        return <RunPreview key={run.releaseId} run={run} targetName={target?.name ?? run.targetName ?? run.targetId} live={isLive} canRollback={run.status === 'success' && Boolean(target?.commit) && target?.commit !== run.commitSha}
          commitMeta={commitMeta[run.commitSha]} busy={busy}
          troubleshoot={target ? {
            liveVersion: target.commit ? versionName(data, target.commit) : '还没发布过',
            ...(target.lastFailure?.runId === run.releaseId ? {
              reason: target.lastFailure.reason,
              fix: target.lastFailure.recheck?.ok ? target.lastFailure.recheck.message : target.lastFailure.suggestion ?? '处理完上面的问题，到环境详情点「重新检查」。',
              onDiagnose: () => { setRun(null); setEnvId(target.id); },
            } : {}),
          } : undefined}
          onRetry={() => { setRun(null); setComposer({ commit: run.commitSha, envIds: [run.targetId], trigger: 'retry', note: `重发 ${versionName(data, run.commitSha)} 到 ${target?.name ?? ''}` }); }} canRetry={Boolean(target)}
          onRollback={() => target && rollback(target, run.commitSha)} onClose={() => setRun(null)} />;
      })() : null}
      {data && connect ? <ConnectProd data={data} onSave={saveProd} onClose={() => setConnect(false)}
        onRelease={(id, commit) => { setConnect(false); void reload().then(() => { setQuickKey((k) => k + 1); setQuick({ envIds: [id], commit }); }); }} /> : null}
      {data && wizard ? <EnvWizard data={data} env={wizard.env} onClose={() => setWizard(null)} onSave={saveEnv} /> : null}
      {reject ? <RejectDialog name={envName(data, reject.envId)} onClose={() => setReject(null)} onSubmit={(reason) => { const r = reject; setReject(null); void run1(() => act(`/api/releases/orders/${r.order.id}/reject`, { envId: r.envId, reason }), `已驳回 ${envName(data, r.envId)}，其余环境不受影响`); }} /> : null}
      {notice ? (
        <div role="status" className={`fixed bottom-4 left-1/2 z-[70] flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 ${barUp} max-sm:w-[calc(100%-1rem)] max-sm:max-w-none items-center gap-2 rounded-lg border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] py-1.5 pl-4 pr-1.5 text-sm shadow-lg`} data-toast data-release-notice={notice.tone}>
          <span className={notice.tone === 'ok' ? 'text-ok' : 'text-bad'}>{notice.tone === 'ok' ? <CheckCircle2 className="h-4 w-4" aria-hidden /> : <XCircle className="h-4 w-4" aria-hidden />}</span><span className="min-w-0 flex-1">{notice.text}</span>
          {notice.runId ? <Button size="sm" variant="ghost" className="shrink-0 max-sm:h-[3.25rem]" onClick={() => { const id = notice.runId!; setNotice(null); void openRun(id); }}>{notice.tone === 'ok' ? '看记录' : '排查'}</Button> : null}
          <Button size="sm" variant="ghost" className="shrink-0 max-sm:size-[3.25rem]" aria-label="关掉提示" onClick={() => setNotice(null)}><X /></Button>
        </div>
      ) : null}
      {toast ? <div role="status" className={`fixed bottom-4 left-1/2 z-[70] max-w-[calc(100%-2rem)] -translate-x-1/2 ${barUp} rounded-lg border border-[hsl(var(--hairline-strong))] bg-[hsl(var(--surface-raised))] px-4 py-2 text-sm shadow-lg`} data-toast>{toast}</div> : null}
    </AppShell>
  );
}

function RejectDialog({ name, onClose, onSubmit }: { name: string; onClose: () => void; onSubmit: (reason: string) => void }): JSX.Element {
  const [reason, setReason] = useState('');
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame aria-describedby={undefined} className={`${SHEET} cds-surface-raised cds-hairline outline-none max-w-md`} style={{ width: 'calc(100% - 1rem)' }}>
        <div className="shrink-0 border-b border-[hsl(var(--hairline))] py-4 pl-5 pr-14"><DialogTitle className="text-lg font-semibold leading-6">驳回 {name}</DialogTitle></div>
        <DialogBody className="flex flex-col gap-2 px-5 py-4">
          <label className="flex flex-col gap-1 text-xs font-medium">原因（写进发布单，发起人会看到）
            <textarea autoFocus value={reason} onChange={(e) => setReason(e.target.value)} rows={3} className="rounded-md border border-input bg-background px-3 py-2 text-sm max-sm:text-[1.1765rem]" placeholder="例如：客户月底结账，下周一再发" />
          </label>
          <p className="text-xs text-muted-foreground">至少写 4 个字。只驳回这一个环境，同一张发布单里其他环境照常。</p>
        </DialogBody>
        <div className="flex shrink-0 justify-end gap-2 border-t border-[hsl(var(--hairline))] px-5 py-3">
          <Button variant="ghost" onClick={onClose}>取消</Button>
          <Button variant="destructive" disabled={reason.trim().length < 4} onClick={() => onSubmit(reason.trim())} data-action="confirm-reject">驳回</Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
