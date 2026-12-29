import { useId, type CSSProperties } from 'react';
import {
  Activity, Bot, CircleCheck, CircleDashed, Clock3, Cog, Fingerprint, Globe2,
  Layers3, ListRestart, Monitor, Rocket, Server, ShieldAlert, Timer, type LucideIcon,
} from 'lucide-react';
import type { HealingIssueSummary, HealingOverview, HealingSource, HealingState } from '../../../../src/shared/healing';
import { displayStage } from './healing-live';

type Point<T> = [T, string, LucideIcon, string];
const sources: Point<HealingSource>[] = [
  ['http', '接口失败', Globe2, 'group-blue'],
  ['browser', '页面异常', Monitor, 'group-purple'],
  ['job', '计划任务', ListRestart, 'ok-ink'],
  ['deployment', '分支部署', Rocket, 'primary-ink'],
  ['platform', '平台任务', Server, 'warn-ink'],
];
const states: Point<HealingState>[] = [
  ['watching', '观察中', Timer, 'muted-foreground'],
  ['queued', '排队中', Clock3, 'group-purple'],
  ['diagnosing', '诊断中', CircleDashed, 'group-blue'],
  ['diagnosed', '已诊断', CircleCheck, 'ok-ink'],
  ['needs-human', '需人工', ShieldAlert, 'warn-ink'],
];
export const sourcesByKey = Object.fromEntries(sources.map(([key, label]) => [key, label])) as Record<HealingSource, string>;
export const statesByKey = Object.fromEntries(states.map(([key, label]) => [key, label])) as Record<HealingState, string>;
export const stageNames = { ...statesByKey, verified: '核验恢复', past: '历史观察', followed: '后续成功' };
export function stageLabel(row: HealingIssueSummary) {
  const stage = displayStage(row);
  return stage === 'queued' && row.attempts ? '等待重试' : stageNames[stage];
}
export const number = (value: number) => value.toLocaleString('zh-CN');
const ink = (token: string) => 'hsl(var(--' + token + '))';
const tone = (token: string) => ({ '--heal-tone': ink(token) }) as CSSProperties;

type BundledPath = { from: [number, number]; to: [number, number]; start: string; end: string; active: boolean };
function Strands({ from: [x, y], to: [x2, y2], start, end, active }: BundledPath) {
  const id = useId().replaceAll(':', '');
  const width = x2 - x;
  const line = (i: number) => 'M' + x + ' ' + y + ' C' + (x + width * .43) + ' ' + (y + i * 5)
    + ' ' + (x2 - width * .46) + ' ' + (y2 + i * 6) + ' ' + x2 + ' ' + y2;
  return <g opacity={active ? 1 : .2}>
    <linearGradient id={id} gradientUnits="userSpaceOnUse" x1={x} y1={y} x2={x2} y2={y2}>
      <stop stopColor={ink(start)} /><stop offset="1" stopColor={ink(end)} />
    </linearGradient>
    {[-2, -1, 0, 1, 2].map(i => <path key={i} d={line(i)} fill="none" stroke={'url(#' + id + ')'}
      vectorEffect="non-scaling-stroke" strokeOpacity={i === 0 ? .9 : .32} strokeWidth={i === 0 ? 1.4 : .9} />)}
    {active && <path className="heal-motion" d={line(0)} fill="none" pathLength={100} stroke={ink(start)}
      strokeWidth={3} strokeLinecap="round" strokeDasharray="1 99" vectorEffect="non-scaling-stroke" />}
  </g>;
}

type Props = {
  data: HealingOverview;
  source?: HealingSource;
  state?: HealingState;
  onSource: (value?: HealingSource) => void;
  onState: (value?: HealingState) => void;
};

function Points<T extends string>({ rows, count, selected, onChange, unit }: {
  rows: Point<T>[]; count: Record<T, number>; selected?: T; onChange: (value?: T) => void; unit: string;
}) {
  return <div className="heal-points">
    {rows.map(([key, label, Icon, token]) => <button type="button" key={key} aria-pressed={selected === key}
      aria-label={label + '，' + number(count[key]) + unit} style={tone(token)}
      onClick={() => onChange(selected === key ? undefined : key)}>
      <span className="heal-node"><Icon size={18} /></span><span>{label}</span><b>{number(count[key])}</b>
    </button>)}
  </div>;
}

export function HealingFlow({ data, source, state, onSource, onState }: Props) {
  const { events, bySource, byState } = data.totals;
  const issues = Object.values(byState).reduce((a, b) => a + b, 0);
  const stats: [string, number, LucideIcon, string][] = [
    ['异常事件', events, Activity, 'group-blue'], ['归集问题', issues, Layers3, 'group-purple'],
    ['等待诊断', byState.queued, Cog, 'primary-ink'], ['完成诊断', byState.diagnosed, CircleCheck, 'ok-ink'],
  ];
  return <section className="heal-flow heal-surface" aria-label="自愈流程与问题筛选">
    <div className="heal-stats">
      {stats.map(([label, value, Icon, token]) => <div key={label} style={tone(token)}>
        <span><Icon size={18} />{label}</span><strong>{number(value)}</strong>
      </div>)}
    </div>
    <div className="heal-map">
      <Points rows={sources} count={bySource} selected={source} onChange={onSource} unit="次" />
      <div className="heal-connections">
        <svg viewBox="0 0 720 200" preserveAspectRatio="none" aria-hidden="true">
          {sources.map(([key, , , color], i) => <Strands key={key} from={[0, 20 + 40 * i]}
            to={[232, 82 + 9 * i]} start={color} end="group-purple" active={!!bySource[key] && (!source || source === key)} />)}
          <Strands from={[232, 100]} to={[488, 100]} start="group-purple" end="primary-ink"
            active={issues > byState.watching && state !== 'watching'} />
          {states.map(([key, , , color], i) => <Strands key={key} from={i === 0 ? [232, 80] : [488, 78 + 9 * i]}
            to={[720, 20 + 40 * i]} start={i === 0 ? 'group-purple' : 'primary-ink'} end={color}
            active={!!byState[key] && (!state || state === key)} />)}
        </svg>
        <div className="heal-hub" style={tone('group-purple')}><div><Fingerprint /></div><span>指纹归集</span></div>
        <div className="heal-hub" style={tone('primary-ink')}><div><Bot /></div><span>只读诊断</span></div>
      </div>
      <Points rows={states} count={byState} selected={state} onChange={onState} unit="条" />
    </div>
  </section>;
}
