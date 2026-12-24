import { useMemo, useState } from 'react';
import { ArrowRight, Check, CirclePause, CirclePlay, Plus, Radar } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { perfCategory, perfMonitorIntervals, perfRoundVerdictNames, type PerfRoundVerdict, type PerfRoundView } from '../../../../src/shared/perf';
import { CategoryBars } from './PerfCharts';
import { fx, hours, ms, pct, releaseViews, shortPath, signedPct, when, type PerfProjectView, type PerfRow } from './perf-model';

const verdictTone: Record<PerfRoundVerdict, string | undefined> = { pending: undefined, effective: 'ok', mixed: 'warn', flat: undefined, regressed: 'bad' };
const verdictHint: Record<PerfRoundVerdict, string> = {
  pending: '登记之后还没有 CDS 复测，复测完成后自动判定',
  effective: '登记后的第一次复测里，目标接口变快了',
  mixed: '有的变快、有的变慢，逐项看下面的对比',
  flat: '变化都在 10% 以内，可以视为没有效果',
  regressed: '目标接口变慢了，建议回看这次改动',
};

export function RoundVerdict({ round }: { round: PerfRoundView }) {
  return <span className="pf-chip" data-tone={verdictTone[round.verdict]} title={verdictHint[round.verdict]}>{perfRoundVerdictNames[round.verdict]}</span>;
}

/** 一个接口在这次优化前后的对比，横条长度是变化幅度。 */
function Effect({ effect, view, onPick }: { effect: PerfRoundView['effects'][number]; view: PerfProjectView; onPick: (key: string) => void }) {
  const e = view.endpoints.find(x => x.key === effect.key);
  const threshold = e ? perfCategory(e.category).thresholdMs : undefined;
  const tone = effect.delta === undefined ? undefined : effect.delta <= -0.1 ? 'ok' : effect.delta >= 0.1 ? 'bad' : undefined;
  return <button type="button" className="pf-effect" onClick={() => onPick(effect.key)} disabled={!e} title={effect.key}>
    <span className="pf-mono">{shortPath(e?.path ?? effect.key)}</span>
    {effect.missing ? <small className="pf-muted">接口已不在清单里</small>
      : effect.after === undefined ? <small className="pf-muted">{effect.before !== undefined ? `之前 ${ms(effect.before)}，等待复测` : '没有登记前的计入测量'}</small>
      : <>
        <span className="pf-num pf-effect-ms">{ms(effect.before)}<ArrowRight aria-hidden /><b data-tone={threshold && effect.after <= threshold ? 'ok' : 'bad'}>{ms(effect.after)}</b></span>
        <span className="pf-effect-track" aria-hidden><i data-tone={tone ?? 'none'} style={{ width: `${Math.min(100, Math.abs(effect.delta ?? 0) * 100)}%` }} /></span>
        <b className="pf-effect-delta" data-tone={tone}>{signedPct(effect.delta)}</b>
        {effect.crossed && <span className="pf-chip" data-tone={effect.crossed === 'in' ? 'ok' : 'bad'}>{effect.crossed === 'in' ? '进入标准线' : '跌出标准线'}</span>}
      </>}
  </button>;
}

export function RoundsView({ view, canWrite, onNew, onPick }: { view: PerfProjectView; canWrite: boolean; onNew: () => void; onPick: (key: string) => void }) {
  const rounds = view.rounds.slice().reverse();
  const count = (v: PerfRoundVerdict) => view.rounds.filter(r => r.verdict === v).length;
  return <div className="pf-rounds">
    <section className="pf-card pf-rounds-head">
      <div>
        <h2>优化轮次</h2>
        <p className="pf-muted">每次优化登记「做了什么、针对哪些接口」。是否有效不由登记人填写，由登记之后第一次 CDS 复测自动判定，变化不足 10% 记为无明显变化。</p>
      </div>
      <dl className="pf-rounds-kpis">
        {(['effective', 'mixed', 'regressed', 'flat', 'pending'] as const).map(v => <div key={v} data-tone={count(v) ? verdictTone[v] : undefined}>
          <dt>{perfRoundVerdictNames[v]}</dt><dd>{count(v)}</dd></div>)}
      </dl>
      {canWrite && <button type="button" className="pf-btn pf-btn--primary" onClick={onNew}><Plus aria-hidden />登记优化</button>}
    </section>
    {!rounds.length && <section className="pf-card pf-empty">
      <h2>还没有登记过优化</h2>
      <p>改完代码后点「登记优化」，选上这次针对的接口；再点「CDS 复测」，这里会自动给出前后对比和结论。</p>
      {canWrite && <button type="button" className="pf-btn pf-btn--primary" onClick={onNew}><Plus aria-hidden />登记优化</button>}
    </section>}
    {rounds.map(r => <section className="pf-card pf-round" key={r.id}>
      <header>
        <RoundVerdict round={r} />
        <b>{r.title}</b>
        <span className="pf-muted pf-round-meta">{r.actor.label} · {when(r.at)}{r.branch ? ` · ${r.branch}` : ''}{r.commitSha ? `@${r.commitSha.slice(0, 7)}` : ''}</span>
      </header>
      {r.change && <p className="pf-round-change">{r.change}</p>}
      <div className="pf-round-sum">
        {r.measured ? <span>{r.measured} 个接口有前后对比 · <b data-tone="ok">{r.improved} 变快</b> · <b data-tone={r.worse ? 'bad' : undefined}>{r.worse} 变慢</b></span>
          : <span className="pf-muted">{verdictHint.pending}</span>}
      </div>
      <div className="pf-effects">{r.effects.map(effect => <Effect key={effect.key} effect={effect} view={view} onPick={onPick} />)}</div>
    </section>)}
  </div>;
}

export function RoundDialog({ open, onOpenChange, view, rows, branch, onSaved }: {
  open: boolean; onOpenChange: (open: boolean) => void; view: PerfProjectView; rows: PerfRow[]; branch?: string; onSaved: (message: string) => void;
}) {
  const [title, setTitle] = useState('');
  const [change, setChange] = useState('');
  const [query, setQuery] = useState('');
  const [keys, setKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sorted = useMemo(() => rows.slice().sort((a, b) => (b.now ?? 0) - (a.now ?? 0)), [rows]);
  const shown = sorted.filter(r => !query.trim() || r.e.path.toLowerCase().includes(query.trim().toLowerCase()));
  const over = rows.filter(r => r.tone === 'bad').map(r => r.e.key);
  const toggle = (key: string) => setKeys(k => k.includes(key) ? k.filter(x => x !== key) : [...k, key]);
  async function save() {
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(view.projectId)}/perf/rounds`,
        { method: 'POST', body: { title, change, keys, ...(branch ? { branch } : {}) }, retryTransient: false });
      setTitle(''); setChange(''); setKeys([]); setQuery('');
      onOpenChange(false);
      onSaved(`已登记「${title}」。点「CDS 复测」后会自动判定这次优化是否有效。`);
    } catch (e) { setError(e instanceof Error ? e.message : '登记没有保存'); }
    finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="pf-dialog" style={{ width: 'calc(100vw - 2rem)', maxWidth: '42rem', maxHeight: '88vh', overflowY: 'auto', overscrollBehavior: 'contain' }}>
      <DialogTitle>登记优化</DialogTitle>
      <DialogDescription>写清这次改了什么、针对哪些接口。效果由之后的 CDS 复测自动判定，不需要填数字。</DialogDescription>
      <label className="pf-field"><span>做了什么</span>
        <input className="pf-input" value={title} maxLength={80} onChange={e => setTitle(e.target.value)} placeholder="例如：订单列表加覆盖索引" aria-label="优化标题" /></label>
      <label className="pf-field"><span>改动说明 <small className="pf-muted">可选</small></span>
        <textarea className="pf-textarea pf-textarea--short" value={change} maxLength={600} onChange={e => setChange(e.target.value)}
          placeholder="改了哪里、预期哪些接口变快，方便以后回看" aria-label="改动说明" /></label>
      <div className="pf-field">
        <span>目标接口 <b className="pf-num">{keys.length}</b> <small className="pf-muted">按离标准远近排列</small></span>
        <div className="pf-pick-tools">
          <input className="pf-input" value={query} onChange={e => setQuery(e.target.value)} placeholder="按路径筛选" aria-label="筛选接口" />
          {over.length > 0 && <button type="button" className="pf-btn" onClick={() => setKeys(k => [...new Set([...k, ...over])])}>选中全部超标 {over.length}</button>}
          {keys.length > 0 && <button type="button" className="pf-btn pf-btn--ghost" onClick={() => setKeys([])}>清空</button>}
        </div>
        <ul className="pf-pick" aria-label="目标接口">{shown.map(r => <li key={r.e.key}>
          <label data-checked={keys.includes(r.e.key)}>
            <input type="checkbox" checked={keys.includes(r.e.key)} onChange={() => toggle(r.e.key)} />
            <span className="pf-method">{r.e.method}</span><span className="pf-mono pf-pick-path">{r.e.path}</span>
            <span className="pf-num" data-tone={r.counted ? r.tone : undefined}>{fx(r.now)}</span>
          </label>
        </li>)}</ul>
      </div>
      {branch && <p className="pf-muted pf-small">关联分支 {branch}（当前选中的复测分支）</p>}
      {error && <p className="pf-form-error" role="alert">{error}</p>}
      <div className="pf-dialog-foot">
        <button type="button" className="pf-btn" onClick={() => onOpenChange(false)}>取消</button>
        <button type="button" className="pf-btn pf-btn--primary" disabled={busy || title.trim().length < 2 || !keys.length} onClick={save}>
          <Check aria-hidden />{busy ? '正在保存' : '登记'}</button>
      </div>
    </DialogContent>
  </Dialog>;
}

function MonitorCard({ view, canApprove, onSaved }: { view: PerfProjectView; canApprove: boolean; onSaved: (message: string) => void }) {
  const config = view.monitor;
  const status = view.monitorStatus;
  const [interval, setIntervalHours] = useState<number>(config?.intervalHours ?? 24);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const defaultBranch = view.targets.find(t => t.isDefault)?.branch;
  async function save(enabled: boolean) {
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(view.projectId)}/perf/monitor`, { method: 'PUT', body: { enabled, intervalHours: interval }, retryTransient: false });
      onSaved(enabled ? `已开启持续监控，每 ${interval} 小时复测一次默认分支。` : '已关闭持续监控。');
    } catch (e) { setError(e instanceof Error ? e.message : '设置没有保存'); }
    finally { setBusy(false); }
  }
  const on = Boolean(config?.enabled);
  return <section className="pf-card pf-monitor" data-on={on}>
    <header className="pf-card-h"><h3><Radar aria-hidden />持续监控</h3>
      <span className="pf-chip" data-tone={on ? 'ok' : undefined}>{on ? `每 ${config!.intervalHours} 小时` : '未开启'}</span></header>
    <p className="pf-muted pf-small">开启后，CDS 按间隔对默认分支{defaultBranch ? `（${defaultBranch}）` : ''}复测全部可测接口，结果记为 L4，发布后变慢会直接出现在下面的列表里。</p>
    {on && <dl className="pf-monitor-facts">
      <div><dt>上次</dt><dd>{status?.lastRunAt ? `${when(status.lastRunAt)}（${hours(status.lastRunAt)}）` : '还没有跑过'}</dd></div>
      <div><dt>下次</dt><dd>{status?.nextAt ? (status.nextAt <= Date.now() ? '已到期，5 分钟内开始' : `${when(status.nextAt)}（${hours(status.nextAt)}）`) : '-'}</dd></div>
      <div><dt>设置人</dt><dd>{config!.actor.label} · {when(config!.at)}</dd></div>
    </dl>}
    {on && status?.skipped && <p className="pf-form-error pf-small" role="status">最近一次没能开始：{status.skipped.reason}。一小时后自动再试。</p>}
    {!defaultBranch && <p className="pf-notice pf-small">默认分支现在没有可访问的预览，监控会在它部署完成后开始。</p>}
    {canApprove ? <div className="pf-monitor-tools">
      <select className="pf-select" aria-label="监控间隔" value={interval} onChange={e => setIntervalHours(Number(e.target.value))}>
        {perfMonitorIntervals.map(h => <option key={h} value={h}>每 {h} 小时</option>)}
      </select>
      {on ? <>
        {interval !== config!.intervalHours && <button type="button" className="pf-btn" disabled={busy} onClick={() => save(true)}>改为每 {interval} 小时</button>}
        <button type="button" className="pf-btn" disabled={busy} onClick={() => save(false)}><CirclePause aria-hidden />关闭监控</button>
      </> : <button type="button" className="pf-btn pf-btn--primary" disabled={busy} onClick={() => save(true)}><CirclePlay aria-hidden />开启监控</button>}
    </div> : <p className="pf-muted pf-small">开启或关闭需要项目成员本人操作，智能体不能代办。</p>}
    {error && <p className="pf-form-error" role="alert">{error}</p>}
  </section>;
}

export function ReleasesView({ view, canApprove, onSaved, onPick }: {
  view: PerfProjectView; canApprove: boolean; onSaved: (message: string) => void; onPick: (key: string) => void;
}) {
  const releases = useMemo(() => releaseViews(view), [view]);
  const trend = releases.slice().reverse().map(r => r.rate ?? null);
  const latest = releases[0];
  return <div className="pf-releases">
    <div className="pf-releases-top">
      <section className="pf-card pf-release-trend">
        <header className="pf-card-h"><h3>发布后验证</h3><small>默认分支上的复测（L3）与定时监控（L4），代表用户真正用到的版本</small></header>
        {latest ? <>
          <div className="pf-release-kpi">
            <b>{pct(latest.rate)}</b>
            <span>最近一次 {when(latest.snapshot.at)} · {latest.passing}/{latest.measured} 达标
              {latest.ratePrev !== undefined && latest.rate !== undefined && <> · 上次 {pct(latest.ratePrev)}</>}</span>
          </div>
          <CategoryBars trend={trend} />
          <small className="pf-muted">每根柱是一次发布后验证或监控的达标率，最右是最近一次</small>
        </> : <p className="pf-muted">还没有发布后验证。在工具栏选默认分支（标注「发布后验证」）点「CDS 复测」，或开启持续监控。</p>}
      </section>
      <MonitorCard view={view} canApprove={canApprove} onSaved={onSaved} />
    </div>
    {releases.map(r => <section className="pf-card pf-release" key={r.snapshot.id}>
      <header>
        <span className="pf-level" data-level={r.snapshot.level}>L{r.snapshot.level}</span>
        <b>{r.snapshot.label}</b>
        <span className="pf-muted">{when(r.snapshot.at)}{r.snapshot.commitSha ? ` · @${r.snapshot.commitSha.slice(0, 7)}` : ''} · {r.snapshot.actor}</span>
        <span className="pf-release-rate">
          {r.ratePrev !== undefined && r.rate !== undefined && <span className="pf-num pf-muted">{pct(r.ratePrev)}<ArrowRight aria-hidden /></span>}
          <b className="pf-num">{pct(r.rate)}</b>
          {r.ratePrev !== undefined && r.rate !== undefined && Math.abs(r.rate - r.ratePrev) >= 0.005 &&
            <span className="pf-delta" data-tone={r.rate >= r.ratePrev ? 'ok' : 'bad'}>{r.rate >= r.ratePrev ? '+' : ''}{Math.round((r.rate - r.ratePrev) * 100)} pp</span>}
        </span>
      </header>
      <div className="pf-release-facts">
        <span>{r.measured} 个接口</span>
        <span data-tone={r.newlyIn ? 'ok' : undefined}>新达标 {r.newlyIn}</span>
        <span data-tone={r.newlyOver.length ? 'bad' : undefined}>新超标 {r.newlyOver.length}</span>
        <span data-tone={r.slower.length ? 'bad' : undefined}>变慢 {r.slower.length}</span>
      </div>
      {r.newlyOver.length > 0 && <div className="pf-effects">{r.newlyOver.slice(0, 8).map(o => <button type="button" key={o.key} className="pf-effect" onClick={() => onPick(o.key)} title={o.key}>
        <span className="pf-mono">{shortPath(o.path)}</span>
        <span className="pf-num pf-effect-ms">{ms(o.before)}<ArrowRight aria-hidden /><b data-tone="bad">{ms(o.after)}</b></span>
        <span className="pf-effect-track" aria-hidden><i data-tone="bad" style={{ width: `${Math.min(100, (o.after / o.before - 1) * 100)}%` }} /></span>
        <b className="pf-effect-delta" data-tone="bad">{signedPct(o.after / o.before - 1)}</b>
        <span className="pf-chip" data-tone="bad">跌出标准线 {ms(o.threshold)}</span>
      </button>)}</div>}
      {!r.newlyOver.length && r.slower.length > 0 && <p className="pf-muted pf-small">变慢的接口仍在标准线内：{r.slower.slice(0, 4).map(s => `${shortPath(s.path)} ${signedPct(s.delta)}`).join('，')}</p>}
    </section>)}
  </div>;
}

/** 接口档案里的「相关优化」：这个接口被哪些轮次点名过，各自的前后对比。 */
export function EndpointRounds({ endpointKey, rounds }: { endpointKey: string; rounds: PerfRoundView[] }) {
  const mine = rounds.filter(r => r.keys.includes(endpointKey)).reverse();
  if (!mine.length) return null;
  return <section className="pf-dossier-rounds">
    <b>相关优化</b>
    {mine.map(r => {
      const effect = r.effects.find(e => e.key === endpointKey);
      return <div key={r.id}>
        <RoundVerdict round={r} /><span>{r.title}</span>
        <span className="pf-muted pf-num">{when(r.at)}</span>
        <span className="pf-num">{effect?.after !== undefined ? <>{ms(effect.before)} → <b>{ms(effect.after)}</b> {signedPct(effect.delta)}</> : '等待复测'}</span>
      </div>;
    })}
  </section>;
}
