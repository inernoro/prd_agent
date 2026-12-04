import type { ExecOptions, ExecResult, IShellExecutor } from '../types.js';
import { ObservationExecutionError, OperationExecutionError } from './isolated-shell-executor.js';

/** 每次查询沿用调用方原有期限，这里只规定最多查几次、两次之间隔多久。 */
const RECHECK_DELAYS_MS = [500, 2000] as const;
const UNKNOWN_CODES = new Set(['deadline', 'capacity', 'unavailable']);

/**
 * 只读查询没拿到结果，只说明「还不知道」，不能当成容器没了或服务坏了。
 * 有副作用的操作（OperationExecutionError）超时不在此列：它可能已经执行，不能重来。
 */
export function isObservationUnknown(error: unknown): error is ObservationExecutionError {
  return error instanceof ObservationExecutionError && !(error instanceof OperationExecutionError) && UNKNOWN_CODES.has(error.code);
}

/** 重查几次仍没有结果。保留 code，调用方据此保持未知，而不是判服务失败。 */
export class ObservationUnconfirmedError extends ObservationExecutionError {
  constructor(last: ObservationExecutionError, readonly attempts: number, query: string) {
    super(last.code);
    this.name = 'ObservationUnconfirmedError';
    this.timing = last.timing;
    const seconds = (ms: number): string => `${(ms / 1000).toFixed(1)} 秒`;
    const timing = last.timing ? `，每次期限 ${seconds(last.timing.timeoutMs)}，最后一次排队 ${seconds(last.timing.queuedMs)}、`
      + (last.timing.phase === 'queued' ? '没有轮到执行' : `执行 ${seconds(last.timing.runningMs)} 未返回`) : `，最后一次原因 ${last.code}`;
    this.message = `CDS 连续 ${attempts} 次没有查到 Docker 状态，暂时无法确认，不代表服务本身出错；如果本次部署因此没有完成，稍后重新部署即可。技术细节：${query}${timing}。`;
  }
}

/** 只取命令种类用于诊断；容器名、格式串、路径等参数一律不进错误文案。 */
function queryKind(command: string): string {
  return /^docker (?:(?:container|image|network|volume) )?[a-z]+/.exec(command)?.[0] ?? '宿主只读查询';
}

/** 部署核对用的只读查询：优先出队，没有结果时有限次重查。 */
export async function execDeploymentCheck(shell: Pick<IShellExecutor, 'exec'>, command: string, options: ExecOptions,
  assertCurrent?: (step: string) => void): Promise<ExecResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await shell.exec(command, { ...options, executionLane: 'observation', executionPurpose: 'deployment-check' });
    } catch (error) {
      if (!isObservationUnknown(error) || error instanceof ObservationUnconfirmedError) throw error;
      const delay = RECHECK_DELAYS_MS[attempt - 1];
      if (delay === undefined) throw new ObservationUnconfirmedError(error, attempt, queryKind(command));
      await new Promise(resolve => setTimeout(resolve, delay));
      assertCurrent?.('重查状态前复核部署资格');
    }
  }
}
