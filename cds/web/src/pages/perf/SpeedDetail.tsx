import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { apiRequest } from '@/lib/api';
import { MIN_SAMPLES, fmtDay, fmtMs, speedKinds, speedKindName, type SpeedDetail, type SpeedItem } from '../../../../src/shared/speed';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { TimeCurve } from './SpeedChart';
import { clock, fasterBy, impactOf, nameOf, overText } from './speed-view';
import { Pips } from './SpeedRows';

/** 点开一个接口：慢了多少、什么时候开始、先改什么、交给谁改。 */
export function SpeedDetailDialog({ projectId, projectName, scope, endpoint, reload, onClose, onChanged }: {
  projectId: string; projectName: string; /** 当前页面的范围，用来算改好它能带动多少。 */ scope: { name: string; items: readonly SpeedItem[] }; endpoint: string; reload: number; onClose: () => void; onChanged: () => void;
}) {
  const [saved, setSaved] = useState(0);
  const base = `/api/projects/${encodeURIComponent(projectId)}/speed`;
  const { data, error } = usePlanningRead<SpeedDetail>(`${base}/endpoint?key=${encodeURIComponent(endpoint)}`, `${reload}.${saved}`);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState('');
  const n = nameOf(endpoint);
  const item = data?.item;

  async function copy() {
    try { await navigator.clipboard.writeText(data!.brief); setCopied(true); setFailed(''); window.setTimeout(() => setCopied(false), 2500); }
    catch { setFailed('浏览器不允许复制，请允许剪贴板后再试'); }
  }
  async function setKind(kind: string) {
    setFailed('');
    try { await apiRequest(`${base}/kind`, { method: 'PUT', body: { key: endpoint, kind: kind === data?.autoKind ? null : kind }, retryTransient: false }); setSaved(v => v + 1); onChanged(); }
    catch (e) { setFailed(e instanceof Error ? e.message : '没有保存，请重试'); }
  }

  return <Dialog open onOpenChange={v => { if (!v) onClose(); }}>
    <DialogContent className="sp-dialog" frame style={{ width: '53rem', maxWidth: '53rem' }}>
      <div className="sp-d-head">
        <DialogTitle asChild><h2><code>{n.path}</code></h2></DialogTitle>
        <DialogDescription>{[projectName, n.tag].filter(Boolean).join(' · ') || '接口耗时'}</DialogDescription>
      </div>
      <div className="sp-d-body">
        {error && <p className="sp-error" role="alert">{error}</p>}
        {!data && !error && <LoadingBlock label="正在读取这个接口" />}
        {item && data && <>
          <div className="sp-d-now" data-state={item.state}>
            {item.was !== undefined && <><s>{fmtMs(item.was)}</s><span aria-hidden>→</span></>}
            <strong>{item.state === 'few' ? '访问太少' : fmtMs(item.now.p75)}</strong>
            {item.state === 'slow' && <em>{overText(item.now.p75 / item.std)}</em>}
            {item.state === 'fixed' && <em>快了 {fasterBy(item)}%{item.since ? `，${fmtDay(item.since)}改好` : ''}</em>}
            <label>{data.canEdit ? <select aria-label="归到哪类标准" value={item.kind} onChange={e => void setKind(e.target.value)}>
              {speedKinds.map(k => <option key={k.kind} value={k.kind}>{k.name}{k.kind === data.autoKind ? '（自动）' : ''}</option>)}</select> : speedKindName(item.kind)}
              {item.state === 'few' && <span>标准 {fmtMs(item.std)}</span>}</label>
          </div>
          {data.days.filter(d => d.r).length > 1 ? <TimeCurve days={data.days} std={item.std} slow={item.state === 'slow'} /> : item.state !== 'few' && <Gauge now={item.now.p75} std={item.std} />}
          {data.findings.length > 0 && <section className="sp-why"><h3>慢在哪</h3><ol>{data.findings.map(f => <li key={f.fact}><b>{f.fact}</b><span>{f.todo}</span></li>)}</ol></section>}
          {item.state === 'slow' && <section className="sp-impact"><h3>改好后的达标率</h3><ul>{impactOf(item, scope).map(i => <li key={i.name}>
            <span>{i.name}</span><b>{i.from}%</b><i aria-hidden>→</i><strong>{i.to}%</strong></li>)}</ul></section>}
          {data.branches.length > 1 && <section className="sp-branches"><h3>各分支现在</h3><ul>{data.branches.map(b => <li key={b.branch} data-slow={b.p75 > item.std}>
            <span title={b.branch}>{b.branch}</span><b>{fmtMs(b.p75)}</b><small>{b.fresh === undefined ? `${b.n} 次` : <Pips seen={b.fresh} />}</small></li>)}</ul></section>}
        </>}
      </div>
      {item?.state === 'slow' && <div className="sp-d-foot">
        <span>{failed || (item.pending ? <><Pips seen={item.pending.seen} />{item.pending.branch} 的新版本 {clock(item.pending.at)} 上线，再有 {MIN_SAMPLES - item.pending.seen} 次访问就出新结果</>
          : `改完部署，新版本有 ${MIN_SAMPLES} 次访问后，约 1 分钟这里就更新`)}</span>
        <Button onClick={() => void copy()}>{copied ? <Check aria-hidden /> : <Copy aria-hidden />}{copied ? '已复制，粘贴给智能体' : '交给智能体改'}</Button>
      </div>}
      {item && item.state !== 'slow' && failed && <div className="sp-d-foot"><span role="alert">{failed}</span></div>}
    </DialogContent>
  </Dialog>;
}

/** 只有一天数据时画不成曲线，先画一把尺：标准以内是一段，超出的是另一段。 */
function Gauge({ now, std }: { now: number; std: number }) {
  const max = Math.max(now, std), at = std / max * 100;
  return <div className="sp-gauge" role="img" aria-label={`现在 ${fmtMs(now)}，标准 ${fmtMs(std)}`}>
    <span className="sp-gauge-std" data-edge={at > 80 ? 'end' : at < 15 ? 'start' : undefined} style={{ left: `${at}%` }}>标准 {fmtMs(std)}</span>
    <div><i style={{ width: `${Math.min(now, std) / max * 100}%` }} />{now > std && <b style={{ left: `${at}%` }} />}<u style={{ left: `${at}%` }} /></div>
    <small>有两天的访问后，这里会变成曲线</small>
  </div>;
}
