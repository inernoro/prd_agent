/* 持续优化 · 项目性能：速度标准、分类裁决、优化轮次、发布与监控、接口档案。 */
import { useMemo, useState, type ReactNode } from 'react';
import { Button } from '@/components/ui/button';
import { CirclePause, CirclePlay, Plus } from 'lucide-react';
import { apiRequest } from '@/lib/api';
import { perfCategories, perfCategory, perfLevels, perfMonitorIntervals, PERF_CHANGE_THRESHOLD, type PerfCategoryKey } from '../../../../src/shared/perf';
import {
  counted, disputes, dossier, drifts, fmtMs, fx, hm, hold, hsh, lpos, md, msPos, ratioOf, releases, shortPath, STAGES, statusOf, tone, valueOf,
  type Api, type Board, type RoundGroup,
} from './board-model';
import { Frame } from './PerfOverview';
import { Gly, Head, IcoBack, IcoWarn, Lv } from './PerfParts';

const catName = (k: PerfCategoryKey) => perfCategory(k).name;

/* ---------- 速度标准 ---------- */
export function StandardView({ b, t1, onOpen }: { b: Board; t1: ReactNode; onOpen: (k: string) => void }) {
  const marks = new Map<number, string[]>();
  perfCategories.forEach(c => marks.set(c.thresholdMs, [...(marks.get(c.thresholdMs) ?? []), c.name]));
  const ths = [...marks.keys()].sort((x, y) => x - y);
  const hits = b.view.rules.map(r => b.apis.filter(a => (a.e.claim?.ruleId ?? '') === r.id || (!a.e.claim && a.c === r.category)).length);
  const maxHit = Math.max(1, ...hits);
  const lvN = perfLevels.map(l => b.apis.filter(a => a.lv === l.level).length), lvMax = Math.max(1, ...lvN);
  const mon = b.view.monitor;
  const rail = <>
    <section className="pf-p"><Head title="证据等级" cc="L2 起计入" />
      <div className="pf-lvs">{perfLevels.map((l, i) => <div key={l.level} className="pf-lvr" data-counted={String(i >= 2)}>
        <span className="pv-lv" data-lv={i}>L{i}</span><span className="nm">{l.name}</span>
        <span className="pf-hit"><i style={{ width: `${(lvN[i] / lvMax * 100).toFixed(0)}%` }} /></span><b>{lvN[i]}</b></div>)}</div>
    </section>
    <section className="pf-p"><Head title="测量条件" />
      <div className="pf-conds">{[['口径', 'P75'], ['计入', 'L2 起'], ['测量方', '非改动方'], ['复测环境', 'CDS 预览'], ['变化判定', `±${Math.round(PERF_CHANGE_THRESHOLD * 100)}%`],
        ['发布后', 'L3 复测'], ['持续监控', mon?.enabled ? `每 ${mon.intervalHours} h` : '未开启'], ['页面', '浏览器实测']].map(([k, v]) => <div key={k}><span>{k}</span><b>{v}</b></div>)}</div>
    </section>
    <section className="pf-p"><Head title="版本" cc={`${b.view.standardVersion} 生效`} />
      <ol className="pf-vers"><li data-t="ok"><b>{b.view.standardVersion}</b><span>九类标准 · {b.view.rules.length} 条判定规则</span><em>当前</em></li>
        {b.view.rulings.slice(-3).reverse().map(r => <li key={r.id}><b>裁决</b><span>{shortPath(b.by.get(r.key)?.p ?? r.key)} 归为{catName(r.category)}</span><em>{md(r.at)}</em></li>)}</ol>
    </section>
  </>;
  return <Frame t1={t1} rail={rail}>
    <section className="pf-p span-24 pf-ruler-p">
      <Head title="速度尺" cc={`九类标准与 ${b.apis.length} 个接口的实测`} />
      <div className="pf-ruler">
        <div className="pf-ruler-ax">{[100, 300, 1000, 3000, 10_000, 30_000, 90_000].map(v => <span key={v} style={{ left: `${msPos(v).toFixed(1)}%` }}>{fmtMs(v)}</span>)}</div>
        <div className="pf-ruler-tk">{ths.map((t, i) => <div key={t} className="mk" data-row={i % 3} style={{ left: `${msPos(t).toFixed(1)}%` }}><b>{fmtMs(t)}</b><span>{marks.get(t)!.join(' · ')}</span></div>)}</div>
        <div className="pf-ruler-pts">{b.apis.map(a => {
          const v = valueOf(a); if (v === undefined) return null;
          return <i key={a.key} data-t={statusOf(a)} role="button" tabIndex={-1} onClick={() => onOpen(a.key)}
            style={{ left: `${msPos(v).toFixed(1)}%`, top: `${12 + (hsh(a.key) % 6) * 15}%` }} title={`${a.m} ${a.p} · ${fmtMs(v)} · ${catName(a.c)}`} />;
        })}</div>
      </div>
    </section>
    {perfCategories.map(c => {
      const cnt = b.apis.filter(a => a.c === c.key && counted(a) && !a.dispute);
      const ok = cnt.filter(a => (ratioOf(a) ?? 0) <= 1).length, pct = cnt.length ? Math.round(ok / cnt.length * 100) : 0;
      return <section key={c.key} className="pf-p span-8 pf-stdt"><Head title={c.name}><span className="pf-tag">P75</span></Head>
        <div className="pf-stdt-b"><strong>≤ {fmtMs(c.thresholdMs)}</strong><p>{c.span}</p>
          <div className="pf-seg9">{cnt.map(a => <i key={a.key} data-t={(ratioOf(a) ?? 0) <= 1 ? 'ok' : 'bad'} />)}</div>
          <div className="pf-stdt-f"><span>{cnt.length ? `${ok} / ${cnt.length} 达标` : '还没有计入的接口'}</span>{cnt.length > 0 && <b data-t={pct >= 90 ? 'ok' : pct >= 60 ? 'warn' : 'bad'}>{pct}%</b>}</div>
        </div></section>;
    })}
    <section className="pf-p span-24"><Head title="判定规则" cc="自上而下，首条命中" />
      <div className="pf-rules">{b.view.rules.map((r, i) => <div key={r.id} className="pf-rule"><b>{r.id}</b><span>{r.when}</span><em>{catName(r.category)}</em>
        <span className="pf-hit"><i style={{ width: `${(hits[i] / maxHit * 100).toFixed(0)}%` }} /></span><span className="n">{hits[i]}</span></div>)}</div>
    </section>
  </Frame>;
}

/* ---------- 分类裁决 ---------- */
export function DisputesView({ b, t1, canApprove, onRuled }: { b: Board; t1: ReactNode; canApprove: boolean; onRuled: (message: string) => void }) {
  const list = useMemo(() => disputes(b), [b]);
  const [pick, setPick] = useState(list[0]?.id);
  const [choice, setChoice] = useState<Record<string, PerfCategoryKey>>({});
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const d = list.find(x => x.id === pick) ?? list[0];
  const rail = <>
    <section className="pf-p"><Head title="待裁决" cc={list.length} />
      {list.length ? <div className="pf-dq">{list.map(x => {
        const v = valueOf(x.api)!, ra = v / perfCategory(x.rule.cat).thresholdMs, rb = v / perfCategory(x.submitted.cat).thresholdMs;
        return <button type="button" key={x.id} aria-current={x.id === d?.id ? 'true' : 'false'} onClick={() => { setPick(x.id); setReason(''); setError(''); }}>
          <span className="id">{x.id}</span><span className="nm">{shortPath(x.api.p)}</span>
          <span className="vs"><b className="pv-x" data-tone={tone(ra)}>{fx(ra)}</b> / <b className="pv-x" data-tone={tone(rb)}>{fx(rb)}</b></span>
          <small>{catName(x.rule.cat)} 还是 {catName(x.submitted.cat)}</small></button>;
      })}</div> : <p className="pf-pb pv-mute">没有待裁决的分类。</p>}
    </section>
    <section className="pf-p"><Head title="已裁决" cc={b.view.rulings.length} />
      <ol className="pf-vers">{b.view.rulings.slice().reverse().map((r, i) => <li key={r.id}><b>D{b.view.rulings.length - i}</b>
        <span>{shortPath(b.by.get(r.key)?.p ?? r.key)} 归为{catName(r.category)} · {r.reason}</span><em>{md(r.at)}</em></li>)}</ol>
    </section>
  </>;
  if (!d) return <Frame t1={t1} rail={rail}><section className="pf-p span-24"><Head title="分类裁决" />
    <p className="pf-pb pv-mute">提交方给出的分类和规则判定一致时不需要裁决。出现不一致时，会在这里并排列出两种判法和各自的后果。</p></section></Frame>;
  const v = valueOf(d.api)!, ch = choice[d.id];
  const claim = (c: Dispute['rule'], label: string) => {
    const r = v / perfCategory(c.cat).thresholdMs, t = tone(r);
    return <div className="pf-claim" data-t={t}><span className="who">{label} · {c.who}</span><strong>{catName(c.cat)}</strong>
      <div className="pf-bul"><b style={{ left: `${lpos(1, b.axis).toFixed(1)}%` }} /><i data-t={t} style={{ width: `${lpos(r, b.axis).toFixed(1)}%` }} /></div>
      <div className="pf-claim-n"><b className="pv-x" data-tone={t}>{fx(r)}</b><span>≤ {fmtMs(perfCategory(c.cat).thresholdMs)} · {r > 1 ? '超标' : '达标'}</span></div>
      {c.why && <p>{c.why}</p>}</div>;
  };
  const opts = [{ key: 'A', cat: d.rule.cat, title: `按规则归为${catName(d.rule.cat)}`, work: `沿用 ${d.rule.who} 的判定，提交方的分类作废` },
    { key: 'B', cat: d.submitted.cat, title: `按提交方归为${catName(d.submitted.cat)}`, work: '只改这一个接口，规则本身不变' }];
  async function decide() {
    if (!ch) return;
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(b.view.projectId)}/perf/rulings`, { method: 'POST', body: { key: d!.api.key, category: ch, reason: reason.trim() }, retryTransient: false });
      onRuled(`已裁决 ${d!.api.m} ${d!.api.p}：归为${catName(ch)}，计入达标率。`);
      setReason('');
    } catch (e) { setError(e instanceof Error ? e.message : '裁决没有保存'); }
    finally { setBusy(false); }
  }
  return <Frame t1={t1} rail={rail}>
    <section className="pf-p span-24">
      <Head title={<><span className="pv-mono">{d.id}</span> {d.api.m} {d.api.p}</>} cc={`实测 ${fmtMs(v)}`}><Lv lv={d.api.lv} extra={d.api.n ? `n=${d.api.n}` : undefined} /></Head>
      <div className="pf-claims">{claim(d.rule, '判法甲')}<div className="pf-vs">同一次实测<br />两把尺子</div>{claim(d.submitted, '判法乙')}</div>
    </section>
    {d.evidence.length > 0 && <section className="pf-p span-24"><Head title="证据" cc="用户实际怎么等" />
      <div className="pf-pb"><ul className="pv-evid">{d.evidence.map((e, i) => <li key={i}><span>{e.label}</span><span>{e.text}</span><span><span className="pv-lv">{e.source}</span></span></li>)}</ul></div></section>}
    <section className="pf-p span-24"><Head title="裁决后果" />
      <div className="pf-pb">
        <div className="pf-opts" role="radiogroup" aria-label="裁决选项">{opts.map(o => {
          const r = v / perfCategory(o.cat).thresholdMs, flips = r > 1 && v / perfCategory(opts.find(x => x !== o)!.cat).thresholdMs <= 1;
          return <div key={o.key} className="pv-opt pf-opt" role="radio" tabIndex={0} aria-checked={ch === o.cat ? 'true' : 'false'}
            onClick={() => setChoice(c => ({ ...c, [d.id]: o.cat }))} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setChoice(c => ({ ...c, [d.id]: o.cat })); } }}>
            <div className="k">{o.key}</div>
            <div><b>{o.title}</b><small>{o.work}</small>{flips && <div className="pv-warnline"><IcoWarn /><span>选这一项，它会从达标变成超标</span></div>}</div>
            <div className="r"><b className="pv-x" data-tone={tone(r)}>{fx(r)}</b><span>{r > 1 ? '进入优化待办' : '计入达标'}</span><em>≤ {fmtMs(perfCategory(o.cat).thresholdMs)}</em></div>
          </div>;
        })}</div>
        {canApprove ? <div className="pv-decide">
          <input value={reason} onChange={e => setReason(e.target.value)} maxLength={200} placeholder="裁决理由（必填，写入标准变更记录）" aria-label="裁决理由" />
          <Button size="sm" disabled={!ch || reason.trim().length < 2 || busy} onClick={decide}>
            {busy ? '正在保存' : `确认裁决${ch ? ` ${opts.find(o => o.cat === ch)?.key}` : ''}`}</Button>
        </div> : <p className="pv-mute pf-small">裁决需要项目成员本人操作，智能体不能代办。</p>}
        {error && <p className="pf-form-error" role="alert">{error}</p>}
      </div>
    </section>
  </Frame>;
}
type Dispute = ReturnType<typeof disputes>[number];

/* ---------- 优化轮次 ---------- */
function codeChain(a: Api): [string, string, boolean?][] {
  const c = a.e.code ?? {};
  return [['路由', `${a.m} ${a.p}`], ...(c.backend ? [['后端', c.backend] as [string, string]] : []), ...(c.data ? [['数据', c.data] as [string, string]] : []),
    ['前端', c.frontend ?? '未找到前端调用方', !c.frontend], ...(c.page ? [['页面', c.page] as [string, string]] : [])];
}
const Chain = ({ rows }: { rows: [string, string, boolean?][] }) => <ul className="pv-chain">{rows.map(([k, v, bad], i) => <li key={i} data-bad={String(!!bad)}><span>{k}</span><code>{v}</code></li>)}</ul>;

export function RoundsView({ t1, groups, canWrite, onNew, onOpen }: { b?: Board; t1: ReactNode; groups: RoundGroup[]; canWrite: boolean; onNew: () => void; onOpen: (k: string) => void }) {
  const [gi, setGi] = useState(groups.length - 1);
  const [open, setOpen] = useState<string>();
  const g = groups[gi];
  const newBtn = canWrite ? <Button variant="outline" size="sm" onClick={onNew}><Plus aria-hidden />登记优化</Button> : null;
  if (!g) return <Frame t1={t1}><section className="pf-p span-24"><Head title="优化轮次">{newBtn}</Head>
    <p className="pf-pb pv-mute">还没有登记过优化。改代码前先登记要优化哪些接口，CDS 复测后自动判定是否有效。</p></section></Frame>;
  const items = g.items, loc = items.filter(it => it.flag === 'loc').length, gap = items.filter(it => it.flag === 'self-gap').length;
  const q2 = (r: number) => Math.max(2, Math.min(98, (Math.log2(Math.max(0.35, Math.min(8, r))) + 1.5) / 4.5 * 100));
  const it = items.find(x => x.api.key === open);
  const tot = Math.max(1, items.length);
  let acc = 0;
  const rail = <>
    <section className="pf-p"><Head title={`第 ${g.no} 轮`} cc={`${md(g.start)} 开始`} />
      <div className="pf-pb pf-kv"><span>智能体</span><b className="pv-mono">{g.agent}</b><span>分支</span><b className="pv-mono">{g.branch}</b></div>
      <div className="pf-big3"><div><span>认领</span><strong>{items.length}</strong></div><div data-t="ok"><span>复测达标</span><strong>{g.done}</strong></div><div data-t="warn"><span>被拦住</span><strong>{loc + gap}</strong></div></div>
      <div className="pf-donut"><svg viewBox="0 0 42 42" aria-hidden="true">{([[g.done, 'ok'], [loc + gap, 'warn'], [items.length - g.done - loc - gap, 'info']] as const).map(([n, t], i) => {
        const f = Math.max(0, n) / tot * 100, el = <circle key={i} cx="21" cy="21" r="15.9" fill="none" stroke={`hsl(var(--${t}))`} strokeWidth="5" strokeDasharray={`${f.toFixed(1)} ${(100 - f).toFixed(1)}`} strokeDashoffset={(25 - acc).toFixed(1)} />;
        acc += f; return el;
      })}</svg><div><b>{Math.round(g.done / tot * 100)}%</b><span>已在 L2 达标</span></div></div>
    </section>
    <section className="pf-p"><Head title="结束条件" />
      <div className="pf-pb pf-end"><span><Gly s={g.done === items.length ? 'ok' : 'none'} />认领接口全部在 L2 达标</span><span><Gly s="none" />或由人移出本轮</span>
        <span><Gly s={g.released ? 'ok' : 'none'} />随后打包发布，进入发布后验证</span></div>
    </section>
    <section className="pf-p"><Head title="历次轮次">{newBtn}</Head>
      <div className="pf-pb pf-rh">{groups.map((x, i) => <button type="button" key={x.branch} aria-current={i === gi ? 'true' : 'false'} onClick={() => { setGi(i); setOpen(undefined); }}>
        <span className="no">第 {x.no} 轮</span><span className="dt">{md(x.start)}</span><span className="br"><i style={{ width: `${(x.done / Math.max(1, x.items.length) * 100).toFixed(0)}%` }} /></span>
        <b>{x.done} / {x.items.length}</b><small data-live={String(!x.released)}>{x.released ? '已发布' : '进行中'}</small></button>)}</div>
    </section>
  </>;
  return <Frame t1={t1} rail={rail}>
    <section className="pf-p span-24"><Head title="阶段" cc={`${items.length} 个接口 · 点卡片看定位`} />
      <div className="pf-stgs">{STAGES.map((st, i) => {
        const its = items.filter(x => x.stage === i);
        return <div key={st} className="pf-stg" data-n={its.length}><div className="h"><span>{st}</span><b>{its.length}</b></div>
          {its.map(x => {
            const ri = x.indep !== undefined ? x.indep / x.api.th : undefined;
            return <button type="button" key={x.api.key} className="pf-kcard" aria-pressed={open === x.api.key ? 'true' : 'false'} data-flag={x.flag ?? ''} onClick={() => setOpen(o => o === x.api.key ? undefined : x.api.key)}>
              <span className="nm">{shortPath(x.api.p)}</span>
              <span className="v">{x.before !== undefined ? fx(x.before / x.api.th) : '—'} → <b className="pv-x" data-tone={tone(ri)}>{fx(ri)}</b></span>
              {x.flag === 'loc' ? <small className="pv-t-warn">定位待确认</small> : x.flag === 'self-gap' ? <small className="pv-t-warn">自报不采信</small> : x.flag === 'no-l2' ? <small>等待复测</small> : null}
            </button>;
          })}
          {!its.length && <div className="pf-stg-e">{i === 5 ? '等待发布后打包' : '暂无'}</div>}</div>;
      })}</div>
    </section>
    {it && <section className="pf-p span-24"><Head title={`${it.api.m} ${it.api.p}`} cc={STAGES[it.stage]}><Button variant="outline" size="sm" onClick={() => onOpen(it.api.key)}>接口档案</Button></Head>
      <div className="pf-pb pv-loc">
        <div><h4>定位清单</h4><Chain rows={codeChain(it.api)} />
          {it.round.locate?.ok === false && <p className="pv-warnline"><IcoWarn /><span>{it.round.locate.reason ?? '改动位置不是页面实际调用的链路'}{it.round.locate.actual ? `，实际是 ${it.round.locate.actual}` : ''}</span></p>}</div>
        <div><h4>改法</h4><p className="pv-plan">{it.round.title}{it.round.change ? `：${it.round.change}` : ''}</p>
          <h4>证据</h4><div className="pv-chips">{it.self !== undefined && <Lv lv={1} extra={fmtMs(it.self)} />}{it.indep !== undefined && <Lv lv={2} extra={`${fmtMs(it.indep)}${it.api.n ? ` · n=${it.api.n}` : ''}`} />}
            {it.self === undefined && it.indep === undefined && <span className="pv-mute">还没有登记后的测量</span>}</div>
          {it.flag === 'self-gap' && <p className="pv-warnline"><IcoWarn /><span>自报与独立复测相差超过 30%，以复测为准</span></p>}</div>
        <div><h4>登记</h4><div className="pf-kv"><span>登记人</span><b>{it.round.actor.label}</b><span>时间</span><b>{hm(it.round.at)}</b>{it.round.commitSha && <><span>提交</span><b className="pv-mono">{it.round.commitSha.slice(0, 7)}</b></>}</div></div>
      </div></section>}
    <section className="pf-p span-24"><Head title="本轮效果" cc="空心 = 改前 · 虚环 = 智能体自报（不计入） · 实心 = L2 独立复测"><span className="pf-efl"><i />标准线 1×</span></Head>
      <div className="pf-efs">{items.map(x => {
        const th = x.api.th, r0 = x.before !== undefined ? x.before / th : undefined, r1 = x.indep !== undefined ? x.indep / th : undefined, rs = x.self !== undefined ? x.self / th : undefined;
        const t = r1 === undefined ? 'none' : r1 <= 1 ? 'ok' : 'bad', x0 = r0 !== undefined ? q2(r0) : undefined, x1 = r1 !== undefined ? q2(r1) : undefined;
        return <button type="button" key={x.api.key} className="pf-cx pf-ef" onClick={() => setOpen(x.api.key)}><span className="nm">{shortPath(x.api.p)}</span>
          <span className="tk"><b style={{ left: `${q2(1).toFixed(1)}%` }} />
            {x0 !== undefined && x1 !== undefined && <u data-t={t} style={{ left: `${Math.min(x0, x1).toFixed(1)}%`, width: `${Math.abs(x1 - x0).toFixed(1)}%` }} />}
            {x0 !== undefined && <em style={{ left: `${x0.toFixed(1)}%` }} />}{rs !== undefined && <s style={{ left: `${q2(rs).toFixed(1)}%` }} title="L1 自报" />}
            {x1 !== undefined && <i data-t={t} style={{ left: `${x1.toFixed(1)}%` }} />}</span>
          <small>{fx(r0)} → {r1 !== undefined ? <b className={`pv-t-${t}`}>{fx(r1)}</b> : <b className="pv-t-none">待复测</b>}</small></button>;
      })}</div>
    </section>
  </Frame>;
}

/* ---------- 发布与监控 ---------- */
function Spark({ series }: { series: number[] }) {
  const w = 144, h = 32, hi = Math.max(2, ...series);
  const x = (i: number) => 2 + i * (w - 4) / Math.max(1, series.length - 1), y = (v: number) => 2 + (1 - Math.log(1 + v) / Math.log(1 + hi)) * (h - 4);
  return <svg className="pv-spark" viewBox={`0 0 ${w} ${h}`} aria-label={`近 ${series.length} 次倍数，实线为标准 1×`}>
    <rect x="0" y="0" width={w} height={y(1)} fill="hsl(var(--bad-soft))" opacity="0.6" />
    <line x1="0" x2={w} y1={y(1)} y2={y(1)} stroke="hsl(var(--foreground))" strokeWidth="1" />
    <polyline points={series.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')} fill="none" stroke="hsl(var(--bad))" strokeWidth="1.75" strokeLinejoin="round" />
    <circle cx={x(series.length - 1)} cy={y(series.at(-1) ?? 0)} r="2.5" fill="hsl(var(--bad))" /></svg>;
}

export function ReleasesView({ b, t1, canApprove, onSaved, onOpen }: { b: Board; t1: ReactNode; canApprove: boolean; onSaved: (m: string) => void; onOpen: (k: string) => void }) {
  const rels = useMemo(() => releases(b), [b]), dr = useMemo(() => drifts(b), [b]);
  const mon = b.view.monitor, st = b.view.monitorStatus, on = Boolean(mon?.enabled);
  const [interval, setIntervalHours] = useState<number>(mon?.intervalHours ?? 24);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function save(enabled: boolean) {
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(b.view.projectId)}/perf/monitor`, { method: 'PUT', body: { enabled, intervalHours: interval }, retryTransient: false });
      onSaved(enabled ? `已开启持续监控，每 ${interval} 小时复测一次默认分支。` : '已关闭持续监控。');
    } catch (e) { setError(e instanceof Error ? e.message : '设置没有保存'); }
    finally { setBusy(false); }
  }
  const probes = b.apis.filter(a => counted(a) && !a.dispute), heldN = probes.length - dr.length;
  const span = Math.min(8, b.cols.length), cur = rels.at(-1), defaultBranch = b.view.targets.find(t => t.isDefault)?.branch;
  const rail = <>
    <section className="pf-p"><Head title="常设探针" cc={on ? `每 ${mon!.intervalHours} h` : '未开启'} />
      <div className="pf-big3"><div><span>探针</span><strong>{on ? probes.length : 0}</strong></div><div data-t="ok"><span>守住</span><strong>{on ? heldN : 0}</strong></div><div data-t="bad"><span>告警</span><strong>{dr.length}</strong></div></div>
      <div className="pf-pb pf-kv"><span>上一轮</span><b>{st?.lastRunAt ? hm(st.lastRunAt) : on ? '还没有跑过' : '—'}</b><span>下一轮</span><b>{on && st?.nextAt ? hm(st.nextAt) : '—'}</b>
        <span>默认分支</span><b className="pv-mono">{defaultBranch ?? '没有可访问的预览'}</b>{mon && <><span>设置人</span><b>{mon.actor.label}</b></>}</div>
      {mon?.default && on && <p className="pf-pb pv-mute pf-small">项目已经成功复测过，持续监控按每天一次默认开启，不需要配置。成员可以改间隔或关闭。</p>}
      {on && st?.skipped && <p className="pf-pb pf-form-error pf-small" role="status">最近一次没能开始：{st.skipped.reason}。一小时后自动再试。</p>}
      {canApprove ? <div className="pf-pb pf-mon-tools">
        <select className="pv-select" aria-label="监控间隔" value={interval} onChange={e => setIntervalHours(Number(e.target.value))}>{perfMonitorIntervals.map(h => <option key={h} value={h}>每 {h} 小时</option>)}</select>
        {on ? <>{interval !== mon!.intervalHours && <Button variant="outline" size="sm" disabled={busy} onClick={() => save(true)}>改为每 {interval} 小时</Button>}
          <Button variant="outline" size="sm" disabled={busy} onClick={() => save(false)}><CirclePause aria-hidden />关闭</Button></>
          : <Button size="sm" disabled={busy} onClick={() => save(true)}><CirclePlay aria-hidden />开启监控</Button>}
      </div> : <p className="pf-pb pv-mute pf-small">开启或关闭需要项目成员本人操作。</p>}
      {error && <p className="pf-pb pf-form-error" role="alert">{error}</p>}
    </section>
    <section className="pf-p"><Head title="达标保持" cc={`近 ${span} 次`} />
      <div className="pf-pb">{perfCategories.filter(c => b.apis.some(a => a.c === c.key)).map(c => {
        const v = hold(b, c.key, span), from = b.cols.length - span;
        return <div key={c.key} className="pv-hold"><span>{c.name}</span><div className="pv-weeks">{v.map((x, i) => <i key={i} data-v={x} title={md(b.cols[from + i]?.at)} />)}</div>
          <span className="pv-num">{v.every(x => x === 'none') ? '—' : `${v.filter(x => x === 'ok').length}/${v.filter(x => x !== 'none').length}`}</span></div>;
      })}
      <div className="pf-leg"><span><i data-v="ok" />守住</span><span><i data-v="warn" />越线后恢复</span><span><i data-v="bad" />持续越线</span></div></div>
    </section>
  </>;
  return <Frame t1={t1} rail={rail}>
    {cur ? <section className="pf-p span-24">
      <Head title={`发布后验证 · ${cur.label}`} cc={<>{cur.sha && <span className="pv-mono">{cur.sha}</span>}{cur.sha ? ' · ' : ''}{hm(cur.at)}</>}>
        <span className="pf-ct"><Gly s="ok" /><b>{cur.pass}</b></span><span className="pf-ct"><Gly s="bad" /><b>{cur.rows.length - cur.pass}</b></span></Head>
      <div className="pf-rel-h"><span /><span>接口</span><span>空心 = 发布前，实心 = 发布后 L3</span><span>耗时</span><span>倍数</span><span /></div>
      <div className="pf-rels">{cur.rows.map(r => {
        const x2 = r.pre / r.api.th, x3 = r.post / r.api.th, t = tone(x3);
        return <button type="button" key={r.api.key} className="pf-rel" data-t={x3 <= 1 ? 'ok' : 'bad'} onClick={() => onOpen(r.api.key)}>
          <span className="m">{r.api.m}</span><span className="nm">{r.api.p}</span>
          <span className="tk" style={{ ['--std' as string]: `${lpos(1, b.axis).toFixed(1)}%` }}><b style={{ left: `${lpos(1, b.axis).toFixed(1)}%` }} /><em style={{ left: `${lpos(x2, b.axis).toFixed(1)}%` }} /><i data-t={t} style={{ left: `${lpos(x3, b.axis).toFixed(1)}%` }} /></span>
          <span className="v">{fmtMs(r.pre)} → <b>{fmtMs(r.post)}</b></span><b className="pv-x" data-tone={t}>{fx(x3)}</b><Gly s={x3 <= 1 ? 'ok' : 'bad'} /></button>;
      })}</div>
    </section> : <section className="pf-p span-24"><Head title="发布后验证" />
      <p className="pf-pb pv-mute">默认分支还没有发布后的复测。发布后在默认分支上点「CDS 复测」，结果记为 L3，这里会逐个对比发布前后。</p></section>}
    <section className="pf-p span-24"><Head title="偏离标准" cc={dr.length ? `${dr.length} 个 · 曾经达标、现在越线` : '没有偏离'} />
      {dr.length ? <div className="pf-drifts">{dr.map(d => <div key={d.api.key} className="pf-drift" role="button" tabIndex={0} onClick={() => onOpen(d.api.key)}>
        <div className="a"><Gly s="bad" /><span className="nm">{d.api.m} {d.api.p}</span>{d.cause && <small>{d.cause}</small>}</div>
        <div className="s"><Spark series={d.series} /></div>
        <div className="n"><b className="pv-x" data-tone="bad">{fx(d.series.at(-1))}</b><span>{md(d.first)} 起 · 连续 {d.runs} 次</span></div>
        <span className="cds-status-pill" data-tone={d.inRound ? 'info' : 'warn'}><i />{d.inRound ? '已在本轮优化中' : '待认领'}</span>
      </div>)}</div> : <p className="pf-pb pv-mute">发布后和持续监控里，没有曾经达标后又越线的接口。</p>}
    </section>
    {rels.length > 0 && <section className="pf-p span-24"><Head title="发布记录" cc="每次发布后按 L3 复测改过的接口 · 灰色为发布前已超标" />
      <div className="pf-rls">{rels.map((r, i) => <div key={r.col} data-cur={String(i === rels.length - 1)}>
        <span className="v">{r.label}</span><span className="d">{md(r.at)}</span>
        {r.rows.length <= 14 ? <span className="dots">{r.rows.map((x, q) => <i key={q} data-t={x.post <= x.api.th ? 'ok' : x.pre <= x.api.th ? 'bad' : 'none'} />)}</span>
          : <span className="bar" title={`${r.pass} 达标 · ${r.rows.length - r.pass - r.regressed} 发布前已超标 · ${r.regressed} 回退`}>
            <i data-t="ok" style={{ flex: r.pass }} /><i data-t="none" style={{ flex: r.rows.length - r.pass - r.regressed }} /><i data-t="bad" style={{ flex: r.regressed }} /></span>}
        <b>{r.pass} / {r.rows.length}</b>
        <small>{r.regressed ? <span className="pv-t-bad">{r.regressed} 个回退</span> : <span className="pv-t-ok">全部保持</span>}{!r.scoped && <span className="pv-mute"> · 期间未登记优化，复测全部</span>}</small></div>)}</div>
    </section>}
  </Frame>;
}

/* ---------- 接口档案 ---------- */
export function DossierView({ b, a, t1, groups, onBack }: { b: Board; a: Api; t1: ReactNode; groups: RoundGroup[]; onBack: () => void }) {
  const c = perfCategory(a.c), r = ratioOf(a), { pts, ladder } = dossier(b, a, groups);
  const W = 1100, H = 300, L = 70, R = 140, T = 30, Bm = 30;
  const maxV = Math.max(c.thresholdMs * 1.2, ...pts.map(p => p.v), a.self ?? 0) * 1.1;
  const x = (i: number) => pts.length === 1 ? (L + W - R) / 2 : L + 40 + i * (W - L - R - 80) / (pts.length - 1);
  const y = (v: number) => T + (1 - v / maxV) * (H - T - Bm);
  const pill = (st: ReturnType<typeof statusOf>) => st === 'warn' ? ['分类待裁决', 'warn'] : st === 'none' ? ['仅自报 · 待复测', 'info'] : st === 'ok' ? ['达标', 'ok'] : ['超标', 'bad'];
  const [pl, pt] = pill(statusOf(a));
  const mrows = b.cols.flatMap((s, i) => a.h?.[i] != null ? [{ label: s.label, lv: s.level, v: a.h[i]!, actor: s.actor, at: s.at, n: i === b.NOW ? a.n : undefined, counted: true }] : []).reverse();
  if (a.self !== undefined && a.e.self) mrows.unshift({ label: `${md(a.e.self.at)} 智能体自报`, lv: 1, v: a.self, actor: '智能体本地', at: a.e.self.at, n: a.e.self.n, counted: false });
  const cur = a.e.current;
  const rounds = groups.flatMap(g => g.items.filter(it => it.api === a).map(it => ({ g, it })));
  const t2 = <><button type="button" className="pv-back" onClick={onBack}><IcoBack />概览</button><span className="pf-crumb pv-mono">{a.m} {a.p}</span></>;
  const rail = <>
    <section className="pf-p"><Head title="分位" cc={cur ? `n=${cur.n}` : undefined} />
      {cur ? <div className="pf-pb"><div className="pf-pct">{(['p50', 'p75', 'p95'] as const).map(k => {
        const v = cur[k], rr = v / c.thresholdMs;
        return <div key={k} data-main={String(k === 'p75')}><span>{k.toUpperCase()}</span><span className="tr" style={{ ['--std' as string]: `${lpos(1, b.axis).toFixed(1)}%` }}><b style={{ left: `${lpos(1, b.axis).toFixed(1)}%` }} /><i data-t={tone(rr)} style={{ left: `${lpos(rr, b.axis).toFixed(1)}%` }} /></span><strong>{fmtMs(v)}</strong></div>;
      })}</div><p className="pv-mute pf-small">达标按 P75 判；P95 远高于 P75 时，说明有少量请求特别慢。{cur.failed ? ` 本次有 ${cur.failed} 次请求失败，未计入。` : ''}</p></div>
        : <p className="pf-pb pv-mute">还没有 CDS 复测，分位要等第一次计入的测量。</p>}
    </section>
    <section className="pf-p"><Head title="代码与页面" />
      <div className="pf-pb"><Chain rows={codeChain(a)} />{rounds.map(({ g, it }) => <p key={g.no} className="pf-plan"><b>第 {g.no} 轮</b>{it.round.title}{it.round.change ? `：${it.round.change}` : ''}</p>)}
        {a.e.note && <p className="pf-plan"><b>说明</b>{a.e.note}</p>}</div>
    </section>
  </>;
  return <Frame t1={t1} t2={t2} rail={rail}>
    <section className="pf-p span-24 pf-apih">
      <div className="pf-apih-b"><div className="l"><span className="m">{a.m}</span><h2 className="pv-mono">{a.p}</h2>
        <div className="meta"><span className="cds-status-pill" data-tone={pt}><i />{pl}</span><span>{c.name} · P75 ≤ {fmtMs(c.thresholdMs)}</span></div></div>
        <div className="r"><strong className="pv-x" data-tone={counted(a) ? tone(r) : ''}>{fx(r)}</strong><span>{fmtMs(valueOf(a))}</span></div></div>
      <div className="pf-trust">{ladder.map(l => {
        const rr = l.v !== undefined ? l.v / c.thresholdMs : undefined;
        return <div key={l.lv} data-counted={String(l.counted)} data-current={String(l.lv === a.lv)}><Lv lv={l.lv} />
          <strong>{l.v !== undefined ? <><span className="pv-x" data-tone={l.counted ? tone(rr) : ''}>{fmtMs(l.v)}</span><small>{fx(rr)}</small></> : <span className="pv-mute">—</span>}</strong>
          <p>{l.note}{l.lv === 1 && l.v !== undefined && a.v !== undefined ? <> · <span className="pv-t-warn">不计入</span></> : null}</p></div>;
      })}</div>
    </section>
    {pts.length > 0 && <section className="pf-p span-24 pf-chart-p"><Head title={pts.some(p => p.label.startsWith('第 ')) ? '逐轮逼近标准' : '历次计入的测量'} cc={`${pts.length} 次`} />
      <div className="pf-pb"><svg className="pf-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label="各轮实测与标准">
        <rect x={L} y={T} width={W - L - R} height={Math.max(0, y(c.thresholdMs) - T)} fill="hsl(var(--bad) / 0.07)" />
        {[0, 0.5, 1].map(f => <g key={f}><line x1={L} x2={W - R} y1={y(maxV * f)} y2={y(maxV * f)} stroke="hsl(var(--hairline))" /><text x={L - 8} y={y(maxV * f) + 4} textAnchor="end" className="pf-ax">{fmtMs(Math.round(maxV * f))}</text></g>)}
        <line x1={L} x2={W - R} y1={y(c.thresholdMs)} y2={y(c.thresholdMs)} stroke="hsl(var(--foreground))" strokeWidth="2" />
        <rect x={W - R + 8} y={y(c.thresholdMs) - 11} width="96" height="22" rx="11" fill="hsl(var(--foreground))" />
        <text x={W - R + 56} y={y(c.thresholdMs) + 4} textAnchor="middle" className="pf-pill">标准 {fmtMs(c.thresholdMs)}</text>
        <path d={`M${x(0)},${y(0)} ${pts.map((p, i) => `L${x(i)},${y(p.v)}`).join(' ')} L${x(pts.length - 1)},${y(0)}Z`} fill="hsl(var(--info) / 0.1)" />
        <polyline points={pts.map((p, i) => `${x(i)},${y(p.v)}`).join(' ')} fill="none" stroke="hsl(var(--info))" strokeWidth="2.5" />
        {pts.map((p, i) => {
          /* 点多时只给首末与最高最低标数值、日期隔几个标一次，避免文字叠在一起 */
          const dense = pts.length > 6, vs = pts.map(q => q.v), every = Math.ceil(pts.length / 7);
          const showV = !dense || i === 0 || i === pts.length - 1 || p.v === Math.max(...vs) || p.v === Math.min(...vs);
          const showX = !dense || i % every === 0 || i === pts.length - 1;
          const t = tone(p.v / c.thresholdMs), col = `hsl(var(--${t === 'ok' ? 'ok' : t === 'warn' ? 'warn' : 'bad'}))`;
          return <g key={i}><circle cx={x(i)} cy={y(p.v)} r="6" fill={col} stroke="hsl(var(--surface-raised))" strokeWidth="2" />{p.lv >= 3 && <circle cx={x(i)} cy={y(p.v)} r="10" fill="none" stroke={col} />}
            {showV && <text x={x(i)} y={y(p.v) - 16} textAnchor="middle" className="pf-cv">{fmtMs(p.v)}</text>}{showX && <text x={x(i)} y={H - 8} textAnchor="middle" className="pf-ax">{p.label}</text>}</g>;
        })}
        {a.self !== undefined && a.v !== undefined && <g><line x1={x(pts.length - 1)} x2={x(pts.length - 1)} y1={y(a.v)} y2={y(a.self)} stroke="hsl(var(--muted-foreground))" strokeDasharray="3 3" />
          <circle cx={x(pts.length - 1)} cy={y(a.self)} r="6" fill="hsl(var(--surface-raised))" stroke="hsl(var(--muted-foreground))" strokeWidth="1.5" strokeDasharray="2 1.5" />
          <text x={x(pts.length - 1) + 12} y={y(a.self) + 4} className="pf-ax">自报 {fmtMs(a.self)} 不计入</text></g>}
      </svg></div></section>}
    <section className="pf-p span-24"><Head title="测量记录" cc="每次实测都留档 · L2 起计入" />
      <div className="pf-mt"><div className="hd"><span>测量</span><span>等级</span><span>P75</span><span>相对标准</span><span>样本</span><span>测量方</span><span>时间</span><span>计入</span></div>
        {mrows.map((m, i) => {
          const rr = m.v / c.thresholdMs;
          return <div key={i} data-counted={String(m.counted)}><span>{m.label}</span><span><Lv lv={m.lv} /></span><b className="pv-x" data-tone={m.counted ? tone(rr) : ''}>{fmtMs(m.v)}</b>
            <span className="br"><i data-t={!m.counted ? 'none' : rr <= 1 ? 'ok' : 'bad'} style={{ width: `${Math.min(100, rr / 4 * 100).toFixed(1)}%` }} /><u /><em>{fx(rr)}</em></span>
            <span className="pv-mono">{m.n ?? '—'}</span><span>{m.actor}</span><span>{hm(m.at)}</span>
            <span>{m.counted ? <><Gly s="ok" />计入</> : <span className="pv-t-warn">不计入</span>}</span></div>;
        })}
        {!mrows.length && <p className="pf-pb pv-mute">还没有测量记录。</p>}</div>
    </section>
  </Frame>;
}
