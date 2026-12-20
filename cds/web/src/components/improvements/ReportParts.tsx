import { useState, type ReactNode } from 'react';
import {
  Activity, ArrowRight, Box, CircleAlert, CircleCheck, CircleDashed, Clock3,
  Download, GitBranch, Info, Layers, Rocket, Server, Timer, Wrench,
} from 'lucide-react';
import { improvementSources, improvementVerdicts, type ImprovementSample, type ImprovementScope, type ImprovementVerdict } from '../../../../src/shared/improvements.js';
import { pageBuild, scopes, tone, versionLabel, type Group, type Summary, type Tone } from './report-model';

export interface Navigate {
  evidence: (revision: number) => void;
  standards: (scope?: ImprovementScope, gaps?: boolean) => void;
  acceptance: () => void;
  history: (revision?: number, incidents?: boolean) => void;
}

export function ScopeIcon({ scope }: { scope: ImprovementScope }) {
  const Icon = {
    opening: Layers, interaction: GitBranch, preview: Timer, image: Box, release: Rocket,
    build: Wrench, reliability: Activity, resources: Server,
  }[scope];
  return <span className="ir-symbol"><Icon aria-hidden /></span>;
}

export function Marker({ color }: { color: Tone }) {
  const Icon = { bad: CircleAlert, ok: CircleCheck, warn: Clock3, neutral: CircleDashed }[color];
  return <Icon aria-hidden className={`ir-${color}`} />;
}

export function Pill({ verdict }: { verdict: ImprovementVerdict }) {
  return <span className="ir-pill" data-tone={tone(verdict)}>{improvementVerdicts[verdict]}</span>;
}

export function GroupStatus({ group }: { group: Group }) {
  const verdict = group.rows[0]?.assessment.verdict;
  const partial = !!group.missing.length && verdict === 'target';
  const color = !verdict ? 'neutral' : partial ? 'warn' : tone(verdict);
  return <span className={`ir-status ir-${color}`}>
    <Marker color={color} />{!verdict ? '待采集' : partial ? '部分已测' : improvementVerdicts[verdict]}
  </span>;
}

export function Meter({ summary }: { summary: Summary }) {
  return <div className="ir-meter" aria-hidden>{scopes.map((key, i) =>
    <i key={key} data-filled={i < scopes.length - summary.empty.length} />)}</div>;
}

export function LinkButton({ children, onClick }: { children: ReactNode; onClick: () => void }) {
  return <button className="ir-link" type="button" onClick={onClick}>{children}<ArrowRight aria-hidden /></button>;
}

export function Caption({ children }: { children: ReactNode }) {
  return <div className="ir-caption"><Info aria-hidden /><div>{children}</div></div>;
}

export function Segments<T extends string>({ label, value, options, select }: {
  label: string;
  value: T;
  options: [T, ReactNode][];
  select: (key: T) => void;
}) {
  return <div className="ir-segments" role="group" aria-label={label}>
    {options.map(([key, content]) => <button key={key} type="button" aria-pressed={value === key}
      onClick={() => select(key)}>{content}</button>)}
  </div>;
}

export function Stamp({ value, short = false }: { value: number; short?: boolean }) {
  const iso = new Date(value).toISOString();
  const text = iso.slice(short ? 5 : 0, short || iso.endsWith('.000Z') ? 19 : -1).replace('T', ' ');
  return <time dateTime={iso} title={iso}>{text} UTC</time>;
}

export function PageBuildNote() {
  const build = pageBuild();
  return <div className="ir-build-note">
    <span>本页版本 {build ? <code title={build}>{build.slice(0, 10)}</code> : '未确认'}</span>
    <span>结论仅适用于各自的观测时段，不能判断主站当前状态。</span>
  </div>;
}

export function ObservationStamp({ sample }: { sample: ImprovementSample }) {
  const build = pageBuild();
  const replay = sample.source === 'replay';
  const prefix = sample.release?.slice(0, 10);
  const showFull = prefix && build?.startsWith(prefix) && sample.release !== build;
  return <small className="ir-observation-stamp">
    <span className="ir-version" data-replay={replay}>{versionLabel(sample, build)}</span>
    {sample.release ? <span>{!build && '证据版本 '}<code title={sample.release}>{showFull ? sample.release : prefix}</code></span>
      : replay && <span>证据版本未确认</span>}
    {!replay && <span>{improvementSources[sample.source]}</span>}
    <span>观测至 <Stamp value={sample.to} /></span>
  </small>;
}

export function ExportButton({ file, getData, children }: {
  file: string; getData: () => unknown; children: ReactNode;
}) {
  const [error, setError] = useState(false);
  function download() {
    setError(false);
    let url: string | undefined;
    try {
      const blob = new Blob([JSON.stringify(getData(), null, 2)], { type: 'application/json;charset=utf-8' });
      const anchor = document.createElement('a');
      url = URL.createObjectURL(blob);
      anchor.href = url;
      anchor.download = `cds-${file}.json`;
      anchor.click();
    } catch {
      setError(true);
    } finally {
      const downloadUrl = url;
      if (downloadUrl) window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 1000);
    }
  }
  return <div className="ir-export">
    <button type="button" className="ir-button" onClick={download}><Download aria-hidden />{children}</button>
    {error && <small role="alert" className="ir-bad">未能导出文件，请检查浏览器下载权限后重试。</small>}
  </div>;
}
