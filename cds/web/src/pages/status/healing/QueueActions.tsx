import { ArrowRight } from 'lucide-react';
import { ActionSteps, DecisionPanel } from './StartupActions';
import { decision, elapsed, job, type Snapshot } from './followup';
import { span, type Tone } from './startup';

export function QueueActions({ data, inspect }: { data: Snapshot; inspect(): void }) {
  const { at, phase } = data;
  const { since, warned, ended, closed, samples } = job;
  const first = samples[1].at;
  const [tone, name, headline, number, unit, detail] = decision(data);
  const finished = at >= ended;
  const rows: [string, string, number, Tone][] = [
    ['服务入队', '开始计时', since, 'signal'],
    ['首次采到内存不足', '+' + elapsed(first) + ' 秒', first, 'warn'],
    ['预警写入本地账本', '+' + elapsed(warned) + ' 秒', warned, 'warn'],
    ['本单退出内存队列', '等待验证', samples.at(-4)!.at, 'signal'],
    ['队列连续复核通过', '预警结束', closed, 'signal'],
    ['核对原部署单', '已完成', ended, 'ok'],
  ];
  return <>
    <DecisionPanel cue={{ tone, name, headline, number, unit, detail }} phase={phase}
      finished={finished} source="同日另一笔部署" labels={['感知预警', '原队列调度', '核对原单']} />
    <ActionSteps at={at} rows={rows} title="从排队到部署完成" note="北京时间" />
    <button className="st-summary" onClick={inspect}>
      <div><span>入队至预警</span><b>{at < warned ? '计时中' : elapsed(warned) + ' 秒'}</b></div>
      <div><span>{finished ? '入队至完成' : '入队后已过'}</span><b>{span(at - since)}</b></div>
      <ArrowRight />
    </button>
  </>;
}
