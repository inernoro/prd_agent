import { useEffect, useRef } from 'react';
import { init, type EChartsType } from 'echarts';
import { useDataTheme } from '@/hooks/useDataTheme';
import type { McpCallTrendDto } from '@/services/contracts/mcpConsole';

export function McpCallTrendChart({ trend }: { trend?: McpCallTrendDto }) {
  const theme = useDataTheme();
  const host = useRef<HTMLDivElement>(null);
  const chart = useRef<EChartsType | null>(null);
  const hasTrend = Boolean(trend);

  useEffect(() => {
    if (!hasTrend || !host.current) return;
    const element = host.current;
    const instance = init(element, undefined, { renderer: 'canvas' });
    chart.current = instance;
    const observer = new ResizeObserver(() => {
      if (element.clientWidth > 0) instance.resize();
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      instance.dispose();
      chart.current = null;
    };
  }, [hasTrend]);

  useEffect(() => {
    if (!trend || !chart.current) return;
    const tokens = getComputedStyle(document.documentElement);
    const color = (name: string) => tokens.getPropertyValue(name).trim();
    chart.current.setOption({
      animation: false,
      grid: { left: 32, right: 12, top: 14, bottom: 24 },
      tooltip: { trigger: 'axis', confine: true },
      xAxis: {
        type: 'category',
        boundaryGap: false,
        data: trend.points.map(point => new Date(point.hourUtc).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false })),
        axisLabel: { color: color('--text-muted'), fontSize: 10, hideOverlap: true },
        axisLine: { lineStyle: { color: color('--border-subtle') } },
        axisTick: { show: false },
      },
      yAxis: {
        type: 'value',
        min: 0,
        minInterval: 1,
        axisLabel: { color: color('--text-muted'), fontSize: 10 },
        splitLine: { lineStyle: { color: color('--border-subtle') } },
      },
      series: [{
        name: '工具调用次数',
        type: 'line',
        showSymbol: false,
        data: trend.points.map(point => point.calls),
        lineStyle: { width: 2 },
        itemStyle: { color: color('--accent-primary') },
      }],
    }, { notMerge: true });
  }, [theme, trend]);

  const total = trend?.points.reduce((sum, point) => sum + point.calls, 0);
  return <section className="mcp-call-trend" aria-label="调用频率">
    <header><b>调用频率</b><span>近 24 个小时 · 次/小时 · 当前小时未结束</span>{trend && <span>合计 {total} 次</span>}</header>
    {trend ? <>
      <div ref={host} className="mcp-call-trend-chart" style={{ width: '100%', height: 104 }} />
      <span className="sr-only">{trend.points.map(point => `${point.hourUtc}：${point.calls} 次`).join('；')}</span>
    </> : <p>趋势数据暂不可用，请刷新重试。</p>}
  </section>;
}
