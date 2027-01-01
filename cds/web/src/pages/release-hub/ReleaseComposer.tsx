/**
 * 新建发布单：选版本 → 选环境 → 定顺序（分波、观察期）→ 定时间 → 逐环境检查 + 看这次会上线什么 → 提交。
 *
 * 从任何入口进来都是这一个对话框（环境行的「发布」、版本的「提升到…」、发布单的「重发」、顶栏的「新建发布」），
 * 只是预填不同。以前单环境发布、批次发布、提升是三套入口三套规则。
 */
import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Check, CircleDot, Minus, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogBody, DialogContent } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { ReleasePreviewCard } from '@/pages/release-center/ReleasePreviewCard';
import { DialogFoot, DialogHead, Pill, Section, Segmented, calmOpen, SHEET } from './dialogKit';
import { findVersion, latestReleasable, looseHit, newerBy, orderNumber, shortSha, versionName, type ComposerIntent, type CreatedOrder, type HubData, type HubEnvironment, type HubVersion, type PreflightEnv } from './hubModel';

type Order = 'all' | 'internal-first' | 'one-by-one';

function minutesUntil(hour: number): number {
  const now = new Date(); const at = new Date(now); at.setHours(hour, 0, 0, 0);
  if (at <= now) at.setDate(at.getDate() + 1);
  return Math.round((at.getTime() - now.getTime()) / 60_000);
}

export function wavesFor(order: Order, envs: HubEnvironment[]): { names: string[]; waves: string[][] } {
  if (order === 'one-by-one') return { names: envs.map((e) => e.name), waves: envs.map((e) => [e.id]) };
  if (order === 'internal-first') {
    const inner = envs.filter((e) => e.group === 'internal'); const outer = envs.filter((e) => e.group === 'customer');
    const out = { names: [] as string[], waves: [] as string[][] };
    if (inner.length) { out.names.push('内部'); out.waves.push(inner.map((e) => e.id)); }
    if (outer.length) { out.names.push('客户'); out.waves.push(outer.map((e) => e.id)); }
    return out;
  }
  return { names: ['全部'], waves: [envs.map((e) => e.id)] };
}

function direction(data: HubData, env: HubEnvironment, sha: string): { text: string; tone: 'ok' | 'warn' | 'muted' } {
  if (!env.commit) return { text: '第一次发', tone: 'ok' };
  if (env.commit === sha) return { text: '已是这一版', tone: 'muted' };
  const diff = newerBy(data, sha, env.commit);
  if (diff === undefined) return { text: '换到这一版', tone: 'muted' };
  return diff > 0 ? { text: `前进 ${diff} 个提交`, tone: 'ok' } : { text: `回到旧版，撤回 ${-diff} 个`, tone: 'warn' };
}

export function ReleaseComposer({ data, intent, onClose, onCreated }: {
  data: HubData; intent: ComposerIntent; onClose: () => void; onCreated: (order: CreatedOrder['order']) => void;
}): JSX.Element {
  const [commit, setCommit] = useState(intent.commit ?? latestReleasable(data)?.sha ?? '');
  const [findVer, setFindVer] = useState('');
  const [picked, setPicked] = useState<string[]>(intent.envIds ?? []);
  const [order, setOrder] = useState<Order>('internal-first');
  const [observeMin, setObserveMin] = useState(10);
  const [when, setWhen] = useState<'now' | 'tonight'>('now');
  const [note, setNote] = useState(intent.note ?? '');
  const [checks, setChecks] = useState<{ key: string; envs: PreflightEnv[] } | null>(null);
  const [previewEnv, setPreviewEnv] = useState<string>('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [find, setFind] = useState('');

  /* 预填的版本可能不在列表里（很早以前发过的）：补在最前面，照样能选 */
  const known = [...data.versions, ...data.branches];
  const extra: HubVersion[] = intent.commit && !known.some((x) => x.sha === intent.commit)
    ? [{ sha: intent.commit, short: shortSha(intent.commit), subject: '', author: '', at: '', envIds: [], rolling: [], failed: [], releasable: true, onMain: false }] : [];
  const verHit = (x: HubVersion) => x.sha === commit || looseHit(findVer, x.tag, x.short, x.subject, x.branch, x.author);
  const versionGroups = ([['', [...extra, ...data.versions].filter(verHit)], ['其他分支的最新一版', data.branches.filter(verHit)]] as Array<[string, HubVersion[]]>).filter(([, list]) => list.length);
  const submitKey = useState(() => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random()}`)[0];

  const selected = data.environments.filter((e) => picked.includes(e.id));
  const plan = useMemo(() => wavesFor(order, selected), [order, selected]);
  const key = `${commit}|${[...picked].sort().join(',')}`;
  useEffect(() => {
    if (!picked.length || !commit) { setChecks(null); return undefined; }
    let alive = true; setError('');
    const timer = window.setTimeout(() => {
      void apiRequest<{ environments: PreflightEnv[] }>('/api/releases/orders/preflight', { method: 'POST', body: { projectId: data.project.id, commit, envIds: picked } })
        .then((res) => { if (alive) setChecks({ key, envs: res.environments }); })
        .catch((err) => { if (alive) setError(err instanceof Error ? err.message : String(err)); });
    }, 250);
    return () => { alive = false; window.clearTimeout(timer); };
  }, [key, commit, picked, data.project.id]);
  const ready = checks?.key === key ? checks.envs : null;
  const blocked = ready?.filter((e) => e.items.some((i) => i.status === 'fail' && i.blocking)) ?? [];
  const skipped = ready?.filter((e) => e.skip) ?? [];
  const going = selected.filter((e) => !skipped.some((s) => s.envId === e.id));
  const previewTarget = (going.find((e) => e.id === previewEnv) ?? going[0])?.id;
  const v = findVersion(data, commit);

  const toggle = (id: string) => setPicked((list) => (list.includes(id) ? list.filter((x) => x !== id) : [...list, id]));
  const submit = async () => {
    setSubmitting(true); setError('');
    try {
      const real = wavesFor(order, going);
      const res = await apiRequest<CreatedOrder>('/api/releases/orders', { method: 'POST', body: {
        projectId: data.project.id, idempotencyKey: submitKey, commit, waves: real.waves, waveNames: real.names, observeMin: real.waves.length > 1 ? observeMin : 0,
        scheduleMin: when === 'tonight' ? minutesUntil(22) : null, note: note || `${versionName(data, commit)} 发到 ${going.map((e) => e.name).join('、')}`,
        trigger: intent.trigger ?? 'manual', source: intent.source,
      } });
      onCreated(res.order);
    } catch (err) { setError(err instanceof Error ? err.message : String(err)); setSubmitting(false); }
  };

  const groups: Array<[string, HubEnvironment[]]> = [['内部', data.environments.filter((e) => e.group === 'internal')], ['客户', data.environments.filter((e) => e.group === 'customer')]];
  const num = (n: number) => <span className="mr-1.5 font-normal text-muted-foreground">{n}</span>;
  const INPUT = 'h-9 w-full rounded-md border border-input bg-background px-3 text-sm outline-none focus-visible:ring-2 focus-visible:ring-primary/60 max-sm:h-[3.25rem] max-sm:text-[1.1765rem]';
  const warnCount = ready ? ready.reduce((n, pf) => n + pf.items.filter((i) => i.status === 'warn').length, 0) : 0;

  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent frame onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised cds-hairline max-w-3xl outline-none`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(90dvh, 58rem), 1px)' }}>
        <DialogHead title={intent.trigger === 'promote' ? '提升到更多环境' : intent.trigger === 'retry' ? '重发' : '新建发布'}
          desc="一个版本发到多个环境：可以分波、每波之后观察，也可以排到今晚。" />
        {/* 一栏从上往下：版本 → 环境 → 顺序 → 时间 → 备注 → 这些环境能不能发 → 会上线什么。先把要选的选完，检查结果紧挨着底栏的「开始发布」。检查放在选项上面时，结果回来、块变高会把下面的选项挤走。以前左右两栏，左边堆满选项、右边只有检查，一边重一边空 */}
        <DialogBody className="flex min-h-0 scroll-py-4 flex-col gap-6 px-5 py-4 max-sm:gap-7 max-sm:px-4" data-composer>
          <div className="contents">
            <Section title={<span>{num(1)}版本</span>} aside="新的在上" className="order-1">
              {known.length > 12 ? <input type="search" value={findVer} onChange={(e) => setFindVer(e.target.value)} placeholder="搜版本号、提交、说明或分支名" aria-label="搜版本" className={INPUT} data-version-search /> : null}
              {data.versionsNote ? <p className="text-xs text-warn">{data.versionsNote}</p> : null}
              <div className="flex max-h-48 scroll-py-1 flex-col divide-y divide-[hsl(var(--hairline))] overflow-y-auto rounded-lg border border-[hsl(var(--hairline))]" role="radiogroup" aria-label="选择版本">
                {!versionGroups.length ? <p className="px-3 py-3 text-xs text-muted-foreground">{findVer ? '没有符合的版本。' : '还没有能发的版本：先在分支页部署一次。'}</p> : null}
                {versionGroups.map(([title, list]) => [
                  title ? <p key={`h-${title}`} className="bg-[hsl(var(--surface-sunken))]/60 px-3 py-1 text-xs text-muted-foreground">{title}</p> : null,
                  ...list.map((ver) => (
                  <button key={`${title}${ver.sha}`} type="button" role="radio" aria-checked={commit === ver.sha} onClick={() => setCommit(ver.sha)} data-version={ver.short} disabled={!ver.releasable} title={ver.blockedReason}
                    className="flex min-h-10 min-w-0 shrink-0 items-center gap-3 px-3 text-left text-sm outline-none hover:bg-[hsl(var(--surface-sunken))] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60 aria-checked:bg-primary/5 disabled:cursor-not-allowed disabled:opacity-60 disabled:hover:bg-transparent max-sm:min-h-[3.25rem]">
                    <span className={`h-3.5 w-3.5 shrink-0 rounded-full border ${commit === ver.sha ? 'border-[0.25rem] border-primary' : 'border-[hsl(var(--hairline-strong))]'}`} aria-hidden />
                    {/* 手机上两行：版本号 + 哈希 + 在几处线上，下面一行是说明；不再挤成一行把说明截成三个字 */}
                    <span className="flex min-w-0 flex-1 items-center gap-3 max-sm:flex-wrap max-sm:gap-x-2 max-sm:gap-y-0.5 max-sm:py-2">
                      <span className={`w-14 shrink-0 font-medium max-sm:w-auto ${ver.tag ? '' : 'max-sm:hidden'}`}>{ver.tag ?? ''}</span>
                      <span className="shrink-0 font-mono text-xs text-muted-foreground">{ver.short}</span>
                      <span className="min-w-0 flex-1 truncate text-muted-foreground max-sm:order-last max-sm:basis-full">{ver.branch ? `${ver.branch}${ver.subject ? ` · ${ver.subject}` : ''}` : ver.subject || '（没有说明）'}</span>
                      {!ver.releasable ? <span className="shrink-0 text-xs text-muted-foreground max-sm:ml-auto">没部署过，不能发</span> : null}
                      {ver.envIds.length ? <span className="shrink-0 text-xs text-muted-foreground max-sm:ml-auto">{ver.envIds.length} 处线上</span> : null}
                    </span>
                  </button>
                  ))])}
              </div>
            </Section>

            <Section title={<span>{num(2)}环境</span>} aside={`已选 ${picked.length}${skipped.length ? `，${skipped.length} 个已是这一版会跳过` : ''}`} className="order-2">
              {data.environments.length > 6 ? (
                <input type="search" value={find} onChange={(e) => setFind(e.target.value)} placeholder="搜环境名，客户多时用" aria-label="搜环境" className={`${INPUT} scroll-mt-3`}
                  /* 手机上点进来要打字：把搜索框推到抽屉顶上，键盘升起来后下面的环境和「全选」还看得见 */
                  onFocus={(e) => { if (window.matchMedia('(max-width: 39.9988rem)').matches) { const el = e.currentTarget; window.setTimeout(() => el.scrollIntoView({ block: 'start' }), 0); } }} data-env-search />
              ) : null}
              <div className="flex flex-col gap-3">
                {groups.map(([label, all]) => { const list = all.filter((e) => looseHit(find, e.name, e.short, e.host, e.url) || picked.includes(e.id)); return list.length ? (
                  <div key={label} className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between text-xs text-muted-foreground">
                      <span>{label}</span>
                      <button type="button" aria-label={`${list.every((e) => picked.includes(e.id)) ? '全不选' : '全选'}${label.split(' ')[0]}环境`} className="min-h-7 rounded px-1.5 outline-none hover:text-foreground max-sm:min-h-[3.25rem] max-sm:px-2 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/60" onClick={() => {
                        const ids = list.map((e) => e.id); const all = ids.every((id) => picked.includes(id));
                        setPicked((cur) => (all ? cur.filter((id) => !ids.includes(id)) : [...new Set([...cur, ...ids])]));
                      }}>{list.every((e) => picked.includes(e.id)) ? '全不选' : '全选'}</button>
                    </div>
                    {/* 手机上一组环境是一张细线分隔的表（和发布框的「发到」一样），不再一个环境一个框 */}
                    <div className="grid gap-1.5 sm:grid-cols-2 max-sm:gap-0 max-sm:divide-y max-sm:divide-[hsl(var(--hairline))] max-sm:overflow-hidden max-sm:rounded-xl max-sm:border max-sm:border-[hsl(var(--hairline))]">
                      {list.map((env) => {
                        const d = direction(data, env, commit);
                        const on = picked.includes(env.id);
                        return (
                          <label key={env.id} data-pick-env={env.id} className={`flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg border px-3 py-1.5 transition-colors max-sm:min-h-[3.5rem] max-sm:rounded-none max-sm:border-0 max-sm:px-3.5 ${on ? 'border-primary/50 bg-primary/5' : 'border-[hsl(var(--hairline))] hover:border-[hsl(var(--hairline-strong))]'}`}>
                            <input type="checkbox" className="h-4 w-4 shrink-0 accent-[hsl(var(--primary))] max-sm:h-5 max-sm:w-5" checked={on} onChange={() => toggle(env.id)} />
                            <span className="min-w-0 flex-1 truncate text-sm font-medium">{env.name}</span>
                            {env.approval ? <Pill tone="muted">审批</Pill> : null}
                            <span className="shrink-0 text-right text-xs text-muted-foreground"><span className="font-mono">{versionName(data, env.commit)}</span>{' · '}<span className={d.tone === 'warn' ? 'text-warn' : ''}>{d.text}</span></span>
                          </label>
                        );
                      })}
                    </div>
                  </div>
                ) : null; })}
              </div>
            </Section>

            <Section title={<span>{num(3)}顺序</span>} className="order-3">
              <Segmented label="顺序" value={order} onChange={setOrder}
                options={([['all', '一起发'], ['internal-first', '先内部，再客户'], ['one-by-one', '一个一个发']] as const).map(([id, label]) => ({ value: id, label, attrs: { 'data-order-mode': id } }))} />
              {plan.waves.length > 1 ? (
                <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">每波之后观察
                  <select value={observeMin} onChange={(e) => setObserveMin(Number(e.target.value))} className="h-8 rounded-md border border-input bg-background px-2 text-sm text-foreground max-sm:h-[3.25rem]">
                    <option value={0}>不观察</option><option value={10}>10 分钟</option><option value={30}>30 分钟</option>
                  </select>
                  再继续；任何一个环境失败，后面的波次自动停下。
                </label>
              ) : null}
              {selected.length ? (
                <ol className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground" aria-label="分波预览">
                  {plan.waves.map((w, i) => (
                    <li key={i} className="flex items-center gap-2">
                      {i ? <span aria-hidden>→</span> : null}
                      <span><span className="text-foreground">{plan.names[i]}</span>：{w.map((id) => data.environments.find((e) => e.id === id)?.short).join('、')}</span>
                    </li>
                  ))}
                </ol>
              ) : null}
            </Section>

            <Section title={<span>{num(4)}时间</span>} className="order-4">
              <Segmented label="时间" value={when} onChange={setWhen} options={[{ value: 'now', label: '检查通过就开始' }, { value: 'tonight', label: '今晚 22:00' }]} />
            </Section>

            <Section title={<span>备注<span className="ml-1.5 font-normal text-muted-foreground">写进发布单和历史</span></span>} className="order-5">
              <input value={note} onChange={(e) => setNote(e.target.value)} placeholder="例如：修复对账导出，客户要求今天上" aria-label="备注" className={INPUT} />
            </Section>
          </div>

          <div className="contents">
            <section aria-label="发布前检查" className="order-6 flex flex-col gap-2" data-preflight={ready ? 'ready' : picked.length ? 'loading' : 'empty'}>
              <h3 className="flex flex-wrap items-center justify-between gap-2 text-sm font-semibold"><span>{num(5)}这些环境能不能发</span>
                {ready ? (blocked.length ? <Pill tone="bad" icon={<X />}>{blocked.length} 个会被拦住</Pill> : warnCount ? <Pill tone="warn" icon={<AlertTriangle />}>都能发 · {warnCount} 条提醒（不拦）</Pill> : <Pill tone="ok" icon={<Check />}>都能发</Pill>) : null}</h3>
              {!picked.length ? <p className="text-xs text-muted-foreground">先选环境。</p> : !ready ? <div role="status" className="space-y-2 rounded-lg border border-[hsl(var(--hairline))] p-3 text-xs text-muted-foreground">正在做发布前检查…{picked.map((id) => <div key={id} className="cds-loading-skeleton-line h-3 w-3/5" />)}</div> : (
                <ul className="flex flex-col divide-y divide-[hsl(var(--hairline))] rounded-lg border border-[hsl(var(--hairline))]">
                  {ready.map((pf) => {
                    const env = data.environments.find((e) => e.id === pf.envId)!;
                    const bad = pf.items.some((i) => i.status === 'fail' && i.blocking);
                    const notes = pf.items.filter((i) => i.status !== 'pass');
                    const pass = pf.items.filter((i) => i.status === 'pass').length;
                    return (
                      <li key={pf.envId} data-check-env={pf.envId} data-check={bad ? 'blocked' : pf.skip ? 'skip' : notes.length ? 'warn' : 'pass'} className="flex min-w-0 flex-col gap-1.5 px-3 py-2.5">
                        <div className="flex min-h-7 items-center justify-between gap-2">
                          <span className="flex min-w-0 items-center gap-2"><span className="truncate text-sm font-medium">{env.name}</span>
                            {bad ? <Pill tone="bad" icon={<X />}>会被拦住</Pill> : pf.skip ? <Pill tone="muted" icon={<Minus />}>跳过</Pill> : <Pill tone={notes.length ? 'warn' : 'ok'} icon={notes.length ? <AlertTriangle /> : <Check />}>{pass}/{pf.items.length} 项通过</Pill>}</span>
                          {bad ? <Button size="sm" variant="outline" className="scroll-my-4" onClick={() => toggle(pf.envId)} data-action="drop-env">移出这次</Button> : null}
                        </div>
                        {notes.length ? (
                          <ul className="flex flex-col gap-1">{notes.map((i) => (
                            <li key={i.id} className="flex gap-2 text-xs leading-5">
                              <span className={`mt-[0.4375rem] h-1.5 w-1.5 shrink-0 rounded-full ${i.status === 'fail' ? 'bg-bad' : i.status === 'warn' ? 'bg-warn' : 'bg-[hsl(var(--hairline-strong))]'}`} aria-hidden />
                              <span className="min-w-0 break-words"><span className="text-muted-foreground">{i.label}：</span>{i.message}</span>
                            </li>))}
                          </ul>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
            {previewTarget ? (
              <div className="order-7 flex min-h-[18rem] min-w-0 flex-col gap-1.5">
                {going.length > 1 ? (
                  <label className="flex items-center gap-2 text-xs text-muted-foreground">看哪个环境的变化
                    <select value={previewTarget} onChange={(e) => setPreviewEnv(e.target.value)} className="h-8 rounded-md border border-input bg-background px-2 text-xs text-foreground max-sm:h-[3.25rem]">
                      {going.map((e) => <option key={e.id} value={e.id}>{e.name}（{versionName(data, e.commit)}）</option>)}
                    </select>
                  </label>
                ) : null}
                <ReleasePreviewCard targetId={previewTarget} targetName={data.environments.find((e) => e.id === previewTarget)?.name ?? ''} onlineCommit={data.environments.find((e) => e.id === previewTarget)?.commit} commit={commit} />
              </div>
            ) : null}
          </div>
        </DialogBody>
        <DialogFoot className="max-sm:flex-col max-sm:items-stretch">
          <p className="min-w-0 text-sm" data-composer-summary data-going={going.length} data-blocked={blocked.length} data-waves={going.length ? wavesFor(order, going).waves.length : 0}>
            {going.length ? <><span className="font-mono font-medium">{v?.tag ?? shortSha(commit)}</span><span className="text-muted-foreground"> → {going.length} 个环境，分 {wavesFor(order, going).waves.length} 波{when === 'tonight' ? '，今晚 22:00 开始' : ''}</span></> : <span className="text-muted-foreground">还没选要发的环境</span>}
            {blocked.length ? <span className="mt-0.5 block text-xs text-bad">{blocked.map((b) => data.environments.find((e) => e.id === b.envId)?.name).join('、')} 会被拦住：先移出或处理</span> : null}
            {intent.trigger === 'retry' && orderNumber(data, intent.source) ? <span className="mt-0.5 block text-xs text-muted-foreground">来自发布单 {orderNumber(data, intent.source)}</span> : null}
            {error ? <span role="alert" className="mt-0.5 block text-xs text-bad">{error}</span> : null}
          </p>
          <span className="flex gap-2 max-sm:grid max-sm:grid-cols-[auto_1fr]">
            <Button variant="ghost" className="max-sm:h-[3.25rem] max-sm:px-5" onClick={onClose}>取消</Button>
            <Button className="max-sm:h-[3.25rem] max-sm:rounded-xl max-sm:text-[1.1rem]" onClick={() => void submit()} disabled={!ready || !commit || !going.length || blocked.length > 0 || submitting} data-action="submit-order">
              {submitting ? <CircleDot className="animate-spin [animation-timing-function:steps(12,end)]" /> : null}{when === 'tonight' ? '排进计划' : '开始发布'}
            </Button>
          </span>
        </DialogFoot>
      </DialogContent>
    </Dialog>
  );
}
