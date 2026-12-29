import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { getLogs } from '@/lib/api';
import { appDisplayName, gatewayRejection, DASH, fmtCompact, fmtCost, fmtMs, fmtShortTime, shortModelName, upstreamModelName, statusBadgeStyle, type ColumnDef } from '@/lib/logsHelpers';
import { diagnoseFailure } from '@/lib/failureDiagnosis';
import type { LlmLogListItem, LogsListParams, LogTaskSummary } from '@/lib/types';
import { AppEntityIcon, ModelEntityIcon, ProviderEntityIcon } from './LogEntityIcon';
import { Button, Chip, Spinner } from './ui';

type Props = {
  anchor: LlmLogListItem;
  summary: LogTaskSummary;
  params: LogsListParams;
  height: number;
  columns: ColumnDef[];
  gridCols: string;
  onOpen: (id: string, ids: string[]) => void;
};

function TaskCost({ summary }: { summary: LogTaskSummary }) {
  const { costs, missingCost, noUsageCount } = summary;
  // 旧接口只提供预算估算。未计价的零值不能当作实际免费。
  if (!costs) {
    const known = summary.costUsd != null && (summary.costUsd !== 0 || !missingCost);
    return (
      <span className="lg-task-cost" title={missingCost ? `${missingCost} 条未计价` : '网关估算'}>
        <strong className="tabular">{known ? fmtCost(summary.costUsd, 'USD') : DASH}</strong>
        {missingCost ? <small>{missingCost} 条未计价</small> : null}
      </span>
    );
  }
  const missing = missingCost ? missingCost + ' 条未计价' : '';
  const unused = noUsageCount ? noUsageCount + ' 条无可计价用量' : '';
  const amounts = costs.map(cost => {
    const source = cost.providerCount ? (cost.estimatedCount ? '实际 + 估算' : '供应商实际') : '估算';
    const label = cost.currency ? source : source + ' · 未知币种';
    const detail = [cost.providerCount && cost.providerCount + ' 条供应商实际',
      cost.estimatedCount && cost.estimatedCount + ' 条估算', missing, unused].filter(Boolean).join('，');
    // 常规已知币种的估算金额不必每行重复显示「估算」（口径由表头「金额 ?」点击弹窗统一说明）；
    // 仅供应商实际/混合或未知币种保留短标注，完整细分保留在悬停 title 中。
    const showSubLabel = Boolean(cost.providerCount) || !cost.currency;
    return <span className="lg-task-cost" key={cost.currency ?? ''} title={detail}>
      <strong className="tabular">{fmtCost(cost.amount, cost.currency)}</strong>
      {showSubLabel ? <small>{label}</small> : null}
    </span>;
  });
  return <span className="lg-task-costs">
    {amounts.length ? amounts : <span className="lg-task-cost" title={unused}><strong>{DASH}</strong>
      {!missing && <small>{noUsageCount ? '无可计价用量' : '暂无金额'}</small>}</span>}
    {missing && <small className="lg-cost-missing">{missing}</small>}
  </span>;
}

export function LogTaskRow({ anchor, summary, params, height, columns, gridCols, onOpen }: Props) {
  const [expanded, setExpanded] = useState(false);
  const [items, setItems] = useState<LlmLogListItem[]>([]);
  const [page, setPage] = useState(0);
  const [more, setMore] = useState(true);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const syncSeq = useRef(0);
  const refreshSignature = JSON.stringify([anchor.id, summary, params]);
  const prevSignatureRef = useRef(refreshSignature);
  const app = appDisplayName(anchor);
  const load = async () => {
    const seq = ++syncSeq.current;
    setLoading(true);
    setError('');
    const pageSize = 50;
    try {
      const res = await getLogs({ ...params, taskAnchor: anchor.id, page: page + 1, pageSize });
      if (seq !== syncSeq.current) return;
      if (!res.success || !res.data) {
        setError(res.error?.message || '加载任务请求失败');
        return;
      }
      const incoming = res.data.items;
      setItems(current => [...current, ...incoming.filter(row => !current.some(old => old.id === row.id))]);
      setPage(page + 1);
      setMore(incoming.length > 0 && (page + 1) * pageSize < res.data.total);
    } catch {
      if (seq === syncSeq.current) setError('加载任务请求失败');
    } finally {
      if (seq === syncSeq.current) setLoading(false);
    }
  };

  useEffect(() => {
    if (prevSignatureRef.current === refreshSignature) return;
    prevSignatureRef.current = refreshSignature;
    if (!expanded) {
      if (page > 0 || items.length > 0 || loading) {
        syncSeq.current++;
        setLoading(false);
        setItems([]);
        setPage(0);
        setMore(true);
        setError('');
      }
      return;
    }

    const loadedPages = Math.max(1, page);
    const fetchSize = loadedPages * 50;
    const seq = ++syncSeq.current;
    setLoading(true);
    setError('');
    void getLogs({ ...params, taskAnchor: anchor.id, page: 1, pageSize: fetchSize })
      .then((res) => {
        if (seq !== syncSeq.current) return;
        if (!res.success || !res.data) {
          setError(res.error?.message || '加载任务请求失败');
          return;
        }
        setItems(res.data.items);
        setPage(loadedPages);
        setMore(res.data.items.length > 0 && fetchSize < res.data.total);
      })
      .catch(() => {
        if (seq === syncSeq.current) setError('加载任务请求失败');
      })
      .finally(() => {
        if (seq === syncSeq.current) setLoading(false);
      });
  }, [refreshSignature, expanded, page, items.length, params, anchor.id]);
  const toggle = () => {
    if (!expanded && !loading && !page) void load();
    setExpanded(!expanded);
  };
  const span = summary.running ? null : summary.elapsedMs;
  const other = summary.count - summary.failed - summary.running - summary.succeeded;
  const model = upstreamModelName(anchor) || DASH;
  const provider = anchor.platformName || anchor.provider || DASH;
  const hasStatus = columns.some(c => c.key === 'status');
  const state = (
    <span className="lg-task-state">
      {summary.failed > 0 && <span style={{ color: 'var(--err)' }}>{summary.failed} 条异常</span>}
      {summary.running > 0 && <span style={{ color: 'var(--info)' }}>{summary.running} 进行中</span>}
      {other > 0 && <span>{other} 未完成</span>}
      {summary.succeeded === summary.count && <span className="lg-task-success">全部成功</span>}
    </span>
  );
  const count = <span className="lg-task-count">
    {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
    {summary.count} 条请求
  </span>;
  const tokens = summary.tokens == null ? DASH : fmtCompact(summary.tokens) + ' tok';
  const tokenColumn = summary.costs != null || summary.inputTokens != null || summary.outputTokens != null ? -1 : columns.findIndex(c => c.key === 'input' || c.key === 'output');
  // 旧接口只提供总量。仅当两列相邻时合并，避免列重排后覆盖其他数据。
  const mergeTokens = tokenColumn >= 0 && ['input', 'output'].includes(columns[tokenColumn + 1]?.key);
  const cell = (key: string) => {
    switch (key) {
      case 'date': return <>{fmtShortTime(anchor.startedAt)}{count}{!hasStatus && <>
        {!columns.some(c => c.key === 'app') && <strong className="lg-truncate">{app === DASH ? 'MAP 任务' : app}</strong>}{state}
      </>}</>;
      case 'generation': return <span className="lg-truncate" title={anchor.requestId}>{anchor.requestId}</span>;
      case 'model': return <span className="lg-log-entity" title={'首条请求模型 ' + model}>
        <ModelEntityIcon model={model} /><span className="lg-truncate lg-log-model-name">{shortModelName(model)}</span>
      </span>;
      case 'provider': return <span className="lg-log-entity" title={'首条请求 Provider ' + provider}>
        <ProviderEntityIcon provider={provider} /><span className="lg-truncate">{provider}</span>
      </span>;
      case 'app': return <>
        <span className="lg-log-entity" title={'首个调用方 ' + app + ' · Run ID ' + anchor.runId}>
          <AppEntityIcon app={app} sourceSystem={anchor.sourceSystem} />
          <strong className="lg-truncate">{app === DASH ? 'MAP 任务' : app}</strong>
        </span>
      </>;
      case 'input': return summary.inputTokens == null ? DASH : fmtCompact(summary.inputTokens) + ' tok';
      case 'output': return summary.outputTokens == null ? DASH : fmtCompact(summary.outputTokens) + ' tok';
      case 'cost': return <TaskCost summary={summary} />;
      case 'speed': return <span title="首条请求开始至最后一条结束">耗时 {fmtMs(span)}</span>;
      case 'status': return state;
      default: return DASH;
    }
  };
  return (
    <>
      <button type="button" className="lg-task-row tabular" aria-expanded={expanded}
        style={{ minHeight: height, gridTemplateColumns: gridCols }} onClick={toggle}>
        {columns.map(({ key, align }, index) => {
          if (mergeTokens && index === tokenColumn + 1) return null;
          const total = index === tokenColumn;
          return <span key={key} data-column={key}
            style={{ textAlign: align, gridColumn: total && mergeTokens ? 'span 2' : undefined }}>
            {total ? <span title="输入与输出 Token 合计">合计 {tokens}</span> : cell(key)}
          </span>;
        })}
        <span aria-hidden="true" />
      </button>
      {expanded && (
        <div className="lg-task-steps">
          <div className="lg-steps-title">
            <strong>调用明细</strong>
            <span className="lg-task-run">Run ID <code>{anchor.runId}</code></span>
            <span className="tabular">{summary.count} 条请求 · {summary.running ? '进行中' : fmtMs(span)}</span>
          </div>
          <div className="lg-step-head" aria-hidden="true">
            <span>调用方</span><span>模型</span><span>时间轴</span><span>耗时</span><span>用量</span><span>状态</span>
          </div>
          {items.map(item => {
            const status = statusBadgeStyle(item.status, item.status === 'failed' && (item.statusCode ?? 0) < 400 ? null : item.statusCode);
            const model = upstreamModelName(item) || DASH;
            const offset = Date.parse(item.startedAt) - Date.parse(anchor.startedAt);
            const duration = item.durationMs;
            return (
              <button type="button" className="lg-task-step tabular" key={item.id}
                onClick={() => onOpen(item.id, items.map(row => row.id))}>
                <span className="lg-truncate" title={item.requestId}>{appDisplayName(item)}</span>
                <span className="lg-log-entity"><ModelEntityIcon model={model} /><span className="lg-truncate">{model}</span></span>
                <span className="lg-task-track" title={'开始于 +' + fmtMs(offset)}>
                  {span && span > 0 && duration != null && Number.isFinite(offset) ? (
                    <i style={{ left: 100 * offset / span + '%', width: 100 * duration / span + '%',
                      background: status.quiet ? 'var(--accent)' : status.color }} />
                  ) : fmtShortTime(item.startedAt)}
                </span>
                <span>{fmtMs(duration)}</span>
                <span>{item.inputTokens == null && item.outputTokens == null ? DASH : fmtCompact((item.inputTokens ?? 0) + (item.outputTokens ?? 0)) + ' Token'}</span>
                <span>{status.quiet ? status.label : (() => {
                  const diag = item.status === 'failed' ? diagnoseFailure(item) : null;
                  const label = gatewayRejection(item)?.label ?? diag?.shortLabel ?? status.label;
                  const tip = diag ? `${diag.whatHappened}（${diag.ownerLabel}）` : status.label;
                  return <Chip label={label} title={tip} color={status.color} bg={status.bg} />;
                })()}</span>
                <ChevronRight size={14} />
              </button>
            );
          })}
          {loading ? <Spinner size={16} /> : error ? (
            <span role="alert">{error} <Button size="sm" onClick={load}>重试</Button></span>
          ) : more ? <Button size="sm" onClick={load}>加载更多请求</Button>
            : !items.length && '暂无可见请求，请刷新列表'}
        </div>
      )}
    </>
  );
}
