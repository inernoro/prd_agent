import { useEffect, useRef, useState } from 'react';
import { ArrowRight, ArrowUpRight, Fingerprint, LockKeyhole, X } from 'lucide-react';
import type { StartResult } from '../../../../../src/shared/perception-duty';
import { span, stamp } from './startup';

const time = (ms: number) => stamp(ms) + '.' + String(ms % 1000).padStart(3, '0');
const status = { memory: '启动内存超时', running: '原单完成', failed: '部署失败', cancelled: '部署取消' };
const label = (item: StartResult) => item.reason === 'artifact' ? '本地产物未确认' : status[item.outcome];
const artifactAdvice = '内存等待已结束。核查执行器上的镜像提交、平台和访问权限，不触发内存重试。';
const tone = (item: StartResult) => item.outcome === 'memory' || item.outcome === 'failed' ? 'bad' : 'signal';

export function ClosedDeployment({ item }: { item: StartResult }) {
  const next = {
    memory: '原单已超时。余量回升后，仍需逐单核对重试授权和当前版本。',
    failed: '原单失败，尚不能归因于内存。在部署记录中核对失败原因。',
    cancelled: '原单已取消，保留取消决定，不发起重试。',
    running: '已核对同一笔部署的完成回执。外部入口和业务仍需单独验证。',
  };
  return <section className="st-hero" data-tone={tone(item)}>
    <div className="st-meta"><span>最近核对的部署</span><code>MAP · {stamp(item.ended)}</code></div>
    <div className="st-decision">
      <h2>{label(item)}</h2>
      <div className="st-number"><b>{span(item.ended - item.since)}</b><span>从入队到结束</span></div>
      <p>{item.reason === 'artifact' ? artifactAdvice : next[item.outcome]}</p>
    </div>
  </section>;
}

/** Freeze the clicked result. A later update must not silently replace an open receipt. */
export function RecentResult({ data }: { data: StartResult }) {
  const [look, select] = useState<StartResult>();
  const button = useRef<HTMLButtonElement>(null);
  const close = () => {
    select(undefined);
    button.current?.focus({ preventScroll: true });
  };
  useEffect(() => {
    if (!look) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [look]);
  return <>
    <button ref={button} className="st-summary st-result" data-tone={tone(data)} onClick={() => select(data)}
      aria-label="核对最近一笔原单" aria-expanded={!!look}>
      <div><span>最近核对的原单 · {stamp(data.ended)}</span><b>{label(data)}</b></div>
      <div><span>确认受阻至原单结束</span><b>{span(data.ended - data.confirmedAt)}</b></div>
      <ArrowRight/>
    </button>
    {look && <ResultDetails item={look} close={close}/>}
  </>;
}

export function ResultDetails({ item, close }: { item: StartResult; close(): void }) {
  const { since, first, confirmedAt, last, ended, deadlineAt, firstErrorAt, outcome } = item;
  const diff = deadlineAt && firstErrorAt ? firstErrorAt - deadlineAt : undefined;
  const rows = [
    { label: '服务首次入队', at: since, value: '开始计时' },
    { label: '首次采到缺口', at: first, value: '+' + ((first - since) / 1000).toFixed(3) + ' 秒' },
    { label: '复核同一部署', at: confirmedAt, value: '+' + ((confirmedAt - since) / 1000).toFixed(3) + ' 秒' },
    { label: firstErrorAt ? '首次超时前末次采样' : '最后一次采到受阻', at: last, value: '仍在等待' },
    { label: '最早排队上限', at: deadlineAt, value: '按在队请求计算' },
    { label: '首次超时错误', at: firstErrorAt, value: '服务回执' },
    { label: '原单结束', at: ended, value: label(item) },
  ];
  return <div className="st-drawer st-outcome" aria-label="原单结果核对">
    <div className="st-label"><strong><Fingerprint/>原单结果核对</strong><button autoFocus onClick={close}>返回<X/></button></div>
    <div className="st-hero" data-tone={tone(item)}>
      <div className="st-meta"><span><i/>{label(item)}</span><code>MAP · 已结束的部署</code></div>
      <div className="st-decision">
        <h2>{outcome === 'memory' ? '确认内存不足，早于部署失败' : '确认受阻到原单结束'}</h2>
        <div className="st-number"><b>{span(ended - confirmedAt)}</b></div>
        <p>{diff !== undefined ? '首次超时错误比排队上限' + (diff >= 0 ? '晚 ' : '早 ') + Math.abs(diff) + ' 毫秒。'
          : item.reason === 'artifact' ? artifactAdvice : '按分支、操作和代次核对。'}本次核对只读取部署记录。</p>
      </div>
    </div>
    <div className="st-evidence-list" data-measured>
      {rows.map(row => row.at ? <div key={row.label} data-tone={row.at === ended ? tone(item) : 'signal'}>
        <time>{time(row.at)}</time><span>{row.label}</span><b>{row.value}</b>
      </div> : null)}
    </div>
    <small><LockKeyhole/>同一笔部署 · 北京时间 <ArrowUpRight />与左侧当前队列分开核算</small>
  </div>;
}
