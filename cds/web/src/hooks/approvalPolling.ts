import { ApiError } from '@/lib/api';

export interface ApprovalCapabilities {
  operator: boolean;
  accessRequests: boolean;
}

/** Human approval permission is server-authenticated, separate from legacy owner display metadata. */
export function canReadApproval(capabilities: ApprovalCapabilities | undefined, scope: keyof ApprovalCapabilities): boolean {
  return capabilities?.[scope] === true;
}

export interface OperatorAlert {
  id: string;
  opName: string;
  projectName?: string;
  requestedAt: string;
  eventAt: string;
  reason: 'database_engine_unsupported' | 'preflight_failed' | 'unknown_operation' | 'expired' | 'execution_failed';
  message: string;
}

/** Keep request arguments, caller keys and execution output out of the shell and the bell. */
export interface OperatorInbox {
  pending: Array<{ id: string; opName: string; purpose?: string; requestedAt: string }>;
  alerts: OperatorAlert[];
  grants?: Array<{ id: string; requestId?: string; opName: string; requestedBy?: string;
    purpose?: string; autoApprovals?: number; approvedAt: string; expiresAt: number }>;
}

export const OPEN_APPROVAL_INBOX = 'cds:approval-inbox:open';
type ApprovalRead<T> = (signal: AbortSignal) => Promise<T>;
type RefreshResult<T> = { kind: 'ok'; data: T } | { kind: 'forbidden' };

/** One GET at a time; a 403 stops this component's snapshot/heartbeat/reconnect requests until remounted. */
export function createApprovalPollingGate<T>(): { run: (read: ApprovalRead<T>) => Promise<RefreshResult<T>>; runFresh: (read: ApprovalRead<T>) => Promise<RefreshResult<T>> } {
  let forbidden = false;
  let inFlight: Promise<RefreshResult<T>> | undefined;
  return {
    async runFresh(read) {
      // 未知写入结果必须由写入结束后新发出的 GET 核验；不能复用事前快照。
      if (inFlight) await inFlight.catch(() => undefined);
      return this.run(read);
    },
    run(read) {
      if (forbidden) return Promise.resolve({ kind: 'forbidden' });
      if (inFlight) return inFlight;
      // A stalled GET must not lock out later events, reconnects or user refreshes.
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15_000);
      inFlight = Promise.resolve().then(() => read(controller.signal)).then((data): RefreshResult<T> => ({ kind: 'ok', data }))
        .catch((error: unknown): RefreshResult<T> => {
          if (error instanceof ApiError && error.status === 403) {
            forbidden = true;
            return { kind: 'forbidden' };
          }
          throw error;
        }).finally(() => { clearTimeout(timer); inFlight = undefined; });
      return inFlight;
    },
  };
}

/** 仅收起当前快照的自动提醒，待办仍可在信息中心逐笔打开。 */
export function deferApprovalBatch(requests: readonly { id: string }[], deferred: Set<string>): void {
  for (const { id } of requests) deferred.add(id);
}

/** 保持正在审阅的请求；已暂缓的旧请求不得被 heartbeat 再次自动打开。 */
export function nextUnseenApproval<T extends { id: string }>(requests: T[], deferred: ReadonlySet<string>, currentId?: string): T | undefined {
  return requests.find(request => request.id === currentId) ?? requests.find(request => !deferred.has(request.id));
}
