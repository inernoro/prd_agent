import { memo, useMemo, useState } from 'react';
import { Check, ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Filter, List, Pause, Play, RefreshCw, SlidersHorizontal } from 'lucide-react';
import { Dialog, DialogBody, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { DropdownDivider, DropdownItem, DropdownLabel, DropdownMenu } from '@/components/ui/dropdown-menu';
import { DAY_MINUTES, HEALING_SOURCES, type HealingLive, type HealingSource } from '../../../../src/shared/healing';
import { sourcesByKey, number } from './HealingFlow';
import { HealingLanes } from './HealingLanes';
import { HealingDay } from './HealingDay';
import { PulseList, PulseMatrix, PulseMetrics, PulseTrend, hhmmss } from './HealingPulse';
import { laneFor, liveWindow, matchesText, maxOffset, period, windows, type DisplayStage, type Minutes } from './healing-live';
import './healing-live.css';

const tabs = { all: '全部问题', active: '处理中', attention: '待跟进' };
type Tab = keyof typeof tabs;

function SensingHelp() {
  return <Dialog>
    <DialogTrigger asChild>
      <button className="pulse-help" aria-label="为什么需要感知" title="为什么需要感知"><CircleHelp size={16} /></button>
    </DialogTrigger>
    <DialogContent frame className="pulse-dialog" style={{ width: '32rem' }} aria-describedby={undefined}>
      <DialogTitle className="px-5 pt-5 pr-12">服务在线，为什么还要感知？</DialogTitle>
      <DialogBody className="pulse-guide">
        <p>即使服务探活通过，用户打开备份列表时仍可能遇到 500 错误。CDS 会在操作失败时留下脱敏证据，无需等人截图报障。</p>
        <h3>把重复请求归成一个问题</h3>
        <p>左边每格代表一次异常，颜色表示所属问题的当前状态。同一分支、资源和操作连续失败 100 次，可以只排一个诊断任务。另一份资源单独跟踪。</p>
        <p>时间范围只改变左侧统计。右侧保留当前问题，点开 24 小时摘要可查看跨分支异常、巡检状态和流转记录。上线前的历史观察不重复派单。</p>
        <h3>让 Agent 按顺序检查</h3>
        <p>排队时兼顾优先级和等待时间。低频网络异常先观察，诊断连续失败三次会转为需人工跟进。点击卡片可查看证据、判断和下一步建议。</p>
        <h3>区分诊断和恢复</h3>
        <p>Agent 只读分析。后续读取成功，只能说明这次读取可用，创建备份是否恢复还需要单独验证。</p>
      </DialogBody>
    </DialogContent>
  </Dialog>;
}

interface Props {
  data: HealingLive;
  paused: boolean;
  error?: string;
  onPause: (pause: boolean) => void;
  onRefresh: () => void;
  onPick: (id: string) => void;
  onPool: () => void;
}

function notice({ collector: c, truncated, issues, coverage }: HealingLive) {
  if (coverage?.stale) return '历史数据刷新失败，正在展示上次检查的结果，将自动重试';
  if (coverage?.incidents === 'failed') return '接口历史读取失败，其他来源仍可查看，将自动重试';
  if (c.degraded || c.dropped) return `采集或诊断遇到异常，待写入 ${number(c.pending)} 次，本次启动以来丢弃 ${number(c.dropped)} 次`;
  if (c.paused) return 'Agent 已暂停领取，异常仍会采集和排队';
  if (truncated) return `看板仅统计最近 ${number(issues.length)} 个问题，实时采集记录可在问题池中查看`;
  if (coverage?.incidents === 'limited') return '接口历史日志有合并或截断，仅统计可确认的异常记录';
  return '';
}

export const HealingLivePanel = memo(function HealingLivePanel({ data, paused, error, onPause, onRefresh, onPick, onPool }: Props) {
  const hasDay = !!(data.coverage || data.preview || data.issues.some(row => row.dayActivity));
  const [minutes, setMinutes] = useState<Minutes>(hasDay ? DAY_MINUTES : 5);
  const [offset, setOffset] = useState(0);
  const [source, setSource] = useState<HealingSource>();
  const [high, setHigh] = useState(false);
  const [stage, setStage] = useState<DisplayStage>();
  const [query, setQuery] = useState('');
  const [compact, setCompact] = useState(false);
  const [tab, setTab] = useState<Tab>('all');
  const [highlight, setHighlight] = useState<string>();
  const rows = useMemo(() => data.issues.filter(row => (!source || source === row.source)
    && (!high || row.priority < 2) && matchesText(row, query)), [data.issues, high, source, query]);
  const day = useMemo(() => liveWindow(rows, data.asOf, DAY_MINUTES, 0), [rows, data.asOf]);
  const windowData = useMemo(() => minutes === DAY_MINUTES ? day : liveWindow(rows, data.asOf, minutes, offset),
    [day, rows, data.asOf, minutes, offset]);
  const laneRows = useMemo(() => rows.filter(row => tab === 'all' || (tab === 'active'
    ? row.state === 'queued' || row.state === 'diagnosing'
    : laneFor(row) === 'waiting' && (row.state === 'watching' || row.state === 'needs-human'))), [rows, tab]);
  const filters = JSON.stringify([query, high, source, tab, compact, paused]);
  const pick = { highlight, onHighlight: setHighlight, onPick };
  const message = error ?? (notice(data) || (windowData.partial ? '部分历史只保留了最近的证据，次数可能偏低' : ''));
  const changeOffset = (value: number) => {
    onPause(true);
    setOffset(value);
  };
  const toggle = () => {
    if (paused) setOffset(0);
    onPause(!paused);
  };
  const active = Number(!!source) + Number(high);
  const { total, grouped, start, end } = windowData;
  const summary = !data.issues.length ? '持续感知中，暂无异常记录'
    : !rows.length ? '没有符合筛选条件的问题'
    : !total ? '这段时间没有新异常，仍可查看已有问题'
    : `${number(total)} 次异常归为 ${number(grouped.size)} 个问题`;
  return <div className="pulse-shell">
    {message && <div role="alert" className="heal-warning">{message}
      {error && <button onClick={() => { setOffset(0); onRefresh(); }}><RefreshCw size={15} />重试</button>}</div>}
    <div className="pulse-screen">
      <section aria-label="日常异常感知" className="pulse-telemetry">
        <header className="pulse-heading">
          <div>
            <h1>实时感知<span className="pulse-live" data-paused={paused || !!error}>
              <i />{error ? '连接中断' : paused ? '已暂停' : data.preview ? '演示数据' : '实时'}</span><SensingHelp /></h1>
            <p title={summary}>{summary}</p>
          </div>
          <div className="pulse-controls">
            <div className="pulse-play cds-bl-fill">
              <button aria-label="上一时段" onClick={() => changeOffset(offset + 1)} disabled={offset >= maxOffset(minutes)}><ChevronLeft /></button>
              <button aria-label={paused ? '恢复实时刷新' : '暂停实时刷新'} title={paused ? '回到现在并继续刷新' : '只暂停看板刷新，不影响采集和诊断'} onClick={toggle}>
                {paused ? <Play /> : <Pause />}</button>
              <button aria-label="下一时段" onClick={() => changeOffset(offset - 1)} disabled={!offset}><ChevronRight /></button>
            </div>
            <DropdownMenu width={146} trigger={<button className="cds-bl-fill pulse-period" aria-label="选择时间范围">
              <b>{period(minutes)}</b>
              <time>{minutes === DAY_MINUTES && new Date(start).getDate() !== new Date(data.asOf).getDate() && '昨日 '}{hhmmss(start).slice(0, 5)} – {offset || paused || error ? hhmmss(Math.min(end, data.asOf)).slice(0, 5) : '现在'}</time>
              <ChevronDown size={14} /></button>}>
              {windows.filter(n => hasDay || n !== DAY_MINUTES).map(n => <DropdownItem key={n} onSelect={() => { setMinutes(n); setOffset(0); }}>
                {period(n)}{n === minutes && <Check size={15} />}</DropdownItem>)}
            </DropdownMenu>
          </div>
        </header>
        <PulseMetrics data={windowData} />
        <PulseMatrix data={windowData} {...pick} />
        <PulseTrend data={windowData} />
        <PulseList rows={rows} checks={!active && !data.issues.length ? data.coverage?.tasks : undefined}
          query={query} setQuery={setQuery} stage={stage} setStage={setStage} {...pick} />
      </section>
      <section aria-label="Agent 诊断看板" className="pulse-kanban" data-day={hasDay}>
        <header className="pulse-heading">
          <div className="pulse-tabs">
            {(Object.keys(tabs) as Tab[]).map(key => <button key={key} aria-pressed={tab === key} onClick={() => setTab(key)}>
              {tabs[key]}</button>)}
          </div>
          <div className="pulse-actions">
            <DropdownMenu width={192} trigger={<button className="cds-bl-fill" aria-label="筛选问题" data-filtered={!!active}>
              <Filter size={15} /><span>{source ? sourcesByKey[source] : '筛选'}</span>{!!active && <b>{active}</b>}</button>}>
              <DropdownLabel>异常来源</DropdownLabel>
              {[undefined, ...HEALING_SOURCES].map(key => <DropdownItem key={key ?? 'all'} onSelect={() => setSource(key)}>
                {key ? sourcesByKey[key] : '全部来源'}{key === source && <Check size={15} />}</DropdownItem>)}
              <DropdownDivider />
              <DropdownItem onSelect={() => setHigh(!high)}>仅 P0 / P1{high && <Check size={15} />}</DropdownItem>
              <DropdownItem onSelect={() => { setSource(undefined); setHigh(false); setQuery(''); setStage(undefined); setTab('all'); }}>清除筛选</DropdownItem>
            </DropdownMenu>
            <DropdownMenu width={160} trigger={<button className="cds-bl-fill" aria-label="显示方式">
              <SlidersHorizontal size={15} /><span>显示</span></button>}>
              {[false, true].map(value => <DropdownItem key={String(value)} onSelect={() => setCompact(value)}>
                {value ? '紧凑卡片' : '标准卡片'}{value === compact && <Check size={15} />}</DropdownItem>)}
            </DropdownMenu>
            <button className="cds-bl-fill" aria-label="打开问题池" title="打开完整问题池与归集流程" onClick={onPool}>
              <List size={16} /><span>问题池</span></button>
          </div>
        </header>
        {hasDay && <HealingDay data={data} rows={rows} day={day} filtered={!!(active || query)} offline={!!error} onPick={onPick} />}
        <HealingLanes rows={laneRows} filters={filters} compact={compact} asOf={data.asOf} {...pick} />
        <footer className="pulse-footer">
          <span>{data.preview && '演示数据 · '}只读 Agent · 已诊断仍需验证恢复{data.issues.some(r => r.pastCount) && ' · 历史观察不派单'}</span>
          <time>{error ? '上次成功读取' : '更新于'} {hhmmss(data.asOf)}</time>
        </footer>
      </section>
    </div>
  </div>;
});
