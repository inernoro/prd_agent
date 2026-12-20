import { useState } from 'react';
import type { MobileStats } from '@/services/contracts/mobile';

export function homeMetrics(stats: MobileStats | null) {
  const daily = stats?.daily ?? [];
  return [
    { label: 'AI 调用', unit: '次', value: stats?.aiCalls, series: daily.map((d) => d.aiCalls) },
    { label: '生图', unit: '张', value: stats?.imageGenerations, series: daily.map((d) => d.imageGenerations) },
    { label: '缺陷', unit: '个', value: stats?.defects, series: daily.map((d) => d.defects) },
    { label: 'Token', unit: 'Token', value: stats?.totalTokens, series: daily.map((d) => d.tokens) },
  ];
}

const compact = new Intl.NumberFormat('en', { notation: 'compact', maximumSignificantDigits: 3 });
export function metricText(value?: number) {
  return value == null ? '--' : compact.format(value);
}

function height(value: number | undefined, max: number, scale: number) {
  return value == null ? 0 : Math.max(2, scale * value / Math.max(1, max));
}

export function MiniBars({ series }: { series: (number | undefined)[] }) {
  const max = Math.max(...series.map((v) => v ?? 0), 0);
  return (
    <span aria-hidden className="mh-bars">
      {series.map((v, i) => <i key={i} style={{ height: height(v, max, 25) }} />)}
    </span>
  );
}

function dayText(date: string) {
  const [, month, day] = date.split('-');
  return `${Number(month)} 月 ${Number(day)} 日`;
}

function dateRange(first: string, last: string) {
  const end = first.slice(0, 7) === last.slice(0, 7) ? `${Number(last.slice(-2))} 日` : dayText(last);
  return `${dayText(first)} – ${end}`;
}

export function StatsDetail({ stats, initial }: { stats: MobileStats; initial: number }) {
  const [index, setIndex] = useState(initial);
  const [day, setDay] = useState<string>();
  const metrics = homeMetrics(stats);
  const metric = metrics[index];
  const daily = stats.daily ?? [];
  const selected = daily.findIndex((item) => item.date === day);
  const max = Math.max(...metric.series.map((v) => v ?? 0), 0);
  const total = selected < 0 ? metric.value : metric.series[selected];
  return (
    <>
      <div className="mh-chips">
        {metrics.map(({ label }, i) => (
          <button type="button" key={label} aria-pressed={index === i} onClick={() => { setIndex(i); setDay(undefined); }}>{label}</button>
        ))}
      </div>
      {daily.length > 0 && <>
        <h3>{dateRange(daily[0].date, daily[daily.length - 1].date)}</h3>
        <div className="mh-block mh-plot" data-metric={index}>
          {daily.map(({ date }, i) => (
            <button key={date} type="button" aria-pressed={selected === i} aria-label={`${dayText(date)}，${metric.series[i] ?? '暂无数据'}`}
              onClick={() => setDay(selected === i ? undefined : date)}>
              {metricText(metric.series[i])}
              <span style={{ height: height(metric.series[i], max, 105) }} />
              <small>{'日一二三四五六'[new Date(date + 'T12:00:00').getDay()]}</small>
            </button>
          ))}
        </div>
      </>}
      <strong className="mh-total" aria-live="polite">
        {selected < 0 ? '7 日合计' : dayText(daily[selected].date)} · {total == null ? '暂无数据' : `${total.toLocaleString()} ${metric.unit}`}
      </strong>
      <p>{!daily.length ? '暂无按日明细。' : selected < 0 ? '点击柱形查看单日用量' : '再次点击选中的柱形查看合计'}</p>
    </>
  );
}
