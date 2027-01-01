import { DockerObservationEventStream } from './docker-observation-event-stream.js';
import type { ObservationStreamExecutor } from './observation-stream-executor.js';
import type { IShellExecutor } from '../types.js';
import {
  normalizeLogText,
  type ServerEventLogSink,
  type ServerEventSeverity,
} from './server-event-log-store.js';
import {
  classifyDockerLifecycleEvent,
  type DockerLifecycleClassification,
} from './docker-lifecycle-classifier.js';

const VALID_DOCKER_REF = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const INTENT_TTL_MS = 5 * 60 * 1000;

export type ContainerLifecycleIntentKind =
  | 'cds-stop'
  | 'cds-restart'
  | 'cds-remove'
  | 'cds-pre-run-replace'
  | 'cds-stale-cleanup'
  // 停止的三种语义各自成值：谁主动停的、自动降温省资源、失败之后的收尾。
  // 合成一个 cds-stop 时，读者只能靠读 reason 原文自己判断哪一种，而失败收尾
  // 会被说成「无需处理」——这正是把判断推给读者的写法。
  | 'cds-stop-idle'
  | 'cds-stop-after-failure'
  // stop / remove / recreate 必须分开：停止可以原地重启，删除连登记都没了得重新添加，
  // 重建会自己起新容器。合成一个值，下一步就会指向一个不存在的入口（Codex P2）。
  | 'cds-infra-stop'
  | 'cds-infra-remove'
  | 'cds-infra-recreate';

export interface ContainerLifecycleIntent {
  containerName: string;
  kind: ContainerLifecycleIntentKind;
  reason: string;
  requestedAt: string;
  completedAt?: string;
  projectId?: string | null;
  branchId?: string | null;
  profileId?: string | null;
  serviceId?: string | null;
  requestId?: string | null;
  operationId?: string | null;
  actor?: string | null;
  trigger?: string | null;
  operation?: string | null;
  source?: string | null;
  details?: Record<string, unknown>;
}

const lifecycleIntents = new Map<string, ContainerLifecycleIntent>();

function normalizeContainerName(value: string): string {
  return String(value || '').replace(/^\/+/, '').trim();
}

function pruneLifecycleIntents(now = Date.now()): void {
  for (const [name, intent] of lifecycleIntents.entries()) {
    if (now - Date.parse(intent.requestedAt) > INTENT_TTL_MS) lifecycleIntents.delete(name);
  }
}

export function recordContainerLifecycleIntent(intent: Omit<ContainerLifecycleIntent, 'containerName' | 'requestedAt'> & {
  containerName: string;
  requestedAt?: string;
}): ContainerLifecycleIntent | undefined {
  const containerName = normalizeContainerName(intent.containerName);
  if (!containerName) return;
  pruneLifecycleIntents();
  const recorded: ContainerLifecycleIntent = {
    containerName,
    kind: intent.kind,
    reason: intent.reason,
    requestedAt: intent.requestedAt || new Date().toISOString(),
    projectId: intent.projectId ?? null,
    branchId: intent.branchId ?? null,
    profileId: intent.profileId ?? null,
    serviceId: intent.serviceId ?? null,
    requestId: intent.requestId ?? null,
    operationId: intent.operationId ?? null,
    actor: intent.actor ?? null,
    trigger: intent.trigger ?? null,
    operation: intent.operation ?? null,
    source: intent.source ?? null,
    details: intent.details,
  };
  lifecycleIntents.set(containerName, recorded);
  return recorded;
}

export function findRecentContainerLifecycleIntent(containerName: string | undefined | null): ContainerLifecycleIntent | undefined {
  const clean = normalizeContainerName(containerName || '');
  if (!clean) return undefined;
  pruneLifecycleIntents();
  return lifecycleIntents.get(clean);
}

export function clearContainerLifecycleIntentsForTest(): void {
  lifecycleIntents.clear();
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function safeDockerRef(value: string): string | null {
  const clean = normalizeContainerName(value);
  return VALID_DOCKER_REF.test(clean) ? clean : null;
}

export function summarizeDockerInspect(raw: unknown): Record<string, unknown> | undefined {
  const doc = Array.isArray(raw) ? raw[0] : raw;
  if (!doc || typeof doc !== 'object') return undefined;
  const item = doc as Record<string, any>;
  const labels = item.Config?.Labels && typeof item.Config.Labels === 'object'
    ? item.Config.Labels as Record<string, string>
    : {};
  return {
    id: typeof item.Id === 'string' ? item.Id.slice(0, 24) : undefined,
    name: typeof item.Name === 'string' ? item.Name.replace(/^\/+/, '') : undefined,
    image: item.Config?.Image,
    labels: {
      managed: labels['cds.managed'],
      type: labels['cds.type'],
      branchId: labels['cds.branch.id'],
      profileId: labels['cds.profile.id'],
      serviceId: labels['cds.service.id'],
      network: labels['cds.network'],
    },
    state: item.State
      ? {
        status: item.State.Status,
        running: item.State.Running,
        paused: item.State.Paused,
        restarting: item.State.Restarting,
        oomKilled: item.State.OOMKilled,
        dead: item.State.Dead,
        pid: item.State.Pid,
        exitCode: item.State.ExitCode,
        error: item.State.Error,
        startedAt: item.State.StartedAt,
        finishedAt: item.State.FinishedAt,
        health: item.State.Health
          ? {
            status: item.State.Health.Status,
            failingStreak: item.State.Health.FailingStreak,
          }
          : undefined,
      }
      : undefined,
    restartPolicy: item.HostConfig?.RestartPolicy,
    networkMode: item.HostConfig?.NetworkMode,
  };
}

export async function collectContainerDiagnostics(
  shell: IShellExecutor,
  containerRef: string,
  tailLines = 200,
  signal?: AbortSignal,
  expectedId?: string,
): Promise<{
  inspect?: Record<string, unknown>;
  logs?: ReturnType<typeof normalizeLogText>;
  error?: { message: string };
}> {
  const safe = safeDockerRef(containerRef);
  if (!safe) return { error: { message: `unsafe container reference: ${containerRef}` } };

  let inspect: Record<string, unknown> | undefined;
  const inspectResult = await shell.exec(`docker inspect ${shellQuote(safe)}`, { timeout: 5000, executionLane: 'observation', signal });
  if (expectedId && inspectResult.exitCode === 1 && ['', '[]'].includes(inspectResult.stdout.trim())
    && ['no such object', 'no such container'].some(reason => inspectResult.stderr.trim().toLowerCase() === 'error: ' + reason + ': ' + expectedId)) {
    return { error: { message: '事件对应的容器已不存在，无法读取其日志。' } };
  }
  if (inspectResult.exitCode === 0 && inspectResult.stdout.trim()) {
    try {
      const raw = JSON.parse(inspectResult.stdout);
      if (expectedId && (!Array.isArray(raw) || raw.length !== 1 || raw[0]?.Id !== expectedId)) {
        return { error: { message: '容器运行身份与事件不符，已保留原始事件。' } };
      }
      inspect = summarizeDockerInspect(raw);
    } catch {
      if (expectedId) return { error: { message: '无法核实容器身份，已保留原始事件。' } };
      inspect = { parseError: inspectResult.stdout.slice(0, 2000) };
    }
  }

  const logsResult = await shell.exec(
    `docker logs --timestamps --tail ${Math.max(1, Math.min(tailLines, 1000))} ${shellQuote(safe)}`,
    { timeout: 7000, executionLane: 'observation', signal },
  );
  const rawLogs = `${logsResult.stdout || ''}${logsResult.stderr || ''}`;
  return {
    inspect,
    logs: rawLogs ? normalizeLogText(rawLogs, tailLines) : undefined,
    error: inspectResult.exitCode !== 0 && logsResult.exitCode !== 0
      ? { message: `${inspectResult.stderr || inspectResult.stdout || ''}${logsResult.stderr || logsResult.stdout || ''}`.slice(0, 1200) }
      : undefined,
  };
}

function abnormalHealth(action: string): boolean {
  // An unhealthy status also ends with the word "healthy".
  return action.startsWith('health_status') && !/^health_status:\s*(?:healthy|starting)\s*$/.test(action);
}

function eventSeverity(action: string, attrs: Record<string, string>): ServerEventSeverity {
  const normalized = action.toLowerCase();
  if (normalized.includes('oom') || normalized === 'die' || normalized === 'kill' || normalized === 'destroy') return 'error';
  if (abnormalHealth(normalized)) return 'error';
  if (normalized === 'stop' || normalized === 'restart') return 'warn';
  const exitCode = attrs.exitCode || attrs.exitcode;
  if (exitCode && exitCode !== '0') return 'error';
  return 'info';
}

function dockerLifecycleSeverity(
  baseSeverity: ServerEventSeverity,
  action: string,
  classification?: DockerLifecycleClassification,
  lifecycleIntent?: ContainerLifecycleIntent,
): ServerEventSeverity {
  if (!classification) return baseSeverity;
  if (classification.unexpected) return 'error';

  const normalized = action.toLowerCase();
  const lifecycleAction = normalized.includes('oom')
    || normalized === 'die'
    || normalized === 'kill'
    || normalized === 'destroy'
    || normalized === 'stop';
  if (lifecycleIntent && lifecycleAction) return 'warn';
  return 'info';
}

function shouldCaptureDiagnostics(action: string): boolean {
  const normalized = action.toLowerCase();
  return normalized === 'die'
    || normalized === 'oom'
    || normalized === 'kill'
    || normalized === 'stop'
    || normalized === 'destroy'
    || normalized === 'restart'
    || abnormalHealth(normalized);
}

function shouldRecordDockerEvent(action: string): boolean {
  const normalized = action.toLowerCase();
  if (normalized.startsWith('exec_') || normalized === 'attach') return false;
  return normalized === 'create'
    || normalized === 'start'
    || normalized === 'stop'
    || normalized === 'die'
    || normalized === 'kill'
    || normalized === 'oom'
    || normalized === 'destroy'
    || normalized === 'restart'
    || normalized === 'pause'
    || normalized === 'unpause'
    || normalized.startsWith('health_status');
}

export class DockerEventMonitor {
  private readonly eventStream?: DockerObservationEventStream;
  constructor(
    private readonly shell: IShellExecutor,
    private readonly store: ServerEventLogSink | null | undefined,
    private readonly onManagedEvent?: (event: {
      action: string;
      containerId?: string;
      containerName?: string;
      branchId?: string;
      profileId?: string;
      serviceId?: string;
      attrs: Record<string, string>;
      status?: string;
      exitCode?: number;
      oomKilled?: boolean;
      inspect?: Record<string, unknown>;
      lifecycleIntent?: ContainerLifecycleIntent;
    }) => void | Promise<void>,
    streams?: ObservationStreamExecutor,
  ) {
    if (streams) this.eventStream = new DockerObservationEventStream(streams,
      ['events', '--filter', 'label=cds.managed=true', '--format', '{{json .}}'],
      (line, signal) => this.handleLine(line, signal),
      reason => this.store?.record({ category: 'docker', severity: 'warn', source: 'docker-events', action: 'monitor.warning', message: reason }));
  }

  start(): void {
    if (!this.store) return;
    if (!this.eventStream) {
      this.store.record({ category: 'docker', severity: 'warn', source: 'docker-events', action: 'monitor.unavailable', message: '事件读取执行器未配置，无法确认容器事件。' });
      return;
    }
    this.eventStream.start();
  }
  stop(): Promise<void> { return this.eventStream?.stop() ?? Promise.resolve(); }

  private async handleLine(line: string, signal?: AbortSignal): Promise<void> {
    if (!this.store || signal?.aborted) return;
    let evt: any;
    try {
      evt = JSON.parse(line);
    } catch {
      this.store.record({
        category: 'docker',
        severity: 'warn',
        source: 'docker-events',
        action: 'parse-failed',
        message: line,
      });
      return;
    }

    const action = String(evt.Action || evt.status || 'unknown');
    if (!shouldRecordDockerEvent(action)) return;
    const attrs = (evt.Actor?.Attributes && typeof evt.Actor.Attributes === 'object')
      ? evt.Actor.Attributes as Record<string, string>
      : {};
    const containerName = attrs.name || attrs['container'];
    const branchId = attrs['cds.branch.id'];
    const profileId = attrs['cds.profile.id'];
    const serviceId = attrs['cds.service.id'];
    const severity = eventSeverity(action, attrs);
    // A queued event can outlive its container. By then another generation
    // may already own its name. Prefer the immutable id in both event formats.
    const ids = [evt.Actor?.ID, evt.id].filter((v): v is string => typeof v === 'string' && !!v);
    const fullId = ids.find(v => /^[a-f0-9]{64}$/.test(v));
    const conflict = fullId && ids.some(v => !fullId.startsWith(v));
    const eventId = fullId || ids[0];
    const skip = conflict ? 'conflicting-identity' : action.toLowerCase() === 'destroy' ? 'container-destroyed' : undefined;
    const ref = fullId || containerName || eventId;
    const diagnostics = !skip && ref && shouldCaptureDiagnostics(action)
      ? await collectContainerDiagnostics(this.shell, ref, 300, signal, fullId)
      : {};
    if (signal?.aborted) return;
    const state = diagnostics.inspect?.state as Record<string, unknown> | undefined;
    // 原地重启用不可变 CID 执行；Docker 事件同时携带名字和完整 ID。
    const candidateIntent = conflict ? undefined
      : findRecentContainerLifecycleIntent(eventId) || findRecentContainerLifecycleIntent(containerName);
    // 纳秒 epoch 超过 JS 安全整数；先归一为整数微秒，避免浮点毫秒把边界后的事件舍入到窗口内。
    const eventTimeMicros = Math.round(Number(evt.timeNano) / 1_000);
    // 仅关联重启命令执行窗口里的事件；启动后再次崩溃不能被旧重启意图掩盖。
    // A later operation registered while an older event waited in the
    // stream cannot explain that event, even if it has the same name.
    const predatesIntent = fullId && candidateIntent && Number.isFinite(eventTimeMicros)
      && eventTimeMicros > 0 && eventTimeMicros < Date.parse(candidateIntent.requestedAt) * 1_000;
    const lifecycleIntent = predatesIntent ? undefined : candidateIntent?.kind !== 'cds-restart' ? candidateIntent
      : Number.isFinite(eventTimeMicros) && eventTimeMicros >= Date.parse(candidateIntent.requestedAt) * 1_000
        && (!candidateIntent.completedAt || eventTimeMicros < (Date.parse(candidateIntent.completedAt) + 1) * 1_000)
        ? candidateIntent : undefined;
    const normalizedAction = action.toLowerCase();
    const exitCode = Number.isFinite(Number(state?.exitCode ?? attrs.exitCode))
      ? Number(state?.exitCode ?? attrs.exitCode)
      : undefined;
    const oomKilled = typeof state?.oomKilled === 'boolean'
      ? state.oomKilled
      : action.toLowerCase().includes('oom') || undefined;
    const status = typeof state?.status === 'string'
      ? state.status
      : attrs.exitCode ? 'exited' : undefined;
    const classification = ['die', 'kill', 'destroy', 'oom'].includes(normalizedAction)
      ? classifyDockerLifecycleEvent({
        action,
        containerName,
        status,
        exitCode,
        oomKilled,
        attrs,
        lifecycleIntent,
      })
      : undefined;
    const recordedSeverity = dockerLifecycleSeverity(severity, action, classification, lifecycleIntent);

    this.store.record({
      category: 'docker',
      severity: conflict ? 'error' : recordedSeverity,
      source: 'docker-events',
      action,
      // 展示面必须看得见结论。infra 容器不带 cds.branch.id / cds.profile.id，index.ts 的
      // 分支状态同步会提前 return，那条带 reason 的事件根本不会产生——结论只剩 details 里
      // 一份没人展开的字段。
      // 按「技术细节：」切，不是按第一个句号切：只有匹配到 CDS 意图的那几条把结论放在首句，
      // OOM / 正常退出 / destroy 的「这不是崩溃」「下一步去查什么」都在后面的句子里，
      // 按句号截会把它们全丢掉，展示面就又只剩症状了（Codex 第六轮 P2）。
      // 切掉的只有技术细节串，它原样留在 details.classification 里。
      message: classification
        ? `docker ${action}${containerName ? `: ${containerName}` : ''} — ${classification.reason.split('技术细节：')[0].trim()}`
        : `docker ${action}${containerName ? `: ${containerName}` : ''}${lifecycleIntent ? ` (matched ${lifecycleIntent.kind})` : ''}`,
      projectId: lifecycleIntent?.projectId || null,
      branchId: branchId || null,
      profileId: profileId || null,
      serviceId: serviceId || null,
      requestId: lifecycleIntent?.requestId || null,
      operationId: lifecycleIntent?.operationId || null,
      operationKind: lifecycleIntent?.operation || lifecycleIntent?.kind || null,
      operationTrigger: lifecycleIntent?.trigger || null,
      operationActor: lifecycleIntent?.actor || null,
      operationSource: lifecycleIntent?.source || null,
      containerName: containerName || null,
      status,
      exitCode,
      oomKilled,
      docker: {
        id: conflict ? undefined : eventId,
        type: evt.Type,
        action,
        from: evt.from,
        time: evt.time,
        timeNano: evt.timeNano,
        attributes: attrs,
      },
      inspect: diagnostics.inspect,
      logs: diagnostics.logs,
      error: diagnostics.error,
      details: {
        ...(skip ? { diagnosticsSkipped: skip } : {}),
        ...(lifecycleIntent ? { lifecycleIntent } : {}),
        ...(classification ? {
          classification: {
            source: classification.source,
            stopClass: classification.stopClass,
            unexpected: classification.unexpected,
            nextServiceStatus: classification.nextServiceStatus,
            nextBranchStatus: classification.nextBranchStatus,
            reason: classification.reason,
          },
        } : {}),
      },
    });

    if (conflict) return;
    try {
      await this.onManagedEvent?.({
        action,
        containerId: eventId,
        containerName,
        branchId,
        profileId,
        serviceId,
        attrs,
        status,
        exitCode,
        oomKilled,
        inspect: diagnostics.inspect,
        lifecycleIntent,
      });
    } catch (err) {
      this.store.record({
        category: 'docker',
        severity: 'warn',
        source: 'docker-events',
        action: 'state-sync.failed',
        message: `docker event state sync failed: ${(err as Error).message}`,
        branchId: branchId || null,
        profileId: profileId || null,
        serviceId: serviceId || null,
        containerName: containerName || null,
      });
    }
  }
}
