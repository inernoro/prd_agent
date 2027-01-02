import type { BranchEntry, DeploymentRun, ServiceState } from '../types.js';
import type { BranchOperationLease } from './branch-operation-coordinator.js';

type Attempt = NonNullable<ServiceState['previewRecovery']>;
export type ObservedContainer = {
  containerId?: string; containerName: string; running: boolean;
  finishedAt?: string; exitCode?: number; oomKilled?: boolean;
};
export interface HealingPorts {
  eligible: () => boolean;
  /** Only supplied for a previously observed, healthy, local main runtime. */
  bootExit?: (found: ObservedContainer) => boolean;
  acquire: () => BranchOperationLease | null;
  release: (lease: BranchOperationLease, status: 'completed' | 'failed' | 'cancelled') => void;
  persist: (check: () => void) => Promise<void>;
  missedCrash?: () => void;
  inspect: (id: string) => Promise<ObservedContainer | null>;
  start: (id: string, beforeStart: () => void) => Promise<boolean>;
  ready: (id: string) => Promise<boolean>;
  now?: () => number;
}

// Only facts from this controller's local inventory. No outage can change
// desired state, and an observation cannot outlive a replacement runtime.
type Observation = { id: string; state: 'unknown' | 'missing' | 'down' | 'up'; at: number; order: number };
const observed = new WeakMap<ServiceState, Observation>();
let observationOrder = 0;
// Reserve the order before awaiting Docker. A successful readiness check may
// publish a newer fact while this scan is still waiting for its response.
export function beginRuntimeScan() {
  const order = ++observationOrder;
  return (svc: ServiceState, ok: boolean, found?: ObservedContainer) => observeRuntime(svc, ok, found, order);
}
export function observeRuntime(svc: ServiceState, ok: boolean, found?: ObservedContainer, order = ++observationOrder) {
  if (!svc.containerId || svc.staticWeb || svc.runtimeKind === 'static') return;
  if ((observed.get(svc)?.order ?? 0) > order) return;
  const state = !ok ? 'unknown' : !found ? 'missing' : found.containerId !== svc.containerId
    || found.containerName !== svc.containerName ? 'unknown' : found.running ? 'up' : 'down';
  observed.set(svc, { id: svc.containerId, state, at: Date.now(), order });
}

export function previewRuntime(branch: BranchEntry, paused: boolean) {
  if (paused) return 'paused';
  if (branch.status === 'stopping' || branch.deleting) return 'stopping';
  const services = Object.values(branch.services || {});
  if (branch.status === 'idle' && (branch.lastStopSource || services.some(s => s.status === 'stopped'))) {
    return branch.lastStopSource === 'scheduler' || (branch.lastStopSource === 'system' && branch.heatState === 'cold')
      ? 'sleeping' : 'stopped';
  }
  const states = services.map(svc => {
    const seen = observed.get(svc);
    const check = seen && seen.id === svc.containerId
      ? Date.now() - seen.at > 120_000 ? 'unknown' : seen.state : undefined;
    if (svc.status === 'stopped' || svc.status === 'stopping') return 'stopped';
    if (check === 'unknown' || check === 'missing') return check;
    const recovery = svc.previewRecovery;
    if (recovery && recovery.containerId === svc.containerId && (svc.status === 'error' || svc.status === 'restarting')) {
      if (recovery.phase === 'failed') return 'failed';
      if (recovery.phase !== 'observing') return 'recovering';
    }
    if (svc.status === 'error' || (check === 'down' && svc.status === 'running')) return 'down';
    return svc.status;
  });
  if (states.includes('failed')) return 'failed';
  if (states.includes('missing')) return 'missing';
  if (states.includes('unknown')) return 'unknown';
  if (states.includes('recovering')) return 'recovering';
  if (states.includes('down') || states.includes('stopped')) {
    if (states.includes('running')) return 'partial';
    return states.includes('down') ? 'down' : 'stopped';
  }
  return undefined;
}

export async function inspectOwnedRuntime(
  exec: (command: string) => Promise<{ exitCode: number; stdout: string }>,
  id: string, branch: BranchEntry, profile: string, instance: string,
): Promise<ObservedContainer | null> {
  if (!/^[a-f0-9]{64}$/.test(id)) return null;
  const format = ['{{.Id}}', '{{.Name}}', '{{.State.Status}}', '{{.State.ExitCode}}', '{{.State.OOMKilled}}', '{{.State.FinishedAt}}',
    ...['managed','type','instance','project.id','branch.id','profile.id'].map(k => '{{index .Config.Labels "cds.' + k + '"}}')].join('|');
  const out = await exec("docker inspect --format '" + format + "' " + id);
  const [actual,name,status,code,oom,finishedAt,managed,kind,owner,project,b,p] = out.stdout.trim().split('|');
  if (out.exitCode || actual !== id || !name || !['exited', 'running'].includes(status)
    || managed !== 'true' || kind !== 'app' || owner !== instance || project !== branch.projectId
    || b !== branch.id || p !== profile || !['true','false'].includes(oom)) return null;
  return { containerId: actual, containerName: name.replace(/^\//, ''), running: status === 'running',
    exitCode: Number(code), oomKilled: oom === 'true', finishedAt };
}

export function canRetryPreview(branch: BranchEntry, run: DeploymentRun | undefined, sha: unknown): boolean {
  return !!run && run.id === branch.lastDeploymentRunId && run.branchId === branch.id
    && run.projectId === (branch.projectId || 'default') && run.status === 'failed' && !run.profileId
    && run.failure?.owner === 'cds' && run.failure.retryable === true
    && typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha) && run.commitSha === sha
    && (branch.pinnedCommit || branch.githubCommitSha || branch.ciTargetSha) === sha
    && !intentionalStop(branch) && !['starting', 'building', 'restarting'].includes(branch.status)
    && !['recovering', 'unknown'].includes(previewRuntime(branch, false) || '');
}

function sameContainer(svc: ServiceState, found: ObservedContainer) {
  return !!found.containerId && /^[a-f0-9]{64}$/.test(found.containerId)
    && svc.containerId === found.containerId && svc.containerName === found.containerName
    && !svc.pendingRuntime && (!svc.servingRuntime || svc.servingRuntime.containerId === found.containerId)
    && !svc.staticWeb && svc.runtimeKind !== 'static';
}

export function safeExit(found: ObservedContainer) {
  // Never guess who stopped a container. Unknown exits, normal shutdown, host
  // reboot, signals, and memory pressure each have separate recovery policies.
  return !found.running && found.oomKilled === false && !!found.finishedAt
    && Number.isFinite(Date.parse(found.finishedAt)) && Number.isInteger(found.exitCode)
    && found.exitCode! > 0 && found.exitCode! < 128;
}

export function intentionalStop(branch: BranchEntry): boolean {
  if (branch.archive || branch.deleting || branch.status === 'stopping' || branch.status === 'idle') return true;
  const source = branch.lastStopSource;
  return !!source && source !== 'crash' && (!branch.lastReadyAt || !branch.lastStoppedAt
    || !(Date.parse(branch.lastReadyAt) > Date.parse(branch.lastStoppedAt)));
}

/** The sole writer is the local owner of the exact failed runtime. Neither a
 * browser nor a standby console can request a build or transfer ownership here.
 * An attempt survives a process restart. An ambiguous start is observed before
 * any retry. A superseded lease cannot publish or undo the successor's state. */
export async function healPreviewService(branch: BranchEntry, svc: ServiceState, found: ObservedContainer, io: HealingPorts) {
  const now = io.now || Date.now;
  if (!['running', 'error'].includes(branch.status) && !(branch.status === 'starting' && svc.previewRecovery?.phase === 'starting')) return;
  const reboot = !!io.bootExit?.(found) || (!!io.bootExit && found.running
    && svc.previewRecovery?.containerId === found.containerId && svc.previewRecovery?.phase !== 'observing');
  const stopped = () => branch.status === 'idle' || branch.status === 'stopping'
    || branch.archive || branch.deleting || (!reboot && intentionalStop(branch));
  const acceptedExit = (row: ObservedContainer) => reboot ? io.bootExit?.(row) : safeExit(row);
  if (branch.replicaSets?.[svc.profileId] || !sameContainer(svc, found) || stopped() || !io.eligible()) return;
  const id = found.containerId!;
  const previous = svc.previewRecovery?.containerId === id ? svc.previewRecovery : undefined;
  if ((previous?.phase === 'failed' && !found.running) || (found.running && (!previous || previous.phase === 'observing'))) return;
  if (!found.running && !acceptedExit(found)) return;
  if (previous && previous.nextAt > now() && !(found.running && previous.phase === 'starting')) return;
  if (svc.status !== 'running' && !(svc.status === 'error' && (previous || branch.lastStopSource === 'crash' || reboot))
    && !(svc.status === 'restarting' && previous?.phase === 'starting')) return;
  const lease = io.acquire();
  if (!lease) return;
  const initial = svc.status, generation = branch.lastDeploymentRunId;
  let lastStop = branch.lastStoppedAt;
  let expected = svc.previewRecovery;
  let expectedStatus = initial;
  let result: 'completed' | 'failed' | 'cancelled' = 'cancelled';
  function guard() {
    lease!.assertCurrent('preview recovery ownership');
    if (!io.eligible() || branch.replicaSets?.[svc.profileId] || stopped() || branch.services[svc.profileId] !== svc
      || branch.lastDeploymentRunId !== generation || branch.lastStoppedAt !== lastStop
      || svc.previewRecovery !== expected || svc.status !== expectedStatus || !sameContainer(svc, found)) {
      throw new Error('预览恢复目标已变化');
    }
  }
  let attempts = previous?.attempts || 0;
  if (previous?.phase === 'observing' && Date.parse(found.finishedAt || '') - previous.changedAt >= 60_000) attempts = 0;
  async function publish(phase: Attempt['phase'], delay = 0) {
    guard();
    const time = now();
    expected = svc.previewRecovery = { containerId: id, phase, attempts, changedAt: time, nextAt: time + delay };
    if (phase === 'observing') observeRuntime(svc, true, { containerId: id, containerName: svc.containerName, running: true });
    expectedStatus = svc.status = phase === 'observing' ? 'running' : phase === 'starting' ? 'restarting' : 'error';
    svc.errorMessage = phase === 'failed' ? '服务未恢复，自动重试已停止，请查看服务日志'
      : phase === 'backoff' ? '服务未就绪，稍后自动复查' : undefined;
    await io.persist(guard);
    guard();
  }
  try {
    guard();
    const actual = await io.inspect(id);
    guard();
    if (!actual || !sameContainer(svc, actual) || (!actual.running
      && (!acceptedExit(actual) || actual.finishedAt !== found.finishedAt || found.running))) return;
    // The prior owner may have successfully started the container, then lost
    // its response. Check readiness without issuing another start in that case.
    // A slow service can become ready after the active retry budget runs out.
    // Recheck it passively without resetting the budget or restarting it.
    if (previous?.phase === 'failed' && actual.running) {
      const ready = await io.ready(id);
      guard();
      const final = ready && await io.inspect(id);
      guard();
      if (final && final.running && sameContainer(svc, final)) {
        result = 'completed';
        await publish('observing');
      } else {
        result = 'failed';
        await publish('failed', 120_000);
      }
      return;
    }
    if (!actual.running && attempts >= 3) {
      result = 'failed';
      await publish('failed', 120_000);
      return;
    }
    if (!actual.running || !previous || previous.phase !== 'starting') attempts++;
    if (!reboot && !actual.running && initial === 'running' && (!previous || previous.phase === 'observing')) {
      io.missedCrash?.();
      lastStop = branch.lastStoppedAt;
    }
    await publish('starting', 30_000);
    let healthy = false;
    try {
      if (!actual.running) {
        const fresh = await io.inspect(id);
        guard();
        if (!fresh || !sameContainer(svc, fresh)) throw new Error('容器已变化');
        if (!fresh.running) {
          if (!acceptedExit(fresh) || fresh.finishedAt !== actual.finishedAt) throw new Error('退出时间已变化');
          await io.start(id, guard);
        }
      }
      guard();
      const current = await io.inspect(id);
      guard();
      if (current?.running && sameContainer(svc, current) && await io.ready(id)) {
        guard();
        const final = await io.inspect(id);
        healthy = !!final?.running && sameContainer(svc, final);
      }
    } catch {
      // Command outcome unknown. Never submit a second command in this pass.
    }
    guard();
    result = healthy ? 'completed' : 'failed';
    await publish(healthy ? 'observing' : attempts >= 3 ? 'failed' : 'backoff',
      healthy ? 0 : 30_000 * Math.pow(2, attempts - 1));
  } catch (error) {
    // Stop, replacement and redeploy are higher priority than this observation.
    try { guard(); } catch { return; }
    result = 'failed';
    throw error;
  } finally {
    io.release(lease, result);
  }
}
