import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, FileChartColumn, Info, RefreshCw } from 'lucide-react';
import type { ImprovementRecord, ImprovementScope } from '../../../../src/shared/improvements.js';
import { interrupted, observation, scopes, summarize } from './report-model';
import { ReportOverview } from './ReportOverview';
import { ReportEvidence } from './ReportEvidence';
import { ReportChecks, ReportAcceptance } from './ReportChecks';
import { MoreRecords, ReportHistory } from './ReportHistory';
import { LinkButton, Stamp, type Navigate } from './ReportParts';
import './report-ui.css';

export interface ImprovementReportProps {
  latest: ImprovementRecord[];
  records: ImprovementRecord[];
  revision: number;
  more: boolean;
  loadingMore: boolean;
  loadMore: () => void;
  refreshedAt: number;
  refreshing: boolean;
  refresh: () => void;
  issue?: string;
  publish?: ReactNode;
  live?: ReactNode;
  initialRevision?: number;
}

const tabs = { overview: '优化总览', evidence: '证据对照', standards: '检查标准', history: '观测记录' };

type View = { mode: 'overview' | 'acceptance' }
  | { mode: 'evidence'; revision?: number }
  | { mode: 'standards'; scope?: ImprovementScope; gaps?: boolean }
  | { mode: 'history'; revision?: number; incidents?: boolean; scope?: string };

function ReadingGuide() {
  return <aside className="ir-panel ir-guide" aria-label="样本分组与指标说明">
    <div><h3>样本分组</h3><p>主站实测、日常用户、部署记录和隔离回放分别看。冷开、再次打开与受限浏览器分别记录。条件不一致时只列观察值。</p></div>
    <div><h3>指标说明</h3><p>P50 是中位数。按耗时排序，P95 对应从小到大第 95% 的位置，向上取整。不同步骤的 P95 相减无法推断中间某一步的用时。</p></div>
    <div><h3>判断依据</h3><p>同条件前后各至少 100 个完整样本才比较耗时，倍数为前一批 P95 除以后一批 P95。失败、超时和提前停止另行保留。</p></div>
  </aside>;
}

export function ImprovementReport(props: ImprovementReportProps) {
  const { latest, records, revision, refreshedAt, refresh, refreshing, issue, initialRevision } = props;
  const summary = useMemo(() => summarize(latest), [latest]);
  const history = useMemo(() => {
    // The latest measurement for a scenario may be older than the first archive page.
    const byRevision = new Map([...latest, ...records].map(row => [row.revision, row]));
    return [...byRevision.values()].sort((a, b) => b.revision - a.revision).map(observation);
  }, [latest, records]);
  const past = history.find(item => (interrupted(item) || item.assessment.verdict === 'regressed')
    && !latest.some(row => row.revision === item.record.revision));

  const [view, setView] = useState<View>(initialRevision ? { mode: 'evidence', revision: initialRevision } : { mode: 'overview' });
  const [guide, setGuide] = useState(false);
  const lastEvidence = useRef(initialRevision);
  const header = useRef<HTMLHeadingElement>(null);
  const requested = useRef(false);
  const previous = useRef<{ view: View; offset: number }[]>([]);
  const restore = useRef<number | null>(null);
  const selected = view.mode === 'evidence' && view.revision ? history.find(item => item.record.revision === view.revision) : summary.entries[0];

  function open(next: View, back = false) {
    const host = header.current?.closest('.cds-main');
    requested.current = back || view.mode !== next.mode;
    if (!back && view.mode !== next.mode) {
      if (next.mode === 'overview') previous.current = [];
      else previous.current.push({ view, offset: host?.scrollTop ?? 0 });
    }
    if (next.mode === 'evidence') lastEvidence.current = next.revision;
    setGuide(false);
    setView(next);
  }

  function goBack() {
    const last = previous.current.pop();
    restore.current = last?.offset ?? 0;
    open(last?.view ?? { mode: 'overview' }, true);
  }

  const go: Navigate = {
    evidence: id => open({ mode: 'evidence', revision: id }),
    standards: (scope, gaps) => open({ mode: 'standards', scope, gaps }),
    acceptance: () => open({ mode: 'acceptance' }),
    history: (id, incidents) => open({ mode: 'history', revision: id, incidents }),
  };

  useEffect(() => {
    if (!requested.current) return;
    requested.current = false;
    const heading = header.current;
    const main = heading?.closest('.cds-main');
    if (!heading || !main) return;
    if (restore.current === null && ((view.mode === 'standards' && view.scope) || (view.mode === 'history' && view.revision))) return;
    main.scrollTop = restore.current ?? 0;
    restore.current = null;
    heading.focus({ preventScroll: true });
  }, [view]);

  return <div className="ir" data-view={view.mode}>
    <header className="cds-project-inventory-heading">
      <div className="cds-project-inventory-title"><h1 ref={header} tabIndex={-1}>持续优化</h1><span>CDS Self</span></div>
      <div className="ir-actions">
        {props.publish}
        {view.mode !== 'overview' && <button className="ir-button" type="button" onClick={goBack}><ArrowLeft aria-hidden />返回</button>}
        {view.mode !== 'acceptance' && <button className="ir-button ir-primary" type="button" onClick={go.acceptance}>
          <FileChartColumn aria-hidden />验收报告
        </button>}
      </div>
    </header>
    <div className="cds-project-inventory-toolbar">
      <div className="cds-project-status-filters" role="group" aria-label="报表视图">
        {(Object.keys(tabs) as (keyof typeof tabs)[]).map(mode =>
          <button key={mode} type="button" aria-pressed={view.mode === mode}
            onClick={() => mode === 'evidence' ? open({ mode, revision: lastEvidence.current ?? summary.entries[0]?.record.revision }) : open({ mode })}>
            {tabs[mode]}{mode === 'standards' && <span>{scopes.length}</span>}
          </button>)}
      </div>
      <div className="ir-actions ir-tools">
        <button type="button" className="ir-link" disabled={refreshing} aria-busy={refreshing} onClick={refresh}>
          <RefreshCw aria-hidden />{refreshing ? '刷新中' : '刷新'}{refreshedAt > 0 && <> · 上次 <Stamp value={refreshedAt} short /></>}
        </button>
        <button type="button" className="ir-link" aria-expanded={guide} onClick={() => setGuide(!guide)}><Info aria-hidden />样本分组</button>
      </div>
    </div>
    {issue && <div role="alert" className="ir-panel ir-notice">{issue} 当前保留上次更新的汇总，请稍后刷新。</div>}
    {guide && <ReadingGuide />}
    {view.mode === 'overview' && <>
      <ReportOverview summary={summary} go={go} past={past} />
      {props.live}
    </>}
    {view.mode === 'evidence' && (selected
      ? <ReportEvidence item={selected} go={go} summary={summary} />
      : <section className="ir-panel ir-start">
        <h2>{view.revision ? `尚未找到证据 #${view.revision}` : '暂无可对照的证据'}</h2>
        {view.revision && props.more && view.revision <= revision
          ? <><p>该批次可能在更早的记录中。找到后会自动打开对应证据。</p><MoreRecords {...props} /></>
          : <><p>请核对证据编号或查看已发布的记录。</p><LinkButton onClick={() => go.history()}>查看观测记录</LinkButton></>}
      </section>)}
    {view.mode === 'history' && <ReportHistory entries={history} props={props} go={go} selected={view.revision}
      incidents={view.incidents} scope={view.scope} onFilter={(scope, incidents) => setView({ mode: 'history', scope, incidents })} />}
    {view.mode === 'standards' && <ReportChecks summary={summary} go={go} initial={view.scope} gaps={view.gaps} />}
    {view.mode === 'acceptance' && <ReportAcceptance summary={summary} go={go} refreshedAt={refreshedAt} revision={revision} />}
  </div>;
}
