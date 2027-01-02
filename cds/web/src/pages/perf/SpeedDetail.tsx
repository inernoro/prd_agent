import { useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { apiRequest } from '@/lib/api';
import { CARRY_DAYS, CURVE_DAYS, MIN_SAMPLES, NOW_SAMPLES, REFRESH_MINUTES, fmtBytes, fmtDay, fmtMs, speedKinds, speedKindName, type SpeedDetail, type SpeedItem } from '../../../../src/shared/speed';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { TimeCurve } from './SpeedChart';
import { clock, fasterBy, fmtVisitsCount, impactOf, nameOf, overText } from './speed-view';
import { Pips } from './SpeedRows';

/** 点开一个接口：慢了多少、为什么慢、改完影响哪些指标、何时看到效果、一键交给智能体。 */
export function SpeedDetailDialog({ projectId, projectName, scope, globalScope, endpoint, reload, onClose, onChanged }: {
  projectId: string;
  projectName: string;
  /** 当前页面的范围，用来算改好它能带动多少。 */
  scope: { name: string; items: readonly SpeedItem[] };
  /** 全局范围（在项目内钻取时同时展示对全局达标率的带动）。 */
  globalScope?: { name: string; items: readonly SpeedItem[] };
  endpoint: string;
  reload: number;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [saved, setSaved] = useState(0);
  const base = `/api/projects/${encodeURIComponent(projectId)}/speed`;
  const { data, error } = usePlanningRead<SpeedDetail>(`${base}/endpoint?key=${encodeURIComponent(endpoint)}`, `${reload}.${saved}`);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState('');
  const n = nameOf(endpoint);
  const item = data?.item;
  const m = data?.metrics;

  async function copy() {
    try { await navigator.clipboard.writeText(data!.brief); setCopied(true); setFailed(''); window.setTimeout(() => setCopied(false), 2500); }
    catch { setFailed('浏览器不允许复制，请允许剪贴板后再试'); }
  }
  async function setKind(kind: string) {
    setFailed('');
    try { await apiRequest(`${base}/kind`, { method: 'PUT', body: { key: endpoint, kind: kind === data?.autoKind ? null : kind }, retryTransient: false }); setSaved(v => v + 1); onChanged(); }
    catch (e) { setFailed(e instanceof Error ? e.message : '没有保存，请重试'); }
  }

  const impacts = item?.state === 'slow' ? impactOf(item, scope, globalScope) : [];

  return <Dialog open onOpenChange={v => { if (!v) onClose(); }}>
    <DialogContent className="sp-dialog" frame style={{ width: '55rem', maxWidth: '55rem' }}>
      <div className="sp-d-head">
        <DialogTitle asChild><h2><code>{n.path}</code></h2></DialogTitle>
        <DialogDescription>{[projectName, n.tag, item ? `标准 ${fmtMs(item.std)}` : ''].filter(Boolean).join(' · ') || '接口耗时'}</DialogDescription>
      </div>
      <div className="sp-d-body">
        {error && <p className="sp-error" role="alert">{error}</p>}
        {!data && !error && <LoadingBlock label="正在读取这个接口的耗时与慢因" />}
        {item && data && <>
          <div className="sp-d-now" data-state={item.state}>
            {item.was !== undefined && <><s>{fmtMs(item.was)}</s><span aria-hidden>→</span></>}
            <strong>{item.state === 'few' ? '访问太少' : fmtMs(item.now.p75)}</strong>
            {item.state === 'slow' && <em>{overText(item.now.p75 / item.std)}</em>}
            {item.state === 'fixed' && <em>快了 {fasterBy(item)}%{item.since ? `，${fmtDay(item.since)}起达标` : ''}</em>}
            {item.state === 'ok' && <em className="sp-ok-tag">达标中</em>}
            <label>{data.canEdit ? <select className="cds-bl-fill" aria-label="归到哪类标准" value={item.kind} onChange={e => void setKind(e.target.value)}>
              {speedKinds.map(k => <option key={k.kind} value={k.kind}>{k.name}{k.kind === data.autoKind ? '（自动）' : ''}</option>)}</select> : speedKindName(item.kind)}
            </label>
          </div>

          {item.state !== 'few' && <dl className="sp-d-metrics">
            <div><dt>中位 P50</dt><dd>{fmtMs(item.now.p50)}</dd></div>
            <div><dt>判定 P75</dt><dd data-bad={item.now.p75 > item.std || undefined}>{fmtMs(item.now.p75)}</dd></div>
            <div><dt>尾部 P95</dt><dd>{fmtMs(item.now.p95)}</dd></div>
            <div><dt>近 30 天访问</dt><dd>{fmtVisitsCount(m?.visits30d ?? item.visits30d ?? item.now.n)}</dd></div>
            {m && m.errorRate > 0 && <div><dt>5xx 报错率</dt><dd data-bad={m.errorRate >= 5 || undefined}>{m.errorRate}%</dd></div>}
            {m?.avgBytes && <div><dt>平均响应体</dt><dd>{fmtBytes(m.avgBytes)}</dd></div>}
            {m?.page && <>
              <div><dt>首字节 TTFB</dt><dd>{fmtMs(m.page.avgTtfb)}</dd></div>
              <div><dt>首屏下载</dt><dd>{fmtBytes(m.page.avgKb * 1024)} · {m.page.avgReqs} 请求</dd></div>
            </>}
          </dl>}

          {data.days.filter(d => d.r).length > 1 ? <TimeCurve days={data.days} std={item.std} slow={item.state === 'slow'} /> : item.state !== 'few' && <Gauge now={item.now.p75} std={item.std} />}

          {data.findings.length > 0 && <section className="sp-why">
            <h3>为什么慢 · 先查什么</h3>
            <ol>{data.findings.map(f => <li key={f.fact}><b>{f.fact}</b><span>{f.todo}</span></li>)}</ol>
          </section>}

          {(item.state === 'slow' || item.state === 'fixed') && <section className="sp-verify-box">
            <h3>{item.state === 'fixed' ? '已验证生效 · 优化结果说明' : '改完后的影响与验证预期'}</h3>
            {impacts.length > 0 && <div className="sp-impact">
              <small>改到标准以内后，将带动以下达标率</small>
              <ul>{impacts.map(i => <li key={i.name}><span>{i.name}</span><b>{i.from}%</b><i aria-hidden>→</i><strong>{i.to}%</strong></li>)}</ul>
            </div>}
            {item.state === 'fixed' && item.was !== undefined && <p className="sp-fixed-note">
              已从 <b>{fmtMs(item.was)}</b> 优化至 <b>{fmtMs(item.now.p75)}</b>（提速 <b>{fasterBy(item)}%</b>），已自动计入「{speedKindName(item.kind)}」与「{scope.name}」的当前达标率与 {CURVE_DAYS} 天提升曲线。
            </p>}
            <dl>
              <div>
                <dt>什么时候看到效果</dt>
                <dd>{item.pending
                  ? <><Pips seen={item.pending.seen} />{item.pending.branch} 新版本 {clock(item.pending.at)} 上线，已收 {item.pending.seen}/{MIN_SAMPLES} 次，再有 {Math.max(1, MIN_SAMPLES - item.pending.seen)} 次真实访问后约 {REFRESH_MINUTES} 分钟更新</>
                  : `分支部署后产生满 ${MIN_SAMPLES} 次真实访问，约 ${REFRESH_MINUTES} 分钟刷新分支读数；合并主分支承接流量后自动转入「已改好」。`}</dd>
              </div>
              <div>
                <dt>效果怎么展示</dt>
                <dd>上方耗时曲线回落到标准虚线以下 → 自动移入「已改好」灰绿前后对比榜 → 拉升系统与全局 {CURVE_DAYS} 天提升曲线。</dd>
              </div>
              <div>
                <dt>统计周期</dt>
                <dd>P75 判定（每 4 次有 1 次超标即慢）；当前值取近 2 天最近 {NOW_SAMPLES} 次访问；日曲线北京时间 00:00 切点留 {CURVE_DAYS} 天；{CARRY_DAYS} 天无访问退出活跃统计。</dd>
              </div>
            </dl>
          </section>}

          {data.branches.length > 0 && <section className="sp-branches">
            <h3>各分支实测（当前版本）</h3>
            <ul>{data.branches.map(b => <li key={b.branch} data-slow={b.p75 > item.std}>
              <span title={b.branch}>{b.branch}</span>
              <b>{fmtMs(b.p75)}</b>
              <small>{b.fresh === undefined ? `${b.n} 次` : <><Pips seen={b.fresh} />{b.fresh}/{MIN_SAMPLES}</>}</small>
            </li>)}</ul>
          </section>}
        </>}
      </div>
      {item?.state === 'slow' && <div className="sp-d-foot">
        <span>{failed || (item.pending ? `${item.pending.branch} 新版本正等待第 ${item.pending.seen + 1}–${MIN_SAMPLES} 次真实访问` : `可复制完整上下文给智能体，支持 cdscli speed verify 自动核验`)}</span>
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
    <small>有两天的访问后，这里会自动变成 30 天耗时走势曲线</small>
  </div>;
}
