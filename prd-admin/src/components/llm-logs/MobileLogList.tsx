import { ChevronRight } from 'lucide-react';
import type { LlmRequestLogListItem } from '@/types/admin';
import type { LlmLogsAppSummaryItem, LlmLogsSessionItem } from '@/services/contracts/llmLogs';
import { DASH, computeTokPerSec, deriveLifecycle, fmtCompact, fmtMs, fmtRate, fmtShortTime, successRateStyle, type LogsSubTab } from './llmLogsView.helpers';

interface Props {
  view: LogsSubTab;
  rows: LlmRequestLogListItem[];
  sessions: LlmLogsSessionItem[];
  apps: LlmLogsAppSummaryItem[];
  onOpen: (id: string) => void;
}

function RequestRow({ item, upstream, onOpen }: { item: LlmRequestLogListItem; upstream: boolean; onOpen: Props['onOpen'] }) {
  const state = deriveLifecycle(item);
  const speed = computeTokPerSec(item.outputTokens, item.durationMs);
  const source = upstream ? item.platformName || item.provider : item.appCallerCodeDisplayName || item.appCallerCode;
  return (
    <button type="button" onClick={() => onOpen(item.id)} className="block w-full space-y-1.5 rounded-lg px-2 py-3 text-left active:bg-token-nested">
      <span className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-[15px] font-semibold text-token-primary">{item.model || DASH}</span>
        <span className="flex shrink-0 items-center gap-1 text-xs font-medium" style={{ color: state.color }}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />{state.label}
        </span>
        <ChevronRight size={15} className="text-token-muted" />
      </span>
      <span className="flex items-center gap-3 text-[13px] text-token-secondary">
        <span className="min-w-0 flex-1 truncate">{source || item.requestType || item.provider || DASH}</span>
        <span className="shrink-0 tabular-nums text-token-muted">{fmtShortTime(item.startedAt)}</span>
      </span>
      <span className="flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums text-token-secondary">
        {item.durationMs != null && <span>耗时 {fmtMs(item.durationMs)}</span>}
        {upstream && !!item.statusCode && <span>HTTP {item.statusCode}</span>}
        {!upstream && item.outputTokens != null && <span>输出 {fmtCompact(item.outputTokens)} tokens</span>}
        {!upstream && speed != null && <span>{speed} tok/s</span>}
        {item.isFallback && <span className="text-semantic-warning">已降级</span>}
      </span>
    </button>
  );
}

export function MobileLogList({ view, rows, sessions, apps, onOpen }: Props) {
  const entries = view === 'sessions' ? sessions.map((item, i) => (
    <div key={item.sessionId || i} className="space-y-1 px-2 py-3 text-[13px] text-token-secondary">
      <div className="flex items-center justify-between gap-3">
        <span className="truncate text-[15px] font-semibold text-token-primary">{item.primaryModel || DASH}</span>
        <span className="shrink-0">{item.requestCount} 次请求</span>
      </div>
      <div className="flex justify-between gap-2"><span className="truncate">{item.appCallerCode || item.primaryProvider}</span><span className="shrink-0">{fmtShortTime(item.start)}</span></div>
      <div className="break-all text-xs text-token-muted">会话 {item.sessionId || DASH}</div>
    </div>
  )) : view === 'apps' ? apps.map((item, i) => (
    <div key={i} className="space-y-1 px-2 py-3 text-[13px] text-token-secondary">
      <div className="flex items-center justify-between gap-3">
        <span className="truncate text-[15px] font-semibold text-token-primary">{item.appPrefix || DASH}</span>
        <span className="shrink-0" style={{ color: successRateStyle(item.successRate).color }}>成功率 {fmtRate(item.successRate)}</span>
      </div>
      <div>{item.requestType} · {item.requestCount} 次请求 · 失败 {item.failCount} 次</div>
      <div>耗时中位数 {fmtMs(item.medianDurationMs)}</div>
    </div>
  )) : rows.map((item) => <RequestRow key={item.id} item={item} upstream={view === 'upstream'} onOpen={onOpen} />);
  return (
    <div className="min-h-0 flex-1 divide-y divide-token-subtle overflow-y-auto overscroll-contain">
      {entries.length ? entries : <div className="py-16 text-center text-sm text-token-muted">当前条件下暂无记录</div>}
    </div>
  );
}
