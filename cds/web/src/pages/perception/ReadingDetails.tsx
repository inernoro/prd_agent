import { Play, RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { channels, fmt, lead, roles, seconds, services, time } from './story';
import type { Inspection, SignalPlayer } from './player';
import type { Network } from './replayNetwork';

export function describeSample(model: Network, panel: Inspection) {
  const { index, at, signal, gap } = panel;
  const { samples, deployment } = model;
  const row = samples[index];
  const hasSample = at >= row.at && !gap;
  const done = at >= deployment.ended;
  const result =
    deployment.mode === 'timeout' ? '内存等待超时' : deployment.mode === 'resume' ? '原部署已运行' : '镜像核验失败';
  const svc = roles(row.mask)
    .map((i) => services[i])
    .join('、');
  const rows: [string, string][] = [];
  if (at >= deployment.since) rows.push(['入队时间', time(deployment.since, true)]);
  if (gap) rows.push(['上次记录', time(row.at, true)], ['下次记录', time(samples[index + 1].at, true)]);
  if (hasSample) {
    if (at !== row.at) rows.push(['最近采样', time(row.at, true)]);
    rows.push(['预算内可用', row.free === null ? '未取得' : fmt(row.free) + ' MB']);
    rows.push(['启动门槛', row.need === null ? '本单未排队' : fmt(row.need) + ' MB']);
    if (row.free !== null && row.need !== null && row.need > row.free)
      rows.push(['启动缺口', fmt(row.need - row.free) + ' MB']);
    rows.push([at > row.at ? '采样时在队' : '在队服务', svc || '无'], ['其他部署', row.other + ' 项']);
    if (index > 0 && row.at - samples[index - 1].at > 20000)
      rows.push(['与上次间隔', seconds(row.at - samples[index - 1].at) + ' 秒']);
  }
  rows.push(['受阻确认', at >= deployment.confirmedAt ? time(deployment.confirmedAt, true) : '未确认']);
  if (deployment.mode === 'resume') {
    if (at >= deployment.warned) rows.push(['本地预警', time(deployment.warned, true)]);
    if (at >= deployment.closed) rows.push(['预警关闭', time(deployment.closed, true)]);
  } else {
    if (at >= deployment.declared) rows.push(['持续受阻上限', time(deployment.deadline, true)]);
    if (at >= deployment.firstErrorAt) rows.push(['首次错误', time(deployment.firstErrorAt, true)]);
  }
  if (done) {
    rows.push(['原单结果', result]);
    if (deployment.mode === 'timeout')
      rows.push(['早于原单失败', lead(deployment.ended - deployment.confirmedAt, true)]);
  }

  const title = signal ? channels[signal.ch] : done ? '原单核验' : '采样明细';
  const order = hasSample
    ? '#' + String(index + 1).padStart(3, '0') + ' · ' + samples.length
    : gap
      ? '留存间隔'
      : '尚未采样';
  let reading = '',
    explanation = '';
  if (gap) {
    reading = '区间状态未知';
    explanation = '两次采样之间没有留存记录，不能用之前的读数推断这段时间的状态。';
  } else if (signal) {
    reading = signal.key + '  ' + signal.value;
    explanation = signal.explain;
  } else if (done) {
    reading = result;
    explanation = model.facts[model.facts.length - 1].explain;
  } else if (!hasSample) {
    reading = '等候第一份采样';
    explanation = '已受理启动请求，还没有内存和排队读数。';
  } else if (row.free === null) {
    reading = '内存读数缺失';
    explanation = '没有有效读数，恢复复核从头计次。';
  } else if (row.n) {
    reading = '等待启动内存  ' + row.n + ' 项';
    explanation = '按同一笔部署归组，剔除其他部署正在排队的服务。';
  } else {
    reading = '本单无服务等待';
    explanation = at < deployment.since ? '部署尚未入队。' : '本单已离开等待队列。部署是否成功还需核对原单回执。';
  }
  return { title, order, reading, explanation, rows, done };
}

export function ReadingDetails({ player, panel }: { player: SignalPlayer; panel: Inspection }) {
  const { index, at } = panel;
  const { samples } = player.model;
  const { title, order, reading, explanation, rows, done } = describeSample(player.model, panel);
  return (
    <>
      <h2 id="perception-panel-title">{title}</h2>
      <p className="signal-stamp">
        {time(at, true)}　/　{order}
      </p>
      <strong className="signal-key">{reading}</strong>
      <p className="signal-explanation">{explanation}</p>
      <dl>
        {rows.map(([name, value]) => (
          <div key={name}>
            <dt>{name}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <div className="signal-sample-controls">
        <Button
          size="sm"
          className="cds-bl-fill"
          variant="ghost"
          type="button"
          aria-label="上一份采样"
          disabled={index === 0}
          onClick={() => player.sample(index - 1)}
        >
          上一份
        </Button>
        <input
          aria-label="拖动选择采样"
          type="range"
          min={0}
          max={samples.length - 1}
          value={index}
          aria-valuetext={'第 ' + (index + 1) + ' 份，' + time(samples[index].at, true)}
          onChange={(e) => player.sample(e.currentTarget.valueAsNumber)}
        />
        <Button
          size="sm"
          className="cds-bl-fill"
          variant="ghost"
          type="button"
          aria-label="下一份采样"
          disabled={index === samples.length - 1}
          onClick={() => player.sample(index + 1)}
        >
          下一份
        </Button>
      </div>
      <Button type="button" className="signal-continue" onClick={() => player.close(true)}>
        {done ? <RotateCcw aria-hidden /> : <Play aria-hidden />}
        {done ? '从头回放' : '从这里继续播放'}
      </Button>
    </>
  );
}
