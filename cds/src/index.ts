import { githubExpressLocked } from './services/github-express-policy.js';
import { RouteProbeTiming, scheduleHandoffMonitor } from './services/readiness-monitor.js';
import { dashboardParkedAt, registerDashboard, registerPreview, takeDashboard, takePreview } from './services/dashboard-handoff.js';
import { logLauncherStages, logStartupStage, restoreWithPools, watchFirstDashboardRequest } from './services/startup-timing.js';
import { notificationFunction } from './shared/notification-templates.js';
import { HOLE_ICON } from './loading-pages/gem.js';
import { NotificationReportRecorder, systemForProject } from './services/notification-report.js';
import type { AlarmEvent } from './services/alarm-route.js';
import { BranchLifecycleService, stopBranchForLifecycle } from './services/branch-lifecycle.js';
import { inspectionHealthDocument } from './services/project-inspections.js';
import { createProjectInspectionsRouter } from './routes/project-inspections.js';
import { internalPendingReplayAuth } from './services/internal-pending-replay-auth.js';
import { requestArtifactWaitRefresh } from './services/artifact-admission-wait.js';
import { createArtifactReceiptCheck } from './services/artifact-workflow-receipts.js';
import { AlarmRelay, registerAlarmRelayRoutes } from './services/alarm-relay.js';
import { identityForAlarm } from './services/alarm-identity.js';
import { resumeMaintenanceDeploys, saveDispatchBranch, unresolvedWebhookDispatches } from './services/webhook-maintenance-retry.js';
import { isSelfUpdateDraining } from './services/deploy-drain.js';
import { defaultLocalhostDeploy } from './routes/github-webhook.js';
import http from 'node:http';
import { redactHostedSitePreviewLog } from './services/hosted-site-preview-log-policy.js';
import os from 'node:os';
import * as v8 from 'node:v8';
import tls from 'node:tls';
import express from 'express';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { loadConfig } from './config.js';
import {
  discoverComposeFiles,
  parseCdsCompose,
  resolveEnvTemplates,
  resolveCommandTemplate,
} from './services/compose-parser.js';
import fs from 'node:fs';
import { createServer, installSpaFallback, broadcastActivity, nextActivitySeq, type ServerDeps } from './server.js';
import type { ActivityEvent } from './server.js';
import { ShellExecutor } from './services/shell-executor.js';
import { IsolatedShellExecutor } from './services/isolated-shell-executor.js';
import { confirmMaintenanceBoot } from './services/self-maintenance-retention.js';
import { ContainerLogStreamHub } from './services/container-log-stream-hub.js';
import { ObservationStreamExecutor } from './services/observation-stream-executor.js';
import { StateService } from './services/state.js';
import { DEPLOYMENT_RUN_TERMINAL_STATUSES, DeploymentRunService } from './services/deployment-run.js';
import { activeBranchServices } from './services/branch-extra-services.js';
import { isAutoWakeEligible } from './services/branch-wake-eligibility.js';
import { branchUsesPrebuiltMode } from './services/deploy-runtime.js';
import { runEntrypointSelfCheck, resolveSelfCheckBaseUrl } from './services/entrypoint-reachability.js';
import { WorktreeService } from './services/worktree.js';
import { ContainerService, type WakeHttpConfirmation, resolveEffectiveProfile, computeProfileAliases } from './services/container.js';
import { deploymentInputBranch } from './services/deployment-input.js';
import { branchEntrypointDepsFromState, resolveBranchPublishedEntrypoints } from './services/preview-entrypoints.js';
import { hostedPreviewEntrypointsEnv } from './services/hosted-sso.js';
import { parseCdsRefs, resolveCdsRef, cdsRefResolverDepsFromState } from './services/cross-project-refs.js';
import { describeListenDecision, resolveListenHost, type ListenHostDecision } from './services/listen-host.js';
import {
  auditInfraExposure, detectInfraKind, renderExposureReport, resolveRuntimeFirewallGuard,
  type FirewallBackendSnapshot, type InfraExposureInput, type InfraExposureReport,
} from './services/infra-exposure-audit.js';
import {
  evaluateDailyHealth,
  type BackupTargetRef,
  type HealthInfraFact,
  type HealthPlatformStoreFact,
  type InfraExemptionFact,
  platformStoreFacts,
} from './services/platform-daily-health.js';
import type { BackupHealthRecord } from './services/backup-panel.js';
import { readSupplementalBackupHealth, supplementalBackupFindings } from './services/supplemental-backup-health.js';
import { evaluateInfraAuthentication } from './services/infra-auth-policy.js';
import {
  backupDirCandidates, buildMysqlDumpScript, buildNacosDumpScript, buildPostgresDumpScript,
  buildRabbitmqDumpScript, extractBackupScopeNote, extractBackupGapNote, backupScopeGaps,
  buildRedisBackupProbeScript,
  buildRedisSnapshotCopyArgv,
  controlPlaneMongoBackupConfig,
  redisAuthFromServiceDefinition,
  redisUsernameFromServiceDefinition,
  redisProbeStdin, buildSizeCappedCommand, parseDfAvailableBytes, planInfraBackups,
  backupCoverageGaps, isBackupRoundHealthy, shouldSkipForDiskPressure, summarizeBackupRound,
  shouldSkipOffsiteThisRound, INFRA_BACKUP_HEALTH_FILE, INFRA_BACKUP_INTERVAL_MS, backupFailureReason,
  type BackupOutcome,
} from './services/infra-backup-schedule.js';
import { platformTasks } from './services/platform-tasks.js';
import { BackupRetentionService } from './services/backup-retention.js';
import { OwnedResourceLifecycle } from './services/owned-resource-task.js';
import { IMAGE_CACHE_DISK_RESERVE_BYTES, ImageCacheGovernance, collectImageCacheReferences, configureImageCacheGovernance } from './services/image-cache-governance.js';
import { rememberReclaim } from './services/preview-reclaim.js';
import { startReclaimSchedule } from './services/reclaim-lock.js';
import { beginOffsiteBackup } from './services/ops-signals.js';
import { r2BackupConfigFromEnv, uploadAndVerifyR2Backup } from './services/infra-backup-r2.js';
import { evaluateInfrastructureHealth, infrastructureContainerHealth } from './services/infrastructure-health.js';
import {
  externalPortAuditConfigFromEnv,
  runExternalPortAudit,
  type ExternalPortAuditFamily,
} from './services/external-port-audit.js';
import { ProxyService, resolveBranchUpstream } from './services/proxy.js';
import { SchedulerService } from './services/scheduler.js';
import { readForwarderPreviewActivity } from './forwarder/preview-activity.js';
import { isTrustedProbeFingerprint } from './services/probe-marker.js';
import { JanitorService, defaultDiskUsage, createJanitorDockerAdapters } from './services/janitor.js';
import { withBootRetry, diagnoseDisksForBootFailure } from './services/boot-retry.js';
import { diskGuard, resolveDockerDataRoot } from './services/disk-guard.js';
import { schedulerResourcePressure } from './services/scheduler-pressure.js';
import { AutoLifecycleService } from './services/auto-lifecycle.js';
import { InfraFlapWatchdog } from './services/infra-flap-watchdog.js';
import { InfraLifecycleWatcher } from './services/infra-lifecycle-watcher.js';
import { BackupRetentionOperationError } from './services/backup-retention.js';
import { mysqlMemoryFindings, mysqlMemoryIssues, mysqlMemoryObservation } from './services/infra-backup-memory.js';
import { runMysqlExport, type ExportProgress } from './services/infra-backup-progress.js';
import { scheduleInfraBackups, startupInspector, StartupAuditUnavailable, verifyBackupResume, type BackupResume } from './services/infra-backup-resume.js';
import { runBackupTargetWithLease } from './services/infra-backup-target.js';
import { BridgeService } from './services/bridge.js';
import { buildPreviewUrlForProject } from './services/comment-template.js';
import { previewSlugMatchPercent } from './services/preview-slug.js';
import { isPublicPreviewDiscoveryEnabled } from './services/public-exposure-policy.js';
import crypto from 'node:crypto';
import { createHash } from 'node:crypto';
import { BranchDispatcher, HttpSnapshotFetcher } from './scheduler/dispatcher.js';
import { ExecutorAgent } from './executor/agent.js';
import { createExecutorRouter } from './executor/routes.js';
import { ExecutorRegistry } from './scheduler/executor-registry.js';
import { createSchedulerRouter } from './scheduler/routes.js';
import { createClusterRouter } from './routes/cluster.js';
import { createUptimeRouter } from './routes/uptime.js';
import { createMonitorOnboardingRouter } from './routes/monitor-onboarding.js';
import { MonitorOnboardingService } from './services/monitor-onboarding.js';
import { matchPreviewHost } from './services/uptime-custom-monitor.js';
import { createPublicStatusRouter, createStatusPageAdminRouter } from './routes/public-status.js';
import { runMonitorDiscovery, type DiscoveryRunSummary } from './services/monitor-discovery-runner.js';
import { customProbeTargetId } from './services/uptime-custom-monitor.js';
import { observeScheduledJobs } from './services/scheduled-job-health.js';
import { UptimeHistoryPrefetch, UptimeMonitorService, uptimeConfigFromEnv, type UptimeAlertEventType, type UptimeAlertEventData } from './services/uptime-monitor.js';
import { StateCapacity, type CapacityAlert } from './services/state-capacity.js';
import { cdsEventsBus } from './services/cds-events-bus.js';
import { setReleaseHealthSource } from './services/release-health-snapshot.js';
import { openMongoReleaseOrderStore } from './services/release-order-store.js';
import { availabilityOverRange, bucketizeSamples, latencyPercentile } from './services/uptime-metrics.js';
import { monitorIncidentPath, monitorReportUrl } from './services/monitor-incident-link.js';
import { setMaxConcurrentBuildsProvider, buildGateStatus } from './services/build-gate.js';
import { evaluateBuildGateHealth } from './services/build-gate-health.js';
import { updateEnvFile, defaultEnvFilePath } from './services/env-file.js';
import { getCdsAiAccessKey } from './config/known-env-keys.js';
import { createGracefulShutdownController } from './services/graceful-shutdown.js';
import { PreviewCacheSync } from './services/preview-cache-sync.js';
import { readPreviewManifest } from './services/preview-cache-manifest.js';
import { ForwarderRoutePublisher } from './services/forwarder-route-publisher.js';
import { PreviewCanaryService, type PreviewCanaryTarget, branchProbeTarget, selectCanaryTargets } from './services/preview-canary.js';
import { syncAllSystemdUnits } from './services/systemd-sync.js';
import { resolveWorkloadCgroup } from './services/workload-cgroup.js';
import { startEventLoopLagMonitor } from './services/event-loop-lag.js';
import { startMainThreadDiagnostics } from './services/main-thread-diagnostics.js';
import { branchEvents, nowIso } from './services/branch-events.js';
import { archiveBranchContainerLogs } from './services/container-log-archiver.js';
import { reconcileStaleDeployDispatches, type DeployDispatchReconcileResult } from './services/deploy-dispatch-reconciler.js';
import { settleMemberAfterStop } from './services/replica-stop.js';
import { hasYoungActiveLease } from './services/deploy-stuck-reconciler.js';
import { AsyncStuckDeployReconciler, stuckDeploySaveHints } from './services/async-stuck-deploy-reconciler.js';
import { createReleaseGitRunner } from './services/release-git-reader.js';
import { shouldRetryInterruptedWebhookDispatch, isDeployDispatchRetryEnabled } from './services/deploy-dispatch-retry.js';
import { ResourceUsageSampler, getLatestResourceUsage, getObservedRunningContainerNames, forgetConfirmedStoppedContainers } from './services/resource-usage-sampler.js';
import { serviceRuntimeRefs, servingRuntime } from './services/service-runtime.js';
import { stopServiceForCooling } from './services/scheduler-service-stop.js';
import { deploymentPhaseBudget, deploymentPreviewMemoryCapacity, restoreDeploymentMemoryReservations } from './services/deployment-phase-budget.js';
import { isRemoteExecutorOwned } from './services/executor-ownership.js';
import { httpLogStoreFromEnv } from './services/http-log-store.js';
import { agentActivityStoreFromEnv } from './services/agent-activity-store.js';
import { serverEventLogStoreFromEnv } from './services/server-event-log-store.js';
import { OffHostAuditLogSink, offHostAuditConfigFromEnv } from './services/offhost-audit-log.js';
import { installProcessFuse } from './services/process-fuse.js';
import { AuditLiveness, recordAuditFailure } from './services/audit-liveness.js';
import { reconcileSelfUpdateOutcome } from './services/self-update-outcome.js';
import { resolveStateBootstrapMode, seedStateFromJsonIfAllowed } from './services/state-bootstrap.js';
import { AutoWakeAdmission } from './services/auto-wake-admission.js';
import { migratedProfile } from './services/legacy-data.js';
import { reconcileHostRebootBranch, shouldPruneDeletedBranchStartupResidue } from './services/startup-reconcile.js';
import { isPreviewInstance, PreviewInstanceShellExecutor } from './services/preview-instance.js';
import { previewMirrorBlockedByRealData, seedPreviewInstanceDemoData } from './services/preview-instance-seed.js';
import { readPreviewMirror, registerLoadedPreviewMirror } from './services/preview-mirror.js';
import { sweepOrphanCdsContainers, isOrphanReaperEnabled, computeCdsInstanceId } from './services/orphan-container-reaper.js';
import { CheckRunRunner } from './services/check-run-runner.js';
import { GitHubAppClient } from './services/github-app-client.js';
import { diagnoseCiImage, ciDiagnosisSnapshot } from './services/ci-image-diagnosis.js';
import { startRotationRecoveryArtifactCleanup } from './services/infra-local-recovery-drill.js';

(globalThis as unknown as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT = new Date().toISOString();
import type { ServerEventLogSink, ServerEventSeverity } from './services/server-event-log-store.js';
import { DockerEventMonitor } from './services/container-diagnostics.js';
import { beginRuntimeScan, healPreviewService, inspectOwnedRuntime, safeExit, intentionalStop } from './services/preview-healing.js';
import { applyDockerStop, saveBranchStop } from './services/docker-lifecycle-state.js';
import { SystemLogMonitor } from './services/system-log-monitor.js';
import {
  BranchOperationCoordinator,
  type BranchOperationKind,
  type BranchOperationLease,
  type BranchOperationTrigger,
  type PendingWebhookDeploy,
} from './services/branch-operation-coordinator.js';
import { pendingDeployRoute, pendingDeployBody } from './services/branch-operation-coordinator.js';

// .cds.env 注入 process.env 的逻辑搬到 ./load-env.js，并被 ./config.js 顶部
// side-effect import。这里保留 side-effect import 是为了即便有人未来调整
// import 顺序、把 config 的 import 挪走，env loading 也仍然先于业务模块求值。
import './load-env.js';
import { parseCsv } from './util/parse-csv.js';
import type { BranchEntry, BuildProfile } from './types.js';
import { bootExit, enrolled, enrollMain, mainCandidate, mainOrder, proofFor, verifyCrashRuntime, verifyMainStart } from './services/main-recovery.js';
import { combinedOutput } from './types.js';
import { backfillReportReadScope } from './services/connection/pairing-service.js';
import { withAlarmDeliveryHistory } from './services/alarm-delivery-history.js';
import { MapNotifier, readMapNotifierSettings, buildNotificationPayload, type MapNotifierAlert } from './services/map-notifier.js';
import { isSealedSecret } from './infra/secret-seal.js';
import { AlarmLedger, countLiveAlarmChannels } from './services/alarm-channel.js';
import { channelConfigured, classifyAlert, routeAlarm, notificationChannelSelected, renderAlarmMessage } from './services/alarm-route.js';
import { sendAlarm, configurePhoneDispatch } from './services/alarm-dispatch.js';
import { registerAlarmChannelRoutes } from './routes/alarm-channels.js';
import { AlarmChannel, missingAlarmEnvKeys } from './services/alarm-channel.js';
import { buildSelfCheck, readHttpSelfCheckStats, readSelfCheckRuntimeStatus, wireSchedulerPreviewActivitySelfCheck, SELF_CHECK_PATH, type SelfCheckDeps } from './services/self-check.js';
import { ensureSelfMonitoring } from './services/self-monitoring-bootstrap.js';
import { selfStatusCache } from './services/self-status-cache.js';
import { selfCheckAuth, SELF_CHECK_HEADER } from './services/self-check-auth.js';
import { attachProductionChanges } from './services/perception-changes.js';


// performance.now() includes Node startup and evaluation of static dependencies.
logStartupStage('module-load', 0);
if (process.env.CDS_SYSTEMD_MASTER_PARENT_PID === String(process.ppid)) {
  logLauncherStages(process.env.CDS_MASTER_LAUNCH_TIMING);
}
delete process.env.CDS_MASTER_LAUNCH_TIMING;
// 尽早区分启动期间真实的事件循环阻塞和可并行的异步等待。模块加载独立计时。
startMainThreadDiagnostics();
const configPath = process.argv[2] || undefined;
const config = loadConfig(configPath);

/**
 * 启动依赖起不来时的磁盘诊断：**仓库盘与 docker 数据根都量**（Codex 十轮 P2）。
 * mongo 的数据落在 docker 那侧，两者常不在同一个文件系统上；2026-07-27 撑爆的
 * 正是 containerd（159GB），只量仓库盘会让这句提示恰好在真凶场景下不出现。
 * 运行期 diskGuard 早就两处都量，但启动失败时进程走不到那里，故这里自己量全。
 */
function diagnoseBootDisks(): string | null {
  const readings: Array<{ label: string; usage: { totalBytes: number; freeBytes: number } | null }> = [
    { label: config.repoRoot, usage: defaultDiskUsage(config.repoRoot) },
  ];
  try {
    const dockerRoot = resolveDockerDataRoot();
    if (dockerRoot) readings.push({ label: `docker: ${dockerRoot}`, usage: defaultDiskUsage(dockerRoot) });
  } catch { /* docker 不可用就只量仓库盘，不能因为诊断本身抛错吞掉真正的启动错误 */ }
  return diagnoseDisksForBootFailure(readings);
}

// 预览实例（CDS 托管 CDS，MVP）：宿主操作命令统一拦截成友好错误，
// 其余（git 等）放行。详见 services/preview-instance.ts 头注释。
const operationShell = new IsolatedShellExecutor(new ShellExecutor(), {
  isolatedLane: 'operation', concurrency: 9, reservedCleanup: 1, maxQueued: 64, defaultTimeoutMs: 15 * 60_000,
});
// 页面轮询、资源采样和回收盘点仍是原来的 2 个槽；另加 2 个只给部署核对用，
// 免得部署查询在队列里等到期限用完、一次都没执行就超时（2026-12-04 复盘）。
const localShell = new IsolatedShellExecutor(operationShell, { concurrency: 4, reservedDeploymentChecks: 2 });
const startupStreams = new ObservationStreamExecutor();
const eventStreams = new ObservationStreamExecutor(2);
const userLogStreams = new ObservationStreamExecutor(2);
const journalStreams = new ObservationStreamExecutor(1);
const userLogHub = new ContainerLogStreamHub(userLogStreams);
const shell = isPreviewInstance()
  ? new PreviewInstanceShellExecutor(localShell)
  : localShell;
// 操作池只预热自有IPC进程；预览实例的宿主命令仍由外层守卫拒绝，Git也不延后从大Master建进程。
async function startExecutionPool(name: string, pool: IsolatedShellExecutor | ObservationStreamExecutor, warning: string): Promise<void> {
  try {
    await pool.start();
    console.log(`[execution-pool] ${JSON.stringify({ name, outcome: 'ready', ...pool.getLifecycle(), stats: pool.getStats() })}`);
  } catch {
    console.warn(warning);
    console.warn(`[execution-pool] ${JSON.stringify({ name, outcome: 'unavailable', ...pool.getLifecycle() })}`);
  }
}
const executionPoolStartedAt = performance.now();
await startExecutionPool('operation', operationShell, '[execution] 操作执行器暂不可用；明确拒绝任务，不从Master启动命令。');
async function warmObservationPools(): Promise<void> {
  if (isPreviewInstance()) return;
  await Promise.all([
    startExecutionPool('observation', localShell, '[observation] 状态查询执行器暂不可用；保留控制面启动并明确拒绝观测查询。'),
    startExecutionPool('startup-log', startupStreams, '[observation] 启动日志执行器暂不可用；启动信号不报告就绪。'),
    startExecutionPool('journal', journalStreams, '[observation] 系统日志执行器暂不可用；保留明确失败诊断。'),
    startExecutionPool('user-log', userLogStreams, '[observation] 用户日志执行器暂不可用；保留明确失败和重试入口。'),
    startExecutionPool('container-event', eventStreams, '[observation] 容器事件执行器暂不可用；保留未知状态。'),
  ]);
}
if (isPreviewInstance()) {
  console.log('[preview-instance] CDS 预览实例模式已启用：宿主操作(docker/systemd/nginx)已禁用，');
  console.log('[preview-instance] 后台服务(janitor/auto-lifecycle/docker-events/self-update)将跳过启动。');
}

const MASTER_MEMORY_MONITOR_INTERVAL_MS = Math.max(
  10_000,
  Number.parseInt(process.env.CDS_MASTER_MEMORY_MONITOR_INTERVAL_MS || '', 10) || 30_000,
);
const MASTER_MEMORY_EVENT_MIN_INTERVAL_MS = Math.max(
  30_000,
  Number.parseInt(process.env.CDS_MASTER_MEMORY_EVENT_MIN_INTERVAL_MS || '', 10) || 120_000,
);
const STALE_DEPLOY_DISPATCH_RECONCILE_INTERVAL_MS = Math.max(
  60_000,
  Number.parseInt(process.env.CDS_STALE_DEPLOY_DISPATCH_RECONCILE_INTERVAL_MS || '', 10) || 300_000,
);
// 2026-06-23 重试风暴根因护栏（详见 services/deploy-dispatch-retry.ts）。
// 历史实现对 stale webhook dispatch 无限重试、无退避、age 永不触发，导致
// 「7 小时前的构建还在跑」的幽灵 + 部署风暴打满 CPU。下面三个上限封死它：
const DEPLOY_DISPATCH_MAX_RETRIES = Math.max(
  0,
  Number.parseInt(process.env.CDS_DEPLOY_DISPATCH_MAX_RETRIES || '', 10) || 3,
);
const DEPLOY_DISPATCH_MAX_AGE_MS = Math.max(
  60_000,
  Number.parseInt(process.env.CDS_DEPLOY_DISPATCH_MAX_AGE_MS || '', 10) || 6 * 60 * 60 * 1000,
);
const DEPLOY_DISPATCH_RETRY_BACKOFF_MS = Math.max(
  0,
  Number.parseInt(process.env.CDS_DEPLOY_DISPATCH_RETRY_BACKOFF_MS || '', 10) || 5 * 60 * 1000,
);
// 2026-06-24 用户决策：部署重试默认**关闭**（治重试风暴）。
// 上面三个上限（maxRetries/backoff/age）是 2026-06-23 加的护栏，但没根治风暴——
// 多个部署来源（webhook + 对账补发 + 抢占后重建）互相叠加仍打满 CPU，导致整个 CDS
// 进不去。现改为默认不自动补发 stale dispatch；需要时显式开
// `CDS_DEPLOY_DISPATCH_RETRY_ENABLED=1` 才恢复（恢复后才受 maxRetries/backoff/age 约束）。
// 对账器仍会把 stale 标记为 interrupted（纯记账），只是不再自动触发部署。
// 判定走 deploy-dispatch-retry.ts 的纯函数 isDeployDispatchRetryEnabled（单测锁「默认关」）。
const DEPLOY_DISPATCH_RETRY_ENABLED = isDeployDispatchRetryEnabled(
  process.env.CDS_DEPLOY_DISPATCH_RETRY_ENABLED,
);

function mb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

function startMasterMemoryMonitor(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (!store) return null;
  let lastSeverity: ServerEventSeverity | null = null;
  let lastRecordedAt = 0;
  let maxHeapUsed = 0;
  let maxRss = 0;

  const sample = () => {
    const mem = process.memoryUsage();
    const heapStats = v8.getHeapStatistics();
    maxHeapUsed = Math.max(maxHeapUsed, mem.heapUsed);
    maxRss = Math.max(maxRss, mem.rss);
    const heapLimit = heapStats.heap_size_limit || 0;
    const heapRatio = heapLimit > 0 ? mem.heapUsed / heapLimit : 0;
    const severity: ServerEventSeverity | null =
      heapRatio >= 0.9 ? 'error' :
        heapRatio >= 0.75 ? 'warn' :
          null;
    const now = Date.now();
    if (!severity) {
      if (lastSeverity && heapRatio < 0.65) lastSeverity = null;
      return;
    }
    if (lastSeverity === severity && now - lastRecordedAt < MASTER_MEMORY_EVENT_MIN_INTERVAL_MS) return;
    lastSeverity = severity;
    lastRecordedAt = now;
    const message =
      `cds-master heap pressure ${Math.round(heapRatio * 100)}% ` +
      `(heapUsed=${mb(mem.heapUsed)}MB heapLimit=${mb(heapLimit)}MB rss=${mb(mem.rss)}MB)`;
    store.record({
      category: 'system',
      severity,
      source: 'cds-master-memory',
      action: 'process.memory.pressure',
      message,
      status: severity,
      details: {
        pid: process.pid,
        heapUsedMB: mb(mem.heapUsed),
        heapTotalMB: mb(mem.heapTotal),
        heapLimitMB: mb(heapLimit),
        heapRatio,
        rssMB: mb(mem.rss),
        externalMB: mb(mem.external),
        arrayBuffersMB: mb(mem.arrayBuffers),
        maxHeapUsedMB: mb(maxHeapUsed),
        maxRssMB: mb(maxRss),
      },
    });
    console.warn(`[memory] ${message}`);
  };

  const timer = setInterval(sample, MASTER_MEMORY_MONITOR_INTERVAL_MS);
  timer.unref?.();
  sample();
  return timer;
}

/**
 * build-gate 看门狗（2026-07-16 队列堵死事故的常态化回归拦截，进程内主防线）。
 *
 * 60s 采样 evaluateBuildGateHealth（排队积压 / 槽位持有超时 / 幽灵 run / 闸门
 * 账目不变量），退化时向 ServerEventLogStore 记 warn/error 事件（dashboard
 * 系统日志可见）+ console.warn；同一严重度 10 分钟去重；恢复时记一条 info。
 * 判定 SSOT：services/build-gate-health.ts（与 GET /api/cluster/build-gate/health
 * 端点共用，端点是注册在「任务调度」里的定时回归任务的探测目标）。
 */
const BUILD_GATE_WATCHDOG_INTERVAL_MS = 60_000;
// 入口可达性自检间隔。2026-07-30 事故：Cloudflare 一条规则把 /api/self-update
// 挡在应用之外数小时无人知晓——因为请求没进应用，CDS 的日志和历史都不会有记录。
// 30 分钟一轮足够（拦截规则不是高频事件），且探测本身是三个无鉴权请求，开销可忽略。
const ENTRYPOINT_SELF_CHECK_INTERVAL_MS = 30 * 60_000;
// 启动后延迟首检：等 CDS 自己起来并且 nginx reload 完，否则首检必然误报。
const ENTRYPOINT_SELF_CHECK_STARTUP_DELAY_MS = 90_000;

// 启动后延迟首备：等 infra 起齐，也避开自更新重启时的资源尖峰。
const INFRA_BACKUP_STARTUP_DELAY_MS = 10 * 60_000;
// 单个库的导出超时。大库慢，但卡住不放会拖住后面所有目标。
// 周期 MySQL 只有在同一文件继续增长时可续时，最长为这里的两倍。
const INFRA_BACKUP_TIMEOUT_MS = 20 * 60_000;
const INFRA_HEALTH_INTERVAL_MS = 15 * 60_000;
const INFRA_HEALTH_STARTUP_DELAY_MS = 2 * 60_000;
const EXTERNAL_PORT_AUDIT_STARTUP_DELAY_MS = 30_000;

/**
 * 每日安全体检的节奏。一天一次：它回答的是「今天这台机器健康吗」，
 * 不是实时监控——那一层由暴露面自检（每小时）和基础设施看门狗（每 15 分钟）承担。
 */
const PLATFORM_DAILY_HEALTH_INTERVAL_MS = 24 * 60 * 60_000;
/** 启动后延迟首检：要等暴露面自检先跑出一份运行态真值，否则第一份体检是空的。 */
const PLATFORM_DAILY_HEALTH_STARTUP_DELAY_MS = 5 * 60_000;

let lastInfraExposureReport: InfraExposureReport | null = null;

// 基础设施暴露面自检间隔。判据取 `docker ps` 的运行态真值，不读台账——
// 台账里的 hostPort 只是个数字，说明不了绑在哪个地址上。存量容器的绑定地址
// 在创建时就固化了，代码改动追不上它们，只能靠这一层持续盯。
const INFRA_EXPOSURE_AUDIT_INTERVAL_MS = 60 * 60_000;
// 启动后延迟首检：等 infra 容器都拉起来，否则首检看到的是半截状态。
const INFRA_EXPOSURE_AUDIT_STARTUP_DELAY_MS = 120_000;

const BUILD_GATE_WATCHDOG_EVENT_MIN_INTERVAL_MS = 10 * 60_000;

/**
 * 控制面入口可达性看门狗（2026-07-30）。
 *
 * 回答一个此前没人问过的问题：**我自己的入口，从公网还进得来吗？**
 *
 * 这次事故里 /api/self-update 被 CDN 规则挡在应用外，用户每次点更新都失败，
 * 但因为请求没进应用，CDS 的日志、更新历史、事件流里一条记录都没有——
 * 从系统内部看一切正常。只有从**公网**回头探测自己，才能看见这一层。
 */
function startEntrypointReachabilityWatchdog(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  // executor 不对外提供控制面入口，自检没有意义。
  if (config.mode === 'executor') return null;
  const baseUrl = resolveSelfCheckBaseUrl(config.rootDomains);
  if (!baseUrl) {
    // 没配根域名就没法做真实链路探测。明说跳过，不假装健康（no-rootless-tree）。
    console.log('[entrypoint-check] 未配置 CDS_ROOT_DOMAINS，跳过入口可达性自检');
    return null;
  }

  // 失败也要落事件，理由同暴露面自检（E36）：不落事件的失败等于没发生过。
  const entrypointLiveness = new AuditLiveness(ENTRYPOINT_SELF_CHECK_INTERVAL_MS);
  let lastBlockedSignature = '';
  const run = async () => {
    try {
      const report = await runEntrypointSelfCheck(baseUrl);
      platformTasks.report('entrypoint-check', report.healthy ? 'success' : 'attention', report.summary);
      const signature = report.blocked.map((b) => `${b.path}:${b.status}`).join(',');
      if (signature === lastBlockedSignature) return;   // 状态没变化就不刷屏
      lastBlockedSignature = signature;

      if (report.healthy) {
        console.log(`[entrypoint-check] ${report.summary}`);
        store?.record({
          category: 'system', severity: 'info', source: 'entrypoint-check',
          action: 'entrypoint.reachability.recovered',
          message: report.summary, status: 'info',
          details: { results: report.results },
        });
        return;
      }
      console.warn(`[entrypoint-check] ${report.summary}`);
      store?.record({
        category: 'system', severity: 'warn', source: 'entrypoint-check',
        action: 'entrypoint.reachability.blocked',
        message: report.summary, status: 'warn',
        details: { blocked: report.blocked, nextAction: report.nextAction, results: report.results },
      });
    } catch (err) {
      console.warn(`[entrypoint-check] 自检失败: ${(err as Error).message}`);
      platformTasks.report('entrypoint-check', 'failed', (err as Error).message);
      recordAuditFailure({
        store, liveness: entrypointLiveness, source: 'entrypoint-check',
        reason: (err as Error).message, what: '入口可达性自检',
      });
    }
  };

  const tracked = platformTasks.track({ id: 'entrypoint-check', name: '公网入口可达性', group: '巡检',
    intervalMs: ENTRYPOINT_SELF_CHECK_INTERVAL_MS, firstDelayMs: ENTRYPOINT_SELF_CHECK_STARTUP_DELAY_MS }, run);
  setTimeout(() => { void tracked(); }, ENTRYPOINT_SELF_CHECK_STARTUP_DELAY_MS).unref?.();
  const timer = setInterval(() => { void tracked(); }, ENTRYPOINT_SELF_CHECK_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

/**
 * 基础设施暴露面自检。
 *
 * 回答的问题是：**我这台机器上，有没有哪个数据库正对着公网、还不要密码？**
 *
 * 判据只认 `docker ps` 的运行态真值。不读 CDS 自己的台账有两个原因：台账里的
 * hostPort 只是个数字（说明不了绑在哪个地址上），而且手工起的、别的来路起的容器
 * 根本不在台账里——恰恰是这些最容易被忘掉。
 */
function startInfraExposureAudit(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (config.mode === 'executor') return null;
  if (isPreviewInstance()) return null;

  let lastSignature = '';
  // 活性账本：这项自检「多久没成功过」必须能看见。失败只打 console 的话，
  // 面板上「没跑成」和「跑了没问题」长得一模一样（E36，2026-08-18）。
  const liveness = new AuditLiveness(INFRA_EXPOSURE_AUDIT_INTERVAL_MS);
  const fail = (reason: string): void => {
    platformTasks.report('infra-exposure', 'failed', reason);
    recordAuditFailure({
      store, liveness, source: 'infra-exposure', reason,
      what: '基础设施暴露面自检',
    });
  };
  const run = async () => {
    try {
      // 一次 docker ps 拿到全部容器的名字、镜像、端口与状态；再按容器名去台账里
      // 补 env（台账有 env 的才判得了认证，没有的按「未知」从严报）。
      const ps = await shell.exec(
        `docker ps -a --format '{{.Names}}\t{{.Image}}\t{{.Ports}}\t{{.State}}'`,
        { timeout: 30_000 },
      );
      if (ps.exitCode !== 0) {
        console.warn('[infra-exposure] 读不到容器列表，跳过本轮');
        fail(`读不到容器列表：${(ps.stderr || ps.stdout || '').trim().slice(0, 200) || `docker ps 退出码 ${ps.exitCode}`}`);
        return;
      }
      const byContainer = new Map<string, { id: string; projectId: string }>();
      for (const svc of stateService.getInfraServices() || []) {
        byContainer.set(svc.containerName, { id: svc.id, projectId: svc.projectId });
      }

      // 先挑出数据面容器。应用容器对外发布是它们的本职（nginx 在前面挡着），
      // 混进来只会把告警淹掉。
      const rows: Array<{ name: string; image: string; ports: string; running: boolean }> = [];
      for (const line of (ps.stdout || '').split('\n')) {
        const [name, image, ports, state] = line.split('\t');
        if (!name || !image) continue;
        if (detectInfraKind(image, { containerName: name, runtimePorts: ports }) === 'other') continue;
        rows.push({ name, image, ports: ports ?? '', running: (state || '').toLowerCase() === 'running' });
      }
      // 一个数据面容器都没认出来，**也是一份检查完了的结果**，不是「还没检查」。
      // 这里早退过：于是 lastInfraExposureReport 永远停在 null，而每日体检正是
      // 靠它判断「首检跑没跑过」——json 状态后端、全用外部库的部署因此天天跳过
      // 体检，连备份新鲜度、恢复演练这些跟容器毫无关系的项也一起被跳掉，
      // 而且因为空容器集每轮都一样，这类部署永远等不到第一次结论
      //（Codex review P2）。
      //
      // 所以不早退：只跳过「为判定这些容器才需要做的 inspect 与防火墙探测」，
      // 报告照出，出的是一份如实的空报告。
      //
      // 认证判据必须取**容器自己的**配置，不是 CDS 台账里那份：台账记的是
      // 「建它时用了什么」，compose 导入的、手工起的、密码写在启动参数里的
      // （redis 的 --requirepass）台账里都看不到，照台账判会把有密码的库
      // 误报成裸奔——一条假警报会让人开始怀疑整张表。
      const authByContainer = new Map<string, { env: Record<string, string>; args: string[] }>();
      if (rows.length > 0) {
        // Entrypoint 必须和 Cmd 一起取。
        //
        // 认证判据看的是「启动时到底跑了什么」，而这句话有两半：memcached / nats
        // 这类预设把 entrypoint 覆盖成 `sh`、真正的认证参数在 `-c '...'` 那段里，
        // 只读 Cmd 等于只看到半条命令。之前靠「env 里有口令也算认证」把这半条
        // 盖住了；判据收敛到只认启动参数（台账 E81）之后，缺的这半条会直接变成
        // 假警报——判据必须读真正生效的那个东西（形状 6）。
        const inspect = await shell.exec(
          `docker inspect --format '{{.Name}}\t{{json .Config.Env}}\t{{json .Config.Cmd}}\t{{json .Config.Entrypoint}}' `
          + rows.map((r) => `'${r.name.replace(/'/g, `'"'"'`)}'`).join(' '),
          { timeout: 30_000 },
        );
        for (const line of (inspect.stdout || '').split('\n')) {
          const [rawName, envJson, cmdJson, entrypointJson] = line.split('\t');
          if (!rawName) continue;
          const name = rawName.replace(/^\//, '').trim();
          const env: Record<string, string> = {};
          try {
            for (const kv of (JSON.parse(envJson || '[]') as string[]) || []) {
              const i = kv.indexOf('=');
              if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
            }
          } catch { /* 解析不了就当没有，下游按未知从严 */ }
          let args: string[] = [];
          try {
            const cmd = (JSON.parse(cmdJson || '[]') as string[]) || [];
            const entrypoint = (JSON.parse(entrypointJson || '[]') as string[]) || [];
            args = [...entrypoint, ...cmd];
          } catch { args = []; }
          authByContainer.set(name, { env, args });
        }
      }

      const inputs: InfraExposureInput[] = rows.map((r) => {
        const known = byContainer.get(r.name);
        const conf = authByContainer.get(r.name);
        return {
          id: known?.id || r.name,
          projectId: known?.projectId || '(未登记)',
          containerName: r.name,
          dockerImage: r.image,
          env: conf?.env,
          args: conf?.args,
          runtimePorts: r.ports,
          running: r.running,
        };
      });

      // 把宿主防火墙纳入判据。两个方向都要：绑在全网卡但被挡住的不该报成 critical
      // （报多了没人看），而**规则一旦丢失（重启即丢）就要立刻升回 critical**——
      // 只看容器绑定的自检对「防火墙没了」这件事完全无感。
      //
      // 没有容器要判的时候整段跳过：探防火墙是为了给某个端口定性，没有端口就
      // 没有要定的性，跑一遍只是白花十几秒。
      let firewall: ReturnType<typeof resolveRuntimeFirewallGuard> | null = null;
      if (rows.length > 0) {
        const pubIf = (await shell.exec(
          `ip -o route get 1.1.1.1 2>/dev/null | sed -n 's/.* dev \\([^ ]*\\).*/\\1/p' | head -1`,
          { timeout: 15_000 },
        )).stdout.trim();
        const firewallBackends: FirewallBackendSnapshot[] = [];
        for (const tool of ['iptables-nft', 'iptables-legacy'] as const) {
          const present = await shell.exec(`command -v ${tool} >/dev/null 2>&1`, { timeout: 15_000 });
          if (present.exitCode !== 0) {
            firewallBackends.push({
              name: tool, available: false, dockerNatActive: false, rulesReadable: false, rules: '',
            });
            continue;
          }
          const [nat, filter] = await Promise.all([
            shell.exec(`${tool} -t nat -S 2>/dev/null`, { timeout: 15_000 }),
            shell.exec(`${tool} -S 2>/dev/null`, { timeout: 15_000 }),
          ]);
          firewallBackends.push({
            name: tool,
            available: true,
            dockerNatActive: nat.exitCode === 0 ? /(?:^-N DOCKER$|^-A DOCKER\s)/m.test(nat.stdout || '') : null,
            rulesReadable: filter.exitCode === 0,
            rules: filter.stdout || '',
          });
        }
        firewall = pubIf ? resolveRuntimeFirewallGuard(firewallBackends, pubIf) : null;
      }

      const report = auditInfraExposure(inputs, { firewall });
      lastInfraExposureReport = report;
      platformTasks.report('infra-exposure', report.criticalCount + report.warnCount > 0 ? 'attention' : 'success', report.summary);
      // 走到这里就是**真的跑完了一轮**。成功要打点，否则「多久没成功过」永远算不出来
      // ——去重的 early return 就在下一行，放在它之后会漏掉「状态没变」的那些轮次。
      liveness.markSuccess();
      if (report.signature === lastSignature) return;   // 状态没变就不刷屏
      lastSignature = report.signature;

      if (report.criticalCount === 0 && report.warnCount === 0) {
        console.log(`[infra-exposure] ${report.summary}`);
        store?.record({
          category: 'system', severity: 'info', source: 'infra-exposure',
          action: 'infra.exposure.clean', message: report.summary, status: 'info',
          details: { checked: report.findings.length },
        });
        return;
      }
      const body = renderExposureReport(report);
      const severity: ServerEventSeverity = report.criticalCount > 0 ? 'error' : 'warn';
      console.warn(`[infra-exposure] ${report.summary}`);
      store?.record({
        category: 'system', severity, source: 'infra-exposure',
        action: 'infra.exposure.detected', message: body,
        status: report.criticalCount > 0 ? 'error' : 'warn',
        details: {
          criticalCount: report.criticalCount,
          warnCount: report.warnCount,
          findings: report.findings.filter((f) => f.severity !== 'ok'),
        },
      });
    } catch (err) {
      console.warn(`[infra-exposure] 自检失败: ${(err as Error).message}`);
      fail((err as Error).message);
    }
  };

  const tracked = platformTasks.track({ id: 'infra-exposure', name: '数据服务端口暴露检查', group: '安全',
    intervalMs: INFRA_EXPOSURE_AUDIT_INTERVAL_MS, firstDelayMs: INFRA_EXPOSURE_AUDIT_STARTUP_DELAY_MS }, run);
  setTimeout(() => { void tracked(); }, INFRA_EXPOSURE_AUDIT_STARTUP_DELAY_MS).unref?.();
  const timer = setInterval(() => { void tracked(); }, INFRA_EXPOSURE_AUDIT_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

/**
 * 基础设施自动备份。
 *
 * 落盘目录沿用手工备份那一份（`/data/cds/<slug>/backups`），所以「备份历史」
 * 接口不用改就能看到自动备份。文件名带 `-auto-` 段，与 restore 前的
 * `pre-restore` 快照区分开——后者是救命用的，不参与周期清理。
 *
 * 磁盘闸在最前面：宿主根盘写满会同时打死所有预览、构建和 CDS 自己，那比这一轮
 * 没有新备份糟得多。读不到可用空间也按「不够」处理。
 */
function startInfraAutoBackup(store: ServerEventLogSink | null): ReturnType<typeof scheduleInfraBackups> | null {
  // 「定时备份实际停摆」是这件事最糟的失败方式，整轮炸掉必须留痕（E36 同族）。
  const backupLiveness = new AuditLiveness(INFRA_BACKUP_INTERVAL_MS);
  if (config.mode === 'executor') return null;
  if (isPreviewInstance()) return null;

  const shq = (s: string): string => `'${String(s).replace(/'/g, `'"'"'`)}'`;

  /**
   * 单飞闸。一轮里每个库串行导出、单库超时 20 分钟，目标一多就可能跑过六小时的
   * 间隔——那时 setInterval 会把下一轮叠上来，两轮共用同一个 `.tmp`：后进门的
   * 那轮先 `rm -rf` 再重建，把前一轮正在写的文件删掉，双双记失败。
   *
   * 闸上带**持有者身份**，不只是一个布尔。只有布尔的话，堵住时能看到的全部信息
   * 就是一行「上一轮还没跑完」——分不清「这轮库大、正常慢」和「卡死了永远不放」，
   * 也没人知道已经错过几次。所以记下这一轮的 id 与起始时间，跳过时把「持有者是谁、
   * 占了多久、连续跳过第几次」写进事件流（不是只 console.warn，那在面板上看不见），
   * 并在明显超时的情况下升级成 error，让「定时备份实际上停摆」这件事有人看得见。
   */
  let holder: { roundId: string; startedAt: number } | null = null;
  let consecutiveSkips = 0;
  let startup = true;
  /** 超过这个时长仍未放闸，基本可以认定不是「跑得慢」而是「卡住了」。 */
  const STUCK_AFTER_MS = INFRA_BACKUP_INTERVAL_MS;

  const run = async () => {
    if (holder) {
      consecutiveSkips += 1;
      const ageMs = Date.now() - holder.startedAt;
      const ageMin = Math.round(ageMs / 60_000);
      const stuck = ageMs > STUCK_AFTER_MS;
      const msg = `上一轮 ${holder.roundId} 已跑 ${ageMin} 分钟仍未结束，跳过本次触发`
        + `（连续第 ${consecutiveSkips} 次）${stuck ? '；已超过一个完整间隔，疑似卡死' : ''}`;
      console.warn(`[infra-backup] ${msg}`);
      store?.record({
        category: 'system',
        severity: stuck ? 'error' : 'warn',
        source: 'infra-backup',
        action: 'infra.backup.skipped.inflight',
        message: msg,
        status: stuck ? 'error' : 'warn',
        details: { roundId: holder.roundId, ageMs, consecutiveSkips, stuck },
      });
      return;
    }
    const firstAttempt = startup;
    startup = false;
    consecutiveSkips = 0;
    holder = { roundId: `bk-${new Date().toISOString().replace(/[-:.]/g, '').slice(0, 15)}`, startedAt: Date.now() };
    try {
      // 逐个候选试写，用第一个真能写的。写死单一路径的代价已经付过：那个路径在
      // 这台宿主上不存在，而手工备份的 ls 带着 2>/dev/null，把「目录不存在」显示
      // 成「没有备份」——于是零备份这件事可以一直不被发现。
      const candidates = backupDirCandidates({
        slug: stateService.projectSlug,
        repoRoot: config.repoRoot,
      });
      let dir = '';
      const dirErrors: string[] = [];
      for (const c of candidates) {
        const probe = await shell.exec(
          `mkdir -p ${shq(c)} && test -w ${shq(c)} && echo ok`,
          { timeout: 15_000 },
        );
        if (probe.exitCode === 0 && (probe.stdout || '').includes('ok')) { dir = c; break; }
        dirErrors.push(`${c}: ${(combinedOutput(probe) || `exit=${probe.exitCode}`).trim().slice(0, 160)}`);
      }
      if (!dir) {
        const msg = `没有可写的备份目录，本轮跳过。试过：\n${dirErrors.join('\n')}\n`
          + '可用 CDS_BACKUP_DIR 显式指定一个可写目录。';
        platformTasks.report('infra-backup', 'failed', '没有可写的备份目录');
        console.warn(`[infra-backup] ${msg}`);
        store?.record({
          category: 'system', severity: 'warn', source: 'infra-backup',
          action: 'infra.backup.skipped.nodir', message: msg, status: 'warn',
          details: { candidates, errors: dirErrors },
        });
        return;
      }

      // 临时目录：所有导出先写这里，校验通过才改名进正式目录。
      // 好处不只是「失败时清理」——**正式文件名从头到尾只属于校验过的产物**，
      // 进程被杀、超时、容器消失都不会在正式目录留下半截文件。
      // 半截文件的危害是具体的：保留策略按 `<key>-auto-` 前缀认它是一份备份，
      // 可能把真正可用的旧副本挤掉；备份历史也会把它列出来供人恢复。
      // 放子目录而不是加后缀，这样上层 ls 既看不到它，也不会把它算进份数。
      const tmpDir = `${dir}/.tmp/${holder.roundId}-${crypto.randomBytes(8).toString('hex')}`;


      /**
       * 磁盘闸。**每个目标之前都要重跑一次**，不是每轮开头查一次就完事——
       * 一轮里的每一份导出都在消耗同一块盘，前面那个大库写完之后，后面那个的
       * 前提早就不成立了。宿主根盘写满会同时打死所有预览、构建和 CDS 自己，
       * 那比这一轮少几份备份糟得多。读不到可用空间同样按「不够」处理。
       */
      let lastFreeBytes = 0;
      const diskGate = async (): Promise<string | null> => {
        const df = await shell.exec(`df -Pk ${shq(dir)}`, { timeout: 15_000 });
        const free = parseDfAvailableBytes(df.stdout || '');
        lastFreeBytes = free ?? 0;
        if (!shouldSkipForDiskPressure(free)) return null;
        // 「读不到」必须说清读不到什么、命令怎么失败的。只说一句「读不到」，
        // 下一个人除了重跑一遍没有别的办法。
        const msg = free == null
          ? `读不到备份目录 ${dir} 的可用空间（不确定就不写盘）。`
            + `df exit=${df.exitCode}${df.stderr ? ` stderr=${df.stderr.trim().slice(0, 200)}` : ''}`
          : `备份目录 ${dir} 可用空间不足（${(free / 1024 / 1024 / 1024).toFixed(1)} GiB）`;
        console.warn(`[infra-backup] ${msg}`);
        store?.record({
          category: 'system', severity: 'warn', source: 'infra-backup',
          action: 'infra.backup.skipped.disk', message: `${msg}，跳过剩余目标`, status: 'warn',
          details: {
            freeBytes: free ?? null, directory: dir,
            dfExitCode: df.exitCode, dfStdout: (df.stdout || '').slice(0, 400), dfStderr: (df.stderr || '').slice(0, 400),
          },
        });
        return msg;
      };
      if (await diskGate()) return;

      // 台账里表示存活的字段是 `status`，不是 `running`。直接把台账对象丢进来，
      // `running === false` 这一档永远不成立——首轮实跑就撞上了：一个已停止的
      // mongo 被当成目标，`docker exec` 报 No such container。字段名对不上是
      // 编译器发现不了的那种错（可选字段缺省即 undefined），只能靠真跑一轮。
      const definition = () => createHash('sha256').update(JSON.stringify(stateService.getInfraServices())).digest('hex');
      const planned = firstAttempt ? definition() : '';
      const buildPlan = () => planInfraBackups(
        (stateService.getInfraServices() || []).map((s) => ({ ...s, running: s.status === 'running' })),
        { now: new Date() },
      );
      let plan = buildPlan();
      let coverageGaps = backupCoverageGaps(plan);
      if (plan.targets.length === 0 && coverageGaps.length === 0) return;

      // This is the extra startup tick, not a scheduled full export. A restart
      // never makes an old artifact newer. Never reuse a failed target.
      let resumed: BackupResume | null = null;
      const offsite = firstAttempt ? r2BackupConfigFromEnv() : null;
      const roundId = holder.roundId;
      if (offsite) {
        try {
          const candidate = await verifyBackupResume({
            inspect: startupInspector({ config: offsite, roundId, store,
              repoRoot: config.repoRoot, instanceId: config.storageInstanceId }),
            directory: dir, candidates, plan, retention: backupRetentionService,
            startupDelay: INFRA_BACKUP_STARTUP_DELAY_MS, prefix: offsite.prefix,
            stateDatabase: process.env.CDS_MONGO_URI ? process.env.CDS_MONGO_DB || 'cds_state_db' : undefined,
            current: () => definition() === planned,
            onFallback: stage => store?.record({
              category: 'system', severity: 'info', source: 'infra-backup', action: 'infra.backup.startup-full',
              message: '启动时未复用上一轮副本，将按完整清单执行备份。',
              details: { roundId, stage, targetCount: plan.targets.length },
            }),
          });
          if (candidate && timer.advance(candidate.due)) resumed = candidate;
        } catch (error) {
          store?.record({
            category: 'system', severity: 'warn', source: 'infra-backup', action: 'infra.backup.resume-unconfirmed',
            message: '缺少可信的上轮凭据，按完整清单执行本轮备份。',
            details: { roundId, ...(error instanceof BackupRetentionOperationError ? error.diagnostic
              : { stage: error instanceof StartupAuditUnavailable ? 'offsite-audit' : 'startup-verify' }) },
          });
        }
      }
      if (firstAttempt && planned !== definition()) {
        // A changed project or new target cannot inherit a stale plan during storage checks.
        resumed = null;
        plan = buildPlan();
        coverageGaps = backupCoverageGaps(plan);
        if (!plan.targets.length && !coverageGaps.length) return;
      }
      const work = resumed?.retry ?? plan.targets;
      if (resumed) {
        const due = new Date(resumed.due).toISOString();
        const attention = !!(work.length || coverageGaps.length);
        const message = `已核对 ${resumed.retained.length} 份现有副本，未重复导出。待补 ${work.length} 项，覆盖缺口 ${coverageGaps.length} 项。下轮完整备份 ${due}。`;
        store?.record({
          category: 'system', severity: attention ? 'warn' : 'info', source: 'infra-backup',
          action: 'infra.backup.resumed', message, details: { roundId, previousCompletedAt: resumed.completedAt, due,
            retainedCount: resumed.retained.length, retainedBytes: resumed.retainedBytes, retryCount: work.length,
            coverageGapCount: coverageGaps.length },
        });
        if (!work.length) {
          await resumed.syncDeadline();
          platformTasks.report('infra-backup', attention ? 'attention' : 'success', message);
          return;
        }
      }
      await shell.exec(`mkdir -p ${shq(tmpDir)}`, { timeout: 15_000 });
      const outcomes: BackupOutcome[] = [];
      // 本轮离机连续失败计数。离机整体挂掉时用它止损，别对每个目标都重试一次
      // 注定失败的大文件上传；成功一次即归零，避免个别超时误伤整轮。
      let offsiteConsecutiveFailures = 0;
      for (const t of plan.targets) {
        if (resumed && !work.includes(t)) continue;
        // 前一个目标可能刚写掉几个 GiB，这个目标的前提要重新确认一次。
        const pressure = await diskGate();
        if (pressure) {
          const remaining = work.slice(work.indexOf(t));
          for (const r of remaining) {
            outcomes.push({ id: r.id, projectId: r.projectId, ok: false, error: `磁盘不足，未执行：${pressure}` });
          }
          break;
        }
        const out = `${tmpDir}/${t.fileName}`;
        const finalOut = `${dir}/${t.fileName}`;
        let maintenanceJobId: string | null = null;
        let maintenanceCompleted = false;
        let exportProgress: ExportProgress | undefined;
        const measureMysqlMemory = t.kind === 'mysql' && process.env.CDS_MYSQL_BACKUP_MEMORY !== '0';
        await runBackupTargetWithLease({ retention: backupRetentionService, directory: dir, projectId: t.projectId, serviceId: t.id, outcomes,
        onUnconfirmed: error => store?.record({
          category: 'system', severity: 'warn', source: 'infra-backup', action: 'infra.backup.target-unconfirmed',
          projectId: t.projectId, serviceId: t.id, message: backupFailureReason(error instanceof Error ? error.message : String(error)),
          details: error instanceof BackupRetentionOperationError ? error.diagnostic : { stage: 'target-lease' },
        }), operation: async () => {
        try {
          const stateMongoUri = t.kind === 'mongo' && t.projectId === '__system__' && t.id === 'cds-state-mongo'
            ? process.env.CDS_MONGO_URI : undefined;
          const stateMongoDatabase = stateMongoUri ? process.env.CDS_MONGO_DB || 'cds_state_db' : undefined;
          const captureSource = async () => {
            const physical = await backupRetentionService.captureSource(t.projectId, t.id);
            return physical && stateMongoDatabase
              ? createHash('sha256').update(JSON.stringify([physical, 'control-plane-mongo', stateMongoDatabase])).digest('hex')
              : physical;
          };
          const backupSourceFingerprint = await captureSource();
          await backupRetentionService.beginOutput(out, t.projectId, t.id, backupSourceFingerprint);
          if (t.kind === 'mongo' || t.kind === 'redis') {
            try {
              const maintenanceJob = await stateService.beginInfraMaintenanceJob({
                projectId: t.projectId,
                serviceId: t.id,
                runtime: t.kind === 'mongo' ? 'mongodb' : 'redis',
                kind: 'automatic-backup',
              });
              maintenanceJobId = maintenanceJob.id;
            } catch (error) {
              if ((error as Error).message === 'infra_maintenance.credential_rotation_in_progress') {
                throw new Error('凭据轮换进行中，本轮自动备份已跳过且未连接数据服务');
              }
              throw error;
            }
          }
          let cmd: string;
          let commandStdin: string | undefined;
          if (t.kind === 'mongo') {
            // 轮换后数据库容器本身不会重建，启动时 env 仍是旧账号。备份必须读取
            // state 当前权威值并把口令经 stdin 交给 mongodump config；否则旧用户撤销
            // 后所有自动备份都会失败。口令不进入宿主或容器 argv。
            const current = stateService.getInfraServiceForProjectAndId(t.projectId, t.id);
            if (!current) throw new Error('轮换后的 Mongo 权威服务记录不存在');
            if (stateMongoUri && stateMongoDatabase) {
              const ports = await shell.exec(`docker inspect --type container --format '{{json .NetworkSettings.Ports}}' ${shq(t.containerName)}`,
                { executionLane: 'observation', timeout: 10_000 });
              if (ports.exitCode !== 0) throw new Error('状态库容器端口未确认，请检查容器登记。');
              commandStdin = controlPlaneMongoBackupConfig(stateMongoUri, stateMongoDatabase, JSON.parse(ports.stdout)?.['27017/tcp']);
              cmd = `docker exec -i ${shq(t.containerName)} mongodump --archive --gzip --db ${shq(stateMongoDatabase)} --config=/dev/stdin > ${shq(out)}`;
            } else {
              const resolved = resolveEnvTemplates(current.env || {}, stateService.getCustomEnv(current.projectId));
              const user = resolved.MONGO_INITDB_ROOT_USERNAME || resolved.MONGO_USERNAME || resolved.MONGODB_USERNAME || '';
              const password = resolved.MONGO_INITDB_ROOT_PASSWORD || resolved.MONGO_PASSWORD || resolved.MONGODB_PASSWORD || '';
              if (user) {
                if (!password) throw new Error('Mongo 权威账号存在但口令为空');
                cmd = `docker exec -i ${shq(t.containerName)} mongodump --archive --gzip --username=${shq(user)} --authenticationDatabase=admin --config=/dev/stdin > ${shq(out)}`;
                commandStdin = `password: ${JSON.stringify(password)}\n`;
              } else {
                cmd = `docker exec ${shq(t.containerName)} mongodump --archive --gzip > ${shq(out)}`;
              }
            }
          } else if (t.kind === 'mysql') {
            // 密码在容器内展开；用 MYSQL_PWD 而不是 -p，避免它出现在容器自己的
            // 进程列表里。--single-transaction 保证 InnoDB 一致性快照。
            //
            // `mysqldump | gzip` 的退出码默认是 gzip 的。
            // 判据与脚本都在 buildMysqlDumpScript()：容器内流式压缩、零中转文件，
            // 同时用 fd 腾挪保住 mysqldump 自己的退出码（管道默认只给最后一环的，
            // 而 dash 没有 pipefail）。三次踩坑的经过写在那个函数的注释里。
            // Only scheduled exports are observed. Disable sampling without changing backup/restore scope.
            const script = measureMysqlMemory ? buildMysqlDumpScript({ measureMemory: true }) : buildMysqlDumpScript();
            cmd = `docker exec ${shq(t.containerName)} sh -c ${shq(script)} > ${shq(out)}`;
          } else if (t.kind === 'postgres') {
            // postgres 此前完全不在备份范围里——不是失败，是压根没被当成目标（判据只认
            // mongo/redis/mysql）。它一直被记进覆盖缺口让整轮健康红着，但红着不等于有备份。
            // 脚本与判据在 buildPostgresDumpScript()：容器内认证 + 流式压缩 + 两端退出码，
            // 并把「同实例还有哪些库没被带走」写到 stderr（见下面的 scopeNote）。
            cmd = `docker exec ${shq(t.containerName)} sh -c ${shq(buildPostgresDumpScript())} > ${shq(out)}`;
          } else if (t.kind === 'rabbitmq') {
            // RabbitMQ 导的是 definitions（拓扑），不是消息——它没有一致性消息快照命令。
            // 这个取舍不藏着：脚本每轮往 stderr 写一行「当前积压 N 条不在这份备份里」，
            // 由下面的 scopeNote 接进本轮结论。判据在 buildRabbitmqDumpScript()。
            cmd = `docker exec ${shq(t.containerName)} sh -c ${shq(buildRabbitmqDumpScript())} > ${shq(out)}`;
          } else if (t.kind === 'nacos') {
            // nacos 此前连「这是什么服务」都认不出来，两台在跑的实例一直归在
            // 「认不出的类型」里，零备份。它的配置可能落 Derby 也可能落外部 MySQL，
            // 容器外看不出是哪种——所以走它自己的配置导出接口，两种形态同一份产物。
            // 判据在 buildNacosDumpScript()：逐命名空间导出，打包压缩，两端退出码都保住。
            cmd = `docker exec ${shq(t.containerName)} sh -c ${shq(buildNacosDumpScript())} > ${shq(out)}`;
          } else if (t.kind === 'redis') {
            // redis：BGSAVE 落盘后拷 dump.rdb。三件事必须都成立才敢认这份备份。
            //
            // 1. **要能连上**。配了 requirepass 的实例（密码常写在 --requirepass
            //    启动参数里，env 里看不到）会让裸 redis-cli 返回 NOAUTH。原来忽略
            //    返回值，于是 docker cp 拷走一个**旧的** dump.rdb，还报成功——
            //    「以为有、其实是几天前的」，比没有备份更危险。
            // 2. **BGSAVE 要真的完成**。异步落盘，拷到半截就是坏文件。
            // 3. **要能证明是新的**。用 INFO persistence 的官方判据确认这次
            //    BGSAVE 真的完成，再用 dump.rdb 的 mtime 证明文件确实被它写过。
            //
            // 两个判据都换过一轮：
            //
            // - 凭据原来只读 env。`redis-server --requirepass secret` 这种把密码
            //   写在启动参数里、env 里一个字都没有的配法（compose 导入最常见）
            //   会拿到空密码 → NOAUTH → 每一轮备份都失败。现在 env 取不到就从
            //   容器内进程的命令行里取，**全程在容器里展开**，不进宿主命令行、
            //   不进 CDS 日志。（暴露面自检读的是宿主侧 inspect 的 Config.Cmd，
            //   只判「有没有密码」；这里要的是密码本身，所以走容器内 /proc。）
            // - 完成判据原来比 LASTSAVE 前后是否变化。LASTSAVE 的粒度是**秒**，
            //   小库的 BGSAVE 常在同一秒内跑完，时间戳不动——于是白等 90 秒再把
            //   一份完全有效的备份判成失败。改用 rdb_bgsave_in_progress +
            //   rdb_last_bgsave_status，那才是 redis 文档给的完成判据。
            // 脚本走 stdin（`sh -s`）而不是 `sh -c <脚本>`：这样 CDS 自己存的那份
            // 口令能一起送进去，而宿主命令行上只剩 `sh -s`，`ps` 看不到任何明文。
            const redisScript = buildRedisBackupProbeScript();
            const redisService = stateService.getInfraServiceForProjectAndId(t.projectId, t.id);
            if (!redisService) throw new Error('Redis 服务配置未找到，请检查备份目标。');
            const variables = stateService.getCustomEnv(t.projectId);
            const redisProbe = await shell.exec(
              `docker exec -i ${shq(t.containerName)} sh -s`,
              {
                timeout: 120_000,
                stdin: redisProbeStdin(redisScript, redisAuthFromServiceDefinition(redisService, variables), redisUsernameFromServiceDefinition(redisService, variables)),
              },
            );
            if (redisProbe.exitCode !== 0) {
              throw new Error(`BGSAVE 未确认完成，拒绝拷贝可能过期的 dump.rdb：${combinedOutput(redisProbe).trim().slice(0, 300)}`);
            }
            // 拷哪个文件由**容器里的 redis 自己**说了算（探测脚本最后一行就是它
            // CONFIG GET 出来的绝对路径）。宿主这边不许再拼一次 /data/dump.rdb：
            // 配了 dir / dbfilename 的实例会写到别处，拼默认路径就是拷错文件。
            const rdbPath = (redisProbe.stdout || '').trim().split('\n').pop()?.trim() || '';
            if (!rdbPath.startsWith('/')) {
              throw new Error(`探测脚本没有回传快照路径（拿到 ${JSON.stringify(rdbPath.slice(0, 80))}），拒绝按默认路径猜`);
            }
            cmd = buildRedisSnapshotCopyArgv(t.containerName, rdbPath, out).map(shq).join(' ');
          } else {
            /**
             * 这里原来是 redis 的 `else`——**新增一种备份类型而忘了在这里加分支时，
             * 它会掉进 redis 那一条，对着一台 postgres 跑 BGSAVE**，然后拷一个
             * 根本不存在的 dump.rdb。判定层认得它、执行层没接线，正是
             * predicate-and-wiring-discipline 形状 2（建了一半，删掉不会红）。
             *
             * 改成穷尽分支之后，`never` 这一行让**编译器**替我们守着：
             * BackupKind 多一个成员而这里没加分支，`tsc` 当场报错。
             */
            const unreachable: never = t.kind;
            throw new Error(`备份类型 ${String(unreachable)} 没有对应的导出实现`);
          }
          // 前置闸只证明「此刻还有空间」，这次写入本身是无界的——一个大库照样能把
          // 最后一个字节吃掉，而根盘写满会同时打死所有预览、构建和 CDS 自己。给这次
          // 导出套一个硬上限（见 buildSizeCappedCommand），超限即失败，残骸走既有的
          // 失败路径删掉。
          const capped = buildSizeCappedCommand(cmd, lastFreeBytes);
          if (!capped) {
            throw new Error(`可用空间 ${(lastFreeBytes / 1024 / 1024 / 1024).toFixed(1)} GiB 不足以在保留安全余量后写入，跳过`);
          }
          if (t.kind === 'mysql') exportProgress = {};
          const r = exportProgress
            ? await runMysqlExport(out, INFRA_BACKUP_TIMEOUT_MS,
              options => shell.exec(capped.command, { ...options, stdin: commandStdin }), exportProgress, measureMysqlMemory)
            : await shell.exec(capped.command, { timeout: INFRA_BACKUP_TIMEOUT_MS, stdin: commandStdin });
          if (exportProgress) Object.assign(exportProgress, mysqlMemoryObservation(measureMysqlMemory, r.stderr || ''));
          if (r.exitCode !== 0) {
            if (stateMongoDatabase) throw new Error('状态库备份导出失败，请检查控制面 MongoDB 的连接、权限及可用空间。');
            const capGiB = (capped.capBytes / 1024 / 1024 / 1024).toFixed(1);
            // 撞上限和别的失败要能分开：前者是「这个库太大」，后者才是「备份坏了」。
            throw new Error(`${combinedOutput(r).slice(0, 400)}（本次写入上限 ${capGiB} GiB，超限会被内核中断）`);
          }

          // 成功路径上的 stderr 也要读。导出脚本用它报「这份备份覆盖到哪」——
          // 只在失败时看 stderr 的话，一次成功但只覆盖了一个库的备份，
          // 会以「成功 1 个」的形态被读成全量。
          const scopeNote = stateMongoDatabase ? `控制面状态库：${stateMongoDatabase}` : extractBackupScopeNote(r.stderr || '');
          // 「机制本来就不含」与「这轮真的少备了」分两个字段接：混成一个的话，
          // rabbitmq / nacos 每轮无条件报的那行说明会把健康位永远钉死（Codex review P1）。
          const gapNote = extractBackupGapNote(r.stderr || '');

          const stat = await shell.exec(`stat -c %s ${shq(out)} 2>/dev/null || echo 0`, { timeout: 10_000 });
          const bytes = Number((stat.stdout || '0').trim()) || 0;
          // 零字节文件是失败伪装成成功的经典形态：文件在、内容没有。
          if (bytes <= 0) {
            throw new Error('导出产物为空');
          }

          // 非空不等于完整。gzip 在写到一半时因磁盘满 / I/O 错误退出，留下的就是一份
          // 「非空但解不开」的截断档案；转正之后保留策略还会按份数删掉一份真正可用的
          // 旧备份——用一份坏的换掉一份好的，比这一轮没备份糟得多。
          // `gzip -t` 是唯一能证明「这份压缩档能解开」的判据，它对 mongodump --gzip
          // 产出的 .archive.gz 同样成立。
          if (t.fileName.endsWith('.gz')) {
            const integrity = await shell.exec(`gzip -t ${shq(out)}`, { timeout: 300_000 });
            if (integrity.exitCode !== 0) {
              throw new Error(`产物未通过 gzip 完整性校验（${bytes} 字节，可能被截断）：${combinedOutput(integrity).trim().slice(0, 200)}`);
            }
          }

          // 完整性校验通过之后才上传离机副本：顺序反过来的话，会把一份截断档案
          // 原样传到 R2，离机端拿到的是一份「校验和对得上、但解不开」的坏备份。
          //
          // 离机失败**不再连累本地副本**（用户 2026-08-19 决定）。此前的做法是任何失败
          // 都把临时文件删掉，于是 R2 一挂，本地周期备份跟着整体停摆——实测停了半天，
          // 而本地那份其实已经过 gzip -t、完全能用。「不记为成功」和「把好东西删掉」
          // 是两回事，同机副本远胜于没有副本。
          //
          // 代价是多出一个风险：离机长期挂掉时，每一轮都会对每个目标重试一次注定失败的
          // 上传。所以同一轮里连续失败到阈值就判定这条路当前不通，本轮剩下的直接跳过
          // 上传、只留本地；跨轮不惩罚，下一轮照常再试，离机恢复时能自愈。
          let remote: Awaited<ReturnType<typeof uploadAndVerifyR2Backup>> | null = null;
          let offsiteError: string | null = null;
          const r2 = r2BackupConfigFromEnv();
          if (!r2) {
            offsiteError = '缺少完整 R2 配置';
          } else if (shouldSkipOffsiteThisRound(offsiteConsecutiveFailures)) {
            offsiteError = `本轮离机已连续失败 ${offsiteConsecutiveFailures} 次，跳过后续上传（下一轮会重试）`;
          } else {
            const endTransfer = beginOffsiteBackup();
            try {
              remote = await uploadAndVerifyR2Backup({ config: r2, filePath: out, fileName: t.fileName });
              offsiteConsecutiveFailures = 0;
            } catch (err) {
              offsiteConsecutiveFailures += 1;
              offsiteError = (err as Error).message;
            } finally {
              endTransfer();
            }
          }

          // 本地这份已经过 gzip -t，无论离机成不成都转正并纳入保留策略——
          // 保留策略是它的上界（份数 + 天数），不会因为离机长期挂掉就无限堆积把盘写满。
          await backupRetentionService.promoteOutput(out, finalOut);
          maintenanceCompleted = true;

          // Completed outputs enter the shared catalog; the independent reconciler owns retirement.
          const finalSourceFingerprint = await captureSource();
          await backupRetentionService.register(finalOut, t.projectId, t.id, 'automatic', {
            sourceFingerprint: backupSourceFingerprint,
            sourceComplete: Boolean(backupSourceFingerprint && backupSourceFingerprint === finalSourceFingerprint && !gapNote),
          });
          if (!backupSourceFingerprint || backupSourceFingerprint !== finalSourceFingerprint) store?.record({
            category: 'system', severity: 'warn', source: 'infra-backup', action: 'infra.backup.recovery-point.unconfirmed',
            projectId: t.projectId, serviceId: t.id, message: '导出已保留，但备份源身份未确认或已变化，不能替代旧恢复点。',
          });
          outcomes.push({
            id: t.id,
            projectId: t.projectId,
            // 离机没上去就不算成功：健康状态、coverageComplete 一概不刷新。
            ok: offsiteError === null,
            localOnly: offsiteError !== null,
            error: offsiteError === null
              ? undefined
              : `离机副本缺失：${offsiteError}（本地副本已保留：${t.fileName}）`,
            fileName: t.fileName,
            ...(exportProgress && { exportProgress }),
            bytes,
            pruned: [],
            remoteObjectKey: remote?.objectKey,
            sha256: remote?.sha256,
            note: scopeNote ?? undefined,
            gapNote: gapNote ?? undefined,
          });
        } catch (err) {
          // 走到这里说明**本地这份就没成**（导出失败/空文件/gzip 校验不过），
          // 那才是真残骸，删掉；离机失败已经在上面单独处理，不会落到这条路径。
          // Retire only the registered native output identity; unknown replacements remain protected.
          outcomes.push({ id: t.id, projectId: t.projectId, ok: false, error: (err as Error).message,
            ...(exportProgress && { exportProgress }) });
        } finally {
          await backupRetentionService.closeOutput(out).catch(() => undefined);
          if (maintenanceJobId) {
            await stateService.finishInfraMaintenanceJob(
              maintenanceJobId,
              maintenanceCompleted ? 'completed' : 'failed',
            );
          }
        }
        } });
      }

      await shell.exec(`rmdir ${shq(tmpDir)}`, { timeout: 15_000 }).catch(() => undefined);

      const summary = resumed
        ? `启动时保留 ${resumed.retained.length} 份已核对的副本，只重做缺口目标。${summarizeBackupRound(outcomes, plan.skipped.length)}`
        : summarizeBackupRound(outcomes, plan.skipped.length);
      const failed = outcomes.filter((o) => !o.ok);
      const previous = readPreviousBackupStamps(dir + '/' + INFRA_BACKUP_HEALTH_FILE);
      const missingMemory = mysqlMemoryIssues(outcomes, resumed?.retained ?? [], previous.mysqlMemoryIssues);
      const memoryGaps = missingMemory.length;
      if (memoryGaps) {
        const message = `${memoryGaps} 个 MySQL 导出进程的内存采样不完整，缺失值不能按 0 计算。备份结果另行核验。`;
        try {
          store?.record({ category: 'system', severity: 'warn', source: 'infra-backup',
            action: 'infra.backup.memory.incomplete', message, details: { roundId, memoryGaps } });
        } catch { console.warn('[infra-backup]', message); }
      }
      const coverageComplete = isBackupRoundHealthy(plan, [...(resumed?.retained || []), ...outcomes]);
      platformTasks.report('infra-backup', coverageComplete && !memoryGaps ? 'success' : 'attention',
        memoryGaps ? summary + ' · MySQL 内存采样不完整 ' + memoryGaps + ' 项' : summary);
      // 缺口有两种来源，落盘时必须合起来：计划阶段就知道备不了的（按服务类型判），
      // 和**跑完才知道只备到一部分**的（导出脚本自己报的范围限制，如 postgres 只导了
      // POSTGRES_DB 那一个库）。后者原来只挂在 outcome.note 上、没有任何判据读它，
      // 于是那几个没备份的库既不拉低健康位、也不出现在每日体检的缺口里——灯是绿的，
      // 备份是缺的（Codex review P1）。
      const allCoverageGaps = [...coverageGaps, ...backupScopeGaps(outcomes)];
      if (outcomes.length > 0 || allCoverageGaps.length > 0) {
        const attemptedAt = new Date().toISOString();
        const completedAt = resumed?.completedAt ?? attemptedAt;
        // 「这一轮什么时候跑完的」和「这一轮备全了没有」是**两个事实**，必须分开存。
        //
        // 原来两个时间戳都写成 `coverageComplete ? completedAt : null`，于是只要有一个
        // 目标没成，完成时间就被抹成空。真机上恰好长期有两个目标失败，每一轮都把时间
        // 抹掉，读它的两处判据只能说「读不到上一轮周期备份的结果」——**备份明明每 6 小时
        // 跑一轮、还留着完整的成败清单**（形状 1：判据把两件事混成一件）。
        //
        // 更糟的是它把这盏灯烧了：备份哪天真的整个停掉，报出来的还是同一句话。一条
        // 既不能证明有问题、也不能证明没问题的 critical，就是常亮的灯，而常亮的灯没人看
        // ——这正是这套体检当初要治的病。
        //
        // 所以要**三个**时间戳，各回答一个问题，谁也别替谁回答：
        //
        //   completedAt      这一轮什么时候跑完的      → 每日体检的「备份还在跑吗」
        //   localVerifiedAt  本地副本最近一次全都成    → 基础设施看门狗的「本地备份」
        //   remoteVerifiedAt 离机副本最近一次全都成    → 基础设施看门狗的「离机备份」
        //
        // **第二个是补上来的，补的是我自己刚捅的窟窿**（Codex review P1）：上一版只拆出
        // completedAt 一个，而看门狗那条「本地备份」读的就是它。于是一个本地导出连续
        // 失败几天的目标（真机上那个 redis 拿不到认证凭据），会因为同一轮里别的目标成功、
        // 时间戳照常前进，把看门狗刷成绿的——比原来的假「未知」更糟：假未知至少还亮着。
        // 治好一个消费者的假警报，同时给另一个消费者造了假绿灯，那不叫修好。
        //
        // 三个都遵守同一条：本轮没资格前进就**保留上一轮的值**，不抹成 null。
        // 「本地备份是 3 天前」可行动，「本地备份时间未知」只会让人怀疑监控本身。
        // 本地这一份成没成，只看它是不是「本地就没导出来」。离机没上去（localOnly）
        // 不算本地失败——那份本地副本已经过 gzip 校验并转正，就在盘上。
        const localFailures = failed.filter((outcome) => !outcome.localOnly);
        const offsiteOnlyFailures = failed.filter((outcome) => outcome.localOnly);
        const health = {
          coverageComplete,
          mysqlMemoryIssues: missingMemory,
          completedAt,
          nextFullAt: new Date(timer.next()).toISOString(),
          ...(resumed && { startupRetryAt: attemptedAt }),
          localVerifiedAt: localFailures.length === 0 ? completedAt : previous.localVerifiedAt,
          remoteVerifiedAt: failed.length === 0 ? completedAt : previous.remoteVerifiedAt,
          coverageGaps: allCoverageGaps,
          // 失败目标要留名字，而且要**分成两类**、**带上项目**。
          //
          // 分两类：`localOnly` 的那批手上有一份验过的本地副本，只是离机没上去。
          // 和「什么都没备成」混在一起报「没有它们的新副本」，会把运维支去找一份
          // 其实存在的本地备份，而真正该修的离机通道没人管——BackupOutcome.localOnly
          // 的注释早就写明这两者不能混，我上一版自己违反了它（Codex review P2）。
          //
          // 带项目：真机一轮里有六个叫 redis 的目标，裸 id 的告警谁也路由不到。
          //
          // 带 reason：项目设置里的「周期备份」面板要能让人点开看「为什么没备成」。
          // 只留一个 id 的话，面板只能说「它失败了」，看的人还得自己去翻容器日志——
          // 那等于把诊断又推回给用户。原文过一遍脱敏再截尾：失败原因在输出末尾，
          // 取头只会拿到一堆启动噪音。
          failedTargets: localFailures.map((outcome) => ({
            id: outcome.id,
            projectId: outcome.projectId,
            reason: backupFailureReason(outcome.error),
          })),
          offsiteOnlyTargets: offsiteOnlyFailures.map((outcome) => ({
            id: outcome.id,
            projectId: outcome.projectId,
            reason: backupFailureReason(outcome.error),
          })),
          // objects 是「这一轮尝试过的全部目标」，面板靠它算出「哪些是正常的」。
          // 同样要带 projectId，否则按项目筛不出来。
          objects: [...(resumed?.retained || []), ...outcomes].map((outcome) => ({
            id: outcome.id,
            projectId: outcome.projectId,
            fileName: outcome.fileName,
            remoteObjectKey: outcome.remoteObjectKey,
            sha256: outcome.sha256,
            bytes: outcome.bytes,
          })),
        };
        const target = `${dir}/${INFRA_BACKUP_HEALTH_FILE}`;
        const tmp = `${target}.tmp`;
        fs.writeFileSync(tmp, `${JSON.stringify(health)}\n`, { mode: 0o600 });
        fs.renameSync(tmp, target);
      }
      // 活性打点在分岔之前：「这一轮跑完了」和「每个目标都成功了」是两件事。
      // 放进 else 分支的话，像某个库口令不对这种长期部分失败，会被误报成
      // 「周期备份已经哑了」——那是假警报，比不报还糟。
      backupLiveness.markSuccess();
      if (failed.length > 0 || allCoverageGaps.length > 0) {
        console.warn(`[infra-backup] ${summary}`);
        store?.record({
          category: 'system', severity: 'warn', source: 'infra-backup',
          action: 'infra.backup.partial-failure', message: summary, status: 'warn',
          details: { roundId, mode: resumed ? 'startup-retry' : 'full', outcomes, skipped: plan.skipped, coverageGaps: allCoverageGaps, directory: dir },
        });
      } else {
        console.log(`[infra-backup] ${summary}`);
        store?.record({
          category: 'system', severity: 'info', source: 'infra-backup',
          action: 'infra.backup.completed', message: summary, status: 'info',
          details: { roundId, mode: resumed ? 'startup-retry' : 'full', outcomes, skipped: plan.skipped, directory: dir },
        });
      }
    } catch (err) {
      console.warn(`[infra-backup] 本轮失败: ${(err as Error).message}`);
      platformTasks.report('infra-backup', 'failed', (err as Error).message);
      // 整轮炸掉必须留痕：只打 console 的话，「定时备份实际停摆」可以一直没人发现，
      // 而那正是备份这件事最糟的失败方式（E36 同族）。
      recordAuditFailure({
        store, liveness: backupLiveness, source: 'infra-backup',
        reason: (err as Error).message, what: '基础设施周期备份',
      });
    } finally {
      // 必须在 finally 里放闸：任何一条 return / throw 忘了放，往后每一轮都被
      // 自己挡在门外，而日志只会说「上一轮还没跑完」——一个永远不会自愈的静默停摆。
      holder = null;
    }
  };

  const timer = scheduleInfraBackups(() => { void tracked(); }, INFRA_BACKUP_STARTUP_DELAY_MS);
  const tracked = platformTasks.track({ id: 'infra-backup', name: '基础设施备份', group: '备份',
    intervalMs: INFRA_BACKUP_INTERVAL_MS, firstDelayMs: INFRA_BACKUP_STARTUP_DELAY_MS }, run, timer.next);
  return timer;
}

async function certificateStatus(host: string): Promise<{ host: string; expiresAt?: Date | null; error?: string }> {
  return new Promise((resolve) => {
    const socket = tls.connect({ host, port: 443, servername: host, timeout: 10_000, rejectUnauthorized: true });
    const finish = (value: { host: string; expiresAt?: Date | null; error?: string }): void => {
      socket.destroy();
      resolve(value);
    };
    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate();
      const expiresAt = cert.valid_to ? new Date(cert.valid_to) : null;
      finish({ host, expiresAt });
    });
    socket.once('timeout', () => finish({ host, expiresAt: null, error: '连接超时' }));
    socket.once('error', (err) => finish({ host, expiresAt: null, error: err.message }));
  });
}

const lastExternalPortAudits = new Map<ExternalPortAuditFamily, {
  family: ExternalPortAuditFamily;
  checkedAt: Date;
  passed: boolean;
  unexpectedOpenPorts: number[];
  missingRequiredPorts: number[];
  error?: string;
}>();

function startExternalPortAuditWatchdog(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (config.mode === 'executor' || isPreviewInstance()) return null;
  const auditConfig = externalPortAuditConfigFromEnv();
  if (!auditConfig) {
    store?.record({
      category: 'system', severity: 'warn', source: 'external-port-audit',
      action: 'external.port.audit.disabled', message: '公网端口外部扫描未配置', status: 'warn',
    });
    return null;
  }
  let running = false;
  const run = async (): Promise<void> => {
    if (running) return;
    running = true;
    const problems: string[] = [];
    const failures: string[] = [];
    try {
      for (const family of ['ipv4', 'ipv6'] as const) {
        try {
          const result = await runExternalPortAudit({ config: auditConfig, family });
          lastExternalPortAudits.set(family, { ...result, checkedAt: new Date(result.checkedAt) });
          if (!result.passed) problems.push(`${family.toUpperCase()} 端口不符合白名单`);
          store?.record({
            category: 'system', severity: result.passed ? 'info' : 'error', source: 'external-port-audit',
            action: result.passed ? 'external.port.audit.passed' : 'external.port.audit.failed',
            message: result.passed
              ? `${family.toUpperCase()} 公网端口仅开放 22、80、443`
              : `${family.toUpperCase()} 公网端口不符合固定白名单`,
            status: result.passed ? 'info' : 'error',
            details: {
              family, checkedAt: result.checkedAt, openPorts: result.openPorts,
              unexpectedOpenPorts: result.unexpectedOpenPorts,
              missingRequiredPorts: result.missingRequiredPorts,
              durationMs: result.durationMs,
            },
          });
        } catch (err) {
          const message = (err as Error).message;
          failures.push(`${family.toUpperCase()} ${message}`);
          lastExternalPortAudits.set(family, {
            family, checkedAt: new Date(), passed: false,
            unexpectedOpenPorts: [], missingRequiredPorts: [], error: message,
          });
          store?.record({
            category: 'system', severity: 'error', source: 'external-port-audit',
            action: 'external.port.audit.error',
            message: `${family.toUpperCase()} 公网端口外部扫描失败`, status: 'error',
            error: { message }, details: { family },
          });
        }
      }
      platformTasks.report('external-port-audit', failures.length ? 'failed' : problems.length ? 'attention' : 'success',
        [...failures, ...problems].join('；') || undefined);
    } finally {
      running = false;
    }
  };
  const tracked = platformTasks.track({ id: 'external-port-audit', name: '公网端口扫描', group: '安全',
    intervalMs: auditConfig.intervalMs, firstDelayMs: EXTERNAL_PORT_AUDIT_STARTUP_DELAY_MS }, run);
  setTimeout(() => { void tracked(); }, EXTERNAL_PORT_AUDIT_STARTUP_DELAY_MS).unref?.();
  const timer = setInterval(() => { void tracked(); }, auditConfig.intervalMs);
  timer.unref?.();
  return timer;
}

/**
 * 上一轮记下的「本地全成」与「离机全成」时刻。本轮没资格前进时用它们续上，
 * 好让「本地备份是 N 小时前」这个已知事实不至于退化成「时间未知」。
 * 读不出来（首轮 / 文件损坏）才是真的 null。
 *
 * `localVerifiedAt` 对**旧格式文件**退回读 `completedAt`：老版本只在整轮都健康时
 * 才写 completedAt，所以旧文件里 completedAt 非空就等价于本地全成，语义对得上。
 */
/** 落盘的失败目标读回来。空 id 丢掉，projectId 缺失保留 null（旧格式文件就是这样）。 */
function toBackupTargetRefs(list?: Array<{ id?: string; projectId?: string | null }>): BackupTargetRef[] {
  return (list || [])
    .map((t) => ({ id: String(t?.id || ''), projectId: t?.projectId ?? null }))
    .filter((t) => Boolean(t.id));
}

function readPreviousBackupStamps(healthFilePath: string): {
  mysqlMemoryIssues?: unknown;
  localVerifiedAt: string | null;
  remoteVerifiedAt: string | null;
} {
  try {
    const value = JSON.parse(fs.readFileSync(healthFilePath, 'utf8')) as {
      localVerifiedAt?: string | null; remoteVerifiedAt?: string | null; completedAt?: string | null;
      mysqlMemoryIssues?: unknown;
    };
    return {
      mysqlMemoryIssues: value.mysqlMemoryIssues,
      localVerifiedAt: value.localVerifiedAt || value.completedAt || null,
      remoteVerifiedAt: value.remoteVerifiedAt || null,
    };
  } catch {
    return { localVerifiedAt: null, remoteVerifiedAt: null };
  }
}

function readBackupHealth(): { localVerifiedAt?: Date | null; remoteVerifiedAt?: Date | null } {
  const candidates = backupDirCandidates({ slug: stateService.projectSlug, repoRoot: config.repoRoot });
  for (const dir of candidates) {
    try {
      const value = JSON.parse(fs.readFileSync(`${dir}/${INFRA_BACKUP_HEALTH_FILE}`, 'utf8')) as {
        coverageComplete?: boolean; completedAt?: string; localVerifiedAt?: string; remoteVerifiedAt?: string;
      };
      // **这里曾经还有一次抹空**：`coverageComplete === false` 就把两个时间戳一起归零。
      // 同一个「把跑没跑和备没备全混成一件事」的判据被抄了两份（形状 3：判据分裂后各自
      // 漂移），只修落盘那一处不够——基础设施健康那两条仍会报「本地/离机备份时间未知，
      // 可能没有可恢复副本」，而备份每 6 小时就在跑。
      //
      // 覆盖是否齐全由 coverageComplete / coverageGaps 自己回答，时间戳只回答新鲜度。
      //
      // **这个消费者要的是 `localVerifiedAt`，不是 `completedAt`**：它把这个值渲染成
      // 看门狗上的「本地备份最近一次成功」。喂 completedAt 进去，一个本地导出连续
      // 失败几天的目标会被同轮其它目标的成功刷成绿灯（Codex review P1）。
      // 旧格式文件没有这个字段，退回 completedAt——老版本只在整轮健康时才写它，
      // 语义正好等价。
      return {
        localVerifiedAt: value.localVerifiedAt
          ? new Date(value.localVerifiedAt)
          : value.completedAt ? new Date(value.completedAt) : null,
        remoteVerifiedAt: value.remoteVerifiedAt ? new Date(value.remoteVerifiedAt) : null,
      };
    } catch { /* 继续检查下一个实际落盘目录 */ }
  }
  return { localVerifiedAt: null, remoteVerifiedAt: null };
}

/**
 * 每日安全体检：把散落各处的事实合成一句「今天这台机器健康吗」。
 *
 * 2026-08-23 一次人工安全审计查出来的东西，本来每一项都该由系统自己每天说出来
 * （公网端口、无口令的库、备份新鲜度、恢复演练）。这些事实各自都有人算，
 * 但**没有任何一处把它们合起来**——于是要等人想起来查一次才发现。
 *
 * 判定全在 platform-daily-health（纯函数、可回归），这里只负责取事实和落事件。
 */
function readPlatformBackupRecord(): BackupHealthRecord | null {
  for (const dir of backupDirCandidates({ slug: stateService.projectSlug, repoRoot: config.repoRoot })) {
    try {
      const value = JSON.parse(fs.readFileSync(`${dir}/${INFRA_BACKUP_HEALTH_FILE}`, 'utf8'));
      if (value && typeof value === 'object' && !Array.isArray(value)) return value as BackupHealthRecord;
    } catch { /* Try the next backup directory. */ }
  }
  return null;
}

function activeSupplementalBackupHealth(health: BackupHealthRecord | null, now: Date) {
  const running = new Set((stateService.getInfraServices() || []).filter((row) => row.status === 'running')
    .map((row) => JSON.stringify([row.projectId, row.id])));
  return readSupplementalBackupHealth(health, now)
    .filter((fact) => running.has(JSON.stringify([fact.projectId, fact.id])));
}

function startSupplementalBackupAlerts(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (!store || config.mode === 'executor' || isPreviewInstance()) return null;
  let previous = new Map<string, string>();
  const run = () => {
    const facts = activeSupplementalBackupHealth(readPlatformBackupRecord(), new Date());
    const current = new Map<string, string>();
    for (const fact of facts) {
      const key = JSON.stringify([fact.projectId, fact.id]);
      const code = fact.code;
      if (fact.status === 'alert' && code) {
        current.set(key, code);
        if (previous.get(key) === code) continue;
        store.record({
          category: 'system', severity: 'warn', source: 'supplemental-backup',
          action: 'backup.supplemental.alert', projectId: fact.projectId, serviceId: fact.id,
          message: fact.message, status: 'warn', details: { code, verifiedAt: fact.verifiedAt },
        });
      } else if (previous.has(key)) {
        store.record({
          category: 'system', severity: 'info', source: 'supplemental-backup',
          action: 'backup.supplemental.recovered', projectId: fact.projectId, serviceId: fact.id,
          message: fact.message, status: 'success', details: { verifiedAt: fact.verifiedAt },
        });
      }
    }
    previous = current;
  };
  setTimeout(run, 60_000).unref();
  return setInterval(run, 5 * 60_000).unref();
}

function startPlatformDailyHealthCheck(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (config.mode === 'executor' || isPreviewInstance()) return null;

  const run = (): void => {
    try {
      // 事实一：运行态的库。直接用暴露面自检刚算完的那一份，不再自己 inspect 一遍
      // ——两处各算一次必然漂移，而这里要的正是它已经算好的东西。
      const exposure = lastInfraExposureReport;
      if (!exposure) {
        // 首检还没跑完就不出结论：拿一份空事实去体检，会得出「一切正常」这种
        // 最糟糕的假绿灯。
        console.log('[daily-health] 暴露面自检还没跑过，本轮跳过（下一轮再来）');
        platformTasks.report('daily-health', 'attention', '端口暴露检查还没跑完，本轮未出结论');
        return;
      }
      // 事实一 b：存量豁免台账。**从配置层取，不从运行态取**——豁免是「这台服务
      // 靠一条到期日在跑」，跟它此刻有没有对外端口、甚至跑没跑都没关系。挂在运行态
      // 事实上的话，覆盖面会被暴露面那层筛子卡住，一台纯内网或当前停着的老库到期前
      // 不会有任何提示，到期后直接起不来（Codex review P1）。
      const exemptions: InfraExemptionFact[] = [];
      for (const service of stateService.getInfraServices() || []) {
        // 判据必须读**容器真正会拿到的那个值**，不是它在台账里的样子。
        //
        // `InfraService.env` / `command` 存的是未展开的模板：compose 导入和手工建的
        // 服务里，值经常就是字面的 `${CDS_MYSQL_PASSWORD}`，到启动容器那一刻才解析
        // （线上现在就有四个项目这样存着）。直接拿生值来判，认证判据看到的是
        // 一串 `${...}`——它当然「有值」，于是每一台模板式配置的库都被判成
        // 「配了认证」，而它到底配没配，这条体检从来没真的看过（形状 6，台账 E75）。
        const projectEnv = stateService.getCustomEnv(service.projectId || 'default');
        const decision = evaluateInfraAuthentication(
          {
            dockerImage: service.dockerImage,
            id: service.id,
            name: service.name,
            basePresetId: service.basePresetId,
            containerName: service.containerName,
            containerPort: service.containerPort,
            env: resolveEnvTemplates(service.env || {}, projectEnv),
            command: resolveCommandTemplate(service.command, projectEnv),
            entrypoint: resolveCommandTemplate(service.entrypoint, projectEnv),
            createdAt: service.createdAt,
          },
          { graceUntil: process.env.CDS_INFRA_AUTH_GRACE_UNTIL || null },
        );
        // 只有「靠豁免才放行」的才记倒计时：本来就配了认证的不该被算进去。
        //
        // 带项目：**infra id 只在项目内唯一**，这台机器上六个项目各有一个叫 `redis`
        // 的服务，结论的 id 与话术只用 id 会把两个项目的问题说成同一条
        //（cross-project-isolation：标识要带作用域，形状 1）。
        if (decision.exemption) {
          exemptions.push({
            id: service.id,
            projectId: service.projectId,
            expiresAt: decision.exemption.expiresAt,
          });
        }
      }
      const infra: HealthInfraFact[] = exposure.findings.map((f) => ({
        id: f.id,
        // 结论的 id 与话术都要带项目：infra id 只在项目内唯一，两个项目各有一个 redis 时，
        // 只用 id 会生成两条一模一样的 finding id——去重一合并就少一条，运维也看不出
        // 该修哪个项目的那台（Codex review P2）。
        projectId: f.projectId,
        publiclyPublished: f.publiclyPublished,
        // 防火墙状态必须一起带过去。只传原始绑定的话，一台「绑在全网卡但被宿主
        // 防火墙挡住」的库——暴露面自检特意把它降到 warn 的那一类——会在体检这边
        // 被重新判成 critical，并且说出「任何人扫到就能直接读写」这种**当场可以
        // 验伪**的话（Codex review P2）。
        firewallBlocked: f.firewallBlocked,
        authenticated: f.authenticated,
      }));
      // **再把「跑着但一个端口都没发布」的那批接上。** findings 是按暴露面筛过的清单，
      // 不是完整台账；只喂它进去，「内网但无口令」那一整档就永远不会响——一台纯内网的
      // 老库可以一直无声地没有口令（Codex review P1）。
      for (const svc of exposure.internalOnly) {
        infra.push({
          id: svc.id,
          projectId: svc.projectId,
          publiclyPublished: false,
          firewallBlocked: false,
          authenticated: svc.authenticated,
        });
      }

      // 事实二：平台自身的存储。认证门禁只管「项目基础设施容器」，CDS 自己这几个
      // 库从来不在它的管辖范围内，也就永远不会有人被提醒——这一条只有本体检会说。
      //
      // **只在真的用 Mongo 时才报**：CDS 支持 json 状态后端，那种部署压根没有 Mongo，
      // 无条件塞一条 `connectionUri: null` 会被判成「没有凭据」，于是天天为一个
      // 不存在的库报警。一盏永远亮着的灯没人会看——那正是这个体检要治的病，
      // 不能自己先犯（Codex review P2）。
      const platformStores: HealthPlatformStoreFact[] = platformStoreFacts(process.env);

      // 事实三：备份。这里自己读一遍而不复用 readBackupHealth()——那个函数把
      // 「覆盖不全」压成了「完全没备份过」，两件事在体检里要分开报。
      let lastCompletedAt: string | null = null;
      let coverageGaps: string[] = [];
      let failedTargets: BackupTargetRef[] = [];
      let offsiteOnlyTargets: BackupTargetRef[] = [];
      const value = readPlatformBackupRecord();
      const now = new Date();
      const supplemental = activeSupplementalBackupHealth(value, now);
      const managed = new Set(supplemental.map((fact) => JSON.stringify([fact.projectId, fact.id])));
      if (value) {
          // completedAt **只**回答「跑没跑」。不要在这里按 coverageComplete 再抹一次空——
          // 那正是这条链路上被抄了两份、又各自漂移的那个判据（见落盘处与 readBackupHealth
          // 的注释）。备没备全走 coverageGaps，谁没备成走 failedTargets。
          lastCompletedAt = value.completedAt ?? null;
          coverageGaps = (value.coverageGaps || []).filter((gap) => !managed.has(JSON.stringify([gap?.projectId, gap?.id])))
            .map((g) => String(g?.id || '')).filter(Boolean);
          // 两类各自读。**不许合并**：它们要的运维动作不同，合起来那条告警就没法照做。
          failedTargets = toBackupTargetRefs(value.failedTargets ?? undefined);
          offsiteOnlyTargets = toBackupTargetRefs(value.offsiteOnlyTargets ?? undefined);
      }

      // 事实四：恢复演练。**目前没有任何地方记录它**，所以恒为 null——
      // 体检会如实报「从来没演练过」。这不是占位符：在补上记录之前，
      // 「能不能真的恢复」的答案就是「不知道」，报成不知道才是对的。
      const verdict = evaluateDailyHealth({
        now,
        infra,
        infraExemptions: exemptions,
        platformStores,
        backup: { lastCompletedAt, coverageGaps, failedTargets, offsiteOnlyTargets, supplementalFindings: [
          ...supplementalBackupFindings(supplemental), ...mysqlMemoryFindings(value),
        ] },
        lastRestoreDrillAt: null,
      });

      const body = [verdict.headline, '', ...verdict.findings.map((f) => `- [${f.severity}] ${f.message}`)]
        .join('\n');
      platformTasks.report('daily-health', verdict.severity === 'ok' ? 'success' : 'attention', verdict.headline);
      if (verdict.severity === 'ok') {
        console.log(`[daily-health] ${verdict.headline}`);
      } else {
        console.warn(`[daily-health] ${verdict.headline}`);
      }
      store?.record({
        category: 'system',
        severity: verdict.severity === 'critical' ? 'error' : verdict.severity === 'warn' ? 'warn' : 'info',
        source: 'daily-health',
        action: 'platform.daily-health',
        message: body,
        status: verdict.severity === 'critical' ? 'error' : verdict.severity === 'warn' ? 'warn' : 'info',
        details: { severity: verdict.severity, findings: verdict.findings },
      });
    } catch (err) {
      // 体检自己挂了同样要出声：一个静默失败的体检和一个说「没问题」的体检，
      // 在日志里长得一模一样。
      console.warn(`[daily-health] 体检失败: ${(err as Error).message}`);
      platformTasks.report('daily-health', 'failed', (err as Error).message);
      store?.record({
        category: 'system', severity: 'warn', source: 'daily-health',
        action: 'platform.daily-health.failed',
        message: `每日安全体检没能跑完：${(err as Error).message}。本轮结论不可信。`,
        status: 'warn',
      });
    }
  };

  const tracked = platformTasks.track({ id: 'daily-health', name: '每日安全体检', group: '安全',
    intervalMs: PLATFORM_DAILY_HEALTH_INTERVAL_MS, firstDelayMs: PLATFORM_DAILY_HEALTH_STARTUP_DELAY_MS }, run);
  setTimeout(() => { void tracked(); }, PLATFORM_DAILY_HEALTH_STARTUP_DELAY_MS).unref?.();
  const timer = setInterval(() => { void tracked(); }, PLATFORM_DAILY_HEALTH_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

function startInfrastructureHealthWatchdog(store: ServerEventLogSink | null): NodeJS.Timeout | null {
  if (config.mode === 'executor' || isPreviewInstance()) return null;
  let lastSignature = '';
  const run = async (): Promise<void> => {
    const backup = readBackupHealth();
    const certificates = await Promise.all((config.rootDomains || []).map((host) => certificateStatus(host)));
    const runningNames = await containerService.getRunningContainerNamesSnapshot();
    const expectedContainers = stateService.getInfraServices()
      .filter((service) => service.status === 'running' || service.status === 'error')
      .map((service) => ({ name: service.containerName }));
    const report = evaluateInfrastructureHealth({
      now: new Date(),
      backupCompletedAt: backup.localVerifiedAt,
      remoteBackupVerifiedAt: backup.remoteVerifiedAt,
      disk: defaultDiskUsage(config.repoRoot),
      certificates,
      containers: infrastructureContainerHealth(expectedContainers, runningNames),
      exposureCriticalCount: lastInfraExposureReport?.criticalCount ?? null,
      exposureWarnCount: lastInfraExposureReport?.warnCount ?? null,
      externalPortAudits: [...lastExternalPortAudits.values()],
    });
    platformTasks.report('infra-health', report.level === 'critical' || report.level === 'warn' ? 'attention' : 'success', report.summary);
    if (report.signature === lastSignature) return;
    lastSignature = report.signature;
    store?.record({
      category: 'system',
      severity: report.level === 'critical' ? 'error' : report.level === 'warn' ? 'warn' : 'info',
      source: 'infrastructure-health',
      action: 'infrastructure.health.checked',
      message: report.summary,
      status: report.level,
      details: { items: report.items },
    });
  };
  const tracked = platformTasks.track({ id: 'infra-health', name: '基础设施健康', group: '巡检',
    intervalMs: INFRA_HEALTH_INTERVAL_MS, firstDelayMs: INFRA_HEALTH_STARTUP_DELAY_MS }, run);
  setTimeout(() => { void tracked(); }, INFRA_HEALTH_STARTUP_DELAY_MS).unref?.();
  const timer = setInterval(() => { void tracked(); }, INFRA_HEALTH_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

function resumeAfterMaintenance(state: StateService, store: ServerEventLogSink | null): void {
  const draining = () => !dashboardHttpServer?.listening || shutdownInProgress || isSelfUpdateDraining(Date.now());
  if (config.mode === 'executor' || draining()) return;
  void resumeMaintenanceDeploys(state, {
    draining, dispatch: defaultLocalhostDeploy(config, state),
    record: (branchId, message) => store?.record({ category: 'system', severity: 'info', source: 'webhook-maintenance-retry',
      action: 'webhook.maintenance-retry', branchId, message }),
  }).catch(() => console.warn('[webhook] 部分项目的自更新补发记录持久化失败'));
}

function startBuildGateWatchdog(store: ServerEventLogSink | null, state: StateService): NodeJS.Timeout | null {
  let lastSeverity: ServerEventSeverity | null = null;
  let lastRecordedAt = 0;

  const sample = () => {
    try {
      if (config.mode !== 'executor' && !isSelfUpdateDraining(Date.now())) {
        // 取消更新、释放闸门或队列迟到时也能恢复，不另设轮询器。
        resumeAfterMaintenance(state, store);
        void requestArtifactWaitRefresh(branchOperationCoordinator);
        for (const pending of branchOperationCoordinator.drainReady()) dispatchBackgroundPendingWebhookDeploy(pending);
      }
      const health = evaluateBuildGateHealth(buildGateStatus(), state.getDeploymentRuns(), new Date());
      const now = Date.now();
      if (health.ok) {
        if (lastSeverity) {
          // 从退化恢复：记一条 info 让事件流有始有终。
          store?.record({
            category: 'system',
            severity: 'info',
            source: 'build-gate-watchdog',
            action: 'build-gate.health.recovered',
            message: `构建队列健康已恢复（active=${health.summary.active} queued=${health.summary.queued} max=${health.summary.max}）`,
            details: { summary: health.summary },
          });
          console.warn('[build-gate-watchdog] 构建队列健康已恢复');
          lastSeverity = null;
        }
        return;
      }
      const severity: ServerEventSeverity = health.reasons.some((r) => r.severity === 'error') ? 'error' : 'warn';
      if (lastSeverity === severity && now - lastRecordedAt < BUILD_GATE_WATCHDOG_EVENT_MIN_INTERVAL_MS) return;
      lastSeverity = severity;
      lastRecordedAt = now;
      const message = `构建队列健康退化：${health.reasons.map((r) => r.message).join('；')}`;
      store?.record({
        category: 'system',
        severity,
        source: 'build-gate-watchdog',
        action: 'build-gate.health.degraded',
        message,
        status: severity,
        details: {
          summary: health.summary,
          reasons: health.reasons,
        },
      });
      console.warn(`[build-gate-watchdog] ${message}`);
    } catch (err) {
      console.warn(`[build-gate-watchdog] 采样失败: ${(err as Error).message}`);
    }
  };

  const timer = setInterval(sample, BUILD_GATE_WATCHDOG_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

function startStaleDeployDispatchReconciler(
  state: StateService,
  store: ServerEventLogSink | null,
): NodeJS.Timeout | null {
  // 看门狗在 master 与 executor 都要跑：webhook 部署派发收敛是 master 职责，但卡死状态收敛
  // （TYPE2 非终结态 / TYPE1 镜像落后）必须**也**在 executor 本地跑 —— executor 是远端分支
  // 状态的真相源，master 侧的修正会被下次 heartbeat 用 executor 快照覆盖（Codex P2: run the
  // stuck reconciler on executors too）。故不再对 executor 提前返回；webhook 派发部分用 mode 守卫。
  const isMaster = config.mode !== 'executor';
  let running = false;
  const stuckReconciler = new AsyncStuckDeployReconciler({
    getBranches: () => state.getAllBranches(),
    getOptions: () => ({
      source: 'deploy-stuck-reconciler.interval',
      serverEventLogStore: store,
      // projectId 缺省回退 'default'（与全仓其它 getBuildProfilesForProject 调用一致）。
      // 否则无 projectId 的分支拿到空 profile 列表 → branchUsesPrebuiltMode 恒 false →
      // TYPE1 极速版落后告警对这些分支永不触发（Bugbot Low）。
      getBuildProfiles: (b) => state.getBuildProfilesForProject(b.projectId || 'default'),
      // 有在途操作（部署/重启/降温…）的分支整条跳过：那个操作拥有该分支，合法的长任务
      // （>45min 编译/迁移/冷启）不该被硬超时误判失败（Bugbot Medium）。与 index.ts 别处
      // 「recovery skips operation lease」判活同源。
      hasActiveOperation: (b) =>
        // 只护「年轻」的在途操作（>2× 硬超时=90min 的挂死租约、坏/缺起始戳的租约一律放行给收敛）。
        // 判活逻辑抽到 deploy-stuck-reconciler.hasYoungActiveLease 纯函数，可单测（见同名 test 套件）。
        hasYoungActiveLease(branchOperationCoordinator.getActiveOperations(b.id), Date.now()),
      // 硬超时只在 master 启用：master 的本地/远端代理部署都持 BranchOperationCoordinator 租约，
      // hasActiveOperation 判活准。executor 节点的 /exec/deploy 不持该租约（判活恒 false），
      // 开硬超时会把合法的 >45min 远端构建误判 error（Bugbot High「Executor deploys lack lease
      // skip」）。executor 只做时间戳证据收敛 + 告警。
      allowHardTimeout: isMaster,
      // 僵尸 profile 过滤同样只在 master 安全：executor 本地 profile 注册表不权威（/exec/deploy
      // 用 master 传来的 profilesData、不写本地注册表），过滤会把真实 executor 服务全当僵尸、
      // 把在跑分支误判 idle（Codex P2「Do not filter executor services with local profiles」）。
      filterZombieProfiles: isMaster,
      appendLog: (branchId, log) => state.appendLog(branchId, log),
      emitBranchUpdated: (b) => branchEvents.emitEvent({
        type: 'branch.updated',
        payload: {
          branchId: b.id,
          projectId: b.projectId,
          patch: { status: b.status, services: b.services, errorMessage: b.errorMessage, ciImageError: b.ciImageError },
          ts: nowIso(),
        },
    }),

    }),
    git: createReleaseGitRunner(shell),
    onReconciled: stuck => {
      console.warn(`[deploy-stuck] reconciled ${stuck.length} stuck deploy/lifecycle state(s)`);
      state.save(stuckDeploySaveHints(stuck));
    },
  });
  const run = async () => {
    if (running) return;
    running = true;
    try {
      // 两个看门狗各自 try/catch：webhook 派发收敛 与 通用卡死收敛是独立路径，崩溃必须各记各的
      // action/source，否则卡死收敛的异常被误记成 `branch.deploy-dispatch.reconcile.failed`
      // +「stale webhook dispatch」文案，排障时张冠李戴（Bugbot Low）。
      if (isMaster) {
        try {
          const reconciled = reconcileStaleDeployDispatches(state, {
            source: 'deploy-dispatch-reconciler.interval',
            serverEventLogStore: store,
          });
          if (reconciled.length > 0) {
            console.warn(`[deploy-dispatch] reconciled ${reconciled.length} stale webhook dispatch state(s)`);
          }
          dispatchRecoveredWebhookDeploys(state, store, reconciled, 'deploy-dispatch-reconciler.interval');
        } catch (err) {
          store?.record({
            category: 'system',
            severity: 'error',
            source: 'deploy-dispatch-reconciler.interval',
            action: 'branch.deploy-dispatch.reconcile.failed',
            message: `stale webhook deploy dispatch reconcile failed: ${(err as Error).message}`,
            details: { error: (err as Error).message },
          });
        }
      }

      // 通用部署卡死看门狗（2026-06-27）：收敛卡死的非终结态 + 极速版镜像落后告警。
      // master + executor 都跑（见函数顶部说明）。
      // 纯函数 reconcileStuckDeployStates 经回调注入所有 I/O，这里只负责接线。
      try {
        await stuckReconciler.run();
      } catch (err) {
        store?.record({
          category: 'system',
          severity: 'error',
          source: 'deploy-stuck-reconciler.interval',
          action: 'branch.deploy-stuck.reconcile.failed',
          message: `stuck deploy/lifecycle state reconcile failed: ${(err as Error).message}`,
          details: { error: (err as Error).message },
        });
      }
    } finally {
      running = false;
    }
  };

  const timer = setInterval(run, STALE_DEPLOY_DISPATCH_RECONCILE_INTERVAL_MS);
  timer.unref?.();
  return timer;
}

function dispatchRecoveredWebhookDeploys(
  state: StateService,
  store: ServerEventLogSink | null,
  reconciled: DeployDispatchReconcileResult[],
  source: string,
): void {
  // 重试默认关闭：只记一条「已跳过自动补发」，不再触发任何部署（治风暴的总闸）。
  if (!DEPLOY_DISPATCH_RETRY_ENABLED) {
    const pending = reconciled.filter((r) => r.nextStatus === 'interrupted');
    if (pending.length > 0) {
      store?.record({
        category: 'system',
        severity: 'info',
        source,
        action: 'branch.deploy-dispatch.retry-disabled',
        message: `部署重试已关闭（未设 CDS_DEPLOY_DISPATCH_RETRY_ENABLED），跳过 ${pending.length} 个中断派发的自动补发`,
        details: {
          pendingCount: pending.length,
          branchIds: pending.map((r) => r.branchId),
        },
      });
    }
    return;
  }
  for (const result of reconciled) {
    if (result.nextStatus !== 'interrupted') continue;
    const traceHash = crypto.createHash('sha1')
      .update(`${result.branchId}\0${result.dispatchAt}\0${source}`)
      .digest('hex')
      .slice(0, 12);
    const operationId = `op_dispatch_retry_${traceHash}`;
    const requestId = `retry_${traceHash}`;
    const branch = state.getBranch(result.branchId);
    const project = branch?.projectId ? state.getProject(branch.projectId) : undefined;
    const decision = shouldRetryInterruptedWebhookDispatch(branch, result, {
      now: new Date(),
      isProjectPaused: project?.paused === true,
      skipWhenOperationActive: true,
      maxAgeMs: DEPLOY_DISPATCH_MAX_AGE_MS,
      maxRetries: DEPLOY_DISPATCH_MAX_RETRIES,
      baseBackoffMs: DEPLOY_DISPATCH_RETRY_BACKOFF_MS,
    });
    if (!decision.retry || !branch || !result.commitSha) {
      store?.record({
        category: 'system',
        severity: 'info',
        source,
        action: 'branch.deploy-dispatch.retry-skipped',
        message: `stale webhook deploy retry skipped for ${result.branchId}: ${decision.reason}`,
        projectId: result.projectId,
        branchId: result.branchId,
        requestId,
        operationId,
        details: {
          operationId,
          requestId,
          reason: decision.reason,
          commitSha: result.commitSha || null,
          dispatchAt: result.dispatchAt,
          previousStatus: result.previousStatus,
        },
      });
      continue;
    }

    const retryAt = new Date().toISOString();
    branch.lastDeployDispatchAt = retryAt;
    branch.lastDeployDispatchCommitSha = result.commitSha;
    branch.lastDeployDispatchSource = 'webhook';
    branch.lastDeployDispatchStatus = 'dispatching';
    branch.lastDeployDispatchError = undefined;
    // 治幽灵：age 锚点用「首次」派发时间，重试不刷新它；老数据缺失时补一次。
    if (!branch.deployDispatchFirstAt) branch.deployDispatchFirstAt = result.dispatchAt;
    branch.deployDispatchRetryCount = (branch.deployDispatchRetryCount || 0) + 1;
    saveDispatchBranch(state, branch.id);

    store?.record({
      category: 'system',
      severity: 'warn',
      source,
      action: 'branch.deploy-dispatch.retry-started',
      message: `retrying interrupted webhook deploy for ${result.branchId}`,
      projectId: branch.projectId,
      branchId: branch.id,
      requestId,
      operationId,
      details: {
        operationId,
        requestId,
        reason: decision.reason,
        commitSha: result.commitSha,
        originalDispatchAt: result.dispatchAt,
        firstDispatchAt: branch.deployDispatchFirstAt || null,
        retryCount: branch.deployDispatchRetryCount,
        maxRetries: DEPLOY_DISPATCH_MAX_RETRIES,
        retryAt,
        previousStatus: result.previousStatus,
      },
    });

    void fetch(`http://127.0.0.1:${config.masterPort}/api/branches/${encodeURIComponent(result.branchId)}/deploy`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-CDS-Internal': '1',
        'X-CDS-Trigger': 'webhook',
        'X-CDS-Request-Id': requestId,
        ...(branch.projectId ? { 'X-CDS-Source-Project-Id': branch.projectId } : {}),
        'X-CDS-Source-Branch-Id': branch.id,
      },
      body: JSON.stringify({ commitSha: result.commitSha }),
    }).then(async (response) => {
      const fresh = state.getBranch(result.branchId);
      if (response.ok) {
        if (fresh && fresh.lastDeployDispatchAt === retryAt) {
          fresh.lastDeployDispatchStatus = 'accepted';
          saveDispatchBranch(state, fresh.id);
        }
        const reader = response.body?.getReader();
        if (!reader) return;
        for (;;) {
          const { done } = await reader.read();
          if (done) break;
        }
        return;
      }
      throw new Error(`HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`);
    }).catch((err) => {
      const fresh = state.getBranch(result.branchId);
      if (fresh && fresh.lastDeployDispatchAt === retryAt) {
        fresh.lastDeployDispatchStatus = 'failed';
        fresh.lastDeployDispatchError = (err as Error).message;
        saveDispatchBranch(state, fresh.id);
      }
      store?.record({
        category: 'system',
        severity: 'error',
        source,
        action: 'branch.deploy-dispatch.retry-failed',
        message: `interrupted webhook deploy retry failed for ${result.branchId}: ${(err as Error).message}`,
        projectId: branch.projectId,
        branchId: branch.id,
        requestId,
        operationId,
        details: {
          operationId,
          requestId,
          commitSha: result.commitSha,
          originalDispatchAt: result.dispatchAt,
          retryAt,
          error: (err as Error).message,
        },
      });
    });
  }
}

function reconcileBranchStatusFromServices(branch: BranchEntry): { previousStatus: string; nextStatus: string; changed: boolean } {
  const previousStatus = branch.status;
  let serviceErrorCleared = false;
  for (const service of Object.values(branch.services || {})) {
    if (service.status === 'running' && service.errorMessage) {
      service.errorMessage = undefined;
      serviceErrorCleared = true;
    }
  }
  const statuses = Object.values(branch.services || {}).map((service) => service.status);
  if (statuses.some((status) => status === 'error')) branch.status = 'error';
  else if (statuses.some((status) => status === 'building')) branch.status = 'building';
  else if (statuses.some((status) => status === 'starting' || status === 'restarting')) branch.status = 'starting';
  else if (statuses.some((status) => status === 'running')) branch.status = 'running';
  else branch.status = 'idle';

  const failedReasons = Object.entries(branch.services || {})
    .filter(([, service]) => service.status === 'error')
    .map(([id, service]) => `${id}: ${service.errorMessage || '启动失败'}`);
  branch.errorMessage = failedReasons.length ? failedReasons.join('\n') : undefined;
  if (branch.status === 'running' && previousStatus !== 'running') {
    branch.lastReadyAt = new Date().toISOString();
  }
  return { previousStatus, nextStatus: branch.status, changed: previousStatus !== branch.status || serviceErrorCleared };
}

// ── State ──
//
// CDS_STORAGE_MODE selects the physical storage backend that the
// StateService writes through. See doc/plan.cds.multi-project-phases.md P3
// and doc/rule.cds.mongo-migration.md.
//
//   - 'json':            legacy state.json backend (explicit opt-in / tests)
//   - 'mongo-split':     MongoDB multi-collection store (default runtime)
//   - 'mongo':           Legacy MongoDB single-document store (explicit
//                        opt-in only).
//                        Fails fast on connection error so operators
//                        notice immediately instead of silently losing
//                        writes.
//   - 'auto':            Try mongo, fall back to json with a WARN log
//                        when mongo isn't reachable. Default for new
//                        installs that want "mongo if available, file
//                        otherwise" semantics without config.
//
// CDS_MONGO_URI + CDS_MONGO_DB configure the connection. Absent →
// explicit auto-mode falls back to json; mongo-mode throws.
const stateFile = path.join(config.repoRoot, '.cds', 'state.json');
const storageDefaultMode =
  process.env.CDS_MONGO_URI
    ? 'mongo-split'
    : process.env.NODE_ENV === 'test'
      ? 'json'
      : 'mongo-split';
const rawStorageMode = (
  process.env.CDS_STORAGE_MODE
  || storageDefaultMode
).toLowerCase();
if (!['json', 'mongo', 'mongo-split', 'auto'].includes(rawStorageMode)) {
  throw new Error(
    `Unknown CDS_STORAGE_MODE '${rawStorageMode}'. Valid values: 'json' | 'mongo' | 'mongo-split' | 'auto'.`,
  );
}
const stateBootstrapMode = resolveStateBootstrapMode(process.env.CDS_STATE_BOOTSTRAP_MODE);
/**
 * P4 Part 18 (D.2): storage-mode resolution.
 *
 * Behaviour matrix (updated 2026-04-18):
 *   - 'json' mode                     → JSON backing (legacy)
 *   - 'mongo' mode + URI connect OK   → Mongo backing
 *   - 'mongo' mode + URI missing/fail → throw (FATAL) — operator must fix
 *   - default runtime + URI missing   → FATAL; run ./exec_cds.sh init
 *   - explicit 'auto' + URI missing   → JSON backing (legacy escape hatch)
 *   - 'auto' mode + URI present + OK  → Mongo backing
 *   - 'auto' mode + URI present + fail→ throw (FATAL) — was fallback before
 *
 * The only fallback remaining is explicit "auto + no URI". A normal
 * runtime boot without CDS_MONGO_URI now fails fast instead of silently
 * creating state.json; tests keep their isolated JSON backend through
 * NODE_ENV=test.
 *
 * Rollback path: operators can still call POST /api/storage-mode/switch-to-json
 * from the Dashboard to return to JSON mode — that path clears the
 * .cds.env Mongo vars atomically. So "Mongo is down and I need CDS up"
 * is "unset CDS_MONGO_URI in .cds.env or set CDS_STORAGE_MODE=json, restart".
 */
// Definite-assignment: initStateService() is awaited at module top
// level before any downstream code touches stateService. The `!`
// tells TypeScript we've satisfied that contract.
let stateService!: StateService;
/** When mongo is active (either mode=mongo or mode=auto + connected)
 *  we stash the handle here so the Settings panel / shutdown hook
 *  can flush + close it without reaching back into StateService. */
type CapacitySource = import('./infra/state-store/mongo-split-store.js').MongoSplitStateBackingStore;
let capacitySource: CapacitySource | undefined;
let restartStorageMonitor: (() => void) | undefined;
let stateCapacity: StateCapacity | undefined;
let activeMongoHandle: { close: () => Promise<void> } | null = null;
/** Records which backend actually ended up running — surfaced via
 *  GET /api/storage-mode for the Settings panel and startup logs. */
let storageModeResolved: 'json' | 'mongo' | 'mongo-split' | 'auto-fallback-json' = 'json';
const historyPrefetch = new UptimeHistoryPrefetch();

async function initStateService(): Promise<void> {
  // JSON path — unchanged from pre-D.2 behaviour.
  if (rawStorageMode === 'json') {
    stateService = new StateService(stateFile, config.repoRoot);
    stateService.load();
    await stateService.flush();
    storageModeResolved = 'json';
    return;
  }

  // Lazy-import the mongo bits so a 'json'-mode CDS never pulls the
  // driver into memory on startup.
  const { JsonStateBackingStore } = await import('./infra/state-store/json-backing-store.js');

  const uri = process.env.CDS_MONGO_URI;
  const dbName = process.env.CDS_MONGO_DB || 'cds_state_db';

  if (!uri) {
    if (rawStorageMode === 'mongo' || rawStorageMode === 'mongo-split') {
      throw new Error(
        `CDS_STORAGE_MODE=${rawStorageMode} requires CDS_MONGO_URI. Run ./exec_cds.sh init to start cds-state-mongo and write .cds.env.`,
      );
    }
    // auto mode without URI → straight to json, no warning (expected)
    console.log('  [storage] CDS_STORAGE_MODE=auto + no CDS_MONGO_URI → using JSON backend');
    stateService = new StateService(stateFile, config.repoRoot);
    stateService.load();
    await stateService.flush();
    storageModeResolved = 'auto-fallback-json';
    return;
  }

  // ── mongo-split: PR_B.5 起的多 collection 模式 ──
  // cds_projects / cds_branches 各自独立 collection，
  // cds_global_state 仍是单文档放剩余字段。
  if (rawStorageMode === 'mongo-split') {
    const { MongoSplitStateBackingStore } = await import('./infra/state-store/mongo-split-store.js');
    const { RealMongoSplitHandle } = await import('./infra/state-store/mongo-split-handle.js');
    const splitHandle = new RealMongoSplitHandle({ uri, databaseName: dbName });
    const splitStore = new MongoSplitStateBackingStore(splitHandle);
    const splitStartedAt = performance.now();
    try {
      // 退避重试（2026-07-27 宕机复盘 P1，事故本体）：mongo 起不来往往是暂时的
      //（宿主正忙、容器正在重启、磁盘刚清出空间）。此前一次失败就 throw → 进程
      // 退出 → systemd 重启 → 再抛，restart counter 一路到 58，35 分钟全站 502，
      // 每次重启还要重跑一遍 boot，在一台已经着火的机器上继续浇油。
      // 仍然不静默降级到 JSON —— 那会让 CDS 跑在过期状态上而真相在 mongo 里。
      await withBootRetry(() => splitStore.init(env => {
        if (config.mode !== 'executor') historyPrefetch.start(config.repoRoot, env);
      }), {
        // 刻意**不** unref（Codex PR #1275 P1）：启动期这段等待在顶层 await 里，
        // 此时 HTTP server 还没起、没有任何 handle 撑着事件循环。unref 掉唯一的
        // 定时器会让 Node 直接退出、第二次尝试永远不发生——那正是本改动要消灭的
        // systemd 重启循环，等于白改。
        sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
        onAttemptFailed: (attempt, total, delayMs, err) => {
          historyPrefetch.cancel();
          console.warn(
            `  [storage] mongo-split init 第 ${attempt}/${total} 次失败：${(err as Error).message}`
            + ` —— ${Math.round(delayMs / 1000)}s 后重试`,
          );
        },
      });
    } catch (err) {
      const msg = (err as Error).message;
      console.error(
        `  [storage] FATAL: CDS_STORAGE_MODE=mongo-split init 失败（已重试至上限）: ${msg}`,
      );
      // 指向真凶：满盘时明写出来，别让运维从数据库连接开始查（事故当天就是这样）
      const diskHint = diagnoseBootDisks();
      if (diskHint) console.error(`  [storage] ${diskHint}`);
      try { await splitHandle.close(); } catch { /* best effort */ }
      throw err;
    }
    // Seed: 全空 mongo + 有 state.json → 仅在显式 migrate 模式下导入。
    // 新安装默认 fresh，避免旧 repoRoot 里的 .cds/state.json 污染新 CDS。
    logStartupStage('mongo-split-read', splitStartedAt);
    for (const stage of splitStore.startupStages) {
      logStartupStage(stage.name, stage.startedAt, stage.endedAt);
    }
    const splitSeedResult = await seedStateFromJsonIfAllowed(
      stateBootstrapMode,
      splitStore,
      new JsonStateBackingStore(stateFile),
    );
    if (splitSeedResult === 'seeded') {
      console.log('  [storage] mongo-split 全空且 CDS_STATE_BOOTSTRAP_MODE=migrate — 从 state.json seed 数据');
    } else if (splitSeedResult === 'skipped') {
      console.warn(
        '  [storage] mongo-split 全空但 state.json 存在 — 默认 fresh 启动，已跳过旧数据导入。'
        + ' 如需迁移旧数据，设置 CDS_STATE_BOOTSTRAP_MODE=migrate 后重启。',
      );
    }
    stateService = new StateService(stateFile, config.repoRoot, splitStore);
    stateService.load();
    await splitStore.flushStartup();
    storageModeResolved = 'mongo-split';
    activeMongoHandle = splitHandle;
    capacitySource = splitStore;
    console.log(
      `  [storage] mongo-split backend active (uri=${uri.replace(/\/\/[^@]*@/, '//***:***@')}, db=${dbName}, collections=cds_projects/cds_branches/cds_global_state)`,
    );
    return;
  }

  // ── mongo (single doc, legacy) ──
  const { MongoStateBackingStore } = await import('./infra/state-store/mongo-backing-store.js');
  const { RealMongoHandle } = await import('./infra/state-store/mongo-handle.js');

  const handle = new RealMongoHandle({ uri, databaseName: dbName });
  const mongoStore = new MongoStateBackingStore(handle);
  try {
    await withBootRetry(() => mongoStore.init(), {
      // 刻意**不** unref（Codex PR #1275 P1）：启动期这段等待在顶层 await 里，
      // 此时 HTTP server 还没起、没有任何 handle 撑着事件循环。unref 掉唯一的
      // 定时器会让 Node 直接退出、第二次尝试永远不发生——那正是本改动要消灭的
      // systemd 重启循环，等于白改。
      sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
      onAttemptFailed: (attempt, total, delayMs, err) => {
        console.warn(
          `  [storage] mongo init 第 ${attempt}/${total} 次失败：${(err as Error).message}`
          + ` —— ${Math.round(delayMs / 1000)}s 后重试`,
        );
      },
    });
  } catch (err) {
    const msg = (err as Error).message;
    console.error(
      `  [storage] FATAL: CDS_STORAGE_MODE=${rawStorageMode} + CDS_MONGO_URI 已配置，`
      + `但 mongo init 失败（已重试至上限）: ${msg}`,
    );
    const diskHint = diagnoseBootDisks();
    if (diskHint) console.error(`  [storage] ${diskHint}`);
    console.error(
      `  [storage] 不再自动退回 JSON（用户需求：Mongo 是主存储）。`
      + `紧急回退：编辑 cds/.cds.env 注释掉 CDS_MONGO_URI 或改 CDS_STORAGE_MODE=json，重启。`
      + `或在 Dashboard Settings 里点 "切回 JSON"（需要 Mongo 先恢复）`,
    );
    try { await handle.close(); } catch { /* best effort */ }
    throw err;
  }

  // Mongo init succeeded. If the collection is fresh (load() returned
  // null from the init-time query) AND a state.json exists on disk,
  // import the file snapshot only when operators explicitly opt in.
  // Default fresh startup must not silently carry old default data into
  // a new CDS instance.
  const mongoSeedResult = await seedStateFromJsonIfAllowed(
    stateBootstrapMode,
    mongoStore,
    new JsonStateBackingStore(stateFile),
  );
  if (mongoSeedResult === 'seeded') {
    console.log('  [storage] mongo is empty and CDS_STATE_BOOTSTRAP_MODE=migrate — seeding mongo from file');
  } else if (mongoSeedResult === 'skipped') {
    console.warn(
      '  [storage] mongo is empty but state.json exists — default fresh startup skipped file seed. '
      + 'Set CDS_STATE_BOOTSTRAP_MODE=migrate to import legacy state.',
    );
  }

  stateService = new StateService(stateFile, config.repoRoot, mongoStore);
  stateService.load();
  await stateService.flush();
  storageModeResolved = 'mongo';
  activeMongoHandle = handle;
  console.log(`  [storage] mongo backend active (uri=${uri.replace(/\/\/[^@]*@/, '//***:***@')}, db=${dbName})`);
}

// 所有观测进程都先由小堆主控创建。拆分存储的读取与 IPC 就绪等待重叠，
// 两者完成后才允许创建依赖状态的服务、恢复预约和接管监听。
config.storageInstanceId = await restoreWithPools({
  poolsStartedAt: executionPoolStartedAt,
  splitMongo: rawStorageMode === 'mongo-split',
  warm: warmObservationPools,
  restore: async () => {
    await initStateService();
    return stateService.ensureStorageInstanceId(config.storageInstanceId);
  },
});
console.log('[storage] storageInstanceId=' + config.storageInstanceId);
// 必须先读取已落盘的全局配置。文件预读和后续写入共享同一个最终目录，
// 其他服务仍在原有位置才应用目录覆盖。
const customEnv = stateService.getCustomEnv();
const uptimeConfig = uptimeConfigFromEnv(config.repoRoot, customEnv.CDS_REPO_ROOT);
async function prepareUptimeHistory() {
  if (config.mode === 'executor') return;
  const started = performance.now();
  const early = await historyPrefetch.take(uptimeConfig);
  if (early) {
    logStartupStage('uptime-history-restore', early.started, early.ended);
    logStartupStage('uptime-history-wait', started);
    return early.prepared;
  }
  const result = await UptimeMonitorService.prepareHistory(uptimeConfig);
  logStartupStage('uptime-history-restore', started);
  return result;
}

// 工作池和状态库都已就绪。分片主控可在初始化诊断与认证时核对预取或正常恢复。
// 提前观察拒绝，避免后续模块初始化期间出现未处理拒绝。接管前等待下方同一个 promise，错误仍会传播。
const preloadedHistory = rawStorageMode === 'mongo-split' ? prepareUptimeHistory() : undefined;
void preloadedHistory?.catch(() => {});

const acceptanceResourceRoot = path.resolve(process.env.CDS_RESOURCE_ROOT || '/var/lib/cds-resource-lifecycle');
const ownedResourceLifecycle = new OwnedResourceLifecycle({ shell, instanceId: config.storageInstanceId,
  journal: stateService.resourceRetirementJournal(config.storageInstanceId, 'tasks'),
  workspaceBase: path.join(acceptanceResourceRoot, 'workspaces'), catalog: path.join(acceptanceResourceRoot, 'catalog') });

// ── Stale self-update 清扫(2026-05-07 用户反馈"卡 web-build 看不清状态"):
// .cds/active-update.json 里如果还有未结束的 update 记录但写它的进程已死,
// 说明上次 sidecar/路由异常崩溃。标 interrupted=true 让前端面板渲染"已中断"
// 红色态,而不是骗用户"还在跑"。下次正常 update 触发会覆盖。 ──
try {
  const { reconcileStaleOnStartup } = await import('./updater/active-update-store.js');
  const verdict = reconcileStaleOnStartup(config.repoRoot);
  if (verdict === 'marked-interrupted') {
    console.log('  [self-update] 检测到上次更新进程异常退出,已标记为中断状态(详见 .cds/active-update.json)');
  } else if (verdict === 'still-running') {
    console.log('  [self-update] 检测到正在进行的更新进程,跳过清扫');
  }
} catch (err) {
  console.warn(`  [self-update] reconcileStaleOnStartup 跳过: ${(err as Error).message}`);
}

// ── Auth store (FU-02) ───────────────────────────────────────────────────────
//
// CDS_AUTH_BACKEND selects the auth persistence backend:
//   'memory'  (default) — in-process Map, lost on restart (P2 behaviour)
//   'mongo'             — MongoDB-backed; requires CDS_MONGO_URI
//
// Auth backend is independent of the state storage backend
// (CDS_STORAGE_MODE). You can mix them freely: e.g. state=json + auth=mongo.
// See doc/guide.cds.env.md §3 and doc/design.cds.fu-02-auth-store-mongo.md.
let activeAuthStore: import('./infra/auth-store/memory-store.js').AuthStore | undefined;
const activeHttpLogStore = httpLogStoreFromEnv();
let activeHttpLogStoreReady = false;
const localServerEventLogStore = serverEventLogStoreFromEnv();
let localServerEventLogReady = false;
async function initRequestLog(): Promise<void> {
  if (activeHttpLogStore) {
    try {
      await activeHttpLogStore.init();
      activeHttpLogStoreReady = true;
      console.log('  [http-log] persistent request logging enabled (collection=cds_http_logs)');
    } catch (err) {
      console.warn(`  [http-log] init failed, persistent request logging disabled: ${(err as Error).message}`);
    }
  }
}
async function initLocalEvents(): Promise<void> {
  if (localServerEventLogStore) {
    try {
      await localServerEventLogStore.init();
      localServerEventLogReady = true;
      console.log('  [server-event-log] persistent diagnostics enabled (collection=cds_server_events)');
    } catch (err) {
      console.warn(`  [server-event-log] init failed, persistent diagnostics disabled: ${(err as Error).message}`);
    }
  }
}
// Separate collections and fallback paths. Settle all three before mounting any consumer.
const diagnosticStoresStartedAt = performance.now();
const [agentActivityStore] = await Promise.all([agentActivityStoreFromEnv(), initRequestLog(), initLocalEvents()]);
logStartupStage('diagnostic-stores', diagnosticStoresStartedAt);
const offHostAuditConfig = offHostAuditConfigFromEnv();
const activeServerEventLogStore: ServerEventLogSink | null = offHostAuditConfig
  ? new OffHostAuditLogSink({ primary: localServerEventLogStore, ...offHostAuditConfig })
  : localServerEventLogStore;
const backupRetentionService = new BackupRetentionService({
  shell, state: stateService, repoRoot: config.repoRoot, instanceId: config.storageInstanceId,
  audit: activeServerEventLogStore,
  historicalCopies: process.env.CDS_RETIRE_OFFSITE_BACKUP_COPIES === '1' ? r2BackupConfigFromEnv() : null,
});
// 总保险丝：后台小事失败不许弄死整台 CDS（2026-08-18 事故，见 process-fuse.ts）。
// 装在事件汇建好之后、任何后台任务启动之前——晚一步就兜不住启动期的失败，
// 而今天崩的恰恰就是启动期。
installProcessFuse({ store: activeServerEventLogStore, processName: 'cds-master' });

const branchOperationCoordinator = new BranchOperationCoordinator(activeServerEventLogStore);
const masterMemoryMonitor = startMasterMemoryMonitor(activeServerEventLogStore);
const buildGateWatchdog = startBuildGateWatchdog(activeServerEventLogStore, stateService);
let artifactReceiptTimer: NodeJS.Timeout | undefined;
const entrypointReachabilityWatchdog = startEntrypointReachabilityWatchdog(activeServerEventLogStore);
// 存量暴露面看门狗：单测只管得住「新建时怎么拼参数」，管不了已经在跑的容器，
// 也管不了不经 CDS 起的容器。这一层按运行态真值持续盯。
const infraExposureAudit = startInfraExposureAudit(activeServerEventLogStore);
// 自动备份：手工备份的实际含义是「出事那天正好没人点」。带磁盘闸与保留策略，
// 因为把根盘写满会同时打死所有预览、构建和 CDS 自己，那比没有备份更糟。
const infraAutoBackup = startInfraAutoBackup(activeServerEventLogStore);
// Independent of backup creation/success; restart resumes the same durable catalog.
const scheduleHostRetention = config.mode !== 'executor' && !isPreviewInstance();
const stopBackupRetention = scheduleHostRetention ? startReclaimSchedule({
  intervalMs: 60 * 60_000, firstDelayMs: 3 * 60_000,
  run: async () => {
    const report = await backupRetentionService.inspect(false);
    activeServerEventLogStore?.record({ category: 'system', severity: 'scanStatus' in report && report.scanStatus === 'complete' ? 'info' : 'warn', source: 'backup-retention', action: 'backup.retention.reconciled', message: '全局备份保留对账（最多15天，冲突与未知保持保护）', details: { report } });
    return report;
  },
  onError: () => {
    activeServerEventLogStore?.record({ category: 'system', severity: 'error', source: 'backup-retention', action: 'backup.retention.failed', message: '备份保留对账未完成，未确认的对象已保留。' });
  },
}) : null;
// Independent host keeper: a crashed producer is not responsible for its own retirement.
const stopAcceptanceRetention = scheduleHostRetention ? startReclaimSchedule({
  intervalMs: 60_000,
  run: async () => {
    const report = await ownedResourceLifecycle.inspect(false);
    activeServerEventLogStore?.record({ category: 'system', severity: report.scanStatus === 'complete' ? 'info' : 'warn', source: 'acceptance-retention', action: 'acceptance.retention.reconciled', message: '验收资源租约与退役对账', details: { report } });
    return report;
  },
  onError: () => {
    activeServerEventLogStore?.record({ category: 'system', severity: 'warn', source: 'acceptance-retention', action: 'acceptance.retention.failed', message: '验收资源身份或引用未确认，未确认对象已保留。' });
  },
}) : null;
const rotationRecoveryCleanup = startRotationRecoveryArtifactCleanup({
  recoveryDir: path.join(path.dirname(stateService.getCacheBase()), 'credential-rotation-recovery'),
  onError: (error) => console.warn(`[credential-rotation] recovery artifact cleanup failed: ${error.message}`),
});
const externalPortAuditWatchdog = startExternalPortAuditWatchdog(activeServerEventLogStore);
const infrastructureHealthWatchdog = startInfrastructureHealthWatchdog(activeServerEventLogStore);
// 每日安全体检：把公网端口、无口令的库、备份新鲜度、恢复演练合成一句结论。
// 这些事实各自都有人算，但此前没有任何一处把它们合起来——于是要等人想起来查才发现。
const platformDailyHealthCheck = startPlatformDailyHealthCheck(activeServerEventLogStore);
startSupplementalBackupAlerts(activeServerEventLogStore);
const staleDeployDispatchReconciler = startStaleDeployDispatchReconciler(stateService, activeServerEventLogStore);

// 存量系统互联连接补 report:read —— **默认不做**，要管理员显式开开关。
//
// 自动补等于在用户没重新看过授权页的情况下扩大一张已签发的长期令牌，那是替他做了同意。
// 不补的话存量连接的报告同步会 401，正路是让用户重新走一次授权（授权页已列出该 scope）；
// 赶时间可以设 CDS_GRANT_REPORT_READ_TO_EXISTING=1 重启一次，那是个需要动手的决定。
try {
  const grantEnabled = ['1', 'true', 'yes']
    .includes(String(process.env.CDS_GRANT_REPORT_READ_TO_EXISTING || '').trim().toLowerCase());
  const patchedConnections = backfillReportReadScope(stateService, { enabled: grantEnabled });
  for (const id of patchedConnections) {
    // 逐条留痕：一个没人看得见的授权变更，和把门禁删掉没有区别。
    console.log(`[connection-scope] 按 CDS_GRANT_REPORT_READ_TO_EXISTING 给存量连接 ${id} 补上 report:read`);
  }
} catch (err) {
  // 补不上不该拦住启动：报告同步会继续 401，但那是可见的失败，比 CDS 起不来好。
  console.error('[connection-scope] 补 report:read 失败', err);
}

/**
 * 重启之后回头看一眼：上一次自更新声称更到的 sha，和现在真实的 HEAD 对得上吗？
 *
 * 对不上就说明中途被退回了。这条必须落一条 error 事件——回滚是全站级别的事实，
 * 却曾经只能靠「我怎么觉得改动没生效」去发现（E37）。
 */
async function reconcileSelfUpdateAfterRestart(): Promise<void> {
  try {
    const last = stateService.getSelfUpdateHistory(1)[0];
    if (!last) return;
    const head = await shell.exec('git rev-parse HEAD', { cwd: config.repoRoot, timeout: 15_000 });
    const actualSha = head.exitCode === 0 ? head.stdout.trim() : '';
    try { stateService.confirmSelfUpdateReady(actualSha); }
    catch (err) { console.warn('[self-update] 交接耗时写入失败', (err as Error).message); }
    const outcome = reconcileSelfUpdateOutcome(last, actualSha);
    if (!outcome.rolledBack) return;
    console.error(`[self-update] ${outcome.message}`);
    activeServerEventLogStore?.record({
      category: 'system', severity: 'error', source: 'self-update',
      action: 'self-update.rolled-back',
      message: outcome.message, status: 'error',
      details: { claimedSha: outcome.claimedSha, actualSha: outcome.actualSha, recordedAt: last.ts },
    });
  } catch (err) {
    console.warn(`[self-update] 结果对账失败: ${(err as Error).message}`);
  }
}

function beginBackgroundBranchOperation(input: {
  branchId: string;
  kind: BranchOperationKind;
  trigger: BranchOperationTrigger;
  source: string;
  reason: string;
  actor?: string;
  profileId?: string | null;
  commitSha?: string | null;
}): BranchOperationLease | null {
  const branch = stateService.getBranch(input.branchId);
  if (!branch) return null;
  const decision = branchOperationCoordinator.begin({
    branchId: branch.id,
    projectId: branch.projectId,
    profileId: input.profileId || null,
    kind: input.kind,
    trigger: input.trigger,
    actor: input.actor || input.trigger,
    requestId: null,
    commitSha: input.commitSha || branch.githubCommitSha || null,
    source: input.source,
    reason: input.reason,
  });
  if (decision.status === 'started') return decision.lease || null;
  throw new Error(`branch operation ${decision.status}: ${decision.reason || decision.activeKind || 'busy'}`);
}

function dispatchBackgroundPendingWebhookDeploy(pending: PendingWebhookDeploy | null): void {
  if (!pending) return;
  const branch = stateService.getBranch(pending.branchId);
  if (!branch) {
    branchOperationCoordinator.cancelBranch(pending.branchId, 'branch removed before dispatch');
    branchOperationCoordinator.releasePendingReplay(pending, 'branch removed before dispatch');
    activeServerEventLogStore?.record({
      category: 'system',
      severity: 'warn',
      source: 'branch-operation-coordinator',
      action: 'branch.operation.pending-drop',
      message: `pending webhook deploy dropped because branch is gone: ${pending.branchId}`,
      branchId: pending.branchId,
      requestId: pending.request.requestId || null,
      operationId: pending.operationId,
      operationKind: pending.request.kind,
      operationTrigger: pending.request.trigger,
      operationActor: pending.request.actor || null,
      operationSource: pending.request.source || null,
      commitSha: pending.request.commitSha || null,
      details: {
        operationId: pending.operationId,
        commitSha: pending.request.commitSha || null,
        trigger: pending.request.trigger,
        actor: pending.request.actor || null,
        source: pending.request.source || null,
        kind: pending.request.kind,
      },
    });
    return;
  }
  void Promise.resolve().then(() => fetch(`http://127.0.0.1:${config.masterPort}${pendingDeployRoute(pending)}`, {
    method: 'POST',
    headers: internalPendingReplayAuth.headersFor(`http://127.0.0.1:${config.masterPort}${pendingDeployRoute(pending)}`, pending, branch.projectId || 'default'),
    body: JSON.stringify(pendingDeployBody(pending)),
  })).then(async (response) => {
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}: ${(await response.text().catch(() => '')).slice(0, 200)}`);
    }
    const reader = response.body?.getReader();
    if (!reader) return;
    for (;;) {
      const { done } = await reader.read();
      if (done) break;
    }
  }).catch((err) => {
    for (const ready of branchOperationCoordinator.releasePendingReplay(pending, 'pending dispatch failed')) dispatchBackgroundPendingWebhookDeploy(ready);
    activeServerEventLogStore?.record({
      category: 'system',
      severity: 'error',
      source: 'branch-operation-coordinator',
      action: 'branch.operation.pending-dispatch.failed',
      message: `pending webhook deploy dispatch failed: ${(err as Error).message}`,
      projectId: branch.projectId,
      branchId: pending.branchId,
      requestId: pending.request.requestId || null,
      operationId: pending.operationId,
      operationKind: pending.request.kind,
      operationTrigger: pending.request.trigger,
      operationActor: pending.request.actor || null,
      operationSource: pending.request.source || null,
      commitSha: pending.request.commitSha || null,
      details: {
        operationId: pending.operationId,
        commitSha: pending.request.commitSha || null,
        trigger: pending.request.trigger,
        actor: pending.request.actor || null,
        source: pending.request.source || null,
        kind: pending.request.kind,
      },
    });
  });
  activeServerEventLogStore?.record({
    category: 'system',
    severity: 'info',
    source: 'branch-operation-coordinator',
    action: 'branch.operation.pending-dispatch.started',
    message: `pending webhook deploy dispatched: ${pending.branchId}`,
    projectId: branch.projectId,
    branchId: pending.branchId,
    requestId: pending.request.requestId || null,
    operationId: pending.operationId,
    operationKind: pending.request.kind,
    operationTrigger: pending.request.trigger,
    operationActor: pending.request.actor || null,
    operationSource: pending.request.source || null,
    commitSha: pending.request.commitSha || null,
    details: {
      operationId: pending.operationId,
      commitSha: pending.request.commitSha || null,
      trigger: pending.request.trigger,
      actor: pending.request.actor || null,
      source: pending.request.source || null,
      kind: pending.request.kind,
    },
  });
}

function completeBackgroundBranchOperation(
  lease: BranchOperationLease | null | undefined,
  status: 'completed' | 'failed' | 'cancelled',
  error?: string,
): void {
  if (!lease) return;
  for (const pending of branchOperationCoordinator.completeAll(lease, status, error)) {
    dispatchBackgroundPendingWebhookDeploy(pending);
  }
}

async function initAuthStore(): Promise<void> {
  const authBackend = (process.env.CDS_AUTH_BACKEND || 'memory').toLowerCase();

  if (authBackend === 'mongo') {
    const mongoUri = process.env.CDS_MONGO_URI;
    if (!mongoUri) {
      throw new Error('CDS_AUTH_BACKEND=mongo requires CDS_MONGO_URI to be set');
    }
    const mongoDb = process.env.CDS_AUTH_MONGO_DB || process.env.CDS_MONGO_DB || 'cds_auth_db';

    const { RealAuthMongoHandle } = await import('./infra/auth-store/mongo-handle.js');
    const { MongoAuthStore } = await import('./infra/auth-store/mongo-store.js');

    // 与状态库同一条退避重试纪律（Codex PR #1275 七轮 P2）。此前只有 state store
    // 享受启动容忍，鉴权连接一次失败就 throw 退出 —— 而标准安装 `exec_cds.sh init`
    // 同时开 `CDS_STORAGE_MODE=mongo-split` 与 `CDS_AUTH_BACKEND=mongo`，指的还是**同一个**
    // mongo。状态库连上之后它再抖一下，进程照样死，宣传的「约 90s 忍耐窗口」形同虚设。
    // 每次重试都 new 一个 handle：连接失败的 handle 处于半开状态，复用它等于白重试
    //（该 handle 自身的复位见 auth-store/mongo-handle.ts）。
    const handle = await withBootRetry(async () => {
      const h = new RealAuthMongoHandle({ uri: mongoUri, databaseName: mongoDb, connectTimeoutMs: 5000 });
      await h.connect();
      return h;
    }, {
      sleep: (ms) => new Promise((r) => { setTimeout(r, ms); }),
      onAttemptFailed: (attempt, total, delayMs, err) => {
        console.warn(
          `  [auth] mongo 连接第 ${attempt}/${total} 次失败：${(err as Error).message}`
          + ` —— ${Math.round(delayMs / 1000)}s 后重试`,
        );
      },
    });
    activeAuthStore = new MongoAuthStore(handle);
    console.log(`  [auth] backend=mongo (db=${mongoDb})`);
  } else {
    if (authBackend !== 'memory') {
      console.warn(`  [auth] unknown CDS_AUTH_BACKEND '${authBackend}', falling back to memory`);
    }
    // activeAuthStore left undefined — server.ts will create MemoryAuthStore
    console.log('  [auth] backend=memory (default)');
  }
}

const authStartedAt = performance.now();
await initAuthStore();
logStartupStage('auth-store', authStartedAt);

// ── Sync deploy modes from compose file into existing profiles ──
{
  const composeFiles = discoverComposeFiles(config.repoRoot);
  for (const file of composeFiles) {
    try {
      const yaml = fs.readFileSync(file, 'utf-8');
      const cds = parseCdsCompose(yaml);
      if (!cds) continue;
      for (const bp of cds.buildProfiles) {
        if (!bp.deployModes || Object.keys(bp.deployModes).length === 0) continue;
        const existing = stateService.getBuildProfile(bp.id);
        if (existing) {
          stateService.updateBuildProfile(bp.id, { deployModes: bp.deployModes });
        }
      }
      // buildProfiles belongs to the global document. Leave unrelated run history untouched.
      stateService.save([{ kind: 'global' }]);
      break; // Only process first matching compose file
    } catch { /* skip */ }
  }
}

// ── Apply custom env overrides to config ──
// Users set these in CDS custom env vars (UI),
// but config.ts only reads process.env at startup. Merge them here.
if (customEnv.ROOT_DOMAINS && !config.rootDomains?.length) config.rootDomains = parseCsv(customEnv.ROOT_DOMAINS);
if (customEnv.SWITCH_DOMAIN && !config.switchDomain) config.switchDomain = customEnv.SWITCH_DOMAIN;
if (customEnv.MAIN_DOMAIN && !config.mainDomain) config.mainDomain = customEnv.MAIN_DOMAIN;
if (customEnv.DASHBOARD_DOMAIN && !config.dashboardDomain) config.dashboardDomain = customEnv.DASHBOARD_DOMAIN;
if (customEnv.PREVIEW_DOMAIN && !config.previewDomain) config.previewDomain = customEnv.PREVIEW_DOMAIN;
if (config.rootDomains?.length) {
  if (!config.dashboardDomain) config.dashboardDomain = config.rootDomains[0];
  if (!config.previewDomain) config.previewDomain = config.rootDomains[0];
  if (!config.mainDomain) config.mainDomain = config.rootDomains[0];
}
// Directory isolation: allow UI to override repo root and worktree base
if (customEnv.CDS_REPO_ROOT) config.repoRoot = customEnv.CDS_REPO_ROOT;
if (customEnv.CDS_WORKTREE_BASE) config.worktreeBase = customEnv.CDS_WORKTREE_BASE;
// P4 Part 18 (G1.4): reposBase can be set either via CDS_REPOS_BASE
// env at process-start (config.ts) or via customEnv at runtime (UI).
// The runtime override wins so operators can flip on multi-repo clone
// without restarting.
if (customEnv.CDS_REPOS_BASE) {
  config.reposBase = customEnv.CDS_REPOS_BASE;
  config.reposBaseSource = 'env';
} else if (config.reposBaseSource === 'default') {
  // Default path was deferred in config.ts so that any CDS_REPO_ROOT
  // override above takes effect first. Compute it now against the final
  // repoRoot value.
  config.reposBase = path.resolve(config.repoRoot, '.cds-repos');
  console.log(`[config] reposBase defaulting to ${config.reposBase}`);
}

// Ensure reposBase directory exists so git clone commands don't fail on
// a fresh install where the operator hasn't created the directory yet.
if (config.reposBase) {
  try {
    fs.mkdirSync(config.reposBase, { recursive: true });
  } catch (e) {
    console.warn(`[config] Warning: could not create reposBase directory ${config.reposBase}:`, e);
  }
}

// ── Services ──
// P4 Part 18 (G1.2): WorktreeService is stateless; every call passes
// the repoRoot explicitly. Deploy/bootstrap paths choose the correct
// repository root explicitly; preview requests are not allowed to create
// worktrees or containers.
const worktreeService = new WorktreeService(shell);

// ── FU-04: flat → per-project worktree layout migration ──
//
// One-shot on-boot sweep. Symlinks any surviving `<worktreeBase>/<slug>`
// entries into `<worktreeBase>/default/<slug>` and rewrites matching
// BranchEntry.worktreePath values. Guarded by state.worktreeLayoutVersion
// so subsequent boots skip the scan. See doc/plan.cds.backlog-matrix.md
// §FU-04 for the rationale.
try {
  const migratedCount = WorktreeService.migrateStoredLayout(config.worktreeBase, stateService);
  if (migratedCount > 0) {
    console.log(`  [worktree] FU-04 migration: adopted ${migratedCount} legacy worktree(s) under '${config.worktreeBase}/default/'`);
  }
} catch (err) {
  console.warn(`  [worktree] FU-04 migration skipped due to error: ${(err as Error).message}`);
}

// systemd unit 自动同步 — 让自更新无需 SSH。
// 历史背景:用户反馈"systemd 守护进程应该自动管,为什么要我 sudo cp?"
// 自更新后新 daemon 启动时检测 /etc/systemd/system/cds-{master,forwarder}.service
// 与 repo 模板有实质 drift 时,以 root 身份自动备份 + 重写 + daemon-reload,
// forwarder 还会立即 systemctl restart 让新 ExecStart 生效。
// 详细策略 + 跳过条件见 services/systemd-sync.ts 头部注释。
// 预览实例不碰宿主 systemd（写 /etc/systemd + daemon-reload 全是宿主操作）。
if (isPreviewInstance()) {
  console.log('  [systemd-sync] 预览实例模式，跳过 systemd 单元同步');
} else {
  try {
    syncAllSystemdUnits(config.repoRoot);
  } catch (err) {
    console.warn(`  [systemd-sync] 自动同步跳过/失败: ${(err as Error).message}`);
  }
}

// 预览实例首启 seed 演示数据（空库才 seed，幂等），保证 dashboard 各页有内容可验收。
if (isPreviewInstance()) {
  try {
    // 父实例部署本实例时写进 worktree 的脱敏镜像（.cds/preview-mirror.json）；有它就按它播，
    // 静态形状快照退役。读不到 / 版本不认识都只记日志，退回快照——不让一份坏文件把实例起不来。
    let mirror = null as ReturnType<typeof readPreviewMirror>;
    try {
      mirror = readPreviewMirror(config.repoRoot);
    } catch (err) {
      console.warn(`  [preview-instance] 父实例镜像读取失败，退回演示快照: ${(err as Error).message}`);
    }
    const seeded = seedPreviewInstanceDemoData(stateService, mirror);
    if (seeded) console.log(mirror ? '  [preview-instance] 已按父实例镜像播种（只读，本实例无容器）' : '  [preview-instance] 已生成演示项目与示例分支（仅用于 UI 验收）');
    // 摘要与指标回放只在镜像真的被播种策略接纳之后登记（Codex P2）：库里挂着真实项目时镜像一条不播，
    // 这时再登记会让实例模式端点谎报「已镜像」、同名容器回放一份没落库的指标
    if (mirror && previewMirrorBlockedByRealData(stateService)) {
      console.warn('  [preview-instance] 库里有非演示、非镜像的真实项目，父实例镜像未播种、也不登记摘要与指标');
    } else if (mirror) {
      const summary = registerLoadedPreviewMirror(mirror);
      console.log(`  [preview-instance] 已装入父实例镜像：采集于 ${summary.capturedAt}，${summary.projects} 个项目 / ${summary.branches} 条分支（${summary.runningBranches} 条采集时在运行）/ ${summary.containersWithMetrics} 个容器有指标`);
    }
  } catch (err) {
    console.warn(`  [preview-instance] 演示数据 seed 失败: ${(err as Error).message}`);
  }
}

// 2026-05-07 一次性迁移:hotReload.mode === 'dotnet-watch' 的 BuildProfile 全部
// 升级到 'dotnet-run'。原因详见 cds/src/types.ts:240-281 —— dotnet watch 的 hot
// reload 在我们绑挂 worktree 长驻容器场景下偶发"DLL 时间戳新但运行进程仍跑老
// 字节码"。dotnet-run 信任 MSBuild 增量 + kill+rerun,撒谎概率显著低,真撒谎时
// 用户走 force-rebuild 即可破缓存。新创建的 profile 在 routes/branches.ts:4757
// 的 defaultMode 已经是 dotnet-run,本迁移只兜底已落库的旧记录。
// 用户反馈来源:举报报告 "git 行号回溯证明 worker 跑的是 24h 前的 cbef04c, 不是 HEAD"
try {
  const profiles = stateService.getBuildProfiles();
  let dotnetWatchMigrated = 0;
  for (const p of profiles) {
    if (p.hotReload && p.hotReload.mode === 'dotnet-watch') {
      p.hotReload.mode = 'dotnet-run';
      dotnetWatchMigrated += 1;
    }
  }
  if (dotnetWatchMigrated > 0) {
    stateService.save();
    console.log(
      `  [hot-reload] 一次性迁移完成: ${dotnetWatchMigrated} 个 BuildProfile 从 dotnet-watch 升级为 dotnet-run` +
      ` (举报报告"worker 加载旧字节码"的根因修复;详见 types.ts:240-281)`
    );
  }
} catch (err) {
  console.warn(`  [hot-reload] dotnet-watch 迁移跳过: ${(err as Error).message}`);
}

const containerService = new ContainerService(shell, config, {
  getServiceRuntime: (branchId, profileId) => {
    const branch = stateService.getBranch(branchId);
    if (!branch) return undefined;
    const project = branch.projectId ? stateService.getProject(branch.projectId) : undefined;
    const markers = [branch.projectId, project?.slug].filter((value): value is string => Boolean(value));
    const ids = Object.keys(branch.services).filter(id => id === profileId || computeProfileAliases(id, markers).includes(profileId));
    return ids.length === 1 ? servingRuntime(branch.services[ids[0]]) || undefined : undefined;
  },
  storageBirthRequirements: (plan) => stateService.storageBirthRequirements(plan),
  resolveProfileStorage: (entry,profile) => migratedProfile(stateService.resolvePublishedProfileStorage(entry,profile), entry, config.storageInstanceId),
  getAppContainerName: (branchId, profileId) => stateService.getBranch(branchId)?.services[profileId]?.containerName,
  // Week 4.9 多项目网络隔离：从 StateService 取 project.dockerNetwork。
  // ContainerService 不直接依赖 StateService（避免循环导入）,通过这个轻量
  // 适配器拿值。老项目 dockerNetwork 字段可能为空,此时返回 undefined,
  // ContainerService 会兜底到 config.dockerNetwork。
  getDockerNetwork: (projectId) => stateService.getProject(projectId)?.dockerNetwork,
  // Bug D-residual followup(2026-05-10):computeProfileAliases 用 slug 做
  // 短别名启发式比对(profile.id 形如 `mysql-mdimp`,projectId 是
  // `defd4695ab5f`,slug 才是 `mdimp`)。adapter 把 slug 暴露给容器层。
  getProjectSlug: (projectId) => stateService.getProject(projectId)?.slug,
  isGithubExpressLocked: projectId => githubExpressLocked(stateService.getProject(projectId)),
  // 2026-07-29：把「本分支实际发布了哪几个公网入口」注入容器 env,取消应用侧
  // 自己按 hostname 拼兄弟服务域名的权力（根 CLAUDE.md 规则 #11）。previewDomain
  // 缺失时退到首个 rootDomain,与 /api/branches 下发 previewUrls 的口径一致。
  getPublishedEntrypointsEnv: (entry, profileId) => hostedPreviewEntrypointsEnv(
    stateService, entry, profileId, config.previewDomain || config.rootDomains?.[0]),
  // 跨项目引用（plan.cds.service-relations 第三批）：`${CDS_REF:项目/服务[@分支]}` → 目标公网入口
  resolveCdsRef: (_entry, raw) => {
    const [ref] = parseCdsRefs(raw);
    if (!ref) return null;
    return resolveCdsRef(cdsRefResolverDepsFromState(stateService, config.previewDomain || config.rootDomains?.[0]), ref).url;
  },
  // infra 端口的绑定地址必须与注入给应用的 CDS_HOST 同源（都来自
  // StateService 的网桥地址解析），否则连接串指向的地址上根本没有监听。
  getInfraPublishHosts: () => stateService.getInfraPublishHosts(),
}, activeServerEventLogStore, startupStreams, userLogHub);

let shutdownInProgress = false;
let productionChanges: ReturnType<typeof attachProductionChanges>;
let startupInspectionPending = false;
async function recoverReservations() {
  const runtimeRestoreStartedAt = performance.now();
  const branches = stateService.getAllBranches();
  const localMemoryBranches = branches.filter(branch =>
    config.mode === 'executor' || !isRemoteExecutorOwned(branch.executorId));
  const restoreStatic = async () => {
    const staticStartedAt = performance.now();
    await containerService.restoreStaticWebRuntimes(branches);
    logStartupStage('static-restore', staticStartedAt);
  };
  // 主控先按最终状态恢复全部未决责任，慢盘点仅延后释放。执行器和预览沿用同步恢复。
  const currentLocalBranches = config.mode === 'executor' || isPreviewInstance() ? undefined
    : () => shutdownInProgress ? [] : stateService.getAllBranches().filter(branch => !isRemoteExecutorOwned(branch.executorId));
  const started = performance.now();
  const result = await restoreDeploymentMemoryReservations(localMemoryBranches,
    branch => stateService.getEffectiveProfilesForBranch(branch), { shell, restoreStatic, currentLocalBranches });
  logStartupStage('memory-recovery', started);
  logStartupStage('runtime-restore', runtimeRestoreStartedAt);
  if (result.inspection) {
    startupInspectionPending = true;
    console.log(`  [deployment-memory] 已恢复 ${result.retained} 项待确认预约，首轮盘点仍在进行`);
    void result.inspection.then(released => {
      console.log(`  [deployment-memory] 首轮后台盘点已核实释放 ${released} 项历史预约`);
    }).catch(() => console.warn('[deployment-memory] 首轮盘点未完成，保留未确认预约'))
      .finally(() => {
        startupInspectionPending = false;
        logStartupStage('memory-inspection', started);
      });
  }
  return result;
}

// 执行节点也需探测自己的 cgroup，预览容器由 resolveWorkloadCgroup 自行排除。
// 驱动不可用时继续按原策略退化，不追加 --cgroup-parent。
async function detectWorkloadCgroup() {
  const started = performance.now();
  const result = await resolveWorkloadCgroup(shell);
  logStartupStage('cgroup', started);
  return result;
}

// 复用预读，非分片模式仍与运行态恢复并行。所有恢复完成后才允许接管。
const [memoryRecovery, cg, preparedHistory] = await Promise.all([
  recoverReservations(), detectWorkloadCgroup(), preloadedHistory ?? prepareUptimeHistory(),
]);
if (!memoryRecovery.inspection && (memoryRecovery.confirmedFinished || memoryRecovery.retained)) console.log(
  `  [deployment-memory] 批量核验已结束 ${memoryRecovery.confirmedFinished} 项历史预约，恢复 ${memoryRecovery.retained} 项待确认预约`,
);
console.log(`  [workload-cgroup] ${cg.enabled ? `启用 --cgroup-parent ${cg.parent}` : '未启用'}（driver=${cg.driver}，权重${cg.weightManaged ? '由 systemd 接管' : '未接管'}）：${cg.reason}`);

// 2026-06-23：项目级资源占用采样（CPU/内存/构建频次）。每 N 秒跑一次
// docker stats 并按项目汇总，供「资源占用」面板揪出 CPU 大户 / 反复构建大户。
// executor 节点的分支容器在远端，本地采样无意义，跳过。
// 预览实例没有 docker，docker stats 采样只会持续报错，直接跳过。
const resourceUsageSampler = (config.mode === 'executor' || isPreviewInstance())
  ? null
  : new ResourceUsageSampler(stateService, containerService);
resourceUsageSampler?.start();

const dockerEventMonitor = new DockerEventMonitor(shell, activeServerEventLogStore, async (event) => {
  const change = applyDockerStop(stateService, event);
  if (!change) return;
  const { branch, svc, previousStatus, classified, action } = change;
  branchEvents.emitEvent({
    type: 'branch.status',
    payload: {
      branchId: branch.id,
      projectId: branch.projectId,
      status: branch.status,
      branch,
      ts: nowIso(),
    },
  });
  const lifecycleTrigger = event.lifecycleIntent
    ? event.lifecycleIntent.trigger || event.lifecycleIntent.actor || 'cds'
    : classified.unexpected
      ? 'external'
      : classified.source;
  const lifecycleActor = event.lifecycleIntent?.actor || (classified.source === 'cds' ? 'cds' : 'docker-events');
  const lifecycleSource = event.lifecycleIntent?.source || 'docker-events-state-sync';
  const syncAction = classified.source === 'cds'
    ? 'app.cds-stop.synced'
    : classified.unexpected
      ? 'app.external-stop.unexpected-synced'
      : 'app.lifecycle-stop.synced';
  activeServerEventLogStore?.record({
    category: 'container',
    severity: classified.unexpected ? 'error' : 'warn',
    source: 'docker-events-state-sync',
    action: syncAction,
    message: classified.reason,
    projectId: branch.projectId,
    branchId: branch.id,
    profileId: event.profileId,
    requestId: event.lifecycleIntent?.requestId || null,
    operationId: event.lifecycleIntent?.operationId || null,
    operationKind: event.lifecycleIntent?.operation || event.lifecycleIntent?.kind || null,
    operationTrigger: lifecycleTrigger,
    operationActor: lifecycleActor,
    operationSource: lifecycleSource,
    commitSha: branch.githubCommitSha || null,
    containerName: event.containerName,
    status: svc.status,
    details: {
      operationId: event.lifecycleIntent?.operationId || null,
      requestId: event.lifecycleIntent?.requestId || null,
      actor: lifecycleActor,
      trigger: lifecycleTrigger,
      source: lifecycleSource,
      commitSha: branch.githubCommitSha || null,
      action,
      previousStatus,
      nextStatus: svc.status,
      branchStatus: branch.status,
      exitCode: event.exitCode,
      oomKilled: event.oomKilled,
      dockerStatus: event.status,
      lifecycleIntent: event.lifecycleIntent,
      stopClass: classified.stopClass,
      stopSource: classified.source,
      unexpected: classified.unexpected,
      reason: 'sync-cds-state-after-docker-lifecycle-event',
    },
  });
}, eventStreams);
const systemLogMonitor = new SystemLogMonitor(shell, activeServerEventLogStore, undefined, journalStreams);
const previewCacheSync = config.mode === 'executor' || isPreviewInstance() ? undefined : new PreviewCacheSync(
  stateService, (rule, runtime) => readPreviewManifest(rule, runtime, computeCdsInstanceId(config.repoRoot)),
  (projectId, status, rule, count, container) => {
    const ok = status === 'synced';
    const message = ok ? '预览静态资源清单已同步' : '预览静态资源保持重验，请核对项目规则、接流容器和构建清单';
    if (!ok) console.warn('[preview-cache]', projectId, rule?.branchId, rule?.profileId, status, message);
    activeServerEventLogStore?.record({
      category: 'system', severity: ok ? 'info' : 'warn', source: 'preview-cache',
      action: ok ? 'preview.cache.synced' : 'preview.cache.degraded', message, status, operationId: crypto.randomUUID(),
      projectId, branchId: rule?.branchId, profileId: rule?.profileId, details: { host: rule?.host, count, container },
    });
  },
);
previewCacheSync?.start();
const proxyService = new ProxyService(stateService, config, previewCacheSync?.lookup);
proxyService.setWorktreeService(worktreeService);
proxyService.setHttpLogStore(activeHttpLogStore);
const bridgeService = new BridgeService();

// ── Forwarder route publisher (B'.2-forwarder, 2026-05-08) ──
// daemon 周期把当前 running 分支表写到 cds/.cds/forwarder-routes.json,
// 让独立的 cds-forwarder 进程消费。CDS_USE_FORWARDER=1 时启用;否则跳过
// 不浪费 IO。详见 cds/src/services/forwarder-route-publisher.ts。
let forwarderRoutePublisher: ForwarderRoutePublisher | null = null;
let previewCanaryService: PreviewCanaryService | null = null;
if (process.env.CDS_USE_FORWARDER === '1') {
  const rootDomainsForPublisher = (config.rootDomains && config.rootDomains.length)
    ? config.rootDomains
    : (config.previewDomain ? [config.previewDomain] : []);
  if (!rootDomainsForPublisher.length) {
    console.warn(
      '  [forwarder-publisher] CDS_USE_FORWARDER=1 但 rootDomains 为空,跳过启动(请配置 CDS_ROOT_DOMAINS)',
    );
  } else {
    const outputPath =
      process.env.CDS_FORWARDER_ROUTES_JSON ??
      path.join(config.repoRoot, 'cds', '.cds', 'forwarder-routes.json');
    forwarderRoutePublisher = new ForwarderRoutePublisher({
      manifestLookup: previewCacheSync?.lookup,
      state: stateService,
      outputPath,
      rootDomains: rootDomainsForPublisher,
      stableSamplesRequired: Math.max(
        1,
        Number.parseInt(process.env.CDS_FORWARDER_ROUTE_STABLE_SAMPLES || '', 10) || 2,
      ),
      logger: {
        info: (m) => console.log(m),
        warn: (m) => console.warn(m),
        error: (m) => console.error(m),
      },
    });
    forwarderRoutePublisher.start();
    console.log(
      `  [forwarder-publisher] enabled, writing routes to ${outputPath} every 2s`,
    );
  }
}

if (config.mode !== 'executor' && !isPreviewInstance()) {
  const explicitCanaryUrls = parseCsv(process.env.CDS_PREVIEW_CANARY_URLS || '') ?? [];
  previewCanaryService = new PreviewCanaryService({
    getTargets: (): PreviewCanaryTarget[] => {
      const previewHost = config.previewDomain || config.rootDomains?.[0];
      if (!previewHost) return selectCanaryTargets([], explicitCanaryUrls);
      const targets: PreviewCanaryTarget[] = [];
      for (const branch of stateService.getAllBranches()) {
        if (branch.status !== 'running' || !branch.branch) continue;
        const project = stateService.getProject(branch.projectId);
        const built = buildPreviewUrlForProject(previewHost, branch.branch, project, branch.projectId);
        const target = branchProbeTarget(previewHost, built, branch.id);
        if (target) targets.push(target);
      }
      return selectCanaryTargets(targets, explicitCanaryUrls);
    },
    intervalMs: Math.max(10_000, Number.parseInt(process.env.CDS_PREVIEW_CANARY_INTERVAL_MS || '', 10) || 30_000),
    timeoutMs: Math.max(2_000, Number.parseInt(process.env.CDS_PREVIEW_CANARY_TIMEOUT_MS || '', 10) || 8_000),
    sampleLimit: Math.max(1, Number.parseInt(process.env.CDS_PREVIEW_CANARY_SAMPLE_LIMIT || '', 10) || 3),
    maxFailureRatio: Number.parseFloat(process.env.CDS_PREVIEW_CANARY_MAX_FAILURE_RATIO || '') || 0,
    minFailuresToAlert: Math.max(1, Number.parseInt(process.env.CDS_PREVIEW_CANARY_MIN_FAILURES || '', 10) || 1),
    logger: {
      warn: (m) => console.warn(m),
      info: (m) => console.log(m),
      error: (m) => console.error(m),
    },
    onAlert: (payload) => {
      const first = payload.results.find((r) => !r.ok);
      activeServerEventLogStore?.record({
        category: 'system',
        severity: 'warn',
        source: 'preview-canary',
        action: 'preview.canary.alert',
        message: `${payload.failures}/${payload.total} preview probe(s) failed`,
        branchId: first?.headers?.cdsBranch || first?.label || null,
        requestId: first?.requestId || first?.probeId,
        upstream: first?.headers?.cdsUpstream || null,
        status: first ? String(first.status) : null,
        error: first?.error ? { message: first.error } : undefined,
        details: payload as unknown as Record<string, unknown>,
      });
    },
    onRecovery: (payload) => {
      const first = payload.recovered[0];
      activeServerEventLogStore?.record({
        category: 'system',
        severity: 'info',
        source: 'preview-canary',
        action: 'preview.canary.recovered',
        message: `${payload.recovered.length} preview probe(s) recovered`,
        branchId: first?.headers?.cdsBranch || first?.label || null,
        requestId: first?.requestId || first?.probeId,
        upstream: first?.headers?.cdsUpstream || null,
        status: first ? String(first.status) : null,
        details: payload as unknown as Record<string, unknown>,
      });
    },
  });
  previewCanaryService.start();
  console.log('  [preview-canary] enabled for running preview URLs');
}

// ── Graceful shutdown controller ──
// SIGTERM/self-update 触发 master 退出前,drain SSE / abort worker run / flush mongo。
const gracefulShutdownController = createGracefulShutdownController();
const resourceShutdownTasks = new Set<() => Promise<void>>();
resourceShutdownTasks.add(() => containerService.closeStaticWebRuntimes());
let dashboardHttpServer: http.Server | null = null;
let workerHttpServer: http.Server | null = null;
// 首轮盘点有读取上限。后台仅续扫原冷恢复预约，不把新操作的额度当历史尾项释放。
let memoryReconciliationRunning = false;
let lastMemoryReconciliation = -Infinity;
function reconcileRecoveredMemory() {
  if (shutdownInProgress || startupInspectionPending || memoryReconciliationRunning || performance.now() - lastMemoryReconciliation < 15_000) return;
  lastMemoryReconciliation = performance.now();
  memoryReconciliationRunning = true;
  const localBranches = stateService.getAllBranches().filter(branch =>
    config.mode === 'executor' || !isRemoteExecutorOwned(branch.executorId));
  void containerService.reconcileDeploymentMemoryReservations(localBranches, {
    recoveredOnly: true,
    creationSettled: (_owner, runtime) => !shutdownInProgress && Boolean(runtime.containerId && /^[a-f0-9]{64}$/.test(runtime.containerId)),
  }).then(result => {
    if (result.released.length) console.log(`[deployment-memory] 后台已核实释放 ${result.released.length} 项历史预约`);
  }).catch(() => console.warn('[deployment-memory] 后台盘点未确认，保留历史预约'))
    .finally(() => { memoryReconciliationRunning = false; });
}
const deploymentMemoryReconciler = setInterval(reconcileRecoveredMemory, 60_000);
deploymentMemoryReconciler.unref?.();
deploymentPhaseBudget.setRecoveredMemoryPressureHandler(reconcileRecoveredMemory);



// ── Warm-pool scheduler (v3.1) ──
// Disabled unless cds.config.json { "scheduler": { "enabled": true, ... } }.
// See doc/design.cds.resilience.md and doc/plan.cds.resilience-rollout.md.
//
// Runtime override: the Dashboard can toggle the scheduler via
// PUT /api/scheduler/enabled, which writes to state.json. That value wins
// over the config-file setting so operators can flip the scheduler without
// shelling into the box. `undefined` means "no override, use config".
{
  // cds.config.json 省略 scheduler 块时也要让持久化的 UI override 生效:
  // 先把默认 scheduler config 实体化,否则下面三个 override 因 `&&
  // config.scheduler` 守卫被跳过,用户在 Dashboard 存的 enabled/idleTTL/
  // maxHot 重启后丢回默认,违反"survives restart"(Codex P2)。实体化后
  // SchedulerService 也从同一个对象构造,保持一致。
  if (!config.scheduler) {
    config.scheduler = {
      enabled: false,
      maxHotBranches: 3,
      idleTTLSeconds: 900,
      tickIntervalSeconds: 60,
      pinnedBranches: [],
    };
  }
  const uiOverride = stateService.getSchedulerEnabledOverride();
  if (uiOverride !== undefined) {
    config.scheduler.enabled = uiOverride;
    console.log(`  [scheduler] applying UI override: enabled=${uiOverride}`);
  }
  const idleTTLOverride = stateService.getSchedulerIdleTTLOverride();
  if (idleTTLOverride !== undefined) {
    config.scheduler.idleTTLSeconds = idleTTLOverride;
    console.log(`  [scheduler] applying UI override: idleTTLSeconds=${idleTTLOverride}`);
  }
  const maxHotOverride = stateService.getSchedulerMaxHotOverride();
  if (maxHotOverride !== undefined) {
    config.scheduler.maxHotBranches = maxHotOverride;
    console.log(`  [scheduler] applying UI override: maxHotBranches=${maxHotOverride}`);
  }
}
const schedulerService = new SchedulerService(stateService, config.scheduler);
schedulerService.setRuntimePresenceProvider(getObservedRunningContainerNames);
schedulerService.setResourcePressureProvider(schedulerResourcePressure);
schedulerService.setCoolingReporter(report => {
  const waiting = deploymentPhaseBudget.startQueueSnapshot().filter(item => item.reason === 'memory-headroom');
  const deficit = waiting.flatMap(item => item.memory?.deficitMB == null ? [] : [item.memory.deficitMB]);
  activeServerEventLogStore?.record({
    category: 'system', source: 'preview-retention', action: 'preview.memory-decision',
    severity: report.outcome === 'no-candidate' || report.outcome === 'failed' ? 'warn' : 'info',
    message: { 'no-candidate': '预览内存紧张，暂无符合休眠条件的分支', cooled: '预览内存调度已休眠一个分支',
      failed: '预览内存调度未能确认休眠', clear: '预览内存压力已解除' }[report.outcome],
    details: { ...report, waiting: waiting.length, minDeficitMB: deficit.length ? Math.ceil(Math.min(...deficit)) : null },
  });
});
schedulerService.setMemoryCapacityProvider(deploymentPreviewMemoryCapacity,
  (limitMB, requestedWakeMB) => deploymentPhaseBudget.hasStartupMemoryPressure(limitMB, requestedWakeMB),
  limitMB => deploymentPhaseBudget.blockedStartupWait(limitMB));
schedulerService.setOperationProtection(slug => branchOperationCoordinator.getActiveOperations(slug)
  .some(operation => operation.request.kind !== 'scheduler-cooling'));
let previewActivitySelfCheck: SelfCheckDeps['previewActivity'];
if (process.env.CDS_USE_FORWARDER === '1') {
  const diagnosticsPort = Number.parseInt(process.env.CDS_FORWARDER_PORT || '9090', 10);
  schedulerService.setPreviewActivitySource(() => readForwarderPreviewActivity(diagnosticsPort), isTrustedProbeFingerprint);
  previewActivitySelfCheck = wireSchedulerPreviewActivitySelfCheck(schedulerService, activeServerEventLogStore, () => localServerEventLogReady);
}
// coolFn: stop all containers of a branch but keep the branch entry in state.
// A later explicit deploy/webhook/cdscli action can bring it back to HOT;
// passive preview requests must only show state and must not start containers.
schedulerService.setCoolFn(async (slug: string, cause = 'capacity', policy) => {
  const branch = stateService.getBranch(slug);
  if (!branch) return;
  const explicit = cause === 'manual' || cause === 'api';
  const trigger = explicit ? 'manual' : 'scheduler';
  const actor = cause === 'manual' ? 'user' : cause === 'api' ? 'api' : 'scheduler';
  const reason = {
    manual: '用户手动休眠', api: '通过 API 请求休眠',
    idle: '调度器自动降温，超过空闲时间上限', capacity: '调度器自动降温，热分支数量达到上限',
    memory: '调度器自动降温，预览内存达到上限', startup: '调度器自动降温，为等待启动的部署释放内存',
  }[cause] + (policy ? `（同一服务等待内存 ${policy.blockedSeconds} 秒，本次空闲门槛 ${policy.idleSeconds / 3600} 小时，常规 ${policy.configuredIdleSeconds / 60} 分钟）` : '');
  const branchOperationLease = beginBackgroundBranchOperation({
    branchId: slug,
    kind: 'scheduler-cooling',
    trigger,
    actor,
    source: 'schedulerService.setCoolFn',
    reason,
  });
  let branchOperationFinalStatus: 'completed' | 'failed' | 'cancelled' = 'completed';
  try {
  branch.status = 'stopping';
  stateService.save([{ kind: 'branches', id: branch.id }]);
  for (const svc of Object.values(branch.services)) {
    branchOperationLease?.assertCurrent(`scheduler cooling before ${svc.profileId}`);
    const observed = getObservedRunningContainerNames();
    const resident = serviceRuntimeRefs(svc).some(runtime => observed?.has(runtime.containerName));
    if (resident || ['running', 'starting', 'restarting'].includes(svc.status)) {
      try {
        await stopServiceForCooling({ service: svc, container: containerService, reason,
          assertCurrent: () => branchOperationLease?.assertCurrent(`scheduler cooling after ${svc.profileId}`),
          confirmedStopped: forgetConfirmedStoppedContainers,
          context: {
          kind: 'cds-stop-idle',
          projectId: branch.projectId,
          branchId: branch.id,
          profileId: svc.profileId,
          operationId: branchOperationLease?.operationId || null,
          actor,
          trigger,
          operation: 'scheduler-cooling',
          source: 'schedulerService.setCoolFn',
          },
        });
      } catch (err) {
        branchOperationLease?.assertCurrent('scheduler cooling failure persistence');
        branch.status = 'error';
        stateService.save([{ kind: 'branches', id: branch.id }]);
        throw err;
      }
    }
  }
  // 复制集成员级联降温（Codex P1 连带修复，2026-07-26）：成员容器不在
  // branch.services 快照里，上面的循环停不到它们。不停的话，降温分支的副本
  // 继续占资源；更糟的是主容器已停、成员还挂着分流权重，入口流量会被加权
  // 路由导向一个"半活"的分支。与手动 /stop 的级联语义保持一致（配套的
  // /restart 级联拉起已同步落地）。
  for (const replicaSet of Object.values(branch.replicaSets ?? {})) {
    for (const member of replicaSet.members) {
      branchOperationLease?.assertCurrent(`scheduler cooling before replica ${replicaSet.profileId}--${member.id}`);
      if (member.containerName) {
        try {
          await containerService.stop(member.containerName, reason, {
            kind: 'cds-stop-idle',
            projectId: branch.projectId,
            branchId: branch.id,
            profileId: `${replicaSet.profileId}--${member.id}`,
            operationId: branchOperationLease?.operationId || null,
            actor,
            trigger,
            operation: 'scheduler-cooling-replica-member',
            source: 'schedulerService.setCoolFn',
          });
        } catch (err) {
          branchOperationLease?.assertCurrent('scheduler replica cooling failure persistence');
          branch.status = 'error';
          stateService.save([{ kind: 'branches', id: branch.id }]);
          throw err;
        }
      }
      // 停止必须核实再落状态（Codex 第三十五轮 P1 点名的三处循环之一，
      // 判定见 services/replica-stop.ts）。无容器的 provisioning 成员照旧标 stopped，
      // 物化栅栏按状态放弃，防止降温后后台任务把副本容器起出来。
      const settled = await settleMemberAfterStop(member, {
        isRunning: (name) => containerService.isRunning(name),
        interruptedMessage: '物化被调度器降温中断，可在画布删除后重建',
        onStillRunning: (containerName) => {
          activeServerEventLogStore?.record({
            category: 'container',
            severity: 'error',
            source: 'schedulerService.setCoolFn',
            action: 'replica.member.stop.failed',
            message: `副本容器降温停止失败但仍在运行: ${containerName}`,
            branchId: branch.id,
            projectId: branch.projectId,
            containerName,
          });
        },
      });
      branchOperationLease?.assertCurrent('scheduler cooling after replica confirmation');
      if (settled !== 'stopped') {
        branch.status = 'error';
        stateService.save([{ kind: 'branches', id: branch.id }]);
        throw new Error('副本停止未确认，分支保持驻留并等待降温重试');
      }
      if (member.containerName) forgetConfirmedStoppedContainers([member.containerName]);
    }
  }
  await archiveBranchContainerLogs({
    stateService,
    containerService,
    branch,
    source: 'scheduler-stop',
    serverEventLogStore: activeServerEventLogStore,
    message: 'captured after scheduler cooling stop preserved containers',
    operationId: branchOperationLease?.operationId || null,
    actor,
    trigger,
  });
  branch.status = 'idle';
  // 直接记录实际触发条件，避免按空闲时长推断错误。
  branch.lastStoppedAt = new Date().toISOString();
  branch.lastStopReason = reason + '。已停止预览，保留容器以便唤醒。';
  const operationId = branchOperationLease?.operationId;
  rememberReclaim(branch, { at: branch.lastStoppedAt, cause, result: 'cooled', reason: branch.lastStopReason, operationId });
  activeServerEventLogStore?.record({ category: 'container', severity: 'info', source: 'preview-retention',
    action: 'preview.cooled', projectId: branch.projectId, branchId: branch.id, message: branch.lastStopReason,
    operationId, details: { cause, actor, trigger, ...policy, services: Object.keys(branch.services) } });
  // This field identifies the cooling mechanism for wake/reconciliation. The
  // bounded receipt above identifies who requested it, even after revival.
  branch.lastStopSource = 'scheduler';
  // 同步追加项目活动日志，便于在分支日志面板里看到时间线。
  try {
    stateService.appendActivityLog(branch.projectId, {
      type: 'stop',
      branchId: slug,
      branchName: branch.branch,
      actor,
      note: branch.lastStopReason,
    });
  } catch { /* activity log 是辅助手段，失败不影响主流程 */ }
  // 2026-05-14 Cursor Bugbot review 修复：与另外两条停止路径
  // （AutoLifecycleService.stopBranch / 手动 stop handler）保持一致，
  // 调度器降温也要 +1 stopCount，否则 UI 上"停止次数"对调度器停止漏计。
  stateService.incrementBranchStat(slug, 'stopCount');
  branchOperationLease?.assertCurrent('scheduler cooling before final save');
  saveBranchStop(stateService, branch, 'scheduler');
  } catch (err) {
    branchOperationFinalStatus = 'failed';
    throw err;
  } finally {
    completeBackgroundBranchOperation(branchOperationLease, branchOperationFinalStatus);
  }
});
proxyService.setScheduler(schedulerService);

// Preview auto-wake (the lighter-weight restart path the cooling closure above
// left as a TODO). A branch the scheduler put to sleep keeps its containers
// (cooling only `docker stop`s them), so a real page navigation can revive it
// with a cheap `docker restart` instead of dumping the visitor on a "go
// redeploy manually" dead-end. Strictly scoped by the proxy to
// scheduler-cooled branches; this callback double-guards the same. Errored /
// crashed / user-stopped branches are never revived here. Kill-switch:
// CDS_PREVIEW_AUTOWAKE=0 disables it (falls back to the diagnostic page).
const autoWakeAdmission = new AutoWakeAdmission();
if (process.env.CDS_PREVIEW_AUTOWAKE !== '0') {
  // A page load is never consent to rebuild. Only cooled runtimes can be
  // woken on access. An interrupted deployment is explicitly retried by run ID.
  proxyService.setOnReviveCooled(async (slug: string) => {
    const branch = stateService.getBranch(slug);
    if (!branch) return;
    // Re-check eligibility on this side against the SAME single predicate the
    // proxy used — guards against a status change between the proxy's check and
    // this async entry. 曾经这里另写一份 lastStopSource 判断，两份都只认
    // 'scheduler'，改一处忘一处的风险白送（判据纪律形状 3）。
    //
    // 项目暂停是**项目级**意图，停机来源那一档答不了它，必须把项目状态一起递进去。
    // 上一版给 proxy 侧的 shouldAutoWakeCooled 加了这个参数，却没给这里加——
    // 判据是一份了，喂给它的料却只喂了一处，等于这条复检对暂停完全不设防
    // （判据纪律形状 2：接线只建一半，删掉不会红）。
    const isProjectPaused = () =>
      stateService.getProjects?.().find((p) => p.id === branch.projectId)?.paused === true;
    if (!isAutoWakeEligible(branch, { projectPaused: isProjectPaused() })) return;
    const releaseAdmission = autoWakeAdmission.tryAcquire(slug);
    if (!releaseAdmission) {
      activeServerEventLogStore?.record({
        category: 'system', severity: 'warn', source: 'proxy.preview-auto-wake',
        action: 'branch.auto-wake.deferred', projectId: branch.projectId, branchId: slug,
        message: 'CDS 暂缓自动唤醒：其他分支正在恢复或宿主资源不足，容器已保留，稍后访问可重试',
        details: { holder: autoWakeAdmission.snapshot() },
      });
      return;
    }
    const services = Object.values(activeBranchServices(branch));

    // executorId（远端执行器）那一条已经在 isAutoWakeEligible 里了，不在这里重复判——
    // 理由是本机 restartServiceInPlace 对跑在别处的容器是注定失败的空操作，失败还会把
    // 分支翻成 error、断掉后续重试；跳过时不碰状态，等执行器重新注册后下次访问再试。
    // 一份判据一处定义，见 services/branch-wake-eligibility.ts。

    // Acquire the operation lease BEFORE mutating state — throws on conflict
    // (a deploy / cooling already owns the branch), in which case we abort
    // without flipping status and the proxy renders the normal page.
    // kind:'auto-restart' (priorityOf → 35), NOT 'restart'. With trigger
    // 'scheduler', a 'restart' kind would resolve to priority 30 (the generic
    // scheduler tier, == scheduler-cooling) and the coordinator only preempts on
    // STRICTLY greater priority — so a wake racing an in-flight cooling (30)
    // would be rejected and never fire. 'auto-restart' is keyed off kind (35),
    // so the wake preempts scheduler-cooling (30) while still deferring to real
    // operations: auto-lifecycle (40), webhook deploy (50), manual restart/
    // deploy (80). Semantically accurate too — this is an automatic restart.
    let lease: BranchOperationLease | null;
    try {
      lease = beginBackgroundBranchOperation({
        branchId: slug,
        kind: 'auto-restart',
        trigger: 'scheduler',
        actor: 'scheduler',
        source: 'proxy.preview-auto-wake',
        reason: '预览访问自动唤醒（CDS 停机或宿主重启后恢复，docker restart 未重建代码）',
      });
    } catch (err) {
      releaseAdmission();
      throw err;
    }
    let branchOperationFinalStatus: 'completed' | 'failed' | 'cancelled' = 'completed';
    const previousWake = { status: branch.status, lastDeployStartedAt: branch.lastDeployStartedAt,
      services: services.map(svc => ({ svc, status: svc.status })) };

    try {
      // Synchronous prefix (runs before the first await): flip to a loading
      // state and persist, so the waiting page the proxy renders right after
      // firing this callback shows live progress instead of the cooled
      // dead-end. Kept INSIDE the try so a throwing save() (disk/Mongo failure)
      // still hits the finally and completes the lease — otherwise the
      // coordinator would keep an active op forever and reject all future
      // deploy/restart/stop on this branch until process restart.
      const wakeStartedAt = new Date().toISOString();
      branch.status = 'restarting';
      branch.lastDeployStartedAt = wakeStartedAt;
      for (const svc of services) {
        if (svc.status === 'stopped' || svc.status === 'idle') svc.status = 'starting';
      }
      // 唤醒各阶段只改当前分支。一次无范围保存会迫使同一批写入复制整站状态。
      stateService.save([{ kind: 'branches', id: branch.id }]);

      // Check the full branch before restarting any service. Insufficient
      // headroom is a retryable deferral that preserves the prior state.
      const profiles = stateService.getBuildProfilesForProject(branch.projectId);
      const startupMB = services.reduce((total, svc) =>
        total + Math.max(1, profiles.find(profile => profile.id === svc.profileId)?.resources?.memoryMB || 512), 0);
      try {
        await schedulerService.evictLruIfOverCapacity(slug);
        lease?.assertCurrent('auto-wake memory preflight');
        if (!deploymentPhaseBudget.hasStartupMemoryHeadroom(startupMB)) {
          schedulerService.noteDeferredWakeMemory(slug, startupMB);
          throw new Error('当前内存余量无法启动完整预览，请等资源释放后重试。');
        }
      } catch {
        { // Capacity/protection uncertainty is a deferral, never permission to exceed the pool.
          lease?.assertCurrent('auto-wake capacity deferred');
          branchOperationFinalStatus = 'cancelled';
          branch.status = previousWake.status;
          branch.lastDeployStartedAt = previousWake.lastDeployStartedAt;
          for (const entry of previousWake.services) entry.svc.status = entry.status;
          stateService.save([{ kind: 'branches', id: branch.id }]);
          return;
        }
      }

      const failed: string[] = [];
      for (const svc of services) {
        lease?.assertCurrent(`auto-wake before ${svc.profileId}`);
        const profile = profiles.find(candidate => candidate.id === svc.profileId);
        if (!autoWakeAdmission.hasHeadroom()) {
          throw new Error('宿主资源不足，已停止继续唤醒；请稍后重新启动分支');
        }
        const wakeHttp: WakeHttpConfirmation = { service: svc, profile };
        const ok = await containerService.restartServiceInPlace(svc.containerName, undefined, {
          wakeHttp,
          projectId: branch.projectId,
          branchId: branch.id,
          profileId: svc.profileId,
          operationId: lease?.operationId || null,
          actor: 'scheduler',
          trigger: 'scheduler',
          operation: 'branch-auto-wake',
          source: 'proxy.preview-auto-wake',
          reason: '预览访问自动唤醒（docker restart，未重建代码）',
          assertCurrent: step => lease?.assertCurrent(step),
        });
        lease?.assertCurrent(`auto-wake after ${svc.profileId}`);
        if (!ok) {
          svc.status = 'error';
          svc.errorMessage = `容器 ${svc.containerName} 自动唤醒失败（可能已被回收），请改用「重新部署」`;
          failed.push(svc.containerName);
          continue;
        }
        // restartServiceInPlace only waits for container liveness
        // (waitForContainerAlive), not for the app to actually bind its port /
        // serve HTTP. If we marked running here, the waiting poll would flip to
        // ready, reload, and proxy to a still-binding upstream (502 / refresh
        // loop) for slow-booting apps. Gate on real readiness exactly like the
        // deploy path: optional startup-signal, then TCP/HTTP probe. The branch
        // stays 'restarting' meanwhile, so the waiting page keeps showing
        // progress until the upstream truly serves.
        let ready = false;
        if (profile?.startupSignal) {
          // 唤醒是 docker restart 级操作：启动信号等待收紧到 120s（默认 300s 是给
          // 全量构建用的），避免等待页在静止进度上挂几分钟（2026-07-16「卡 86%」修复）。
          ready = await containerService.waitForStartupSignal(svc.containerName, profile.startupSignal, undefined, 120);
        }
        if (!profile?.startupSignal || ready) {
          // 传 containerName 启用容器活性早退：容器崩了秒级失败，不空等探测超时。
          ready = await containerService.waitForReadiness(svc.hostPort, profile?.readinessProbe, undefined, undefined, svc.containerName);
        }
        lease?.assertCurrent(`auto-wake readiness ${svc.profileId}`);
        // HTTP 可能由后来启动的进程响应。原容器或启动代变更时不能放行。
        const confirmed = !ready || !wakeHttp.verify || await wakeHttp.verify();
        lease?.assertCurrent(`auto-wake final readiness ${svc.profileId}`);
        if (!confirmed) {
          svc.status = 'error';
          svc.errorMessage = `容器 ${svc.containerName} 的身份或启动时间未能复核，无法确认就绪`;
          failed.push(svc.containerName);
          continue;
        }
        if (ready) {
          svc.status = 'running';
          svc.errorMessage = undefined;
        } else {
          svc.status = 'error';
          svc.errorMessage = `容器 ${svc.containerName} 就绪探测超时，请改用「重新部署」`;
          failed.push(svc.containerName);
        }
      }

      // 唤醒跑到一半，项目被暂停了——这条路租约拦不住，必须自己问一次。
      //
      // 暂停路由（PUT /api/projects/:id/paused）会给每个在跑的分支发一次
      // POST /stop，带 X-CDS-Trigger: system。那次 stop 的优先级是 10，而我们此刻
      // 正握着 'auto-restart' 租约（35），协调器只在**严格更高**优先级时才抢占，
      // 于是它被拒了；而暂停路由发的是 void fetch(...).catch(...)，只看得到网络异常，
      // 非 2xx 响应它根本不读。两边都「没报错」，结果是项目显示已暂停、容器却在跑，
      // 而且是我们自己把它标成 running 的（Codex PR #1476 P1）。
      //
      // 所以落 running 之前再问一次项目状态：暂停了就把刚拉起来的容器停回去，
      // 按 system 来源记账（与暂停路由那次 stop 同一档），本次操作记 cancelled。
      // 这里只负责「不要由我们制造出一个跑着的暂停项目」；至于让低优先级的暂停 stop
      // 反过来抢占高优先级操作，那是操作优先级仲裁的语义，不在本次改动范围内。
      if (isProjectPaused()) {
        // 先确认租约还是我们的：被更高优先级操作接管时，状态机已经不归我们管，
        // 这里再去 stop 就是和新主人对打。assertCurrent 抛出后由下面的 catch
        // 按 superseded 处理（不碰状态）。
        lease?.assertCurrent('auto-wake project-paused recheck');
        branchOperationFinalStatus = 'cancelled';
        /** 停完复核仍在跑的容器。非空 = 这次回滚没做干净，不能记成「已停」。 */
        const stillRunning: string[] = [];
        for (const svc of services) {
          // 每个 await 前后都要重新确认租约还在我们手上。
          //
          // 入口判一次不够：stop 与随后的存活复核都是 await，中间项目可能被恢复、
          // 又被一次手动部署接管（优先级 80，抢得动我们的 35）。那之后这个循环再往下走，
          // 停的就是**新主人刚拉起来的容器**，最后还会拿 idle / error 覆盖掉它的分支状态
          //（Codex PR #1476 P1）。上面那条重启循环每个服务前后都 assertCurrent，
          // 这段回滚是后加的，漏了同一道。
          lease?.assertCurrent(`auto-wake revert before ${svc.profileId}`);
          try {
            await containerService.stopRuntimeGroup(svc, '项目已暂停，撤销本次自动唤醒', {
              kind: 'cds-stop-idle',
              projectId: branch.projectId,
              branchId: branch.id,
              profileId: svc.profileId,
              operationId: lease?.operationId || null,
              actor: 'scheduler',
              trigger: 'scheduler',
              operation: 'branch-auto-wake-revert',
              source: 'proxy.preview-auto-wake',
            });
          } catch (stopErr) {
            console.warn(`[auto-wake] revert stop failed for "${svc.containerName}": ${(stopErr as Error).message}`);
          }
          // **停完必须核实再落状态**。`containerService.stop` 在 `docker stop`
          // 非零退出时只记一条 error 事件、**不抛异常**，所以上面那个 catch 一次都不会进；
          // 无条件写 'stopped' 就是「账上停了、进程还在跑」——而这正是这段回滚要防的
          // 资源泄漏，等于用一条假记录把它藏起来（Codex PR #1476 P1）。
          //
          // 判定复用 services/replica-stop 那一份：同样的坑在副本停止链路上已经踩过
          // （Codex 第三十五轮 P1），那份的注释就写着「以后新增停止路径也只调它」——
          // 这里就是新增的那条路径。用 shim 适配是因为分支服务把提示写在 errorMessage，
          // 而那个接口用的是 statusMessage；判定逻辑一份，落盘字段各自负责。
          const shim = { containerName: svc.containerName, status: String(svc.status) };
          const settled = await settleMemberAfterStop(shim, {
            isRunning: (name) => containerService.isRunning(name),
            interruptedMessage: '项目已暂停，自动唤醒已撤销',
            onStillRunning: (name, message) => {
              svc.errorMessage = message;
              stillRunning.push(name);
            },
          });
          lease?.assertCurrent(`auto-wake revert after ${svc.profileId}`);
          svc.status = settled === 'error' ? 'error' : 'stopped';
        }
        // 落盘之前再确认一次：最后一个 await 到 save 之间同样可能被接管，
        // 那时这几行就是拿我们的结论覆盖新主人的状态。
        lease?.assertCurrent('auto-wake revert before save');
        branch.lastStoppedAt = new Date().toISOString();
        branch.lastStopReason = '项目已暂停，自动唤醒已撤销';
        branch.lastStopSource = 'system';
        if (stillRunning.length > 0) {
          // 有容器没停下来：分支不能记成 idle（那会让它从「需要处理」的视野里消失），
          // 事件也不能说「已停回容器」——那句话此刻是假的。
          branchOperationFinalStatus = 'failed';
          branch.status = 'error';
          branch.errorMessage = `项目已暂停，但 ${stillRunning.length} 个容器未能停止：${stillRunning.join(', ')}，请手动检查 docker`;
        } else {
          branch.status = 'idle';
        }
        stateService.save([{ kind: 'branches', id: branch.id }]);
        activeServerEventLogStore?.record({
          category: 'system',
          severity: stillRunning.length > 0 ? 'error' : 'warn',
          source: 'proxy.preview-auto-wake',
          action: stillRunning.length > 0
            ? 'branch.auto-wake.revert-stop-failed'
            : 'branch.auto-wake.reverted-project-paused',
          message: stillRunning.length > 0
            ? `项目暂停，撤销 ${slug} 的自动唤醒时有容器未停止：${stillRunning.join(', ')}`
            : `项目暂停，已撤销 ${slug} 的自动唤醒并停回容器`,
          projectId: branch.projectId,
          branchId: branch.id,
        });
        return;
      }

      if (failed.length === 0) {
        lease?.assertCurrent('auto-wake before success save');
        // 记录本次热重启耗时进 restart 样本桶：预览等待页据此显示真实进度与
        // 「预计还需」（上界 10 分钟防离谱样本污染中位）。
        {
          const wakeElapsedMs = Date.now() - Date.parse(wakeStartedAt);
          stateService.recordDeployDuration(branch.projectId || 'default', 'restart', wakeElapsedMs, 10 * 60 * 1000);
        }
        branch.status = 'running';
        branch.errorMessage = undefined;
        branch.lastStoppedAt = undefined;
        branch.lastStopReason = undefined;
        branch.lastStopSource = undefined;
        // Refresh lastReadyAt to now: the branch just became ready again. If we
        // only cleared lastStoppedAt, AutoLifecycleService.tick() (which backfills
        // stale readiness only while lastReadyAt <= lastStoppedAt) would keep
        // computing age from the OLD pre-cooling readiness time and could
        // immediately auto-publish/redeploy a branch the user just opened.
        branch.lastReadyAt = new Date().toISOString();
        // Manual /restart 同款：先刷新 lastAccessedAt 再 markHot，否则被空闲 TTL
        // 降温过的陈旧时间戳会让下一个调度 tick 立刻又把它降温。
        branch.lastAccessedAt = new Date().toISOString();
        schedulerService.markHot(slug);
        try {
          stateService.appendActivityLog(branch.projectId, {
            type: 'restart',
            branchId: slug,
            branchName: branch.branch,
            actor: 'scheduler',
            note: '预览访问自动唤醒（docker restart，未重建代码）',
          });
        } catch { /* activity log 是辅助手段，失败不影响主流程 */ }
        // recordDeployDuration 自行保存全局样本，活动日志由调用者与分支一起提交。
        stateService.save([{ kind: 'branches', id: branch.id }, { kind: 'activityLogs' }]);
      } else {
        branchOperationFinalStatus = 'failed';
        branch.status = 'error';
        branch.errorMessage = `${failed.length} 个容器自动唤醒失败：${failed.join(', ')}`;
        stateService.save([{ kind: 'branches', id: branch.id }]);
      }
    } catch (err) {
      const superseded = (err as Error).name === 'BranchOperationSupersededError';
      branchOperationFinalStatus = superseded ? 'cancelled' : 'failed';
      // Superseded = a higher-priority op (manual deploy/restart) took over the
      // branch. It now owns the state machine, so we must NOT touch status here
      // (reverting would clobber the in-flight op, leaving persisted 'idle' while
      // services are actually 'starting'). Same handling as manual /restart.
      // Genuine failure: move starting→error + branch→error (NOT back to 'idle')
      // so the next visit shows the diagnostic page instead of re-triggering
      // auto-wake forever (idle + lastStopSource='scheduler' stays eligible).
      if (!superseded) {
        try {
          const fresh = stateService.getBranch(slug);
          if (fresh) {
            for (const svc of Object.values(fresh.services)) {
              if (svc.status === 'starting') svc.status = 'error';
            }
            if (fresh.status === 'restarting') {
              fresh.status = 'error';
              fresh.errorMessage = `预览自动唤醒异常：${(err as Error).message}`;
            }
            stateService.save([{ kind: 'branches', id: fresh.id }]);
          }
        } catch { /* 状态恢复尽力而为，不掩盖原始错误 */ }
        throw err;
      }
      // superseded: leave state to the new owner; swallow so the proxy doesn't
      // log a misleading "auto-wake failed".
    } finally {
      try { completeBackgroundBranchOperation(lease, branchOperationFinalStatus); }
      finally { releaseAdmission(); }
    }
  });
}

// ── Janitor (Phase 2 resilience) ──
// Enabled by default. Sweeps stale local containers/worktrees after a global
// expiry window. The retention window is capped at 7 days by product policy.
// See doc/design.cds.resilience.md Phase 2.
{
  const defaultJanitor = {
    enabled: true,
    worktreeTTLDays: 7,
    diskWarnPercent: 80,
    sweepIntervalSeconds: 3600,
  };
  if (!config.janitor) {
    config.janitor = { ...defaultJanitor };
  } else {
    config.janitor = {
      ...defaultJanitor,
      ...config.janitor,
      worktreeTTLDays: Math.min(Math.max(Number(config.janitor.worktreeTTLDays) || 7, 1), 7),
    };
  }
  const janitorEnabledOverride = stateService.getJanitorEnabledOverride();
  if (janitorEnabledOverride !== undefined) {
    config.janitor.enabled = janitorEnabledOverride;
    console.log(`  [janitor] applying UI override: enabled=${janitorEnabledOverride}`);
  }
  const janitorTTLOverride = stateService.getJanitorWorktreeTTLOverride();
  if (janitorTTLOverride !== undefined) {
    config.janitor.worktreeTTLDays = Math.min(Math.max(janitorTTLOverride, 1), 7);
    console.log(`  [janitor] applying UI override: worktreeTTLDays=${config.janitor.worktreeTTLDays}`);
  }
}
const janitorDocker = createJanitorDockerAdapters(shell);
const configuredImageCacheBudgetGiB = Number(process.env.CDS_IMAGE_CACHE_BUDGET_GIB || 0);
if (!Number.isFinite(configuredImageCacheBudgetGiB) || configuredImageCacheBudgetGiB < 0 || configuredImageCacheBudgetGiB > 4096) throw new Error('镜像缓存总量预算必须在0至4096 GiB之间；0表示尚未启用。');
const imageCacheGovernance = new ImageCacheGovernance({ shell, catalog: path.join(acceptanceResourceRoot, 'image-cache'),
  audit: activeServerEventLogStore,
  journal: stateService.resourceRetirementJournal(config.storageInstanceId, 'images'),
  instanceId: computeCdsInstanceId(config.repoRoot), budgetBytes: configuredImageCacheBudgetGiB * 1024 ** 3,
  diskReserveBytes: configuredImageCacheBudgetGiB > 0 ? IMAGE_CACHE_DISK_RESERVE_BYTES : undefined,
  protectedReferences: () => collectImageCacheReferences(stateService, config.scheduler?.pinnedBranches || [], 5,
    7, Date.now(), (profile, branch) => resolveEffectiveProfile(profile, branch).dockerImage) });
if (configuredImageCacheBudgetGiB > 0) configureImageCacheGovernance(imageCacheGovernance);
// Reconcile transfer receipts on every executor, independently of inventory.
// Begin on boot so a control-plane restart does not delay capacity recovery.
const stopImagePullRecovery = configuredImageCacheBudgetGiB > 0 && !isPreviewInstance()
  ? startReclaimSchedule({
    firstDelayMs: 0,
    intervalMs: 60_000,
    run: () => imageCacheGovernance.settlePulls(),
    onError: () => {
      activeServerEventLogStore?.record({ category: 'system', severity: 'warn', source: 'image-cache-retention',
        action: 'image.cache.pulls.reconcile-failed', message: '镜像拉取回执暂未结清，下轮会继续对账。' });
    },
  }) : null;
// The hourly general Janitor cannot drain a two-image batch at deployment speed.
// Share its global reclaim lock and native cross-process catalog lock.
const stopImageCacheRetention = configuredImageCacheBudgetGiB > 0 && scheduleHostRetention
  ? startReclaimSchedule({
    intervalMs: 60_000,
    run: async () => {
      const report = await imageCacheGovernance.inspect(false);
      imageCacheGovernance.observePullBudget(report.pullBudget);
      activeServerEventLogStore?.record({ category: 'system', severity: 'scanStatus' in report && report.scanStatus === 'complete' ? 'info' : 'warn', source: 'image-cache-retention', action: 'image.cache.reconciled', message: '宿主镜像总量与引用对账', details: { report } });
      return report;
    },
    onError: () => {
      activeServerEventLogStore?.record({ category: 'system', severity: 'warn', source: 'image-cache-retention', action: 'image.cache.failed', message: '镜像引用、registry 或审计未确认，相关镜像保持保护。' });
    },
  }) : null;
const janitorService = new JanitorService(
  stateService,
  // 固定名单只配在 scheduler 那侧（文档也只写了那一处），但 janitor 的删除判定
  // 同样要认它——否则「按文档 pin 住的非主干分支」只挡得住降温、挡不住 TTL 到期
  // 被 janitor 删掉，两套保护看起来统一实则漏一半（Codex PR #1273 P1）。
  { ...config.janitor, pinnedBranches: config.scheduler?.pinnedBranches ?? [] },
  config.worktreeBase,
  undefined, undefined, janitorDocker.dockerPrune, janitorDocker.imageDocker, janitorDocker.orphanWorktreeFs,
  () => branchOperationCoordinator.getDeploymentImageReferences((request, input) => {
    const branch = stateService.getBranch(request.branchId);
    if (!branch) throw new Error('在途部署归属尚未确认，暂停本轮镜像回收');
    const captured = deploymentInputBranch(input, branch);
    return [...input.profiles.filter(profile => !request.profileId || profile.id === request.profileId)
      .map(profile => resolveEffectiveProfile(profile, captured).dockerImage),
      ...(input.artifactAdmission?.artifacts || []).flatMap(artifact => [artifact.selectedImage || artifact.requestedImage, artifact.image])]
      .filter((image): image is string => Boolean(image));
  }),
);
if (configuredImageCacheBudgetGiB > 0) janitorService.setImageCacheGovernance(imageCacheGovernance);
// 磁盘刹车自带测量能力（Codex 第二十八轮 P1）：不依赖 janitor 的启停与一小时
// 节奏——进程刚重启（往往正是「刚被磁盘打满打死」）时部署闸门会就地测一次。
// 两个挂载点都量（Codex 第二十九轮 P2）：worktree 与 docker 数据目录常不在同一个
// 文件系统上，而镜像层/容器可写层/state mongo 卷全落在 docker 那侧——2026-07-27
// 撑爆的正是 containerd（159GB）。只量 worktree 会在 docker 盘 95% 时报「一切正常」。
const deploymentDiskUsage = () => {
  const readings = [defaultDiskUsage(config.worktreeBase)];
  const dockerRoot = resolveDockerDataRoot();
  readings.push(dockerRoot ? defaultDiskUsage(dockerRoot) : null);
  return readings;
};
diskGuard.setProbe(deploymentDiskUsage);
diskGuard.refreshNow();
// ── AutoLifecycle (项目级 N 分钟自动切发布版；自动停止交给系统级 Scheduler) ──
// 与 SchedulerService 正交：那个按访问时间降温，这个按"部署完成时间"处理。
// 默认开（项目里两个字段都不配就自动 no-op）。tick 30s 一拍。
// infra 生命周期取证器（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md「CDS 复制集模式工程债务」 #17）：常驻 docker events 监听，
// 记录 infra 容器 oom/die/kill/start 事件，区分 cgroup OOM / 外部 SIGKILL / 自身退出
const infraLifecycleWatcher = new InfraLifecycleWatcher({ serverEventLogStore: activeServerEventLogStore, streams: eventStreams });

const infraFlapWatchdog = new InfraFlapWatchdog(
  {
    shell,
    serverEventLogStore: activeServerEventLogStore,
    stateService,
  },
  {
    tickIntervalMs: Number(process.env.CDS_INFRA_FLAP_TICK_MS) || 60_000,
    restartDeltaThreshold: Number(process.env.CDS_INFRA_FLAP_THRESHOLD) || 5,
    windowMs: Number(process.env.CDS_INFRA_FLAP_WINDOW_MS) || 300_000,
  },
);

const autoLifecycleService = new AutoLifecycleService(
  {
    stateService,
    stopBranch: async (slug: string) => {
      const branch = stateService.getBranch(slug);
      if (!branch) return;
      const branchOperationLease = beginBackgroundBranchOperation({
        branchId: slug,
        kind: 'scheduler-cooling',
        trigger: 'auto-lifecycle',
        actor: 'auto-lifecycle',
        source: 'autoLifecycleService.stopBranch',
        reason: 'auto-lifecycle 自动停止（保留容器，可秒级唤醒）',
      });
      let branchOperationFinalStatus: 'completed' | 'failed' | 'cancelled' = 'completed';
      try {
      // 2026-05-14 Codex review P2：远端 stop 失败时要能回滚到 running，
      // 否则分支卡在 stopping，AutoLifecycleService.tick 的
      // `status==='running'` 过滤会永久跳过它、不再重试。先快照原状态。
      const prevBranchStatus = branch.status;
      const prevSvcStatus = new Map(
        Object.values(branch.services).map(s => [s.profileId, s.status] as const),
      );
      const restoreRunning = (): void => {
        branch.status = prevBranchStatus;
        for (const s of Object.values(branch.services)) {
          const prev = prevSvcStatus.get(s.profileId);
          if (prev) s.status = prev;
        }
        stateService.save([{ kind: 'branches', id: branch.id }]);
      };
      branch.status = 'stopping';
      stateService.save([{ kind: 'branches', id: branch.id }]);

      // 2026-05-14 Codex review P2 修复：cluster 部署下分支可能跑在远端
      // executor 上，master 本地没有它的容器。这里复刻手动 stop 路径的
      // /exec/stop 代理逻辑——否则 auto-stop/auto-publish 只停了 master
      // 本地的空壳，远端容器还在跑，下一个 heartbeat 又把状态报回 running。
      // `registry` 在模块下方构建（startup 同步执行完），tick 30s 才首次
      // 触发本回调，引用安全。
      const remoteExecutor =
        branch.executorId && registry
          ? registry.getAll().find(n => n.id === branch.executorId && n.role !== 'embedded')
          : null;
      // 2026-05-14 Codex review P2 "Retry when the owning executor is not
      // registered"：分支有 executorId 但 registry 里查不到（coordinator
      // 重启 / 漏 heartbeat）时，容器其实还在远端跑，本地 stop 是 no-op。
      // 此时**不能**走下面的本地 stop 把分支标 idle/cold（会让 auto-lifecycle
      // 误以为停成功、不再重试）。当作远端停止失败：回滚 + throw，下一拍
      // 等执行器重新注册后重试。
      if (branch.executorId && !remoteExecutor) {
        restoreRunning();
        throw new Error(`分支 ${slug} 归属执行器 ${branch.executorId} 当前未注册（可能 coordinator 刚重启或漏 heartbeat），稍后重试`);
      }
      if (remoteExecutor) {
        branchOperationLease?.assertCurrent('auto-lifecycle stop before remote stop');
        for (const svc of Object.values(branch.services)) {
          if (svc.status === 'running' || svc.status === 'starting') svc.status = 'stopping';
        }
        stateService.save([{ kind: 'branches', id: branch.id }]);
        // 连接失败与"远端拒绝"分开处理，各自给准确错误信息，且不让
        // !ok 的 throw 被同一个 catch 二次包装成误导性的"无法连接"。
        let upstream: Awaited<ReturnType<typeof fetch>>;
        try {
          upstream = await fetch(`http://${remoteExecutor.host}:${remoteExecutor.port}/exec/stop`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...(config.executorToken ? { 'X-Executor-Token': config.executorToken } : {}),
            },
            body: JSON.stringify({
              branchId: slug,
              operationId: branchOperationLease?.operationId || null,
              actor: 'auto-lifecycle',
              trigger: 'auto-lifecycle',
            }),
          });
        } catch (err) {
          // 执行器不可达：回滚到原 running 状态 + 抛出。caller
          // (applyAutoStop/applyAutoPublish) 不会 stamp 假成功，tick 下一拍
          // 因 status 仍是 running 会重试。
          restoreRunning();
          throw new Error(`无法连接远端执行器 ${remoteExecutor.id}: ${(err as Error).message}`);
        }
        if (!upstream.ok) {
          const errText = await upstream.text().catch(() => '');
          restoreRunning();
          throw new Error(`远端执行器 ${remoteExecutor.id} 拒绝停止 (HTTP ${upstream.status}): ${errText.slice(0, 160)}`);
        }
        // 执行器下一次 heartbeat 会 reconcile，这里先设可信本地态。
        for (const svc of Object.values(branch.services)) svc.status = 'stopped';
        branch.status = 'idle';
        branch.heatState = 'cold';
        stateService.incrementBranchStat(slug, 'stopCount');
        branchOperationLease?.assertCurrent('auto-lifecycle stop before remote final save');
        saveBranchStop(stateService, branch, 'remote-stop');
        return;
      }

      for (const svc of Object.values(branch.services)) {
        branchOperationLease?.assertCurrent(`auto-lifecycle stop before ${svc.profileId}`);
        if (svc.status === 'running' || svc.status === 'starting') {
          // 同 coolFn：先翻 stopping 再 await stop()，否则 auto-restart tick
          // 在 await 窗口会把主动停止误判为 crash 并 docker start 抢跑
          // （Cursor Bugbot High）。
          svc.status = 'stopping';
          try {
            await containerService.stopRuntimeGroup(svc, 'auto-lifecycle 自动停止（保留容器，可秒级唤醒）', {
              kind: 'cds-stop-idle',
              projectId: branch.projectId,
              branchId: branch.id,
              profileId: svc.profileId,
              operationId: branchOperationLease?.operationId || null,
              actor: 'auto-lifecycle',
              trigger: 'auto-lifecycle',
              operation: 'auto-lifecycle-stop',
              source: 'autoLifecycleService.stopBranch',
            });
          } catch (err) {
            console.warn(`[auto-lifecycle] stop(${svc.containerName}) failed: ${(err as Error).message}`);
          }
          svc.status = 'stopped';
        }
      }
      // 复制集成员级联停止（Codex P1，2026-07-26）：与手动 /stop、调度器 coolFn
      // 同款——auto-lifecycle 自动停止此前只停 branch.services，副本容器留活：
      // 分支标 idle 后发布器的「成员兜底」仍把它们发进路由表，"已停止"的分支
      // 对公网依旧可达且持续占资源。无容器的 provisioning 成员同样标 stopped，
      // 物化栅栏按状态放弃。
      for (const replicaSet of Object.values(branch.replicaSets ?? {})) {
        for (const member of replicaSet.members) {
          branchOperationLease?.assertCurrent(`auto-lifecycle stop before replica ${replicaSet.profileId}--${member.id}`);
          if (member.containerName) {
            try {
              await containerService.stop(member.containerName, 'auto-lifecycle 自动停止（保留容器，可秒级唤醒）', {
                kind: 'cds-stop-idle',
                projectId: branch.projectId,
                branchId: branch.id,
                profileId: `${replicaSet.profileId}--${member.id}`,
                operationId: branchOperationLease?.operationId || null,
                actor: 'auto-lifecycle',
                trigger: 'auto-lifecycle',
                operation: 'auto-lifecycle-stop-replica-member',
                source: 'autoLifecycleService.stopBranch',
              });
            } catch (err) {
              console.warn(`[auto-lifecycle] stop replica ${member.containerName} failed: ${(err as Error).message}`);
            }
          }
          // 停止必须核实再落状态（三处循环之一，判定见 services/replica-stop.ts）
          await settleMemberAfterStop(member, {
            isRunning: (name) => containerService.isRunning(name),
            interruptedMessage: '物化被 auto-lifecycle 自动停止中断，可在画布删除后重建',
            onStillRunning: (containerName) => {
              activeServerEventLogStore?.record({
                category: 'container',
                severity: 'error',
                source: 'autoLifecycleService.stopBranch',
                action: 'replica.member.stop.failed',
                message: `副本容器自动停止失败但仍在运行: ${containerName}`,
                branchId: branch.id,
                projectId: branch.projectId,
                containerName,
              });
            },
          });
        }
      }
      await archiveBranchContainerLogs({
        stateService,
        containerService,
        branch,
        source: 'auto-lifecycle-stop',
        serverEventLogStore: activeServerEventLogStore,
        message: 'captured after auto-lifecycle stop preserved containers',
        operationId: branchOperationLease?.operationId || null,
        actor: 'auto-lifecycle',
        trigger: 'auto-lifecycle',
      });
      branch.status = 'idle';
      // 2026-05-14 Cursor Bugbot review 修复：必须同步把 heatState 置 cold。
      // SchedulerService.getHotBranches() 只看 heatState==='hot'（或
      // heatState===undefined && status==='running'）。如果这里只改 status
      // 不改 heatState，调度器仍把这个已停的分支算进 maxHotBranches 容量，
      // 还会在下一 tick 重复 cool 它、写一条重复的 stop reason。
      branch.heatState = 'cold';
      stateService.incrementBranchStat(slug, 'stopCount');
      branchOperationLease?.assertCurrent('auto-lifecycle stop before final save');
      saveBranchStop(stateService, branch, 'local-stop');
      } catch (err) {
        branchOperationFinalStatus = 'failed';
        throw err;
      } finally {
        completeBackgroundBranchOperation(branchOperationLease, branchOperationFinalStatus);
      }
    },
    beginAutoPublishOperation: (slug: string) => {
      const lease = beginBackgroundBranchOperation({
        branchId: slug,
        kind: 'auto-lifecycle-redeploy',
        trigger: 'auto-lifecycle',
        actor: 'auto-lifecycle',
        source: 'autoLifecycleService.applyAutoPublish',
        reason: 'auto-lifecycle 写入发布版 override 并触发重部署',
      });
      if (!lease) return null;
      return {
        operationId: lease.operationId,
        assertCurrent: (step?: string) => lease.assertCurrent(step),
        complete: (status, error) => completeBackgroundBranchOperation(lease, status, error),
      };
    },
    // 2026-05-14 用户决策：auto-publish 必须全自动「停源码 → 重建发布版」，
    // 不靠懒唤醒（懒唤醒路径 index.ts 用 raw profile 不 resolve override）。
    // 复用 webhook dispatcher 同款"内部 HTTP 自调 /deploy"机制：deploy 路由
    // 会走 resolveEffectiveProfile，override 已是 release → 重建成发布版。
    // 不动核心热路径。X-CDS-Trigger=auto-lifecycle 让活动日志能区分来源。
    redeployBranch: async (slug: string) => {
      const url = `http://127.0.0.1:${config.masterPort}/api/branches/${encodeURIComponent(slug)}/deploy`;
      // 2026-05-14 Codex review P2 "Include source project headers"：开了
      // auth 时 X-CDS-Internal 走 loopback bypass guard，branch 级
      // /deploy 要求能解析出源 project，否则 403 source-project-unresolved。
      // 复刻 webhook dispatcher 的 sourceHeadersForBranch 逻辑。
      const srcBranch = stateService.getBranch(slug);
      // 2026-05-14 Cursor Bugbot Medium 修复：SSE 读循环必须有总超时。
      // 否则 deploy 端只发进度事件、永不发 complete/error 也不关连接时，
      // for(;;) reader.read() 永久阻塞；tick() 全程持 this.running，之后
      // 每个 setInterval tick 都在 `if (this.running) return` 处空转，
      // 整个 AutoLifecycleService 对所有项目永久瘫痪直到进程重启。
      // 用 AbortController + 硬总时限兜底（真实部署 pull+build+就绪极少
      // 超 20min；超了就回滚 override，下一拍重试，绝不卡死全局）。
      const REDEPLOY_DEADLINE_MS = 20 * 60 * 1000;
      const ac = new AbortController();
      const deadline = setTimeout(() => ac.abort(), REDEPLOY_DEADLINE_MS);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-CDS-Internal': '1',
            'X-CDS-Trigger': 'auto-lifecycle',
            'X-CDS-Source-Branch-Id': slug,
            ...(srcBranch?.projectId ? { 'X-CDS-Source-Project-Id': srcBranch.projectId } : {}),
          },
          body: JSON.stringify({}),
          signal: ac.signal,
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          throw new Error(`auto-publish 重部署 ${slug} 失败: HTTP ${res.status} ${body.slice(0, 160)}`);
        }
        // 2026-05-14 Codex review P2 "Await the deploy stream"：deploy 是 SSE，
        // fetch 在响应头就 resolve，pull/build/readiness 失败都在流后续才发。
        // 必须把流读到终态事件再判定成败，否则 redeploy 提前返回成功、后续
        // 部署失败无法触发 applyAutoPublish 的 override 回滚。
        // 终态契约（branches.ts /deploy 路由）：
        //   event: error    → 硬失败（抛异常路径）
        //   event: complete → 跑完；优先读权威 ok，缺省回退 services 推导
        //   流结束但无 complete/error → 视为未完成（失败）
        if (!res.body || typeof (res.body as { getReader?: unknown }).getReader !== 'function') {
          throw new Error(`auto-publish 重部署 ${slug}：响应无 SSE body，无法确认部署结果`);
        }
        const reader = (res.body as ReadableStream<Uint8Array>).getReader();
        const decoder = new TextDecoder();
        let buf = '';
        let terminal: { ok: boolean; message: string } | null = null;
        const parseBlock = (block: string): void => {
          let evName = 'message';
          let dataRaw = '';
          for (const line of block.split('\n')) {
            if (line.startsWith('event:')) evName = line.slice(6).trim();
            else if (line.startsWith('data:')) dataRaw += line.slice(5).trim();
          }
          if (evName === 'error') {
            let msg = '部署失败';
            try { msg = (JSON.parse(dataRaw) as { message?: string }).message || msg; } catch { /* keep default */ }
            terminal = { ok: false, message: msg };
          } else if (evName === 'complete') {
            // 2026-05-14 Codex review P2：直接读路由下发的权威 ok（路由基于
            // activeServices 算出，已剔除已删除/僵尸 profile）。不再用全量
            // services 重新推导，避免僵尸服务误判失败。无 ok 字段（旧路由）
            // 才回退到 services 推导兜底。
            let parsed: { ok?: boolean; services?: Record<string, { status?: string }>; message?: string } = {};
            try { parsed = JSON.parse(dataRaw) as typeof parsed; } catch { /* unparseable → fail below */ }
            const msg = parsed.message || '';
            if (typeof parsed.ok === 'boolean') {
              terminal = parsed.ok
                ? { ok: true, message: msg || '部署完成' }
                : { ok: false, message: msg || '部署失败' };
            } else {
              const services = parsed.services || {};
              const failed = Object.entries(services)
                .filter(([, s]) => s?.status !== 'running')
                .map(([pid]) => pid);
              terminal = failed.length === 0 && Object.keys(services).length > 0
                ? { ok: true, message: msg || '部署完成' }
                : { ok: false, message: `部署完成但有服务未就绪: ${failed.join(', ') || '无 running 服务'}` };
            }
          }
        };
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (value) {
              buf += decoder.decode(value, { stream: true });
              let idx: number;
              while ((idx = buf.indexOf('\n\n')) !== -1) {
                parseBlock(buf.slice(0, idx));
                buf = buf.slice(idx + 2);
              }
            }
            if (done) break;
          }
          if (buf.trim()) parseBlock(buf);
        } finally {
          try { reader.releaseLock(); } catch { /* ignore */ }
        }
        if (!terminal) {
          throw new Error(`auto-publish 重部署 ${slug}：SSE 流结束但未收到 complete/error 终态事件`);
        }
        if (!(terminal as { ok: boolean }).ok) {
          throw new Error(`auto-publish 重部署 ${slug} 失败: ${(terminal as { message: string }).message}`);
        }
      } catch (err) {
        if (ac.signal.aborted) {
          throw new Error(`auto-publish 重部署 ${slug} 超时（>${REDEPLOY_DEADLINE_MS / 60000}min 未出终态），已中止；override 将回滚，下一拍重试`);
        }
        throw err;
      } finally {
        clearTimeout(deadline);
      }
    },
  },
  { tickIntervalSeconds: 30, enabled: true },
);

// 孤儿 infra 容器对账（2026-07-09）：把启动 reconcile 的一次性 orphan warn 周期化到
// 每次 janitor sweep——不在 CDS 台账上的 infra 容器长期吃资源且无人知晓
// （debt.cds.performance 根因 #2 降级实施：只报不删，删除决策留给运维）。
janitorService.setOrphanInfraScan(async () => {
  const discovered = await containerService.discoverInfraContainers();
  const known = new Set(stateService.getInfraServices().map((svc) => svc.containerName).filter(Boolean));
  const orphans = [...discovered.values()]
    .filter((info) => !known.has(info.containerName))
    .map((info) => info.containerName);
  if (orphans.length > 0) {
    activeServerEventLogStore?.record({
      category: 'container',
      severity: 'warn',
      source: 'janitor',
      action: 'infra.orphan.detected',
      message: `janitor 对账发现 ${orphans.length} 个孤儿 infra 容器（不在 CDS 台账上，只报不删）: ${orphans.join(', ')}`,
      details: { orphans },
    });
  }
  return orphans;
});

const removeExpiredLifecycleBranch = async (id: string): Promise<void> => {
  const branch = stateService.getBranch(id);
  if (!branch?.archive || (branch.retirementNeedsDeploy && branch.retirementSnapshotDigest)
    || Date.now() < Date.parse(branch.archive.retireAt)) return;
  if (isRemoteExecutorOwned(branch.executorId)) throw new Error('远端分支归档仍保留，需要在所属执行器确认回收，未删除本地记录');
  stateService.assertBranchStorageRemovalAllowed(id);
  const lease = beginBackgroundBranchOperation({ branchId: id, kind: 'janitor-remove', trigger: 'janitor',
    actor: 'janitor', source: 'branch-lifecycle.retire', reason: '归档保留30天到期回收' });
  let finalStatus: 'completed' | 'failed' = 'completed';
  try {
    await new DeploymentRunService(stateService).persistBranchCancellation(branch.projectId || 'default', id, lease);
    const context = { projectId: branch.projectId, branchId: id, operationId: lease?.operationId || null,
      actor: 'janitor', trigger: 'janitor', operation: 'archive-retirement', source: 'branch-lifecycle.retire', reason: '归档保留30天到期回收' };
    for (const service of Object.values(branch.services)) {
      lease?.assertCurrent('archive retirement before service removal');
      await containerService.removeRuntimeGroup(service, { ...context, profileId: service.profileId });
    }
    for (const set of Object.values(branch.replicaSets || {})) for (const member of set.members) {
      if (!member.containerName) continue;
      lease?.assertCurrent('archive retirement before replica removal');
      await containerService.remove(member.containerName, { ...context, profileId: `${set.profileId}--${member.id}` });
    }
    lease?.assertCurrent('archive retirement before workspace removal');
    if (fs.existsSync(branch.worktreePath)) await worktreeService.remove(stateService.getProjectRepoRoot(branch.projectId, config.repoRoot), branch.worktreePath);
    await containerService.removeBranchNetwork(id, branch.replacementNetworks);
    lease?.assertCurrent('archive retirement before state removal');
    stateService.appendActivityLog(branch.projectId, { type: 'branch-deleted', branchId: id, branchName: branch.branch,
      actor: 'janitor', note: '归档保留30天到期，已回收本分支容器及工作区；未触碰共享基础设施' });
    stateService.removeBranch(id);
    await stateService.flush();
  } catch (error) { finalStatus = 'failed'; throw error; }
  finally { completeBackgroundBranchOperation(lease, finalStatus); }
};

const branchLifecycleService = new BranchLifecycleService({
  pressure: {
    shell, instance: computeCdsInstanceId(config.repoRoot),
    usage() {
      if (isPreviewInstance() || !janitorService.isEnabled() || isSelfUpdateDraining(Date.now())) return null;
      const root = resolveDockerDataRoot();
      const sample = root && defaultDiskUsage(root);
      if (!sample || !(sample.totalBytes > 0) || !(sample.freeBytes >= 0)) return null;
      return Math.floor((sample.totalBytes - sample.freeBytes) * 100 / sample.totalBytes);
    },
  },
  state: stateService,
  observed: getObservedRunningContainerNames,
  active: id => branchOperationCoordinator.getActiveOperations(id).length > 0,
  canInterruptStartup: id => branchOperationCoordinator.getActiveOperations(id).every(operation =>
    ['deploy', 'deploy-profile', 'restart', 'force-rebuild', 'auto-lifecycle-redeploy', 'auto-restart'].includes(operation.request.kind)),
  expectedProfiles: branch => stateService.getEffectiveProfilesForBranch(branch).map(profile => profile.id),
  pinnedBranches: config.scheduler?.pinnedBranches,
  audit: activeServerEventLogStore,
  flush: () => stateService.flush(),
  paused: () => isSelfUpdateDraining(Date.now()),
  lock: branch => {
    const lease = beginBackgroundBranchOperation({ branchId: branch.id, kind: 'stop', trigger: 'auto-lifecycle',
      actor: 'system:lifecycle', source: 'branch-lifecycle', reason: '保存分支归档状态' });
    return { assertCurrent: () => lease?.assertCurrent('branch archive state write'),
      release: failed => completeBackgroundBranchOperation(lease, failed ? 'failed' : 'completed') };
  },
  stop: (branch, reason) => stopBranchForLifecycle(`http://127.0.0.1:${config.masterPort}`, branch, reason),
  remove: removeExpiredLifecycleBranch,
});
// 旧 TTL 回收也先归档，统一遵守30天恢复窗口；到期删除只由生命周期服务派发。
janitorService.setRemoveFn(async id => {
  if (stateService.getBranch(id)?.archive) return;
  await branchLifecycleService.archive(id, '闲置超过项目回收期，先归档保留30天', 'janitor');
});

// The BranchDispatcher (Phase 3) is instantiated later, inside the scheduler-mode
// block where ExecutorRegistry becomes available. See the `if (mode === 'scheduler')`
// branch near the bottom of this file.

// ── Discover and reconcile infrastructure containers ──
(async () => {
  // 预览实例没有 docker，跳过启动对账：否则 discover 拿到空集会把 seed 的
  // 演示分支（status=running）误判成「容器丢失」翻成 error。
  if (isPreviewInstance()) {
    console.log('  [preview-instance] 跳过 docker 启动对账（infra/app 容器 reconcile）');
    return;
  }
  try {
    const infraReconcileStartedAt = performance.now();
    // A failed docker ps says nothing about absence. Keep the two inventories
    // independent and never expose raw command output in failure events.
    function unavailable(kind: 'infra' | 'app') {
      const message = (kind === 'infra' ? '基础设施' : '应用') + '容器盘点失败，保留已知状态。请核对本机 Docker 和观测执行器。';
      console.warn('[startup-reconcile]', message);
      activeServerEventLogStore?.record({
        category: 'container', severity: 'warn', source: 'startup-reconcile',
        action: kind + '.reconcile.inventory-unavailable', message,
        details: { reason: 'docker-inventory-unavailable', scope: kind },
      });
    }
    const infraDiscovery = await containerService.discoverInfraContainersWithStatus().catch(() => undefined);
    if (!infraDiscovery?.ok) unavailable('infra');
    const discovered = infraDiscovery?.containers ?? new Map<string, never>();
    const stateServices = infraDiscovery?.ok ? stateService.getInfraServices() : [];
    let infraChanged = false;

    for (const svc of stateServices) {
      // Phase 2 fix: discoverInfraContainers 现在用 containerName 当 key
      // (跨项目唯一);老的按 svc.id 查会撞 — project A 和 B 都有 'mongodb'
      const found = discovered.get(svc.containerName);
      if (found) {
        // Container exists in Docker — sync status
        const next = found.running ? 'running' : 'stopped';
        if (svc.status !== next) infraChanged = true;
        svc.status = next;
        discovered.delete(svc.containerName);
      } else if (svc.status === 'running') {
        infraChanged = true;
        // State says running but container is gone — try to recreate
        console.log(`  [infra] Recreating missing container for ${svc.id}...`);
        try {
          // Phase 1: 传入项目 customEnv 让 ${VAR} 展开生效
          await containerService.startInfraService(svc, stateService.getCustomEnv(svc.projectId));
          svc.status = 'running';
          svc.errorMessage = undefined;
          console.log(`  [infra] ${svc.id} recreated successfully`);
        } catch (err) {
          svc.status = 'error';
          svc.errorMessage = (err as Error).message;
          console.error(`  [infra] Failed to recreate ${svc.id}:`, (err as Error).message);
        }
      }
    }

    // Log orphan containers (in Docker but not in state)
    for (const [id, info] of discovered) {
      console.warn(`  [infra] Orphan container detected: ${info.containerName} (service.id=${id}). Not managed by current state.`);
    }

    // All infrastructure rows, including same-named services in other projects, live in global.
    if (infraChanged) stateService.save([{ kind: 'global' }]);
    if (stateServices.length > 0) {
      const running = stateServices.filter(s => s.status === 'running').length;
      console.log(`  [infra] ${stateServices.length} service(s) configured, ${running} running`);
    }

    logStartupStage('infra-reconcile', infraReconcileStartedAt);

    // ── Discover and reconcile app containers ──
    const appReconcileStartedAt = performance.now();
    const observeRuntime = beginRuntimeScan();
    const appDiscovery = await containerService.discoverAppContainersWithStatus().catch(() => undefined);
    if (!appDiscovery?.ok) unavailable('app');
    const appContainers = appDiscovery?.containers ?? new Map<string, never>();
    const local = (branch: BranchEntry) => config.mode === 'executor' || !isRemoteExecutorOwned(branch.executorId);
    const localBranches = stateService.getAllBranches().filter(local);
    if (!appDiscovery?.ok) for (const branch of localBranches) {
      for (const svc of Object.values(branch.services || {})) observeRuntime(svc, false);
    }
    const branches = appDiscovery?.ok ? localBranches : [];
    const changed = new Set<string>();
    let appReconciled = 0;
    const hostBootedAtMs = Date.now() - os.uptime() * 1000;

    for (const branch of branches) {
      if (reconcileHostRebootBranch(branch, appContainers, hostBootedAtMs,
        stateService.getProjects().find((p) => p.id === branch.projectId)?.paused === true)) {
        appReconciled++;
        changed.add(branch.id);
        activeServerEventLogStore?.record({
          category: 'container', severity: 'warn', source: 'startup-reconcile',
          action: 'branch.reconcile.host-reboot', projectId: branch.projectId, branchId: branch.id,
          message: branch.lastStopReason!,
          details: { hostBootedAt: new Date(hostBootedAtMs).toISOString(), services: Object.keys(branch.services) },
        });
      }
      if (shouldPruneDeletedBranchStartupResidue(branch, appContainers)) {
        try { stateService.assertBranchStorageRemovalAllowed(branch.id); }
        catch (error) {
          console.warn(`[startup-reconcile] retaining private-storage branch ${branch.id}: ${(error as Error).message}`);
          continue;
        }
        activeServerEventLogStore?.record({
          category: 'container',
          severity: 'warn',
          source: 'startup-reconcile',
          action: 'branch.reconcile.deleted-residue-pruned',
          message: `branch delete cleanup residue pruned on startup: ${branch.id}`,
          projectId: branch.projectId,
          branchId: branch.id,
          details: {
            reason: 'delete-cleanup-intent-without-app-containers',
            lastStopSource: branch.lastStopSource || null,
            lastStopReason: branch.lastStopReason || null,
            serviceStatuses: Object.fromEntries(
              Object.entries(branch.services || {}).map(([profileId, svc]) => [profileId, svc.status]),
            ),
          },
        });
        try {
          stateService.removeLogs(branch.id);
        } catch { /* best-effort */ }
        // 启动残留 prune 同样带走分支专属网络（BNI-cleanup，2026-07-09 接线）
        await containerService.removeBranchNetwork(branch.id, branch.replacementNetworks).catch(() => { /* best-effort */ });
        try {
          stateService.removeBranch(branch.id);
          appReconciled++;
        } catch { /* branch may already be gone */ }
        continue;
      }
      for (const [profileId, svc] of Object.entries(branch.services)) {
        // 静态监听器已由 restoreStaticWebRuntimes 恢复；没有 Docker 容器不代表产物丢失。
        if (servingRuntime(svc)?.staticWeb) continue;
        const key = `${branch.id}/${profileId}`;
        const found = appContainers.get(key);
        observeRuntime(svc, true, found);
        if (svc.previewRecovery && svc.previewRecovery.containerId === svc.containerId
          && svc.previewRecovery.phase === 'starting' && svc.status === 'restarting') {
          // A prior start may have succeeded before its durable response.
          // Only the recovery worker can promote it after probing readiness.
          svc.status = 'error';
          svc.errorMessage = '正在复核上次恢复结果';
          changed.add(branch.id);
          continue;
        }
        if (found) {
          // Docker "running" only means PID 1 is alive. It does not prove the
          // mapped service port is ready; build-mode containers can spend
          // minutes in pnpm install/vite build while Docker still reports
          // running. Never promote an error/in-flight service to running here,
          // or startup reconcile can erase a real readiness failure.
          const wasStatus = svc.status;
          if (found.running) {
            if (wasStatus === 'running') {
              svc.status = 'running';
            } else {
              activeServerEventLogStore?.record({
                category: 'container',
                severity: wasStatus === 'error' ? 'warn' : 'info',
                source: 'startup-reconcile',
                action: 'app.reconcile.running-not-ready-authority',
                message: `Docker container is running but service state remains ${wasStatus}: ${svc.containerName}`,
                projectId: branch.projectId,
                branchId: branch.id,
                profileId,
                containerName: svc.containerName,
                status: wasStatus,
                details: {
                  dockerState: 'running',
                  preservedStatus: wasStatus,
                  reason: 'container-running-is-not-service-ready',
                },
              });
            }
          } else if (wasStatus === 'running' || wasStatus === 'starting') {
            // 持久态认为在跑但容器已退出 → 真·异常退出，标 error
            activeServerEventLogStore?.record({
              category: 'container',
              severity: 'error',
              source: 'startup-reconcile',
              action: 'app.reconcile.exited',
              message: `state says ${wasStatus} but Docker container is not running: ${svc.containerName}`,
              projectId: branch.projectId,
              branchId: branch.id,
              profileId,
              containerName: svc.containerName,
              status: 'stopped',
              details: {
                previousStatus: wasStatus,
                nextStatus: 'error',
                reason: 'exited-container-on-startup',
              },
            });
            svc.status = 'error';
            svc.errorMessage = '容器已退出，请查看服务日志';
            if (wasStatus === 'running' && !intentionalStop(branch) && safeExit(found)
              && svc.containerId && found.containerId === svc.containerId && found.containerName === svc.containerName) {
              branch.lastStopSource = 'crash';
              branch.lastStoppedAt = found.finishedAt;
              branch.lastStopReason = svc.errorMessage;
            }
          } else if (wasStatus === 'error') {
            // 已知失败态(auto-restart 耗尽 / 部署失败)不得在重启后被降级为
            // stopped，否则失败看起来像正常停止，没人去 redeploy。保持 error
            // 且保留原 errorMessage（Cursor Bugbot Medium）。
            svc.status = 'error';
          } else {
            // stop() 重构后主动停止保留容器(exited)：CDS 进程重启后 boot
            // reconcile 不得把"被用户/调度器/auto-lifecycle 主动停掉"的分支
            // 误标 error。退出且持久态为 stopped/idle/stopping 等 → 归一为
            // stopped（Cursor Bugbot Medium）。
            svc.status = 'stopped';
          }
          if (wasStatus !== svc.status) {
            appReconciled++;
            changed.add(branch.id);
          }
          appContainers.delete(key);
        } else if (svc.status === 'running') {
          // State says running but container is gone
          activeServerEventLogStore?.record({
            category: 'container',
            severity: 'error',
            source: 'startup-reconcile',
            action: 'app.reconcile.missing',
            message: `state says running but Docker container is missing: ${svc.containerName}`,
            projectId: branch.projectId,
            branchId: branch.id,
            profileId,
            containerName: svc.containerName,
            details: {
              previousStatus: svc.status,
              nextStatus: 'error',
              reason: 'missing-container-on-startup',
            },
          });
          svc.status = 'error';
          svc.errorMessage = '容器已丢失，需重新部署';
          changed.add(branch.id);
          appReconciled++;
        }
      }
    }

    // Log orphan app containers
    for (const [key, info] of appContainers) {
      console.warn(`  [app] Orphan container detected: ${info.containerName} (${key}). Not managed by current state.`);
      activeServerEventLogStore?.record({
        category: 'container',
        severity: 'warn',
        source: 'startup-reconcile',
        action: 'app.reconcile.orphan',
        message: `Docker container exists but is not managed by current state: ${info.containerName}`,
        branchId: info.branchId,
        profileId: info.profileId,
        containerName: info.containerName,
        status: info.running ? 'running' : 'stopped',
        details: { key, reason: 'orphan-container-on-startup' },
      });
    }

    let branchStatusReconciled = 0;
    for (const branch of stateService.getAllBranches()) {
      if (!appDiscovery?.ok || !local(branch)) continue;
      const previousError = branch.errorMessage;
      const result = reconcileBranchStatusFromServices(branch);
      if (result.changed || previousError !== branch.errorMessage) changed.add(branch.id);
      if (!result.changed) continue;
      branchStatusReconciled++;
      activeServerEventLogStore?.record({
        category: 'system',
        severity: result.nextStatus === 'error' ? 'warn' : 'info',
        source: 'startup-reconcile',
        action: 'branch.reconcile.status-derived',
        message: `Branch ${branch.id} status reconciled from services: ${result.previousStatus} -> ${result.nextStatus}`,
        projectId: branch.projectId,
        branchId: branch.id,
        details: {
          previousStatus: result.previousStatus,
          nextStatus: result.nextStatus,
          reason: 'derive-branch-status-from-service-statuses',
          serviceStatuses: Object.fromEntries(
            Object.entries(branch.services || {}).map(([profileId, svc]) => [profileId, svc.status]),
          ),
        },
      });
    }

    if (appReconciled > 0 || branchStatusReconciled > 0) {
      console.log(`  [app] Reconciled ${appReconciled} app container(s), ${branchStatusReconciled} branch status(es)`);
    }
    // removeBranch persists its own removal and associated records.
    if (changed.size) stateService.save(Array.from(changed, id => ({ kind: 'branches' as const, id })));

    const staleDispatches = reconcileStaleDeployDispatches(stateService, {
      source: 'startup-reconcile',
      serverEventLogStore: activeServerEventLogStore,
    });
    if (staleDispatches.length > 0) {
      console.warn(`  [app] Converged ${staleDispatches.length} stale webhook deploy dispatch state(s) to interrupted`);
    }
    dispatchRecoveredWebhookDeploys(stateService, activeServerEventLogStore, staleDispatches, 'startup-reconcile');

    // ── #551 (c)(d) 终态收敛 ──
    //
    // 启动时把上次进程没跑完留下的 in-flight 分支状态（building / starting /
    // restarting / stopping）显式收敛成 'error'。否则 SSE 写崩、CLI 中断
    // (IncompleteRead)、CDS 进程被 kill -9 等场景会让 branch.status 永远停在
    // 'building'，前端轮询/Dashboard 无法判断"还在跑"还是"早就死了"，且
    // history logs 也是空（opLog 在中途被吞，没机会 appendLog）。
    //
    // 这里提供清晰的 errorMessage 让用户和 Agent 知道："上一次构建被 CDS
    // 重启中断，请重新部署"。重新 deploy 会把 errorMessage 清空（branches.ts
    // 的 deploy 端点头部有 entry.errorMessage = undefined），无副作用。
    //
    // 仅扫一次（启动期），与 reconcile 容器状态那段并行处理；不影响热路径。
    let staleInFlight = 0;
    let recoveredInFlight = 0;
    const interrupted = new Set<string>();
    const IN_FLIGHT_STATES = new Set(['building', 'starting', 'restarting', 'stopping']);
    for (const branch of stateService.getAllBranches()) {
      if (!local(branch)) continue;
      const recoverableInterruptedError =
        branch.status === 'error'
        && typeof branch.errorMessage === 'string'
        && branch.errorMessage.includes('CDS 重启时上一次部署任务');
      if (IN_FLIGHT_STATES.has(branch.status) || recoverableInterruptedError) {
        if (!appDiscovery?.ok && recoverableInterruptedError) continue;
        interrupted.add(branch.id);
        const prev = branch.status;
        const serviceStatuses = Object.values(branch.services || {}).map((svc) => svc.status);
        const hasRunningService = serviceStatuses.some((status) => status === 'running');
        const hasStartingService = serviceStatuses.some((status) => status === 'starting' || status === 'building' || status === 'restarting');
        if (appDiscovery?.ok && hasRunningService && !hasStartingService) {
          branch.status = 'running';
          branch.errorMessage = undefined;
          branch.lastReadyAt = branch.lastReadyAt || new Date().toISOString();
          recoveredInFlight++;
          activeServerEventLogStore?.record({
            category: 'system',
            severity: 'info',
            source: 'startup-reconcile',
            action: 'branch.reconcile.inflight-recovered',
            message: `Branch ${branch.id} recovered from stale in-flight status=${prev}; services are already running`,
            projectId: branch.projectId,
            branchId: branch.id,
            details: {
              previousStatus: prev,
              serviceStatuses,
              reason: 'running services are authoritative after CDS restart',
            },
          });
          continue;
        }
        branch.status = 'error';
        branch.errorMessage = `CDS 重启时上一次部署任务（status=${prev}）被中断；请重新部署。`;
        // 同步把 services 里同样停滞的状态收敛成 error，便于 UI 渲染。
        for (const svc of Object.values(branch.services)) {
          if (IN_FLIGHT_STATES.has(svc.status)) {
            svc.status = 'error';
            if (!svc.errorMessage) svc.errorMessage = '上一次部署被 CDS 重启中断';
          }
        }
        await archiveBranchContainerLogs({
          stateService,
          containerService,
          branch,
          source: 'boot-reconcile',
          serverEventLogStore: activeServerEventLogStore,
          message: `captured when CDS boot reconciled stale in-flight status=${prev}`,
        });
        staleInFlight++;
      }
    }
    if (staleInFlight > 0) {
      console.warn(
        `  [boot] Converged ${staleInFlight} stale in-flight branch(es) (status=building/starting/restarting/stopping → error). ` +
        '这些分支需要重新部署。',
      );
    }
    if (recoveredInFlight > 0) {
      console.log(`  [boot] Recovered ${recoveredInFlight} stale in-flight branch(es) because services were already running.`);
    }
    if (interrupted.size) {
      // An interrupted service can also append container log archives in global.
      stateService.save([
        ...Array.from(interrupted, id => ({ kind: 'branches' as const, id })),
        ...(staleInFlight ? [{ kind: 'global' as const }] : []),
      ]);
    }
    logStartupStage('app-reconcile', appReconcileStartedAt);
  } catch (err) {
    console.error('  [infra] Discovery failed:', (err as Error).message);
  }

  // Start warm-pool scheduler after reconciliation so initial heat states
  // reflect real container state. No-op when scheduler is disabled.
  // On startup, branches with status='running' and no heatState get marked hot.
  //
  // ── Bug P fix(2026-05-10) auto-restart loop ──
  // 每 30 秒扫一次 app + infra 容器,发现 state.status=='running' 但 docker 实际
  // 不 running 的 → 触发 docker start(轻量重启,保留 volume / env)。失败时按
  // exponential backoff 重试,3 次都失败后标 service.status='error' + 写 errorMessage,
  // 不再继续打。重启计数存内存 Map(restartAttempts),CDS 重启清零(可接受 — 最坏
  // 多 retry 一次)。
  // 核心场景:noHttp:true 之前没 fallback TCP 探测 → service 标 stopped 但 cds
  // 一直认为它该 running,需要人工干预。Bug G 同步修了 fallback,这里做兜底。
  const restartAttempts = new Map<string, { count: number; nextAtMs: number }>();
  // 2026-05-28 追加:跟踪每个 service 上次成功启动的时间戳。
  // 用于识别 "docker start 成功但容器内部立刻崩溃" 的 crash loop(minio 典型):
  //   start 成功 → restartAttempts.delete → 5s 后容器死 → 下次 tick start 又成功
  //   → 永远跑,占用 docker daemon + master event loop。
  // 修法:start 后记 timestamp,下次该 service 再触发 auto-restart 时,
  // 若距上次 < SOFT_FAIL_WINDOW_MS,计入 soft-fail 累加器,达到上限后标 error 停。
  const lastSuccessfulStartMs = new Map<string, number>();
  const SOFT_FAIL_WINDOW_MS = 60_000; // 启动后 60s 内再死 = 真在 crash loop
  let autoRestartHandle: NodeJS.Timeout | null = null;
  function startAutoRestartLoop(): void {
    if (autoRestartHandle) return;
    autoRestartHandle = setInterval(() => {
      void runAutoRestartTick().catch((err) => {
        console.error('[auto-restart] tick failed:', (err as Error).message);
      });
    }, 30_000);
    if (typeof autoRestartHandle.unref === 'function') autoRestartHandle.unref();
    console.log('[auto-restart] loop started (30s tick)');
  }
  function stopAutoRestartLoop(): void {
    if (autoRestartHandle) {
      clearInterval(autoRestartHandle);
      autoRestartHandle = null;
    }
  }
  let autoInventoryBusy = false;
  let autoRestartBusy = false;
  function canInspectPreview(branch: BranchEntry) {
    const project = stateService.getProject(branch.projectId);
    return !!project && !project.paused && !shutdownInProgress && !isSelfUpdateDraining(Date.now())
      && !branch.archive && !branch.deleting && stateService.getBranch(branch.id) === branch
      && (config.mode === 'executor' || !isRemoteExecutorOwned(branch.executorId));
  }
  async function runAutoRestartTick(): Promise<void> {
    if (autoInventoryBusy) return;
    autoInventoryBusy = true;
    const observeRuntime = beginRuntimeScan();
    const observationOnly = autoRestartBusy;
    let discovery: Awaited<ReturnType<ContainerService['discoverAppContainersWithStatus']>>;
    try {
      discovery = await containerService.discoverAppContainersWithStatus()
        .catch(() => ({ ok: false, containers: new Map<string, never>() }));
      // Refresh the whole snapshot before any readiness waits. A slow repair
      // must neither age unrelated observations nor admit a second repair.
      for (const branch of stateService.getAllBranches()) {
        if (!canInspectPreview(branch)) continue;
        for (const [profileId, svc] of Object.entries(branch.services)) {
          // A queued replacement can outlive the observation TTL. Keep checking
          // the exact current ID and name. Only repairAfterInventory must wait.
          if (branch.replicaSets?.[profileId] || svc.profileId !== profileId) continue;
          observeRuntime(svc, discovery.ok, discovery.containers.get(branch.id + '/' + profileId));
        }
      }
    } finally {
      autoInventoryBusy = false;
    }
    if (observationOnly || autoRestartBusy) return;
    autoRestartBusy = true;
    try { await repairAfterInventory(discovery); }
    finally { autoRestartBusy = false; }
  }
  async function repairAfterInventory(discovery: Awaited<ReturnType<ContainerService['discoverAppContainersWithStatus']>>) {
    const now = Date.now();
    const MAX_RETRIES = 3;
    const BASE_BACKOFF_MS = 30_000; // 30s, 60s, 120s
    const instance = computeCdsInstanceId(config.repoRoot);
    for (const branch of stateService.getAllBranches()) {
      const eligible = () => canInspectPreview(branch);
      if (!eligible()) continue;
      let recorded = false;
      const main = branch.branch === 'main' && config.mode !== 'executor' && !isPreviewInstance();
      const available = () => eligible() && !stateService.getDeploymentRuns({branchId:branch.id})
        .some(run => !DEPLOYMENT_RUN_TERMINAL_STATUSES.has(run.status))
        && !stateService.getReleaseRuns({projectId:branch.projectId})
          .some(run => ['queued','running','healthchecking','rollback_running'].includes(run.status));
      const profiles = () => stateService.getEffectiveProfilesForBranch(branch).map(raw => {
        const p = resolveEffectiveProfile(raw,branch);
        return migratedProfile(stateService.resolvePublishedProfileStorage(branch,p),branch,config.storageInstanceId);
      });
      const host = () => ({ shell, instance, network:stateService.getProject(branch.projectId)?.dockerNetwork || config.dockerNetwork,
        repo:stateService.getCacheRepoRoot(), storageInstanceId:config.storageInstanceId, births: stateService.storageBirthRequirements.bind(stateService) });
      const probe = (port:number, p?:BuildProfile) => containerService.waitForReadiness(port,
        { ...(p ? p.readinessProbe : {noHttp:true}), timeoutSeconds:3, intervalSeconds:1 });
      const services = main ? mainOrder(branch,stateService.getEffectiveProfilesForBranch(branch).map(p => resolveEffectiveProfile(p,branch)))
        : Object.entries(branch.services);
      for (const [profileId, svc] of services) {
        if (branch.replicaSets?.[profileId] || svc.pendingRuntime || svc.profileId !== profileId) continue;
        const found = discovery.containers.get(branch.id + '/' + profileId);
        if (!discovery.ok || !found || (!main && found.running && (!svc.previewRecovery || svc.previewRecovery.phase === 'observing'))) continue;
        if (branchOperationCoordinator.getActiveOperations(branch.id).length) continue;
        let archive = false;
        try {
          const raw = stateService.getEffectiveProfilesForBranch(branch).find(p => p.id === profileId);
          if (!raw) continue;
          const profile = resolveEffectiveProfile(raw, branch);
          if (main && !available()) continue;
          if (main && found.running && (!svc.previewRecovery || svc.previewRecovery.phase === 'observing')) {
            if (!mainCandidate(branch,svc)) continue;
            const effective = profiles().find(p => p.id === profileId);
            if (!effective || enrolled(branch,svc,effective)) continue;
            const current = () => available() && !branchOperationCoordinator.getActiveOperations(branch.id).length;
            if (await enrollMain(host(),branch,svc,effective,found,current,() => probe(svc.hostPort,profile))) {
              stateService.save([{kind:'branches',id:branch.id}]);
              await stateService.flush(branch.projectId);
              activeServerEventLogStore?.record({category:'container',severity:'info',source:'auto-restart',
                action:'app.main.enrolled',projectId:branch.projectId,branchId:branch.id,profileId,message:'已确认主干容器与存储归属'});
            }
            continue;
          }
          const registered = main && proofFor(branch,svc);
          const ordinaryCrash = registered && (safeExit(found) || (found.running && branch.lastStopSource === 'crash'));
          const proof = !ordinaryCrash && registered;
          const verified = () => {
            if (!proof || proofFor(branch,svc)?.proof !== proof.proof || !available()) return false;
            const p = profiles().find(a => a.id === profileId);
            return !!p && enrolled(branch,svc,p);
          };
          const boot = proof && Date.now() - os.uptime() * 1000;
          await healPreviewService(branch, svc, found, {
            eligible: proof ? verified : main ? available : eligible,
            bootExit: proof && boot ? row => bootExit(row,boot,proof.at) : undefined,
            acquire: () => beginBackgroundBranchOperation({
              branchId: branch.id, kind: 'auto-restart', trigger: 'system', actor: 'auto-restart',
              profileId, source: 'auto-restart.tick', reason: '复核原预览容器及服务就绪状态',
            }),
            release: completeBackgroundBranchOperation,
            missedCrash() {
              if (recorded || proof) return;
              recorded = archive = true;
              const reason = '预览服务意外退出，准备核对原容器';
              branch.lastStoppedAt = nowIso();
              branch.lastStopReason = reason;
              branch.lastStopSource = 'crash';
              stateService.incrementBranchStat(branch.id, 'stopCount');
              stateService.appendActivityLog(branch.projectId, { type: 'crash', branchId: branch.id,
                branchName: branch.branch, actor: 'auto-restart', note: reason });
            },
            async persist(check) {
              reconcileBranchStatusFromServices(branch);
              if (archive) {
                archive = false;
                await archiveBranchContainerLogs({ stateService, containerService, branch, source: 'crash-detected',
                  profileIds: new Set([profileId]), serverEventLogStore: activeServerEventLogStore, message: branch.lastStopReason });
                check();
                saveBranchStop(stateService, branch, 'local-stop');
              } else stateService.save([{ kind: 'branches', id: branch.id }]);
              const progress = svc.previewRecovery!;
              if (progress.phase === 'observing') {
                stateService.appendActivityLog(branch.projectId, { type: 'restart', branchId: branch.id,
                  branchName: branch.branch, actor: 'auto-restart', note: profileId + ' 已恢复并通过就绪检查' });
                stateService.save([{ kind: 'activityLogs' }]);
              }
              await stateService.flush(branch.projectId);
              check();
              activeServerEventLogStore?.record({ category: 'container', source: 'auto-restart',
                severity: progress.phase === 'failed' ? 'error' : progress.phase === 'backoff' ? 'warn' : 'info',
                action: 'app.auto-restart.' + (progress.phase === 'observing' ? 'completed' : progress.phase),
                projectId: branch.projectId, branchId: branch.id, profileId,
                message: svc.errorMessage || (progress.phase === 'observing' ? '预览已恢复并就绪' : '正在核对原预览服务'),
                details: { attempts: progress.attempts, nextAt: progress.nextAt } });
              branchEvents.emitEvent({ type: 'branch.updated', payload: { branchId: branch.id,
                projectId: branch.projectId, patch: { status: branch.status, services: branch.services }, ts: nowIso() } });
            },
            inspect: id => inspectOwnedRuntime(cmd => shell.exec(cmd, { timeout: 5000, executionLane: 'observation' }),
              id, branch, profileId, instance),
            start: async (id, beforeStart) => {
              if (ordinaryCrash) {
                const p = profiles().find(a => a.id === profileId);
                if (!p || !await verifyCrashRuntime(host(),branch,svc,p)) throw Error('main-runtime-unconfirmed');
                beforeStart();
              } else if (proof) {
                const current = profiles();
                const p = current.find(a => a.id === profileId);
                if (!p || !await verifyMainStart(host(),branch,svc,p,current,
                  stateService.getInfraServicesForProject(branch.projectId),probe)) throw Error('main-runtime-unconfirmed');
                beforeStart();
              }
              if (!('execOwnedOperation' in shell) || !shell.execOwnedOperation) return false;
              return (await shell.execOwnedOperation('docker start ' + id, { timeout: 20_000, beforeStart })).exitCode === 0;
            },
            async ready() {
              if (profile.startupSignal && !await containerService.waitForStartupSignal(svc.containerName, profile.startupSignal, undefined, 20)) return false;
              return containerService.waitForReadiness(svc.hostPort, { ...profile.readinessProbe, timeoutSeconds: 20,
                intervalSeconds: 2 }, undefined, undefined, svc.containerName);
            },
          });
        } catch (error) {
          activeServerEventLogStore?.record({ category: 'container', severity: 'warn', source: 'auto-restart',
            action: 'app.auto-restart.skipped', projectId: branch.projectId, branchId: branch.id, profileId,
            message: '本轮恢复未完成，等待下次核对', details: { reason: (error as Error).name } });
        }
      }
    }

    // Infra 容器
    if (shutdownInProgress || isSelfUpdateDraining(Date.now())) return;
    const infraContainers = await containerService.discoverInfraContainers();
    for (const svc of stateService.getInfraServices()) {
      if (svc.status !== 'running') continue;
      const found = infraContainers.get(svc.containerName);
      if (found && found.running) {
        // 2026-05-28 真恢复检测:容器活着 + 距离上次启动 >= SOFT_FAIL_WINDOW_MS
        // 才视为真正恢复,清掉软失败计数。这之前一直保留 attempts,即使
        // crash-loop 期间 docker start 偶尔成功也不会洗白。
        const key = `infra:${svc.containerName}`;
        const lastSuccess = lastSuccessfulStartMs.get(key);
        if (lastSuccess && now - lastSuccess >= SOFT_FAIL_WINDOW_MS) {
          if (restartAttempts.has(key)) {
            console.log(`[auto-restart] infra ${svc.containerName} 已稳定存活 ${Math.round((now - lastSuccess) / 1000)}s,清除软失败计数`);
            restartAttempts.delete(key);
          }
          lastSuccessfulStartMs.delete(key);
        }
        continue;
      }
      if (!found) continue;

      const attemptKey = `infra:${svc.containerName}`;
      const att = restartAttempts.get(attemptKey) || { count: 0, nextAtMs: 0 };
      if (now < att.nextAtMs) continue;

      // 2026-05-28 软失败检测:如果上次 docker start 成功了不到 SOFT_FAIL_WINDOW_MS
      // 容器又死了,这是内部 crash loop(minio 凭密码 < 8 字符 / volume 权限 / 镜像
      // 自杀等),docker start 永远会成功但马上又死。计入 att.count 防止 30s 一次
      // 死循环占满 CPU。
      const lastSuccess = lastSuccessfulStartMs.get(attemptKey);
      if (lastSuccess && now - lastSuccess < SOFT_FAIL_WINDOW_MS) {
        att.count += 1;
        att.nextAtMs = now + BASE_BACKOFF_MS * Math.pow(2, att.count - 1);
        restartAttempts.set(attemptKey, att);
        console.warn(
          `[auto-restart] infra ${svc.containerName} 检测到 crash loop ` +
          `(启动后 ${Math.round((now - lastSuccess) / 1000)}s 内崩溃),` +
          `软失败计数 ${att.count}/${MAX_RETRIES}`,
        );
        // 不立刻 docker start,下次 tick 再说(给 backoff 时间)
        if (att.count >= MAX_RETRIES) {
          svc.status = 'error';
          svc.errorMessage = `auto-restart 检测到 crash loop:容器启动后短时间内反复崩溃,已停止重试。请检查容器日志(${svc.containerName}),常见原因:镜像 entrypoint 失败 / 环境变量缺失 / 卷权限错误`;
          stateService.save([{ kind: 'global' }]);
          lastSuccessfulStartMs.delete(attemptKey);
          activeServerEventLogStore?.record({
            category: 'container',
            severity: 'error',
            source: 'auto-restart',
            action: 'infra.auto-restart.crash-loop-detected',
            message: `infra ${svc.containerName} crash loop detected, auto-restart disabled`,
            projectId: svc.projectId,
            serviceId: svc.id,
            containerName: svc.containerName,
            details: { attempt: att.count, maxRetries: MAX_RETRIES, softFailWindowMs: SOFT_FAIL_WINDOW_MS },
          });
        }
        continue;
      }

      if (att.count >= MAX_RETRIES) {
        svc.status = 'error';
        svc.errorMessage = `auto-restart 已尝试 ${MAX_RETRIES} 次仍失败,请检查容器日志(${svc.containerName})`;
        stateService.save([{ kind: 'global' }]);
        continue;
      }
      const startRes = await shell.exec(`docker start ${svc.containerName}`);
      activeServerEventLogStore?.record({
        category: 'container',
        severity: startRes.exitCode === 0 ? 'info' : 'error',
        source: 'auto-restart',
        action: startRes.exitCode === 0 ? 'infra.auto-restart.completed' : 'infra.auto-restart.failed',
        message: `auto-restart docker start infra ${svc.containerName} attempt ${att.count + 1}`,
        projectId: svc.projectId,
        serviceId: svc.id,
        containerName: svc.containerName,
        command: {
          name: 'docker start',
          exitCode: startRes.exitCode,
          stdoutPreview: startRes.stdout,
          stderrPreview: startRes.stderr,
        },
        details: { attempt: att.count + 1, maxRetries: MAX_RETRIES },
      });
      if (startRes.exitCode === 0) {
        console.log(`[auto-restart] infra ${svc.containerName} 已重启(attempt ${att.count + 1})`);
        // 2026-05-28 修复:**不**清 restartAttempts。crash loop 场景下 docker start
        // 永远会返 exit 0(容器先 spawn 再内部崩),不能因为 spawn 成功就清零软失败
        // 计数 — 否则 soft-fail → start success → delete → soft-fail → ... 永远累积不到 MAX_RETRIES。
        // 只在下一 tick 看到容器存活 >= SOFT_FAIL_WINDOW_MS 才视为真"恢复",到时统一清。
        lastSuccessfulStartMs.set(attemptKey, now);
      } else {
        att.count += 1;
        att.nextAtMs = now + BASE_BACKOFF_MS * Math.pow(2, att.count - 1);
        restartAttempts.set(attemptKey, att);
        console.warn(
          `[auto-restart] infra ${svc.containerName} 第 ${att.count}/${MAX_RETRIES} 次重启失败:${(startRes.stderr || startRes.stdout || '').slice(0, 120)}`,
        );
      }
    }
  }

  // 孤儿容器收割器的 timer 句柄（首扫 setTimeout + 周期 setInterval），
  // stop/shutdown 时统一清理。
  const orphanReaperTimers: Array<NodeJS.Timeout> = [];

  // B'.2:standby 模式下**不**启动 scheduler/janitor。supervisor 调
  // /api/_internal/promote 后通过 onPromote hook 再启动。这避免双 daemon 同时
  // 写 mongo 状态(scheduler 会改 heatState、janitor 会移 worktree)。
  function startBackgroundServices(): void {
    // 预览实例：所有依赖 docker / 宿主的后台服务整体跳过（docker events、
    // janitor 清 worktree、auto-lifecycle 停容器、infra 重启循环都属宿主操作）。
    if (isPreviewInstance()) {
      console.log('[preview-instance] 跳过后台服务：docker-events / janitor / scheduler / auto-lifecycle / infra-watchdog');
      return;
    }
    dockerEventMonitor.start();
    void systemLogMonitor.start();
    if (schedulerService.isEnabled()) {
      schedulerService.restoreRunningHeat();
      schedulerService.start();
    }
    if (config.mode !== 'executor') {
      janitorService.start();
      platformTasks.observe({ id: 'janitor', name: '磁盘与镜像清理', group: '清理',
        intervalMs: janitorService.getSweepIntervalMs(), firstDelayMs: 30_000 }, () => {
        const last = janitorService.getLastSweep();
        if (!last) return null;
        const images = last.imageRetention;
        return { at: last.at, status: last.errors > 0 || (images?.failed || 0) > 0 ? 'attention' : 'success',
          message: [images ? `镜像回收 ${images.removed} 个，失败 ${images.failed} 个` : '',
            last.removedBranches ? `清理过期分支 ${last.removedBranches} 个` : '', last.errors ? `${last.errors} 项出错` : ''].filter(Boolean).join('，') || undefined };
      });
    } else {
      console.log('[janitor] skipped on executor node (cleanup decisions are coordinator-only)');
    }
    // 2026-05-14 Codex review P1 修复：auto-lifecycle 只能在协调者角色
    // （standalone / scheduler）跑。executor 是 worker 节点，集群共享 state
    // 时若每个 executor 都扫全部项目跑 auto-stop/publish，会把别的 executor
    // 拥有的分支也标 idle/cold（executor 侧 registry 没有 master 条目，
    // stopBranch 还会 fallback 到本地停）。lifecycle 决策必须集中在协调者。
    if (config.mode !== 'executor') {
      autoLifecycleService.start();
    } else {
      console.log('[auto-lifecycle] skipped on executor node (lifecycle decisions are coordinator-only)');
    }
    startAutoRestartLoop();
    // 2026-05-28:infra 容器 flap 熔断守卫。每 60s 扫 RestartCount,5 分钟内
    // delta ≥ 5 → 自动 docker stop 打破 unless-stopped 循环。openvisual minio
    // 缺 cmd 灾难的根因防御。standalone / scheduler 角色启用,executor 跳过。
    if (config.mode !== 'executor') {
      infraFlapWatchdog.start();
      infraLifecycleWatcher.start();
    }
    // 2026-07-15:孤儿容器收割器。删除的项目/分支残留的 cds-managed 容器
    //（state 中无 owner）定期停掉——单日取证 68 个孤儿 app 容器 + 用户报告的
    // 已删项目 infra 容器仍在跑。启动 2 分钟后首扫（让 startup reconcile 先
    // 收敛 state），此后每小时一轮。详见 services/orphan-container-reaper.ts。
    if (config.mode !== 'executor' && isOrphanReaperEnabled()) {
      const runOrphanSweep = platformTasks.track({ id: 'orphan-reaper', name: '无主容器清理', group: '清理',
        intervalMs: 60 * 60_000, firstDelayMs: 2 * 60_000 }, () => {
        return sweepOrphanCdsContainers({
          shell,
          state: stateService,
          eventLog: activeServerEventLogStore,
          instanceId: computeCdsInstanceId(config.repoRoot),
          mayRetireApp: isPreviewInstance() ? undefined : (app) => {
            const deletion = stateService.findRemovedBranchByIdentifier(app.branchId);
            if (deletion?.branchId !== app.branchId || deletion.projectId !== app.projectId
              || !(Date.parse(app.createdAt) < Date.parse(deletion.removedAt)) || stateService.getBranch(app.branchId)) return false;
            if (stateService.getAllBranches().some(branch => Object.values(branch.services || {}).some(service => service.containerName === app.name)
              || Object.values(branch.replicaSets || {}).some(set => set.members.some(member => member.containerName === app.name)))) return false;
            if (stateService.getDeploymentRuns({ branchId: app.branchId }).some(run => !DEPLOYMENT_RUN_TERMINAL_STATUSES.has(run.status))
              || stateService.getDeploymentIntents().some(intent => intent.request.branchId === app.branchId)
              || stateService.getReleaseBatches().some(batch => batch.branchId === app.branchId)) return false;
            const references = new Set(app.imageReferences);
            return !stateService.getDeploymentVersions().some(version =>
              Object.values(version.profiles || {}).some(profile => !!profile.artifactImage && references.has(profile.artifactImage)));
          },
        }).then((result) => {
          if (result.skippedReason) {
            console.log(`[orphan-reaper] 本轮跳过: ${result.skippedReason}`);
            platformTasks.report('orphan-reaper', 'success', `本轮跳过：${result.skippedReason}`);
            return;
          }
          const stopped = result.actions.filter((a) => a.action === 'stopped');
          const retired = result.actions.filter((a) => a.action === 'retired');
          const failed = result.actions.filter((a) => a.action === 'stop-failed');
          platformTasks.report('orphan-reaper', failed.length ? 'attention' : 'success',
            result.actions.length ? `停止 ${stopped.length} 个，退役 ${retired.length} 个，失败 ${failed.length} 个` : '没有无主容器');
          if (stopped.length || retired.length || failed.length) {
            console.warn(
              `[orphan-reaper] 孤儿容器处置: 已停止 ${stopped.length} 个` +
              (retired.length ? `, 已退役 ${retired.length} 个` : '') +
              (failed.length ? `, 失败 ${failed.length} 个` : '') +
              ` (共发现 ${result.actions.length} 个孤儿)`,
            );
          }
        }).catch((err) => {
          console.warn(`[orphan-reaper] sweep 异常: ${(err as Error).message}`);
          platformTasks.report('orphan-reaper', 'failed', (err as Error).message);
        });
      });
      orphanReaperTimers.push(setTimeout(() => { void runOrphanSweep(); }, 2 * 60_000));
      const interval = setInterval(() => { void runOrphanSweep(); }, 60 * 60_000);
      interval.unref?.();
      orphanReaperTimers.push(interval);
    }
  }
  function stopBackgroundServices(): void {
    for (const t of orphanReaperTimers.splice(0)) clearTimeout(t as NodeJS.Timeout);
    void dockerEventMonitor.stop().catch(() => console.warn('[observation] 容器事件清理未确认。'));
    void systemLogMonitor.stop().catch(() => console.warn('[observation] 系统日志清理未确认。'));
    schedulerService.stop();
    janitorService.stop();
    autoLifecycleService.stop();
    stopAutoRestartLoop();
    infraFlapWatchdog.stop();
    void infraLifecycleWatcher.stop().catch(() => console.warn('[observation] 基础设施事件清理未确认。'));
    previewCacheSync?.stop();
    forwarderRoutePublisher?.stop();
    previewCanaryService?.stop();
  }

  startBackgroundServices();
})();

// Shut the scheduler/janitor down cleanly on process exit so background timers
// don't keep running orphaned.
// P4 Part 18 (D.2): graceful shutdown — flush the mongo write-behind
// chain before exit so the last few state mutations don't get lost
// sitting in the flush queue. Best-effort with a 3-second ceiling to
// avoid hanging the process if mongo is already unreachable.
//
// graceful-shutdown 接 SSE drain + worker abort + mongo flush。
// 本函数做 scheduler/janitor.stop() + mongo close 收尾。
async function closeHttpServerForShutdown(server: http.Server | null, label: string): Promise<void> {
  if (!server || !server.listening) return;
  try {
    await Promise.race([
      new Promise<void>((resolve) => server.close(() => resolve())),
      new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ]);
    console.log(`[shutdown] ${label} listener closed`);
  } catch (err) {
    console.warn(`[shutdown] ${label} listener close failed: ${(err as Error).message}`);
  }
}

async function shutdown(signal: string): Promise<void> {
  if (shutdownInProgress) return;
  shutdownInProgress = true;
  console.log(`[shutdown] received ${signal}, stopping services...`);
  app.locals.stopAcceptanceLeaseReaper?.();
  branchOperationCoordinator.interruptAll(`CDS process is shutting down (${signal})`, 'process.shutdown', { normalShutdown: true });
  // 已禁止新部署。尽早释放长日志/事件的空闲进程与内存，实际资源确认
  // 继续使用保留的operation/observation执行器及原来的清理期限。
  const logReadersShutdown = Promise.all([
    userLogHub.close().catch(() => console.warn('[shutdown] 用户日志清理未确认；继续关键状态保存。'))
      .then(() => userLogStreams.close()).catch(() => console.warn('[shutdown] 用户日志执行槽清理未确认；继续关键状态保存。')),
    eventStreams.close().catch(() => console.warn('[shutdown] 事件执行槽清理未确认；继续关键状态保存。')),
    startupStreams.close().catch(() => console.warn('[observation] 启动日志执行器清理未确认；继续关键状态保存。')),
  ]);
  // Stop capability producers immediately, while observation and reserved cleanup
  // slots remain available; cancelling a CLI alone cannot revoke daemon creation.
  const resourceShutdown = Promise.allSettled([...resourceShutdownTasks].map(close => close()));
  stateCapacity?.stop();
  if (masterMemoryMonitor) clearInterval(masterMemoryMonitor);
  if (buildGateWatchdog) clearInterval(buildGateWatchdog);
  if (artifactReceiptTimer) clearInterval(artifactReceiptTimer);
  if (staleDeployDispatchReconciler) clearInterval(staleDeployDispatchReconciler);
  if (infraExposureAudit) clearInterval(infraExposureAudit);
  infraAutoBackup?.stop();
  stopBackupRetention?.();
  stopAcceptanceRetention?.();
  stopImageCacheRetention?.();
  stopImagePullRecovery?.();
  clearInterval(deploymentMemoryReconciler);
  deploymentPhaseBudget.setRecoveredMemoryPressureHandler(undefined);
  clearInterval(rotationRecoveryCleanup);
  if (externalPortAuditWatchdog) clearInterval(externalPortAuditWatchdog);
  if (infrastructureHealthWatchdog) clearInterval(infrastructureHealthWatchdog);
  await Promise.all([dockerEventMonitor.stop(), infraLifecycleWatcher.stop()]).catch(() => console.warn('[shutdown] 容器事件清理未确认；继续关键状态保存。'));
  await systemLogMonitor.stop().catch(() => console.warn('[shutdown] 系统日志清理未确认；继续关键状态保存。'));
  schedulerService.stop();
  janitorService.stop();
  previewCacheSync?.stop();
  forwarderRoutePublisher?.stop();
  previewCanaryService?.stop();
  // 2026-05-14 Cursor Bugbot Medium 修复：shutdown() 直接逐个 stop，
  // 漏了 autoLifecycleService.stop()（stopBackgroundServices 里有，但
  // 信号处理走的是本函数）。否则 graceful shutdown 期间 auto-lifecycle
  // 的 setInterval 还在跑，可能在 mongo flush/close 时触发停容器/重部署。
  autoLifecycleService.stop();
  try {
    const pendingWritesPath = path.join(config.repoRoot, 'cds', '.cds', 'pending-writes.json');
    const snap = await gracefulShutdownController.runShutdown({
      signal: signal === 'SIGTERM' ? 'SIGTERM' : signal === 'SIGINT' ? 'SIGINT' : 'manual',
      httpServer: dashboardHttpServer ?? undefined,
      pendingWritesPath,
      onForceKill: (s) => console.error('[shutdown] forced kill snapshot:', JSON.stringify(s)),
    });
    console.log(
      `[shutdown] drain done sse=${snap.sseClosed} runs=${snap.runsCompleted} interrupted=${snap.runsInterrupted.length} forced=${snap.forcedKill} duration=${snap.durationMs}ms`,
    );
  } catch (err) {
    console.warn(`[shutdown] graceful drain failed: ${(err as Error).message}`);
  }
  await closeHttpServerForShutdown(workerHttpServer, 'worker');
  await logReadersShutdown;
  await journalStreams.close().catch(() => console.warn('[shutdown] 系统日志执行槽清理未确认；继续关键状态保存。'));
  const resourceShutdownResults = await resourceShutdown;
  const changesPending = (await productionChanges?.close()) === false;
  if (changesPending) console.warn('[shutdown] 正式变更日志没有全部写入，请按发布单核查。');
  const resourceCleanupUnconfirmed = changesPending || resourceShutdownResults.some(result => result.status === 'rejected');
  if (resourceCleanupUnconfirmed) console.warn('[shutdown] 能力探针资源收尾未确认；本次退出不会报告成功。');
  await localShell.close().catch(() => {
    console.warn('[shutdown] 观测进程清理尚未确认；继续保存关键状态。');
  });
  await operationShell.close().catch(() => {
    console.warn('[shutdown] 操作执行进程清理尚未确认；继续保存关键状态。');
  });
  // JSON 存储模式的 save() 是去抖异步落盘（2026-07-09），退出前必须 flush，
  // 否则最后一个 tick 的改动会丢。mongo 系 store 在下方 activeMongoHandle
  // 分支里 flush，这里只兜 json（duck-typing，不依赖具体类）。
  try {
    const store = stateService.getBackingStore();
    if (store.kind === 'json' && 'flush' in store && typeof (store as { flush?: unknown }).flush === 'function') {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('json state flush timeout')), 3000),
      );
      await Promise.race([(store as unknown as { flush(): Promise<void> }).flush(), timeout]);
      console.log('[shutdown] json state flushed');
    }
  } catch (err) {
    console.warn(`[shutdown] json state flush failed: ${(err as Error).message}`);
  }
  if (activeMongoHandle) {
    try {
      const timeout = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('shutdown flush timeout')), 3000),
      );
      await Promise.race([
        (async () => {
          const store = stateService.getBackingStore();
          if ((store.kind === 'mongo' || store.kind === 'mongo-split') && 'flush' in store && typeof (store as any).flush === 'function') {
            await (store as any).flush();
          }
          await activeMongoHandle!.close();
        })(),
        timeout,
      ]);
      console.log('[shutdown] mongo flushed + closed');
    } catch (err) {
      console.warn(`[shutdown] mongo teardown failed: ${(err as Error).message}`);
    }
  }
  await agentActivityStore.close().catch(err => console.warn(`[shutdown] agent activity teardown failed: ${(err as Error).message}`));
  if (activeHttpLogStore) {
    try {
      await activeHttpLogStore.close();
      console.log('[shutdown] http log store flushed + closed');
    } catch (err) {
      console.warn(`[shutdown] http log store teardown failed: ${(err as Error).message}`);
    }
  }
  if (activeServerEventLogStore) {
    try {
      await activeServerEventLogStore.flush?.();
      await localServerEventLogStore?.close();
      console.log('[shutdown] server event log store flushed + closed');
    } catch (err) {
      console.warn(`[shutdown] server event log store teardown failed: ${(err as Error).message}`);
    }
  }
  process.exit(signal === 'SIGINT' ? 130 : resourceCleanupUnconfirmed ? 1 : 0);
}
process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
process.on('SIGINT', () => { void shutdown('SIGINT'); });

// Configure proxy: resolve branch slug → upstream URL
proxyService.setResolveUpstream((branchId, profileId) => {
  return resolveBranchUpstream(stateService.getBranch(branchId), profileId);
});

// ── Web access tracking (throttled: max 1 event per branch per 2s) ──
const webAccessThrottle = new Map<string, number>();
proxyService.setOnAccess((branchId, method, reqPath, status, duration, profileId) => {
  const now = Date.now();
  const lastSent = webAccessThrottle.get(branchId) || 0;
  if (now - lastSent < 2000) return; // throttle: 1 event per 2 seconds per branch
  webAccessThrottle.set(branchId, now);

  const branchTags = stateService.getBranch(branchId)?.tags ?? [];
  const event: ActivityEvent = {
    id: nextActivitySeq(),
    ts: new Date().toISOString(),
    method,
    path: redactHostedSitePreviewLog(reqPath),
    status,
    duration,
    type: 'web',
    source: 'user',
    branchId,
    branchTags: branchTags.length ? branchTags : undefined,
    profileId,
  };
  broadcastActivity(event);
});

// ── Build lock for race conditions ──
// Concurrent requests for the same branch wait for the first build to finish.
const buildLocks = new Map<string, { promise: Promise<void>; listeners: http.ServerResponse[] }>();

// ── Unroutable preview friendly page ──
/**
 * Rendered when a preview subdomain has no routable app service. That can mean
 * a deleted branch, but more often it means CDS has not created/deployed the
 * branch record yet. Do not lead with "deleted"; it makes operators think CDS
 * removed their GitHub branch even when the remote branch still exists.
 * See .claude/rules/cds-auto-deploy.md (no-blank-wait principle).
 */
interface BranchGoneLivePreview {
  slug: string;
  branch: string;
  previewSlug: string;
  url: string | null;
  matchPercent: number;
}

function buildBranchGonePageHtml(slug: string, opts: { dashboardUrl?: string; mainDomain?: string; liveBranches?: BranchGoneLivePreview[] }): string {
  const escape = (s: string): string => s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
  const live = (opts.liveBranches || []).slice(0, 8);
  const liveHtml = live.length > 0
    ? `<div class="section-title">最匹配可用预览（${live.length}）</div><div class="live-list">${live.map(b => {
        const safe = escape(b.previewSlug || b.slug);
        const branch = escape(b.branch || b.slug);
        const score = `${Math.max(0, Math.min(100, b.matchPercent || 0))}%`;
        const content = `<span class="live-main"><span class="live-host">${safe}</span><span class="live-branch">${branch}</span></span><span class="match-badge">匹配 ${score}</span>`;
        return b.url
          ? `<a class="live-item" href="${escape(b.url)}">${content}</a>`
          : `<div class="live-item disabled">${content}</div>`;
      }).join('')}</div>`
    : '';
  const dashHtml = opts.dashboardUrl
    ? `<a class="btn primary" href="${escape(opts.dashboardUrl)}">返回 CDS 控制台</a>`
    : '';
  const redirectScript = opts.dashboardUrl
    ? `<script>setTimeout(function(){location.href=${JSON.stringify(opts.dashboardUrl)}},15000)</script>`
    : '';

  return `<!DOCTYPE html>
<html lang="zh"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>预览未部署 — ${escape(slug)}</title>
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1117;color:#c9d1d9;display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px}
.card{max-width:520px;width:100%;padding:32px;background:#161b22;border:1px solid #30363d;border-radius:12px;text-align:center}
h2{font-size:18px;font-weight:600;color:#f0f6fc;margin-bottom:8px}
.branch{font-family:ui-monospace,SFMono-Regular,monospace;font-size:13px;color:#f85149;background:#2a0d11;border:1px solid #5a1d1d;padding:4px 10px;border-radius:4px;margin-bottom:16px;display:inline-block;word-break:break-all}
.desc{font-size:13px;color:#8b949e;line-height:1.6;margin-bottom:20px}
.section-title{font-size:12px;color:#8b949e;text-align:left;margin-bottom:8px;text-transform:uppercase;letter-spacing:.5px}
.live-list{display:flex;flex-direction:column;gap:4px;margin-bottom:20px;text-align:left}
.live-item{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 12px;background:#0d1117;border:1px solid #21262d;border-radius:6px;color:#58a6ff;font-size:13px;font-family:ui-monospace,monospace;text-decoration:none;transition:border-color .15s}
.live-item:hover{border-color:#58a6ff}
.live-item.disabled{color:#6e7681;cursor:not-allowed}
.live-main{min-width:0;display:flex;flex-direction:column;gap:2px}
.live-host{overflow:hidden;text-overflow:ellipsis}
.live-branch{font-size:11px;color:#8b949e;overflow:hidden;text-overflow:ellipsis}
.match-badge{flex:0 0 auto;font-size:11px;color:#7ee787;background:rgba(35,134,54,.14);border:1px solid rgba(46,160,67,.35);border-radius:999px;padding:2px 8px}
.btn{display:inline-block;padding:8px 16px;border-radius:6px;text-decoration:none;font-size:13px;border:1px solid #30363d;color:#c9d1d9;background:#21262d;transition:background .15s}
.btn:hover{background:#30363d}
.btn.primary{background:#238636;border-color:#238636;color:#fff}
.btn.primary:hover{background:#2ea043}
.hint{font-size:11px;color:#6e7681;margin-top:16px}
</style>
</head><body>
<div class="card">
  <h2>预览未部署</h2>
  <div class="branch">${escape(slug)}</div>
  <div class="desc">
    CDS 没有找到这个预览域名对应的可运行服务。常见原因是分支尚未在 CDS 创建、尚未部署，或已被显式停止。<br>
    这不代表 GitHub 分支已被 CDS 删除。请回到控制台手动部署该分支，或选择下方可用预览。
  </div>
  ${liveHtml}
  ${dashHtml}
  ${opts.dashboardUrl ? '<div class="hint">15 秒后自动返回控制台</div>' : ''}
</div>
${redirectScript}
</body></html>`;
}

// ── 过期分支预览页：已合并 / 已放弃 两种中间页 ──
//
// 分支被 PR 合并或关闭后会被删除，原先一律落到「启动失败」页。这里按墓碑
// （BranchTombstone.reason）分流成两种更明确的中间页：
//   merged    → 「已合并到主分支」+ 主按钮切换到主分支预览
//   abandoned → 「分支已放弃」+ 跳 PR/commit
// 两页沿用 transit/waiting 页同款 shapeGridBg 动效网格背景，并走暖色双主题
// token（白天浅底深字，遵守 cds-theme-tokens.md 禁暗色背景规则）。

/** 暖色双主题 token（:root 暗黑默认 + prefers-color-scheme:light 翻浅色）。 */
const REMOVED_BRANCH_THEME_CSS = `:root{--bg-page:#0d1117;--bg-card:#161b22;--bg-elevated:#21262d;--border:#30363d;--border-subtle:#21262d;--text-primary:#f0f6fc;--text-secondary:#c9d1d9;--text-muted:#8b949e;--accent:#58a6ff;--accent-bg:rgba(88,166,255,.14);--success:#3fb950;--success-bg:rgba(63,185,80,.14);--shadow-card:0 24px 70px rgba(0,0,0,.45)}
@media(prefers-color-scheme:light){:root{--bg-page:#f4efe9;--bg-card:#ffffff;--bg-elevated:#f1eae4;--border:#d8cfc6;--border-subtle:#e6ddd3;--text-primary:#2a1f19;--text-secondary:#3f3128;--text-muted:#7a6a5e;--accent:#1f6feb;--accent-bg:rgba(31,111,235,.10);--success:#1a7f37;--success-bg:rgba(26,127,55,.10);--shadow-card:0 16px 50px rgba(43,33,28,.12)}}`;

/** 动效网格背景脚本（与 transit 页同款 shapeGridBg；stroke 用中性灰，双主题都可见）。 */
const REMOVED_BRANCH_GRID_SCRIPT = `(function(){var canvas=document.getElementById('shapeGridBg');if(!canvas)return;var ctx=canvas.getContext('2d');if(!ctx)return;var offset={x:0,y:0};var size=42;var reduced=window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches;function resize(){var d=Math.min(window.devicePixelRatio||1,2);canvas.width=Math.max(1,Math.floor(window.innerWidth*d));canvas.height=Math.max(1,Math.floor(window.innerHeight*d));canvas.style.width='100%';canvas.style.height='100%';ctx.setTransform(d,0,0,d,0,0);}function draw(){var w=window.innerWidth,h=window.innerHeight;ctx.clearRect(0,0,w,h);if(!reduced){offset.x=(offset.x-.14+size)%size;offset.y=(offset.y-.14+size)%size;}var ox=((offset.x%size)+size)%size;var oy=((offset.y%size)+size)%size;ctx.strokeStyle='rgba(125,130,145,.12)';ctx.lineWidth=1;for(var x=-size+ox;x<w+size;x+=size){for(var y=-size+oy;y<h+size;y+=size){ctx.strokeRect(x,y,size,size);}}requestAnimationFrame(draw);}resize();window.addEventListener('resize',resize);requestAnimationFrame(draw);}());`;

function escapeRemovedBranchHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => {
    switch (c) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      default: return '&#39;';
    }
  });
}

/** 过期分支页公共 CSS（卡片 + 按钮 + 网格背景，全部走 token，双主题）。 */
const REMOVED_BRANCH_BASE_CSS = `${REMOVED_BRANCH_THEME_CSS}
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:var(--bg-page);color:var(--text-secondary);display:flex;align-items:center;justify-content:center;min-height:100vh;padding:20px;overflow:hidden}
.shape-grid-bg{position:fixed;inset:0;width:100%;height:100%;border:0;display:block;pointer-events:none;opacity:.5}
.shape-grid-vignette{position:fixed;inset:0;pointer-events:none;background:radial-gradient(900px 620px at 28% 16%,var(--accent-bg),transparent 60%)}
.card{position:relative;z-index:1;max-width:540px;width:100%;padding:34px 34px 30px;background:var(--bg-card);border:1px solid var(--border);border-radius:18px;box-shadow:var(--shadow-card);text-align:center}
.badge{width:54px;height:54px;margin:0 auto 18px;border-radius:14px;display:flex;align-items:center;justify-content:center}
.badge svg{width:28px;height:28px}
.badge.merged{background:var(--success-bg);color:var(--success)}
.badge.abandoned{background:var(--accent-bg);color:var(--text-muted)}
h1{font-size:22px;font-weight:700;color:var(--text-primary);letter-spacing:.2px;margin-bottom:10px;line-height:1.3}
.branch-chip{display:inline-flex;align-items:center;gap:6px;font-family:ui-monospace,SFMono-Regular,monospace;font-size:12px;color:var(--text-secondary);background:var(--bg-elevated);border:1px solid var(--border-subtle);padding:5px 11px;border-radius:99px;margin-bottom:16px;word-break:break-all}
.desc{font-size:14px;color:var(--text-muted);line-height:1.7;margin-bottom:24px}
.desc strong{color:var(--text-secondary);font-weight:600}
.actions{display:flex;flex-direction:column;gap:10px}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:8px;padding:12px 18px;border-radius:10px;text-decoration:none;font-size:14px;font-weight:600;border:1px solid var(--border);color:var(--text-secondary);background:var(--bg-elevated);transition:filter .15s,transform .05s,border-color .15s}
.btn:hover{border-color:var(--accent)}
.btn:active{transform:scale(.985)}
.btn.primary{background:var(--accent);border-color:var(--accent);color:#fff}
.btn.primary:hover{filter:brightness(1.08)}
.hint{font-size:12px;color:var(--text-muted);margin-top:18px;line-height:1.6}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important}}`;

const MERGE_ICON_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M5 3.25a.75.75 0 11-1.5 0 .75.75 0 011.5 0zm0 2.122a2.25 2.25 0 10-1.5 0v.878A2.25 2.25 0 005.75 8.5h1.5v2.128a2.251 2.251 0 101.5 0V8.5h1.5a2.25 2.25 0 002.25-2.25v-.878a2.25 2.25 0 10-1.5 0v.878a.75.75 0 01-.75.75h-4.5A.75.75 0 015 6.25v-.878zm3.75 7.378a.75.75 0 11-1.5 0 .75.75 0 011.5 0zm3-8.75a.75.75 0 100-1.5.75.75 0 000 1.5z"/></svg>';
const ARCHIVE_ICON_SVG = '<svg viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><path d="M1.75 2.5A1.75 1.75 0 000 4.25v1.5C0 6.44.41 7.03 1 7.35v6.4c0 .966.784 1.75 1.75 1.75h10.5A1.75 1.75 0 0015 13.75v-6.4c.59-.32 1-.91 1-1.6v-1.5a1.75 1.75 0 00-1.75-1.75H1.75zM2.5 7.5h11v6.25a.25.25 0 01-.25.25H2.75a.25.25 0 01-.25-.25V7.5zm-1-3.25a.25.25 0 01.25-.25h12.5a.25.25 0 01.25.25v1.5a.25.25 0 01-.25.25H1.75a.25.25 0 01-.25-.25v-1.5zM6 9.75A.75.75 0 016.75 9h2.5a.75.75 0 010 1.5h-2.5A.75.75 0 016 9.75z"/></svg>';

/**
 * 「已合并到主分支」中间页：告知分支已合并、预览已下线，主按钮切换到主分支预览。
 * 用户点按钮跳转（按需求不做自动跳转，避免"莫名其妙跳走"的预期失控）。
 */
function buildBranchMergedPageHtml(opts: {
  branch: string;
  mainBranch: string | null;
  mainPreviewUrl: string | null;
  prNumber?: number;
  prUrl?: string;
  dashboardUrl?: string;
}): string {
  const branch = escapeRemovedBranchHtml(opts.branch || '');
  const mainBranch = escapeRemovedBranchHtml(opts.mainBranch || '主分支');
  const prLabel = opts.prNumber ? `PR #${opts.prNumber}` : 'PR';
  const primaryBtn = opts.mainPreviewUrl
    ? `<a class="btn primary" href="${escapeRemovedBranchHtml(opts.mainPreviewUrl)}">切换到主分支预览 →</a>`
    : (opts.dashboardUrl ? `<a class="btn primary" href="${escapeRemovedBranchHtml(opts.dashboardUrl)}">返回 CDS 控制台 →</a>` : '');
  const prBtn = opts.prUrl ? `<a class="btn" href="${escapeRemovedBranchHtml(opts.prUrl)}">查看 ${prLabel}</a>` : '';
  const dashBtn = opts.dashboardUrl && opts.mainPreviewUrl
    ? `<a class="btn" href="${escapeRemovedBranchHtml(opts.dashboardUrl)}">CDS 控制台</a>` : '';
  return `<!DOCTYPE html>
<html lang="zh"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>分支已合并到主分支 — ${branch}</title>
<style>${REMOVED_BRANCH_BASE_CSS}</style>
</head><body>
<canvas class="shape-grid-bg" id="shapeGridBg" aria-hidden="true"></canvas>
<div class="shape-grid-vignette" aria-hidden="true"></div>
<div class="card">
  <div class="badge merged">${MERGE_ICON_SVG}</div>
  <h1>分支已合并到主分支</h1>
  <div class="branch-chip">${branch}</div>
  <div class="desc">
    该分支的 ${prLabel} 已合并进 <strong>${mainBranch}</strong>，预览环境已下线。<br>
    主分支预览始终是最新的，点下面切换过去继续验收。
  </div>
  <div class="actions">
    ${primaryBtn}
    ${prBtn}
    ${dashBtn}
  </div>
  ${opts.mainPreviewUrl ? '' : '<div class="hint">未能解析主分支预览地址，请从 CDS 控制台进入主分支。</div>'}
</div>
<script>${REMOVED_BRANCH_GRID_SCRIPT}</script>
</body></html>`;
}

/**
 * 「分支已放弃」中间页：PR 关闭未合并 / 分支被直接删除，预览不可恢复，跳 PR/commit。
 * 后续打磨（commit 直链、可用分支推荐等）记入 doc/debt.cds-removed-branch-pages.md。
 */
function buildBranchAbandonedPageHtml(opts: {
  branch: string;
  prNumber?: number;
  prUrl?: string;
  dashboardUrl?: string;
}): string {
  const branch = escapeRemovedBranchHtml(opts.branch || '');
  const prLabel = opts.prNumber ? `PR #${opts.prNumber}` : null;
  const prBtn = opts.prUrl
    ? `<a class="btn primary" href="${escapeRemovedBranchHtml(opts.prUrl)}">查看${prLabel ? ` ${prLabel}` : ' PR'} →</a>` : '';
  const dashBtn = opts.dashboardUrl
    ? `<a class="btn" href="${escapeRemovedBranchHtml(opts.dashboardUrl)}">返回 CDS 控制台</a>` : '';
  return `<!DOCTYPE html>
<html lang="zh"><head>
<meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>分支已放弃 — ${branch}</title>
<style>${REMOVED_BRANCH_BASE_CSS}</style>
</head><body>
<canvas class="shape-grid-bg" id="shapeGridBg" aria-hidden="true"></canvas>
<div class="shape-grid-vignette" aria-hidden="true"></div>
<div class="card">
  <div class="badge abandoned">${ARCHIVE_ICON_SVG}</div>
  <h1>分支已放弃</h1>
  <div class="branch-chip">${branch}</div>
  <div class="desc">
    该分支${prLabel ? `的 ${prLabel}` : ''}已关闭但未合并，预览环境已删除且<strong>不可恢复</strong>。<br>
    需要回看改动内容可前往对应的 PR。
  </div>
  <div class="actions">
    ${prBtn}
    ${dashBtn}
  </div>
</div>
<script>${REMOVED_BRANCH_GRID_SCRIPT}</script>
</body></html>`;
}

// buildTransitPageHtml（未构建分支的全屏过渡页）已于 2026-07-09 删除：全仓零调用点的
// 死代码（已被 React PreviewPreparingPage / preview-canary 流程取代）。历史实现见 git
// 记录；等待页 SSOT 见 src/loading-pages/index.ts（https://github.com/inernoro/prd_agent/blob/853023509128fb785541408fd88591db860ce9bf/doc/debt.cds.md「CDS Loading Pages」 D2）。

// Helper: collect currently-running preview branches + build their public
// URLs so the "branch gone" page can offer live alternatives to jump to.
// Derive the preview host ("foo.example.com" → "example.com") so links work
// under any configured root domain without hardcoding.
function derivePreviewHost(host: string): string | null {
  const rootDomains = config.rootDomains || (config.previewDomain ? [config.previewDomain] : []);
  const hostLower = host.split(':')[0].toLowerCase();
  for (const rd of rootDomains) {
    const s = `.${rd.toLowerCase()}`;
    if (hostLower.endsWith(s)) return rd.toLowerCase();
  }
  return null;
}

function liveBranchesForGonePage(host: string, targetSlug: string): BranchGoneLivePreview[] {
  const state = stateService.getState();
  const previewHost = derivePreviewHost(host);
  // 走 buildPreviewUrl 全栈唯一入口，列出来的链接和 PR 评论 / settings preview
  // 输出格式一致（v3 = tail-prefix-projectSlug）。
  const out: BranchGoneLivePreview[] = [];
  for (const [slug, b] of Object.entries(state.branches)) {
    if (b.status !== 'running' && b.status !== 'starting') continue;
    let url: string | null = null;
    let previewSlug = slug;
    if (previewHost && b.branch) {
      const project = b.projectId ? stateService.getProject(b.projectId) : undefined;
      const built = buildPreviewUrlForProject(previewHost, b.branch, project, b.projectId);
      if (built.previewSlug) previewSlug = built.previewSlug;
      if (built.url) url = built.url;
    }
    out.push({
      slug,
      branch: b.branch || slug,
      previewSlug,
      url,
      matchPercent: previewSlugMatchPercent(targetSlug, previewSlug, b.branch || slug),
    });
  }
  // Match first; recency breaks ties so users see the likeliest replacement.
  out.sort((a, b) => {
    if (b.matchPercent !== a.matchPercent) return b.matchPercent - a.matchPercent;
    const ba = state.branches[a.slug]?.lastAccessedAt || '';
    const bb = state.branches[b.slug]?.lastAccessedAt || '';
    return bb.localeCompare(ba);
  });
  return out;
}

// Serve the friendly "branch is gone" page. Returns HTTP 404 + HTML so
// browsers render the body, search engines don't index, and Cloudflare
// won't treat it as a long-lived 200 to cache.
function serveBranchGonePage(slug: string, req: http.IncomingMessage, res: http.ServerResponse): void {
  const host = req.headers.host || '';
  const dashboardDomain = config.dashboardDomain || config.mainDomain || null;
  const dashboardUrl = dashboardDomain ? `https://${dashboardDomain}` : undefined;
  const noCache = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache, no-store, must-revalidate',
  };

  // 先查分支墓碑：PR 合并/关闭后分支被删，按原因分流到「已合并」/「已放弃」中间页，
  // 而不是一律落「启动失败」。墓碑由 github-webhook 在 PR closed / 分支删除时落库。
  // 用 findRemovedBranchByIdentifier：主键 previewSlug 未命中时兜底匹配 branchId / 别名，
  // 否则自定义子域别名访问永远落不到分流页（Bugbot）。
  const tombstone = stateService.findRemovedBranchByIdentifier(slug);
  if (tombstone) {
    if (tombstone.reason === 'merged') {
      // baseRef = PR 实际合并进的目标分支（可能不是项目默认分支，如合并进 develop）。
      // 优先用它，defaultBranch 仅作兜底，避免对非默认目标错误显示「合并进 main」+ main 预览链接。
      const mainBranch = tombstone.baseRef || tombstone.defaultBranch || null;
      const previewHost = derivePreviewHost(host);
      let mainPreviewUrl: string | null = null;
      if (previewHost && mainBranch) {
        const project = tombstone.projectId ? stateService.getProject(tombstone.projectId) : undefined;
        const built = buildPreviewUrlForProject(previewHost, mainBranch, project, tombstone.projectId);
        if (built.url) mainPreviewUrl = built.url;
      }
      res.writeHead(404, noCache);
      res.end(buildBranchMergedPageHtml({
        branch: tombstone.branch,
        mainBranch,
        mainPreviewUrl,
        prNumber: tombstone.prNumber,
        prUrl: tombstone.prUrl,
        dashboardUrl,
      }));
      return;
    }
    // reason === 'abandoned'
    res.writeHead(404, noCache);
    res.end(buildBranchAbandonedPageHtml({
      branch: tombstone.branch,
      prNumber: tombstone.prNumber,
      prUrl: tombstone.prUrl,
      dashboardUrl,
    }));
    return;
  }

  const live = isPublicPreviewDiscoveryEnabled()
    ? liveBranchesForGonePage(host, slug)
    : [];
  const html = buildBranchGonePageHtml(slug, { dashboardUrl, mainDomain: config.mainDomain, liveBranches: live });
  res.writeHead(404, noCache);
  res.end(html);
}

// 停止但未删除的 PR 分支（仓库不自动删合并分支）也要落到合并/放弃页，而非泛化停止页。
// proxy 在 routeToBranch 命中墓碑时调本回调；serveBranchGonePage 内部再按墓碑分流。
proxyService.setOnBranchGone((branchSlug, req, res) => {
  serveBranchGonePage(branchSlug, req, res);
});

// Preview requests must never create worktrees or containers. Containers may only
// be started by webhook dispatch, explicit dashboard deploy, or cdscli.
proxyService.setOnAutoBuild(async (branchSlug, req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const isSSE = url.searchParams.get('sse') === '1';
  const message = `预览访问不会自动启动容器。分支 "${branchSlug}" 只能通过 webhook、手动部署或 cdscli 启动。`;

  activeServerEventLogStore?.record({
    category: 'container',
    severity: 'warn',
    source: 'proxy-auto-build',
    action: 'app.auto-build.blocked.disabled',
    message,
    branchId: branchSlug,
    details: {
      requestedSlug: branchSlug,
      host: req.headers.host || null,
      url: req.url || null,
      sse: isSSE,
      reason: 'preview-auto-build-disabled',
    },
  });

  if (!isSSE) {
    serveBranchGonePage(branchSlug, req, res);
    return;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(`event: error\ndata: ${JSON.stringify({ code: 'preview_auto_build_disabled', message })}\n\n`);
  res.end();
});

// ── Executor registry (needed BEFORE createServer so the branch router's
// deploy handler can dispatch to remote executors). Also used below by the
// scheduler and cluster routers. One shared instance. ──
//
// We create it here (not in the scheduler-mode block like before) because
// the branch deploy handler is part of createServer's routing and needs to
// check registry state on every /api/branches/:id/deploy call. Standalone
// deployments without remote executors still work — the registry just
// reports the embedded master and resolveDeployTarget returns null.
const registry = new ExecutorRegistry(stateService);
registry.startHealthChecks();
registry.registerEmbeddedMaster(config.masterPort);

// 运维健康自检（观测性，避免性能事故静默复发）：每 5 分钟检查「会拖垮 CDS 的
// 系统性信号」——预览调度器被禁用 / 主机过载 / 容器堆积——命中即 console.warn，
// 让日志与左上角 Activity Monitor 都能看到。前端监控弹窗的「运维健康告警」是同一
// 套口径（GET /api/cds-system/perf-health）。本次性能事故根因（调度器被禁用导致
// 容器无限堆积、18 核 load 28）此前完全无告警，本自检即为补这个洞。
function startPerfHealthMonitor(): ReturnType<typeof setInterval> {
  const check = (): void => {
    try {
      const cores = (typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length) || 1;
      const loadPercent = Math.round(((os.loadavg()[0] || 0) / cores) * 100);
      registry.refreshEmbeddedMasterLoad();
      const running = registry.getAll().reduce((s, n) => s + (n.runningContainers ?? n.branches.length), 0);
      const schedDisabled = !schedulerService.isEnabled();
      const problems: string[] = [];
      if (schedDisabled) problems.push('预览调度器已禁用（空闲分支不回收，容器会无限堆积）');
      if (loadPercent >= 100) problems.push(`主机过载 loadPercent=${loadPercent}%`);
      if (running > cores * 2) problems.push(`运行容器 ${running} 超过核数 2 倍`);
      if (problems.length > 0) {
        console.warn(`[perf-health] ${problems.join(' · ')}（详见监控弹窗「运维健康」或 GET /api/cds-system/perf-health）`);
      }
    } catch { /* 自检不致命 */ }
  };
  const timer = setInterval(check, 5 * 60 * 1000);
  timer.unref?.();
  check();
  return timer;
}
startPerfHealthMonitor();

// 极速版「等待 CI 镜像」看门狗（2026-06-24，可观测性补洞）。
//
// 背景：极速版分支 push 后置 ciImageStatus='waiting'，等 GitHub Actions 的
// branch-image.yml 回投 workflow_run.completed 才部署。但若该分支 tree 里没有
// branch-image.yml（从旧 main 切出）、CI 被禁用、或投递丢失，这个 completion
// 永远不来 —— 分支无限期卡在 waiting / idle / lastDeployAt=null，**且无任何记录**，
// 前端旧逻辑还把它误渲染成「容器停止 · 无记录 · 时间未知」（用户 2026-06-24 反馈
// 「莫名其妙停止 / 可观测性有问题」的真因）。
//
// 先对账 GitHub，再分类原因。排队/构建超过15分钟不等于失败；查询不可用仅标状态未知。
// 已失败的历史分支也低频复核；对账结果只补原因，不绕过镜像准入自动部署。
// 真 CI 完成事件晚到时，原 waiting||failed matcher 仍可恢复 ready。
const CI_WAIT_TIMEOUT_MS = (() => {
  const raw = Number(process.env.CDS_CI_WAIT_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : 15 * 60 * 1000;
})();
// 2026-07-23: CI 等待超时也要写回 GitHub。极速版分支 push 后 CDS 只是在等项目
// 自己的 CI 编镜像，从未进入部署路由（ensureOpen 不会跑），此前超时只写 CDS 内部
// 的 ciImageError——GitHub 上该 commit 连 "CDS Deploy" 条目都没有，用户在 PR 上
// 看到的是彻底静默。这里独立构造一个 CheckRunRunner（与 server.ts 内部实例互不
// 干扰，GitHubAppClient 仅是 token 缓存的无状态封装），超时时补一个红灯。
const ciWaitGithubApp = config.githubApp ? new GitHubAppClient({
  appId: config.githubApp.appId, privateKey: config.githubApp.privateKey, appSlug: config.githubApp.appSlug,
}) : undefined;
const ciWaitCheckRunRunner = ciWaitGithubApp
  ? new CheckRunRunner({
      stateService,
      githubApp: ciWaitGithubApp,
      config,
    })
  : undefined;
function startCiWaitWatchdog(): ReturnType<typeof setInterval> {
  let checking = false;
  const lastAttempt = new Map<string, number>();
  const check = async (): Promise<void> => {
    if (checking) return;
    checking = true;
    try {
      const state = stateService.getState();
      const now = Date.now();
      let queried = 0;
      const branches = Object.values(state.branches || {}).sort((a, b) => (lastAttempt.get(a.id) || 0) - (lastAttempt.get(b.id) || 0));
      for (const id of lastAttempt.keys()) if (!state.branches[id]) lastAttempt.delete(id);
      for (const b of branches) {
        if (b.archive || (b.ciImageStatus !== 'waiting' && b.ciImageStatus !== 'failed')) continue;
        // 校验分支**当前**仍是极速版：用户若把部署 override 从 express 切回 dev/static，
        // profile 路由只存 override、不清旧的 ciImageStatus='waiting'，看门狗不该据此把一个
        // 已退出极速版的源码模式分支误判超时翻 failed（Codex P2，与 workflow_run 同口径）。
        const wdProfiles = stateService.getBuildProfilesForProject(b.projectId);
        if (!branchUsesPrebuiltMode(wdProfiles, b)) continue;
        // 不再按 service 状态（活跃/停止）跳过：ciImageStatus='waiting' 只由新 push 写入，是
        // 比残留 service 更新、更权威的信号。一个「在跑旧部署 + 新 push 等新 CI」的极速版分支，
        // 其 running service 属于旧 commit，不代表新 commit 已就绪——若新 CI 永不回来，看门狗
        // 必须照常超时翻 failed 把 ciImageError 浮出来（Codex P2：别因旧 service 在跑而永不超时）。
        // 唯一的跳过条件是上面的「已切回源码模式」（prebuilt 守卫），与前端 precedence 同口径。
        const sinceIso = b.ciWaitingSince || b.lastPushAt;
        const sinceMs = sinceIso ? Date.parse(sinceIso) : Number.NaN;
        if (!Number.isFinite(sinceMs)) continue;
        const waitedMs = now - sinceMs;
        const project = stateService.getProject(b.projectId);
        const repository = project?.githubRepoFullName;
        const installationId = project?.githubInstallationId;
        if (ciWaitGithubApp && repository && installationId && activeServerEventLogStore) {
          const cooldown = b.ciImageStatus === 'waiting' ? 60_000 : 10 * 60_000;
          if (queried >= 6 || now - (lastAttempt.get(b.id) || 0) < cooldown) continue;
          queried++;
          lastAttempt.set(b.id, now);
          const targetSha = b.ciTargetSha;
          const previousStatus = b.ciImageStatus;
          const snapshot = ciDiagnosisSnapshot(b);
          try {
            const patch = await diagnoseCiImage({ repository, branch: b.branch, targetSha: targetSha || '',
              projectId: b.projectId, branchId: b.id,
              authorization: async () => `Bearer ${await ciWaitGithubApp.getInstallationToken(installationId)}`, waitedMs,
              timeoutMs: CI_WAIT_TIMEOUT_MS, audit: activeServerEventLogStore });
            // 网络等待期间可能又 push、切模式、删除，或真正 completion 已到达；绝不覆盖新状态。
            const fresh = stateService.getBranch(b.id);
            const freshProject = fresh && stateService.getProject(fresh.projectId);
            if (!fresh || ciDiagnosisSnapshot(fresh) !== snapshot
              || freshProject?.githubRepoFullName !== repository || freshProject?.githubInstallationId !== installationId
              || !branchUsesPrebuiltMode(stateService.getBuildProfilesForProject(fresh.projectId), fresh)) continue;
            if (patch.ciDiagnosis?.code === 'unknown' && previousStatus === 'failed' && fresh.ciDiagnosis?.code !== 'unknown'
              && fresh.ciWorkflowConclusion !== 'timed_out_no_run' && fresh.ciWorkflowConclusion !== 'status_unknown') continue;
            stateService.updateBranchGithubMeta(b.id, patch);
            stateService.save([{ kind: 'branches', id: b.id }]);
            branchEvents.emitEvent({ type: 'branch.updated', payload: { branchId: b.id, projectId: b.projectId, patch, ts: nowIso() } });
            if (previousStatus === 'waiting' && patch.ciImageStatus === 'failed') {
              void ciWaitCheckRunRunner?.concludeWithoutDeploy(fresh, { conclusion: 'failure',
                title: patch.ciDiagnosis?.title || 'CI image unavailable', summary: patch.ciImageError || '' }).catch(() => {});
            }
          } catch (error) {
            console.warn('[ci-image-diagnosis] GitHub 对账暂不可用:', error instanceof Error ? error.name : 'unknown');
          }
          continue;
        }
        if (b.ciImageStatus !== 'waiting') continue;
        if (waitedMs < CI_WAIT_TIMEOUT_MS) continue;
        const waitedMin = Math.round(waitedMs / 60000);
        const shortSha = (b.ciTargetSha || b.githubCommitSha || '').slice(0, 7);
        const reason = `CI 镜像${shortSha ? ` ${shortSha}` : ''}状态未确认（${waitedMin} 分钟未收到匹配完成回执）。当前无法主动核对 GitHub，请打开 Actions 查看实际状态。`;
        stateService.updateBranchGithubMeta(b.id, {
          ciImageStatus: 'failed',
          ciWorkflowConclusion: 'status_unknown',
          // 清空字段一律用 '' 而非 undefined：/api/branches/stream 的 branch.updated 会
          // 从 state 重新序列化**整个 branch** 下发，BranchList 按 data.branch merge 覆盖旧项；
          // JSON.stringify 丢 undefined 字段 → 客户端 merge 时保留旧值（旧「查看构建」链接/
          // 旧等待时间）。空串可序列化 + falsy，真正清空（Bugbot/Codex P2）。
          ciWaitingSince: '',
          ciImageError: reason,
          // 没有主动查询权限时，保留当前目标已有入口；新 push 已在 dispatcher 清理旧入口。
          ciWorkflowRunUrl: b.ciWorkflowRunUrl || '',
        });
        stateService.save([{ kind: 'branches', id: b.id }]);
        activeServerEventLogStore?.record({
          category: 'container',
          severity: 'warn',
          source: 'ci-wait-watchdog',
          action: 'app.ci-image.wait-timeout',
          message: reason,
          projectId: b.projectId,
          branchId: b.id,
          details: { ciTargetSha: b.ciTargetSha || null, waitedMin, timeoutMs: CI_WAIT_TIMEOUT_MS },
        });
        branchEvents.emitEvent({
          type: 'branch.updated',
          payload: {
            branchId: b.id,
            projectId: b.projectId,
            // patch 仅作语义「本次变了什么」；真正驱动 UI 的是 SSE 层补的整 branch（见上）。
            patch: { ciImageStatus: 'failed', ciWorkflowConclusion: 'status_unknown', ciImageError: reason, ciWorkflowRunUrl: b.ciWorkflowRunUrl || '' },
            ts: nowIso(),
          },
        });
        console.warn(`[ci-wait-watchdog] ${b.id}: ${reason}`);
        // 把 CI 等待超时写成 GitHub 红灯（fire-and-forget）。conclusion 用
        // failure 而非 neutral：对 push 者而言这个 commit 的预览确实没起来。
        //
        // sha 锚定说明（Codex P2 权衡，PR #1235）：红灯**始终挂分支 HEAD**
        // （entry.githubCommitSha），与 ensureOpen 及整个 check-run 生命周期同
        // 口径。docs-only push 后 HEAD 与等待中的构建目标 ciTargetSha 可能不同
        // ——但 GitHub PR Checks 面板只展示 HEAD commit 的检查，把红灯挂到旧的
        // ciTargetSha 上等于让 PR 面板重新静默（本 PR 要治的病）；且分支预览在
        // HEAD 上确实没起来，红灯语义成立。两个 sha 不同时在摘要里显式标注归属。
        const ciWaitHeadShort = (b.githubCommitSha || '').slice(0, 7);
        const ciWaitTargetShort = (b.ciTargetSha || '').slice(0, 7);
        const ciWaitShaNote = ciWaitTargetShort && ciWaitHeadShort && ciWaitTargetShort !== ciWaitHeadShort
          ? `\n\n本红灯挂在分支 HEAD ${ciWaitHeadShort}（GitHub PR Checks 面板只展示 HEAD 的检查）；等待超时的构建目标是代码 commit ${ciWaitTargetShort}，HEAD 为其后的 docs-only push。`
          : '';
        void ciWaitCheckRunRunner?.concludeWithoutDeploy(b, {
          conclusion: 'failure',
          title: 'CI image wait timed out',
          summary: reason + ciWaitShaNote,
        }).catch(() => { /* best-effort */ });
      }
    } catch { /* 自检不致命 */ }
    finally { checking = false; }
  };
  const timer = setInterval(check, 60 * 1000);
  timer.unref?.();
  check();
  return timer;
}
startCiWaitWatchdog();

// 手工部署可在未设置 ciImageStatus 时等待精确 SHA 镜像。仅补读与现有等待项有关的成功回执。
if (config.mode !== 'executor' && ciWaitGithubApp && activeServerEventLogStore) {
  const check = createArtifactReceiptCheck({
    coordinator: branchOperationCoordinator, state: stateService, audit: activeServerEventLogStore,
    getInstallationToken: (id, signal) => ciWaitGithubApp.getInstallationToken(id, signal),
  });
  artifactReceiptTimer = setInterval(() => {
    if (!shutdownInProgress && !isSelfUpdateDraining(Date.now())) void check().catch(() => {});
  }, 15_000);
  artifactReceiptTimer.unref();
}

// Current dispatcher strategy — mutable so the Dashboard's strategy radio
// can change it at runtime. Read fresh on every deploy by both the branch
// router and the cluster router. Default: 'least-load' (memory+CPU weighted).
let clusterStrategy: 'least-branches' | 'least-load' | 'round-robin' = 'least-load';

// P4 Part 18 (D.3): shared storage-mode context lets the
// storage-mode router surface + mutate the running backing store at
// runtime. initStateService() seeded the mutable fields above; we
// just wrap them in a plain object the router can hold by reference.
const storageModeContext = {
  onStorageChanged(store?: CapacitySource) {
    if (capacitySource) {
      capacitySource.onCapacityWrite = undefined;
      capacitySource.onHistoryCleanup = undefined;
    }
    capacitySource = store;
    restartStorageMonitor?.();
  },
  resolvedMode: storageModeResolved,
  mongoHandle: activeMongoHandle as { close: () => Promise<void>; ping: () => Promise<boolean> } | null,
  mongoUri: process.env.CDS_MONGO_URI || null,
  mongoDb: process.env.CDS_MONGO_DB || 'cds_state_db',
};

function stateStorageLabel(): string {
  if (storageModeResolved === 'mongo-split') {
    return `MongoDB split (${storageModeContext.mongoDb}: cds_projects / cds_branches / cds_global_state)`;
  }
  if (storageModeResolved === 'mongo') {
    return `MongoDB (${storageModeContext.mongoDb}: cds_state)`;
  }
  if (storageModeResolved === 'auto-fallback-json') {
    return `state.json fallback (${stateFile})`;
  }
  return `state.json (${stateFile})`;
}

// 事件循环延迟采样（2026-09-08）：/healthz 的 pressure.eventLoop 数据源。
startEventLoopLagMonitor();

// ── Master server (dashboard + API on masterPort) ──
// serverDeps 保留引用：uptimeMonitor 在下面才构造，建好后回填给 /healthz 用。
const routeProbeTiming = new RouteProbeTiming();
let healingHealth: SelfCheckDeps['healingHealth'];
let opsHistoryCheck: SelfCheckDeps['opsHistory'];
let memoryReportCheck: SelfCheckDeps['memoryReport'];
let startPlanningCatchUp: (() => void) | undefined;
const serverDeps: ServerDeps = {
  deferPlanningSweep: config.mode === 'executor' ? undefined : start => { startPlanningCatchUp = start; },
  registerHealingHealth: read => { healingHealth = { read, config: uptimeConfig }; },
  routeProbeTiming,
  branchLifecycleService,
  getPublishedRoutes: host => forwarderRoutePublisher?.getPublishedRoutes(host) ?? [],
  stateService,
  worktreeService,
  containerService,
  proxyService,
  bridgeService,
  shell,
  config,
  schedulerService,
  janitorService,
  backupRetentionService,
  ownedResourceLifecycle,
  imageCacheGovernance,
  registry,
  getClusterStrategy: () => clusterStrategy,
  storageModeContext,
  stateFile,
  authStore: activeAuthStore,
  gracefulShutdown: gracefulShutdownController,
  registerResourceShutdown: close => resourceShutdownTasks.add(close),
  registerOpsHistoryCheck: check => { opsHistoryCheck = check; },
  registerMemoryReportCheck: check => { memoryReportCheck = check; },
  httpLogStore: activeHttpLogStore,
  speedStore: activeHttpLogStore?.speedStore,
  agentActivityStore,
  serverEventLogStore: activeServerEventLogStore,
  healingLogStatus: () => !localServerEventLogStore ? 'disabled' : localServerEventLogReady ? 'available' : 'failed',
  branchOperationCoordinator,
  offhostAudit: activeServerEventLogStore instanceof OffHostAuditLogSink ? activeServerEventLogStore : null,
};
// 发布单有自己的集合。读不出来就停在启动这一步：带着空列表接管，会让排好的计划悄悄消失。
if (config.mode !== 'executor' && process.env.CDS_MONGO_URI && storageModeContext.resolvedMode.startsWith('mongo')) {
  serverDeps.releaseOrderStore = await openMongoReleaseOrderStore(process.env.CDS_MONGO_URI, process.env.CDS_MONGO_DB || 'cds_state_db');
}
// Subscribe before createServer resumes release orders and reconciles interrupted runs.
if (config.mode !== 'executor' && !isPreviewInstance()) {
  productionChanges = attachProductionChanges(id => stateService.getReleaseTarget(id));
}
const app = createServer(serverDeps);
if (config.mode !== 'executor' && !isPreviewInstance()) {
  branchLifecycleService.start();
  resourceShutdownTasks.add(() => branchLifecycleService.close());
}

// ── Helper: kill process on port so CDS can bind ──
// force=true → kill any process (used for masterPort which belongs exclusively to CDS)
// force=false → kill only CDS node processes (safe default)
function tryKillOnPort(port: number, force: boolean): boolean {
  try {
    const pids = execSync(`lsof -ti :${port} 2>/dev/null || true`, { encoding: 'utf-8' }).trim();
    if (!pids) return false;
    let killed = false;
    for (const pid of pids.split('\n').filter(Boolean)) {
      const cmd = execSync(`ps -p ${pid} -o comm= 2>/dev/null || true`, { encoding: 'utf-8' }).trim();
      if (force || ['node', 'tsx', 'ts-node', 'npx'].includes(cmd)) {
        console.log(`  Stopping process on port ${port} (PID: ${pid}, cmd: ${cmd})`);
        // Kill the entire process group to prevent tsx watch from respawning
        try {
          const pgid = execSync(`ps -p ${pid} -o pgid= 2>/dev/null || true`, { encoding: 'utf-8' }).trim();
          if (pgid && pgid !== String(process.pid)) {
            execSync(`kill -9 -- -${pgid} 2>/dev/null || true`);
          } else {
            execSync(`kill -9 ${pid} 2>/dev/null || true`);
          }
        } catch {
          execSync(`kill -9 ${pid} 2>/dev/null || true`);
        }
        killed = true;
      } else {
        console.log(`  [WARN] Port ${port} held by non-CDS process (PID: ${pid}, cmd: ${cmd}) — not killing`);
      }
    }
    if (killed) {
      // Wait briefly for kernel to release the socket
      execSync('sleep 0.5');
    }
    return killed;
  } catch {
    return false;
  }
}

/**
 * 已注册的**远端** executor 数量。本机自己那条不算——它不构成「别的机器要连过来」
 * 的理由，把它算进去会让单机部署永远退不回回环。
 */
function countRemoteExecutors(): number {
  try {
    return Object.values(stateService.getExecutors() || {})
      .filter((e) => e && e.host && e.host !== 'localhost' && e.host !== '127.0.0.1')
      .length;
  } catch {
    // 状态库还没就绪时按 0 处理：此时集群成员也连不上来，绑回环不会误伤。
    return 0;
  }
}

function countCdsPeers(): number {
  try {
    return (stateService.getCdsPeers() || []).length;
  } catch {
    return 0;
  }
}

/**
 * 本机监听决策的**唯一**求值口径。listenWithRetry 与 cluster 路由都从这里取——
 * 各自再调一次 resolveListenHost 就会出现两份判据，改一处忘一处（判据分裂）。
 * 每次现算而不是缓存：集群成员数会在运行中变化。
 */
function currentListenDecision(): ListenHostDecision {
  return resolveListenHost({
    mode: config.mode,
    remoteExecutorCount: countRemoteExecutors(),
    peerCount: countCdsPeers(),
  });
}

// force: force-kill any process on the port (for masterPort)
// optional: if true, port conflict is non-fatal (for workerPort shared with other services)
function listenWithRetry(
  server: http.Server | ReturnType<typeof createServer>,
  port: number,
  label: string,
  onSuccess: () => void,
  opts: { force?: boolean; optional?: boolean; onServer?: (server: http.Server) => void;
    handoff?: { bind: ReturnType<typeof currentListenDecision>; listener: Awaited<ReturnType<typeof takeDashboard>> } } = {},
) {
  // 2026-05-28 keepalive 匹配修复 — nginx upstream `keepalive_timeout` 默认 60s,
  // Node `http.Server.keepAliveTimeout` 默认 **5s**。
  //
  // 场景:nginx 代理 → CDS,nginx 把 idle 连接保留进自己的 upstream 池(60s);
  //   - 5 秒后 Node 主动 FIN 这条 idle TCP socket
  //   - nginx 仍以为它能复用,把下条请求写过去 → recv() 返 ECONNRESET
  //   - nginx 上抛 502/400(SSE 场景观测到 400 比例 ≈ 50%)
  //
  // SSH 现场诊断证据(2026-05-28):
  //   - nginx upstream 单 backend,SSE 端点 200/400 严格交替 50%
  //   - `docker logs cds_nginx`:upstream prematurely closed connection / recv() failed (104)
  //   - 直连 master:9900 5/5 全 200(绕过 nginx pool 就好)
  //
  // 修复:Node keepAliveTimeout 必须**大于** nginx upstream idle timeout,
  // 这样 socket 总是由 nginx 先回收(它知道自己不再用),Node 不会先主动 RST。
  // Node 文档同时要求 headersTimeout >= keepAliveTimeout(否则 EBADF 风险)。
  const applyKeepAliveTimings = (s: http.Server): void => {
    // 65s > nginx 60s 上限,留 5s 余量
    s.keepAliveTimeout = 65_000;
    // 70s > keepAliveTimeout 5s,Node ≥ 18 文档要求
    s.headersTimeout = 70_000;
  };

  const MAX_ATTEMPTS = 5;
  // Track success so a late-arriving retry setTimeout doesn't call
  // `server.listen()` again on an already-bound socket and crash with
  // ERR_SERVER_ALREADY_LISTEN. Seen on B's CDS after `tsx watch` race
  // conditions produced multiple concurrent retries while the first one
  // eventually succeeded.
  let listening = false;
  // 监听地址（见 services/listen-host.ts）：单机部署只绑回环，对外走前置 nginx；
  // 集群角色（executor / 已注册远端成员）自动放开——那种部署里别的机器确实要连过来。
  // 不给 host 参数时 Node 绑全部网卡，等于把控制面裸端口挂公网、绕过 nginx。
  const listenStartedAt = performance.now();
  const bind = opts.handoff?.bind ?? currentListenDecision();
  const doListen = (attempt: number) => {
    if (listening) return; // retry scheduled before success became visible
    const inherited = attempt === 0 && opts.handoff?.listener;
    const ready = () => {
      if (inherited) {
        logStartupStage(`${label.toLowerCase()}-adopted`, listenStartedAt);
        if (label === 'Dashboard') watchFirstDashboardRequest(s, dashboardParkedAt(inherited));
      }
      listening = true;
      // 监听地址永远不该靠猜：直连裸端口失败时，这一行就是答案。
      console.log(`  ${label}: ${describeListenDecision(bind)}`);
      logStartupStage(`${label.toLowerCase()}-listening`, listenStartedAt);
      onSuccess();
    };
    const s = inherited ? server.listen(inherited, ready) : server.listen(port, bind.host, ready);
    // 2026-05-28: 给所有 listenWithRetry 的 server 统一应用 keepalive 超时,
    // 解决 nginx idle pool 比 Node 长导致的 stale-socket 50% 失败。
    applyKeepAliveTimings(s as http.Server);
    opts.onServer?.(s as http.Server);
    s.on('error', (err: Error & { code?: string }) => {
      if (listening) return; // same late-retry guard after listening flipped
      if (err.code === 'EADDRINUSE' && attempt < MAX_ATTEMPTS) {
        console.log(`  [WARN] Port ${port} in use, attempting to reclaim (${label}, attempt ${attempt + 1}/${MAX_ATTEMPTS})...`);
        const killed = tryKillOnPort(port, !!opts.force);
        if (killed) {
          // Exponential backoff: 1.5s, 2s, 3s, 4s, 5s
          const delay = 1500 + attempt * 500;
          setTimeout(() => doListen(attempt + 1), delay);
        } else if (opts.optional) {
          console.log(`  [INFO] Port ${port} occupied by another service — ${label} skipped (non-essential)`);
        } else {
          console.error(`  [ERROR] Port ${port} is occupied by a non-CDS process. Please free it manually.`);
          process.exit(1);
        }
      } else if (opts.optional) {
        console.log(`  [INFO] ${label} on port ${port} unavailable — skipped`);
      } else {
        console.error(`  [ERROR] Cannot bind ${label} to port ${port}: ${err.message}`);
        process.exit(1);
      }
    });
  };
  doListen(0);
}

// ── Mode-based startup ──
const mode = config.mode;
console.log(`\n  Cloud Development Suite (mode: ${mode})`);
console.log(`  ──────────────────────`);

if (mode === 'executor') {
  // ── Executor mode: only start executor API, no dashboard/proxy ──
  const executorApp = express();
  executorApp.use(express.json());
  executorApp.use('/exec', createExecutorRouter({
    stateService, worktreeService, containerService, shell, config,
  }));

  const agent = new ExecutorAgent(config, stateService);

  listenWithRetry(executorApp, config.executorPort, 'Executor', async () => {
    console.log(`  Executor API:  http://localhost:${config.executorPort}`);
    console.log(`  Scheduler:     ${config.schedulerUrl || '(not set)'}`);
    console.log(`  State store:   ${stateStorageLabel()}`);
    console.log(`  Repo root:     ${config.repoRoot}`);
    console.log('');

    // Register with scheduler and start heartbeat
    await agent.register();
    agent.startHeartbeat();
  }, { force: true });

  // ── Executor status page on masterPort (9900) ──
  //
  // In executor mode the Dashboard is intentionally absent, but users
  // often open http://<executor-host>:9900/ expecting SOMETHING, not
  // "connection refused". We serve a small informative page on the
  // master port that tells them:
  //   - this node is an executor
  //   - which cluster it belongs to (with link to master Dashboard)
  //   - executor id + last heartbeat age
  //   - how to disconnect (CLI command)
  // The page refreshes itself every 5 seconds.
  const statusApp = express();
  statusApp.use(express.json());
  statusApp.get('/healthz', (_req, res) => {
    res.json({ ok: true, role: 'executor', master: config.masterUrl || config.schedulerUrl || null });
  });
  // Liveness check used by CLI connect_cmd polling — mirror master status shape
  statusApp.get('/api/cluster/status', (_req, res) => {
    res.json({
      mode: 'executor',
      effectiveRole: 'executor',
      masterUrl: config.masterUrl || config.schedulerUrl || null,
      executorId: agent.executorId,
      hasBootstrapToken: !!config.bootstrapToken,
      remoteExecutorCount: 0,
      capacity: null,
      strategy: null,
    });
  });
  statusApp.get('*', (_req, res) => {
    const masterUrl = config.masterUrl || config.schedulerUrl || '';
    const masterDashboard = masterUrl || '#';
    const hostname = os.hostname();
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.end(`<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>CDS Executor · ${hostname}</title>
${HOLE_ICON}
<style>
*{margin:0;padding:0;box-sizing:border-box}
body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;background:#0d1117;color:#c9d1d9;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.card{max-width:520px;width:100%;padding:36px;background:#161b22;border:1px solid #30363d;border-radius:14px;box-shadow:0 10px 30px rgba(0,0,0,0.4)}
.icon{width:52px;height:52px;margin:0 auto 18px;background:linear-gradient(135deg,rgba(88,166,255,0.2),rgba(88,166,255,0.05));border:1px solid rgba(88,166,255,0.4);border-radius:12px;display:flex;align-items:center;justify-content:center;color:#58a6ff}
h1{text-align:center;font-size:20px;font-weight:700;margin-bottom:6px;color:#f0f6fc}
.subtitle{text-align:center;font-size:13px;color:#8b949e;margin-bottom:28px}
.info{background:#0d1117;border:1px solid #21262d;border-radius:8px;padding:14px 16px;margin-bottom:14px}
.info-row{display:flex;justify-content:space-between;align-items:center;padding:6px 0;font-size:12px;border-bottom:1px solid #21262d}
.info-row:last-child{border-bottom:none}
.info-row .label{color:#8b949e}
.info-row .value{color:#c9d1d9;font-family:ui-monospace,SFMono-Regular,monospace;font-size:11px;word-break:break-all;text-align:right;margin-left:16px}
.status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#3fb950;margin-right:6px;animation:pulse 2s ease infinite}
@keyframes pulse{0%,100%{opacity:1}50%{opacity:0.5}}
.btn{display:block;width:100%;padding:11px;background:#238636;color:white;text-align:center;text-decoration:none;border-radius:6px;font-size:13px;font-weight:600;margin-bottom:10px}
.btn:hover{background:#2ea043}
.btn-secondary{background:transparent;border:1px solid #30363d;color:#58a6ff}
.btn-secondary:hover{background:rgba(88,166,255,0.08)}
.cli-hint{background:#0d1117;border:1px solid #21262d;border-radius:6px;padding:10px 12px;margin-top:14px;font-size:11px;color:#8b949e}
.cli-hint code{background:#21262d;padding:2px 6px;border-radius:3px;color:#58a6ff;font-family:ui-monospace,monospace}
.auto-refresh{text-align:center;font-size:11px;color:#6e7681;margin-top:16px}
</style>
</head>
<body>
<div class="card">
<div class="icon"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><rect x="4" y="4" width="16" height="4" rx="1"/><rect x="4" y="11" width="16" height="4" rx="1"/><rect x="4" y="18" width="16" height="3" rx="1"/><circle cx="7" cy="6" r="0.5" fill="currentColor"/><circle cx="7" cy="13" r="0.5" fill="currentColor"/></svg></div>
<h1>本节点是集群执行器</h1>
<p class="subtitle"><span class="status-dot"></span>CDS Executor · 无独立 Dashboard · 由主节点统一管理</p>
<div class="info">
<div class="info-row"><span class="label">Executor ID</span><span class="value">${escHtmlSafe(agent.executorId)}</span></div>
<div class="info-row"><span class="label">主机名</span><span class="value">${escHtmlSafe(hostname)}</span></div>
<div class="info-row"><span class="label">集群主节点</span><span class="value">${escHtmlSafe(masterUrl || '(未配置)')}</span></div>
<div class="info-row"><span class="label">Executor 端口</span><span class="value">http://localhost:${config.executorPort}/exec/*</span></div>
<div class="info-row"><span class="label">心跳周期</span><span class="value">15 秒</span></div>
</div>
${masterUrl ? `<a class="btn" href="${escHtmlSafe(masterUrl)}" target="_blank" rel="noopener">前往主节点 Dashboard →</a>` : ''}
<a class="btn btn-secondary" href="/api/cluster/status">查看本节点 JSON 状态</a>
<div class="cli-hint">
💡 <strong>为什么我看不到 Dashboard？</strong><br>
这是有意为之：executor 只负责跑容器，由主节点的 Dashboard 统一管理本机+所有远端节点的分支、部署、日志。双 Dashboard 会导致以下问题：<br>
&nbsp;&nbsp;• 两边看到的分支状态可能不一致（split-brain）<br>
&nbsp;&nbsp;• 同一分支在两边被触发部署时互相踩踏<br>
&nbsp;&nbsp;• 每台 executor 都要单独配置账号、SSL、域名，运维成本翻倍<br>
所以主节点是本集群唯一的控制平面。要在本机重新拉起 Dashboard，<strong>在主节点点「退出集群」</strong>（也可以在此服务器执行 <code>./exec_cds.sh disconnect</code>），然后 <code>./exec_cds.sh restart</code> 即可回到 standalone 模式。
</div>
<p class="auto-refresh">每 10 秒自动刷新 · <a href="#" onclick="location.reload();return false" style="color:#58a6ff;text-decoration:none">立即刷新</a></p>
</div>
<script>setTimeout(()=>location.reload(),10000);</script>
</body>
</html>`);
  });
  function escHtmlSafe(s: string): string {
    return String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }
  listenWithRetry(statusApp, config.masterPort, 'ExecutorStatus', () => {
    console.log(`  Status page:   http://localhost:${config.masterPort}  (executor mode info page)`);
  }, { optional: true });
} else {
  // ── Standalone or Scheduler mode: start dashboard + proxy ──
  const bind = currentListenDecision();
  // A dashboard claim closes any unclaimed preview handle for rollback compatibility.
  const previewListener = await takePreview(path.join(config.repoRoot, 'cds'), bind.host, config.workerPort);
  const listener = await takeDashboard(path.join(config.repoRoot, 'cds'), bind.host, config.masterPort);
  listenWithRetry(app, config.masterPort, 'Dashboard', () => {
    // 只以 Dashboard 成功监听为交接终点，Worker、Executor 端口就绪不能代替主控。
    try { stateService.recordDaemonReady(); }
    catch (err) { console.warn('[self-update] 监听时间写入失败', (err as Error).message); }
    void reconcileSelfUpdateAfterRestart();
    confirmMaintenanceBoot(config.repoRoot);
    // 交接完成且本机部署端点已经监听，立即消费旧进程保存的请求。
    resumeAfterMaintenance(stateService, activeServerEventLogStore);
    console.log(`  Dashboard:  http://localhost:${config.masterPort}`);
    console.log(`  Worker:     http://localhost:${config.workerPort}`);
    console.log(`  Bridge:     http://localhost:${config.masterPort}/api/bridge/ (HTTP polling)`);
    if (config.rootDomains?.length) console.log(`  Domains:    ${config.rootDomains.join(', ')}`);
    if (config.dashboardDomain) console.log(`  Routing:    exact root domain -> Dashboard (${config.dashboardDomain})`);
    if (config.rootDomains?.length) console.log(`  Preview:    any subdomain under configured root domains`);
    console.log(`  State store: ${stateStorageLabel()}`);
    console.log(`  Repo root:  ${config.repoRoot}`);
    console.log('');
  }, { force: true, handoff: { bind, listener }, onServer: (server) => {
    dashboardHttpServer = server;
    registerDashboard(server);
    server.on('connection', socket => routeProbeTiming.accepted(socket));
  } });

  // ── Bridge activity tracking ──
  bridgeService.onActivity((branchId, action) => {
    const branchTags = stateService.getBranch(branchId)?.tags ?? [];
    broadcastActivity({
      id: nextActivitySeq(),
      ts: new Date().toISOString(),
      method: 'BRIDGE',
      path: action,
      status: 200,
      duration: 0,
      type: 'cds',
      source: 'ai',
      branchId,
      branchTags: branchTags.length ? branchTags : undefined,
    });
  });

  // ── Worker server (reverse proxy on workerPort) ──
  // 2026-05-08: 即使 CDS_USE_FORWARDER=1,master 也保留 workerPort 反代作为
  // compatibility fallback。forwarder 监听不同端口(默认 9090),无端口冲突。这样
  // bootstrap 阶段(forwarder 起来但 nginx 还没切 upstream)预览仍能从 master
  // 5500 提供;forwarder 死掉时也不会全量 502。defense in depth。
  const workerServer = http.createServer((req, res) => {
    proxyService.handleRequest(req, res);
  });

  workerServer.on('upgrade', (req, socket, head) => {
    proxyService.handleUpgrade(req, socket, head);
  });

  listenWithRetry(workerServer, config.workerPort, 'Worker', () => {
    console.log(`  Worker proxy listening on :${config.workerPort}`);
    console.log(`  Route via X-Branch header or configure routing rules in dashboard.`);
    console.log('');
  }, { optional: true, handoff: { bind, listener: previewListener }, onServer: (server) => {
    workerHttpServer = server;
    registerPreview(server);
  } });

  // ── Always-on scheduler router (standalone + scheduler modes) ──
  //
  // We mount `/api/executors` in both standalone and scheduler modes so that
  // a fresh machine running in standalone can accept its first bootstrap
  // registration and *then* upgrade itself to scheduler in place — no
  // process restart required. See `doc/design.cds.cluster-bootstrap.md` §4.4.
  //
  // In standalone mode the dispatcher is still created but has no remote
  // executors to dispatch to until the first one registers. The embedded
  // master is self-registered immediately so `/api/executors/capacity`
  // returns meaningful numbers on day one.
  //
  // NOTE: `registry` is now created above, BEFORE createServer(), so the
  // branch router's deploy handler can read it. We just reuse the same
  // instance here for the scheduler / cluster routers.
  const dispatcher = new BranchDispatcher(
    registry,
    new HttpSnapshotFetcher(getCdsAiAccessKey()),
  );

  // Mint a permanent token on bootstrap consume. We hold it in-memory first,
  // then persist to `.cds.env` so a process restart keeps the same token.
  //
  // CRITICAL: if persistence fails the in-memory token is still returned to
  // the executor (so the live cluster keeps working) but a master restart
  // will lose the token, falling back to the no-auth path. We log LOUDLY so
  // the operator can recover by manually re-issuing a token.
  const onBootstrapConsumed = async (): Promise<string> => {
    const token = crypto.randomBytes(32).toString('hex');
    config.executorToken = token;
    try {
      updateEnvFile(defaultEnvFilePath(), {
        CDS_EXECUTOR_TOKEN: token,
        CDS_BOOTSTRAP_TOKEN: null,
        CDS_BOOTSTRAP_TOKEN_EXPIRES_AT: null,
      });
      // Clear in-memory bootstrap token so the next registration attempt
      // (e.g., a replay of the same request) is rejected as expired.
      config.bootstrapToken = undefined;
      console.log('  [scheduler] Bootstrap token consumed, permanent token minted');
    } catch (err) {
      console.error('');
      console.error('  ╔═══════════════════════════════════════════════════════════════╗');
      console.error('  ║  ⚠️  CRITICAL: failed to persist permanent executor token!    ║');
      console.error('  ║                                                                ║');
      console.error('  ║  The live cluster will keep working, but a master restart     ║');
      console.error('  ║  will lose the token and fall back to the no-auth path.      ║');
      console.error('  ║                                                                ║');
      console.error('  ║  Recovery: fix the .cds.env permission/disk issue, then run  ║');
      console.error('  ║    ./exec_cds.sh issue-token                                   ║');
      console.error('  ║  to re-bootstrap the cluster.                                  ║');
      console.error('  ╚═══════════════════════════════════════════════════════════════╝');
      console.error(`  [scheduler] Underlying error: ${(err as Error).message}`);
      console.error('');
      // Surface to dashboard activity stream as well so the UI shows it.
      broadcastActivity({
        id: nextActivitySeq(),
        ts: new Date().toISOString(),
        method: 'CLUSTER',
        path: `⚠️ 永久 token 持久化失败: ${(err as Error).message}`,
        status: 500,
        duration: 0,
        type: 'cds',
        source: 'user',
      });
    }
    return token;
  };

  // Hot mode upgrade: standalone → scheduler on the first remote register.
  // Safe to run multiple times; subsequent calls early-return because
  // `config.mode` is already `scheduler`. The routes layer additionally
  // gates the call so it only fires when the registry has zero remote
  // executors prior to this register.
  const onFirstRegister = async (executorId: string): Promise<void> => {
    if (config.mode === 'scheduler') return; // already upgraded
    console.log(`  [scheduler] First executor ${executorId} joined — upgrading mode: standalone → scheduler`);
    config.mode = 'scheduler';
    try {
      updateEnvFile(defaultEnvFilePath(), { CDS_MODE: 'scheduler' });
    } catch (err) {
      console.error('');
      console.error('  ⚠️  WARNING: failed to persist CDS_MODE=scheduler.');
      console.error('     Cluster works in-memory but the master will boot back to');
      console.error('     standalone after a restart. Fix .cds.env and re-run');
      console.error('     ./exec_cds.sh restart to recover.');
      console.error(`     Underlying error: ${(err as Error).message}`);
      console.error('');
    }
    // Broadcast an activity event so the dashboard notices immediately.
    broadcastActivity({
      id: nextActivitySeq(),
      ts: new Date().toISOString(),
      method: 'CLUSTER',
      path: `升级为集群调度器 (first executor: ${executorId})`,
      status: 200,
      duration: 0,
      type: 'cds',
      source: 'user',
    });
  };

  app.use('/api/executors', createSchedulerRouter({
    registry,
    config,
    dispatcher,
    onFirstRegister,
    onBootstrapConsumed,
  }));
  console.log(`  Scheduler: executor management API mounted at /api/executors (mode: ${mode})`);

  // ── One-click UI cluster bootstrap (issue-token / join / leave / status) ──
  //
  // Parallels the CLI flow in exec_cds.sh but lets a human click through
  // the Dashboard without ever opening a terminal. The router holds a
  // single in-process ExecutorAgent handle so /join and /leave can flip
  // the node between standalone and "hot-joined hybrid" states without a
  // restart. See `cds/src/routes/cluster.ts` for the flow doc.
  let hotJoinAgent: ExecutorAgent | null = null;
  // 全局构建并发上限的运行时供给（CDS 系统设置 → CdsState.maxConcurrentBuilds）。
  // env CDS_MAX_CONCURRENT_BUILDS 在 build-gate 内部仍优先于本供给器。
  setMaxConcurrentBuildsProvider(() => stateService.getMaxConcurrentBuilds());
  app.use('/api/cluster', createClusterRouter({
    config,
    stateService,
    registry,
    getExecutorAgent: () => hotJoinAgent,
    setExecutorAgent: (agent) => { hotJoinAgent = agent; },
    // Reuse the module-level strategy variable (declared before createServer)
    // so both the branch router and the cluster router see the same value.
    getStrategy: () => clusterStrategy,
    setStrategy: (s) => { clusterStrategy = s; },
    getListenDecision: currentListenDecision,
  }));
  console.log(`  Cluster: one-click bootstrap API mounted at /api/cluster`);

  if (mode === 'scheduler') {
    console.log(`  Scheduler: dispatcher enabled, cluster-aware routing active`);
  } else {
    console.log(`  Scheduler: standby, will auto-upgrade on first executor bootstrap`);
    // 绑回环时首个 executor 只能经前置 nginx 打进来。这句写在这里，是因为
    // 「注册端口连不上」的排障总是从这一行开始找。
    const listen = currentListenDecision();
    if (!listen.exposed) {
      console.log(`  Scheduler: 主节点监听 ${listen.host}，首个 executor 需经前置 nginx 注册（直连裸端口请设 CDS_BIND_HOST=0.0.0.0）`);
    }
  }

  // ── 自建存活监控（Uptime Kuma 风格状态页的数据源） ──
  //
  // 周期直连 `127.0.0.1:<hostPort>` 探测每个 running 分支的对外服务，绝不走
  // proxy / forwarder —— 后者每转发一次就会 scheduler.touch()，会把 idleTTL
  // 降温彻底废掉。详见 services/uptime-monitor.ts 顶部纪律 1。
  // CDS_UPTIME_ENABLED=0 可一刀关停（start() 变 no-op）。
  // 告警的第二个出口：MAP 站内通知。
  //
  // 只 publish 到 cdsEventsBus 等于「告警躺在 CDS 自己的台账里」，没人打开状态页
  // 就等于没发生——而本仓库刚因为「后台在炸、前台看着正常」吃过一次亏
  // （规则 degradation-must-alarm）。铃要响在人会看的地方。
  //
  // 没配齐凭据时**必须把这件事印出来**：静默禁用就是装了个永远不会响的铃，
  // 那正是这条链路要治的病。
  /**
   * 每次用的时候现解析：**设置优先、env 兜底**。
   *
   * 不在启动时定死一个实例的原因很实在：凭据配好之后不该还要重启一次 CDS 才生效——
   * 那等于把「接上铃」这件事又变回一件需要运维在场的事。
   */
  const readMapSettings = () => readMapNotifierSettings(() => stateService.getAlarmNotify());
  const resolveMapNotifier = (): MapNotifier | null => {
    const { config: cfg, unavailable } = readMapSettings();
    if (unavailable) console.warn('[map-notifier] 已保存的签名凭据无法读取，未使用备用身份发送');
    return cfg ? new MapNotifier(cfg, { warn: (m) => console.warn(m), info: (m) => console.log(m) }) : null;
  };
  const mapNotifier = resolveMapNotifier();
  if (mapNotifier) {
    console.log('  [map-notifier] 存活告警将投递到 MAP 站内通知（source=uptime-alert）');
  } else {
    console.log('  [map-notifier] 未配置，存活告警只进 CDS 事件总线，不会有人被通知'
      + '（需要 CDS_MAP_NOTIFY_ENDPOINT / _KEY_ID / _USERNAME / _PRIVATE_KEY）');
  }
  // 光打一行启动日志不够：没有任何一条验收会去读 CDS 的 stdout。
  // 通道自身的状态必须跟着 uptime 摘要一起下发，让面板能说出「出事了有没有人被通知」。
  // configured 传 getter 而不是布尔快照：配置是随时可改的，
  // 定死一个启动时的布尔值会让「刚配好」和「压根没配」在面板上长得一模一样。
  const alarmChannel = new AlarmChannel(
    () => Boolean(readMapSettings().config),
    'MAP 站内通知',
    () => readMapSettings().unavailable ? ['CDS_SECRET_KEY（已存凭据无法解密，请恢复原密封密钥）'] : readMapSettings().config ? [] : missingAlarmEnvKeys(),
  );
  /**
   * 多通道的投递记账本（2026-09-15）。
   *
   * 上面那条 alarmChannel 是单一 MAP 通道，先于本表存在且仍在工作；它接不上的原因
   * 很具体——要先定「发给哪个 MAP 账号、用哪个 MAP 实例」两件只有人能定的事，
   * 于是铃一直没接。Bark key 是一个人当场就能粘进来的东西，这条路不等任何决定。
   */
  const alarmRelay = new AlarmRelay(path.join(config.repoRoot, '.cds', 'alarm-relay.json'));
  const alarmLedger = new AlarmLedger({
    // 最近一次投递结果写回通道配置：进程重启后台账清空，已验证过的通道不该退回「未知」。
    persist: (channelId, last) => {
      const channel = stateService.listAlarmChannels().find((c) => c.id === channelId);
      if (channel) stateService.upsertAlarmChannel({ ...channel, lastDelivery: last });
    },
  });
  const sendLegacyAlarm = (alert: MapNotifierAlert, kind: 'alert' | 'drill') => {
    alert = { ...alert, identity: identityForAlarm(stateService.getAlarmIdentity(), alert.targetId) };
    const notifier = resolveMapNotifier();
    if (!notifier) return undefined;
    const payload = buildNotificationPayload(alert);
    return withAlarmDeliveryHistory(activeServerEventLogStore, {
      channelId: 'legacy-map', channelName: 'MAP 站内通知（存量通道）', channelKind: 'map', kind,
      eventKind: alert.type, projectId: alert.projectId ?? '', targetId: alert.targetId,
      targetName: alert.targetName, detectedAt: alert.detectedAt, title: payload.title, body: payload.message,
    }, () => notifier.send(alert));
  };
  const alarmBoardUrl = (targetId?: string, incidentId?: string, detectedAt?: string): string | undefined => {
    const base = (config.publicBaseUrl || '').trim().replace(/\/+$/, '');
    // 拿不到就不放。一条点不开的地址比没有地址更糟——它会让人以为自己点错了。
    return base ? `${base}${monitorIncidentPath(targetId, incidentId, detectedAt)}` : undefined;
  };

  /**
   * 项目级地址台账：某个项目名下所有分支预览的主机名。
   *
   * 走 resolveBranchPublishedEntrypoints —— 与容器注入 CDS_SERVICE_URLS、
   * /api/branches 下发 previewUrls 是同一份组装。自己按「slug + 子域」拼一份
   * 会立刻变成第二个判定源：命名子域规则一改，合法地址被判非法（或反过来），
   * 而两边都「看着对」。
   *
   * 三个消费方共用这一份：写入门（地址必须属于本项目，堵 SSRF）、
   * 分支绑定（分支删除时随之清理，不留死地址）、环境判定（地址指着分支预览的
   * 监控一律算分支预览，不管它自称什么）。
   */
  const listProjectPreviewHosts = (projectId: string): Array<{ branchId: string; host: string }> => {
    const previewHost = config.previewDomain || config.rootDomains?.[0];
    if (!previewHost) return [];
    const entrypointDeps = branchEntrypointDepsFromState(stateService, previewHost);
    const hosts: Array<{ branchId: string; host: string }> = [];
    for (const branch of stateService.getAllBranches()) {
      if (branch.projectId !== projectId) continue;
      const published = resolveBranchPublishedEntrypoints(branch, entrypointDeps);
      for (const url of [published.previewUrl, ...Object.values(published.serviceUrls)]) {
        if (!url) continue;
        try {
          hosts.push({ branchId: branch.id, host: new URL(url).host.toLowerCase() });
        } catch {
          // 拼不出合法 URL 的入口直接跳过：宁可少列一个，也不要把一个畸形 host
          // 放进白名单当成「本项目的地址」。
        }
      }
    }
    return hosts;
  };

  const alarmEventFor = (type: UptimeAlertEventType, data: CapacityAlert): AlarmEvent => {
    return {
        notificationFacts: { environment: data.notificationEnvironment || 'unknown', system: systemForProject(data.projectId === '__self__' ? 'cds' : stateService.getProject(data.projectId)?.slug),
          function: notificationFunction(data.targetName) },
        identity: identityForAlarm(stateService.getAlarmIdentity(), data.targetId),
        correlationKey: data.assessment === 'observation-unavailable'
          ? crypto.createHash('sha256').update(JSON.stringify([data.projectId, data.environmentLabel, data.probeUrl])).digest('hex')
          : data.targetId,
        incidentId: data.incidentId,
        targetId: data.targetId,
        urgency: data.urgency,
        storage: data.storage,
        kind: data.storage ? (type === 'uptime.target.down' ? 'infra-down' : 'infra-recovered') : classifyAlert(type, data.source),
        businessName: data.businessName, finding: data.finding, assessment: data.assessment, affectedChecks: data.affectedChecks, environmentLabel: data.environmentLabel,
        projectId: data.projectId,
        targetName: data.targetName,
        message: data.message,
        detectedAt: data.detectedAt,
        ...(data.probeUrl ? { probeUrl: data.probeUrl } : {}),
        consecutiveFailures: data.consecutiveFailures,
      };
  };
  const notificationReports = new NotificationReportRecorder(stateService);
  const uptimeMonitor = new UptimeMonitorService({
    observeScheduledJobs: () => {
      previewCacheSync?.observeHealth(dispatchMonitorAlarm);
      observeScheduledJobs(stateService, (type, data) => { cdsEventsBus.publish(type, data); });
    },
    state: {
      getAllBranches: () => stateService.getAllBranches(),
      getProject: (projectId: string) => stateService.getProject(projectId),
      // 生产发布目标也纳入探测。不接这一行，发布中心以外就再没有任何生产健康
      // 信号——「发完就失联」正是这条接线要治的病。
      getReleaseTargets: () => stateService.getReleaseTargets(),
      // 故障归因到发布。少了这一行，生产站点宕机时状态页只会说「宕了」，
      // 答不出「是哪次发布引入的」——而这是排障时第一个要问的问题。
      getReleaseRuns: (targetId: string) => stateService.getReleaseRuns({ targetId }),
      // 监控中心手动添加的目标。少了这一行，「添加监控」保存成功但永远不会被探——
      // 守卫测试 uptime-custom-monitors 盯着它。
      getUptimeMonitors: () => stateService.listUptimeMonitors(),
      // 功能监控每次观测留下的证据（产物地址、判据逐条、本次请求体）。
      // 少了这一行，探测照跑、判定照常，但详情页永远没有画廊——
      // 而「这次生成出来长什么样」正是这类监控存在的理由。
      recordMonitorObservation: (monitorId, observation) =>
        stateService.recordMonitorObservation(monitorId, observation),
      // 用户视角探测的地址：与预览入口探测、PR 评论里的预览链接同一个拼法。
      // 少了这一行，分支目标只有进程视角，「用户视角 ●」永远不会出现。
      getPreviewUrl: (branch) => {
        const previewHost = config.previewDomain || config.rootDomains?.[0];
        if (!previewHost || !branch.branch) return '';
        const built = buildPreviewUrlForProject(previewHost, branch.branch, stateService.getProject(branch.projectId), branch.projectId);
        return branchProbeTarget(previewHost, built, branch.id)?.url ?? '';
      },
    },
    config: uptimeConfig,
    preparedHistory,
    logger: { warn: (m) => console.warn(m), info: (m) => console.log(m) },
    // 环境判定的结构性证据来源：地址指着一条分支预览的监控一律算分支预览，
    // 不管它自称什么。少了这一行，一条临时分支的监控只要 environment 填成
    // production 就能混进项目负责人的第一屏。
    listProjectPreviewHosts,
    // 掉线/恢复上总线。少了这一行，生产健康掉线只会躺在 incidents 台账里，
    // 没人盯着状态页就等于没发生——服务端站内信账本正是订阅总线拿到它的。
    // 「这条要不要叫醒人」的判定仍只在 CDS_EVENT_ALERT_CLASS 一处，这里只转发。
    onAlarmSuppressed: (data) => activeServerEventLogStore?.record({
      category: 'system', severity: 'info', source: 'alarm-delivery', action: 'alarm.suppressed', status: 'suppressed',
      operationId: crypto.randomUUID(), projectId: data.projectId, message: `${data.targetName}：通知已合并（${data.reason}）`,
      details: { kind: 'policy', targetId: data.targetId, targetName: data.targetName, reason: data.reason, detectedAt: new Date(data.at).toISOString() },
    }),
    onReportEvent: (type, data) => {
      void notificationReports.record(alarmEventFor(type, data))
        .catch(() => console.warn('[alarm] 未发送通知的状态事实归档失败，请检查报告存储。'));
    },
    onAlert: dispatchMonitorAlarm,
  });
  restartStorageMonitor = () => {
    stateCapacity?.stop();
    stateCapacity = undefined;
    const read = capacitySource?.capacityReader;
    if (!read || !capacitySource) return;
    const monitor = stateCapacity = new StateCapacity(read, activeServerEventLogStore, dispatchMonitorAlarm);
    capacitySource.onCapacityWrite = monitor.writeResult.bind(monitor);
    capacitySource.onHistoryCleanup = monitor.cleanupResult.bind(monitor);
    monitor.start();
    for (const id of capacitySource.quarantinedProjects) monitor.historyUnavailable(id);
  };
  restartStorageMonitor();
  async function dispatchMonitorAlarm(type: UptimeAlertEventType, data: CapacityAlert) {
    // 第三个出口：用户自己配的通知通道（Bark / Webhook / MAP）。
    // 同样不 await、不重试——理由与上面那条一致（探测轮次不该被投递拖住；
    // 上游已去抖，重试会把一次翻转变成多条通知）。
    const event = alarmEventFor(type, data);
    let boardUrl = data.storage ? undefined : alarmBoardUrl(data.targetId, data.incidentId, data.detectedAt);
    try {
      // Storage evidence belongs to the independent server event log. A
      // capacity alert must never append report snapshots to the stressed global document.
      if (!data.storage) {
        const record = await notificationReports.record(event);
        event.reportId = record.reportId;
        event.eventId = record.eventId;
        event.firstOccurredAt = record.firstOccurredAt;
        event.lastOccurredAt = record.lastOccurredAt;
        event.occurrenceCount = record.occurrenceCount;
        // 已有更晚的失败事实时，保留迟到恢复记录，但不把它外发成当前恢复。
        if (type === 'uptime.target.recovered' && Date.parse(record.lastOccurredAt) > Date.parse(data.detectedAt)) return;
        if (boardUrl) { boardUrl = monitorReportUrl(boardUrl, record.reportId); }
      }
    } catch { console.warn('[alarm] 监控事件报告归档失败，通知继续发送，详情保留监控入口。'); }
    cdsEventsBus.publish(type, data);
    // 第二个出口：站内通知。不 await——探测轮次不该被一次通知投递拖住；
    // 也不重试——上游已经去抖，只在真翻转时调一次，重试会把一次翻转变成多条通知。
    // 投递失败只留日志（MapNotifier 内部已把异常转成结果值，这里的 catch 是兜底）。
    if (notificationChannelSelected(stateService.getMonitorNotifications(), data.targetId, 'legacy-map') && (!data.recoveryChannelIds || data.recoveryChannelIds.includes('legacy-map'))) void sendLegacyAlarm({
      type,
      urgency: data.urgency,
      storage: data.storage,
      businessName: data.businessName, finding: data.finding, assessment: data.assessment, affectedChecks: data.affectedChecks, environmentLabel: data.environmentLabel,
      targetId: data.targetId,
      targetName: data.targetName,
      projectId: data.projectId,
      branchId: data.branchId,
      probeUrl: data.probeUrl,
      boardUrl,
      notificationFacts: event.notificationFacts,
      eventId: event.eventId, firstOccurredAt: event.firstOccurredAt, lastOccurredAt: event.lastOccurredAt, occurrenceCount: event.occurrenceCount,
      message: data.message,
      consecutiveFailures: data.consecutiveFailures,
      detectedAt: data.detectedAt,
    }, 'alert')
      // 每一次投递都记账：面板上「铃通不通」这句话的唯一数据源。
      ?.then((r) => {
        alarmChannel.record(r, 'alert', Date.now());
        if (!data.storage && r.ok && type === 'uptime.target.down') return uptimeMonitor.markAlarmDelivered(data.targetId, 'legacy-map', data.detectedAt)
          .catch(() => console.warn('[uptime] 已投递通知的历史回执保存未确认。'));
      })
      .catch((err) => {
        const reason = `未捕获的投递异常: ${(err as Error).message}`;
        alarmChannel.record({ ok: false, reason }, 'alert', Date.now());
        console.warn(`[map-notifier] ${reason}`);
      });

    for (const channel of routeAlarm(stateService.listAlarmChannels(), event, stateService.getMonitorNotifications())) {
      if (data.recoveryChannelIds && !data.recoveryChannelIds.includes(channel.id)) continue;
      if (alarmRelay.owns(channel.id)) {
        alarmRelay.enqueue(channel.id, { ...event, recoveryConfirmed: data.recoveryChannelIds?.includes(channel.id) }, boardUrl);
        continue;
      }
      void sendAlarm(channel, event, { boardUrl, history: activeServerEventLogStore })
        .then((r) => {
          alarmLedger.record(channel.id, r, 'alert', Date.now());
          if (!r.ok) console.warn(`[alarm] 通道「${channel.name}」投递失败: ${r.reason ?? '原因不明'}`);
          if (!data.storage && r.ok && type === 'uptime.target.down') return uptimeMonitor.markAlarmDelivered(data.targetId, channel.id, data.detectedAt)
            .catch(() => console.warn('[uptime] 已投递通知的历史回执保存未确认。'));
        })
        .catch((err) => {
          const reason = `未捕获的投递异常: ${(err as Error).message}`;
          alarmLedger.record(channel.id, { ok: false, reason }, 'alert', Date.now());
          console.warn(`[alarm] 通道「${channel.name}」${reason}`);
        });
    }
  }
  configurePhoneDispatch(path.join(config.repoRoot, '.cds', 'phone-dispatch.json'), activeServerEventLogStore, async (item, result) => {
    alarmLedger.record(item.channel.id, result, item.event.drill ? 'drill' : 'alert', Date.now());
    if (result.ok && !item.event.drill && item.event.targetId && !item.event.kind.endsWith('-recovered')) {
      await uptimeMonitor.markAlarmDelivered(item.event.targetId, item.channel.id, item.event.detectedAt);
    }
  });
  // 删项目时级联删掉的自定义监控，运行态台账也立刻抹掉——与单条删除路由同款，
  // 不让状态页把已删的目标和它的故障再挂一个探测间隔（Codex PR #1517 P2）。
  stateService.onProjectRemoved((summary) => {
    uptimeMonitor.forgetTargets(summary.uptimeMonitors.map((id) => customProbeTargetId({ id })));
  });
  // 分支删除的同款级联：Agent 自助登记的监控绑在某条分支上，分支没了监控也得走，
  // 否则留下一条永远红着的死地址，把真告警淹掉。
  stateService.onUptimeMonitorsOrphaned((monitorIds) => {
    uptimeMonitor.forgetTargets(monitorIds.map((id) => customProbeTargetId({ id })));
    console.log(`  [uptime] 分支删除，级联清理 ${monitorIds.length} 条绑定监控`);
  });
  // 公开状态页。两条路分开注册：读取那条匿名（token 自鉴权，已在
  // github-auth PUBLIC_PATHS / isPublicAccessRequestRoute 双白名单里），
  // 开关那条走登录网关。合成一个 router 挂同一个前缀，等于把开关也放出去了。
  const publicStatusDeps = {
    state: {
      getProjectByStatusPageToken: (token: string) => stateService.getProjectByStatusPageToken(token),
      getProject: (id: string) => stateService.getProject(id),
      listUptimeMonitors: (projectId?: string) => stateService.listUptimeMonitors(projectId),
      openProjectStatusPage: (projectId: string) => stateService.openProjectStatusPage(projectId),
      closeProjectStatusPage: (projectId: string) => stateService.closeProjectStatusPage(projectId),
    },
    monitor: {
      getSummary: (barSegments?: number) => uptimeMonitor.getSummary(barSegments),
      getHistory: (targetId: string, rangeMs: number, bucketCount: number) =>
        uptimeMonitor.getHistory(targetId, rangeMs, bucketCount),
    },
    refreshHintSeconds: uptimeMonitor.config.intervalMs
      ? Math.round(uptimeMonitor.config.intervalMs / 1000)
      : 60,
  };
  app.use('/api', createPublicStatusRouter(publicStatusDeps));
  app.use('/api', createStatusPageAdminRouter(publicStatusDeps));

  /*
   * 监控自发现（2026-09-11）。
   *
   * 声明不再放在仓库里等人导入——实现了协议的自检端点自己说「该怎么监控我」，
   * CDS 插上一个地址就行（心智是 USB 描述符）。这里只管「什么时候跑」：
   * 插上 / 拔掉时当场跑一轮，之后跟着探测轮次的节奏定时跑。
   */
  let lastDiscoveryRun: DiscoveryRunSummary | null = null;
  let discoveryInFlight: Promise<DiscoveryRunSummary> | null = null;
  const runDiscovery = async (): Promise<DiscoveryRunSummary> => {
    // 并发合流：插上端点会立刻触发一轮，而定时那一轮可能正跑着。
    // 两轮同时对账会互相覆盖写入，还会把「新增」重复记两次。
    if (discoveryInFlight) return discoveryInFlight;
    discoveryInFlight = runMonitorDiscovery({
      listProjects: () => stateService.getProjects(),
      listUptimeMonitors: (projectId?: string) => stateService.listUptimeMonitors(projectId),
      upsertUptimeMonitor: (monitor) => stateService.upsertUptimeMonitor(monitor),
      removeUptimeMonitor: (id: string) => stateService.removeUptimeMonitor(id),
      logger: { warn: (m) => console.warn(m), info: (m) => console.log(m) },
    }).then((summary) => {
      lastDiscoveryRun = summary;
      return summary;
    }).finally(() => { discoveryInFlight = null; });
    return discoveryInFlight;
  };
  /**
   * CDS 自检端点 —— CDS 用同一套协议监控自己（2026-09-16）。
   *
   * 用户：「先加上自己的吧，以代码初始化的方式来驱动，方便 CDS 迁移部署在其他服务器上。」
   * 所以这里两件事都在代码里：① 挂一个自带 `cds:monitor` 声明的 health+json 端点；
   * ② 启动时把它插进内置项目「CDS 自身」。搬到哪台机器，这套监控都跟着起来，
   * 不用任何人手配，删掉了下次启动也会回来。
   *
   * 端点不走登录门（server.ts 的公开路由白名单 + github-auth 的 PUBLIC_PATHS 都放行了它），
   * 但**不是公开的**：只认本机回环 + 本进程内存里的一次性令牌（self-check-auth.ts）。
   * 探测器与发现器在同一个进程里，打它时自动带令牌；从外面打，回环不满足或令牌不对，
   * 一律 401，文档一个字都不吐。用户 2026-09-16：「免登录不行，泄漏数据。」
   */
  const selfCheckDeps: SelfCheckDeps = {
    healingHealth,
    now: () => Date.now(),
    ...(previewActivitySelfCheck ? { previewActivity: previewActivitySelfCheck } : {}),
    opsHistory: opsHistoryCheck,
    memoryReport: memoryReportCheck,
    ...(resourceUsageSampler ? { resourceSample: getLatestResourceUsage } : {}),
    deploymentRuns: () => stateService.getDeploymentRuns(),
    unresolvedWebhookDispatches: () => unresolvedWebhookDispatches(stateService.getAllBranches()),
    changeJournal: productionChanges?.healthy,
    webhookDeliveries: (limit) => stateService.getGithubWebhookDeliveries(limit),
    buildGate: () => buildGateStatus(),
    cycleHealth: () => {
      const c = uptimeMonitor.getCycleHealth();
      return { sinceLastCycleMs: c.sinceLastCycleMs, stale: c.stale, running: c.running, watchdogResets: c.watchdogResets };
    },
    processStartedAt: () => {
      const iso = (globalThis as unknown as { __CDS_PROCESS_STARTED_AT?: string }).__CDS_PROCESS_STARTED_AT;
      const ms = iso ? Date.parse(iso) : Number.NaN;
      return Number.isFinite(ms) ? ms : null;
    },
    diskUsage: () => defaultDiskUsage(config.repoRoot),
    deploymentDiskUsage,
    dockerPing: async () => {
      const startedAt = Date.now();
      try {
        const result = await shell.exec('docker version --format "{{.Server.Version}}"', { timeout: 3000 });
        return {
          ok: result.exitCode === 0,
          ms: Date.now() - startedAt,
          // 超时被杀时 stderr 是空的——空原因等于没说，补上退出码与「3 秒内没回」。
          detail: result.exitCode === 0
            ? result.stdout.trim()
            : (result.stderr.trim() || `退出码 ${result.exitCode}，3 秒内没有回应`),
        };
      } catch (err) {
        return { ok: false, ms: Date.now() - startedAt, detail: (err as Error).message };
      }
    },
    httpStats: (sinceMs) => readHttpSelfCheckStats(activeHttpLogStore, activeHttpLogStoreReady, sinceMs),
    // 按投递台账判「真的会响」：最近一次投递失败的通道不算活，只看配齐了不够。
    liveAlarmChannels: () => countLiveAlarmChannels(
      stateService.listAlarmChannels().map((c) => alarmLedger.view(c, channelConfigured(c))),
      alarmChannel.snapshot(),
    ),
    selfStatus: () => readSelfCheckRuntimeStatus(selfStatusCache),
    storeBackend: () => stateService.getBackingStore().kind,
  };
  // 多条监控各自打一次这个端点；同轮共享结果，避免重复 Docker 和 Mongo 查询。
  // 短缓存让同一轮里的探测共用一份文档：15 秒内的重复请求拿同一个 promise。
  const SELF_CHECK_CACHE_MS = 15_000;
  let selfCheckCache: { at: number; doc: Promise<Awaited<ReturnType<typeof buildSelfCheck>>> } | null = null;
  const cachedSelfCheck = () => {
    const at = Date.now();
    if (selfCheckCache && at - selfCheckCache.at < SELF_CHECK_CACHE_MS) return selfCheckCache.doc;
    const doc = buildSelfCheck(selfCheckDeps);
    selfCheckCache = { at, doc };
    doc.catch(() => { selfCheckCache = null; });
    return doc;
  };
  app.get(SELF_CHECK_PATH, async (req, res) => {
    // 鉴权在任何计算之前：不给未授权请求消耗 docker / Mongo 的机会，也不泄漏一个字。
    if (!selfCheckAuth.verify({ remoteAddress: req.socket.remoteAddress, header: req.get(SELF_CHECK_HEADER) })) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    try {
      if (req.query.projectInspection !== undefined) {
        if (typeof req.query.projectInspection !== 'string') { res.status(400).json({ error: 'invalid_project' }); return; }
        const project = stateService.getProject(req.query.projectInspection);
        if (!project) { res.status(404).json({ error: 'project_not_found' }); return; }
        res.setHeader('content-type', 'application/health+json; charset=utf-8');
        res.status(200).json(inspectionHealthDocument(project.monitoringInspections || []));
        return;
      }
      const doc = await cachedSelfCheck();
      res.setHeader('content-type', 'application/health+json; charset=utf-8');
      res.status(200).json(doc);
    } catch (err) {
      // 自检本身炸了（比如 Mongo 抖一下）回 503，让发现器按「端点打不通」处理——已登记的
      // 原监控保持不动、探测器记一次失败。回 200 + 空 checks 会被发现器读成「这个端点
      // 一条声明都没有」，把全部自监控当场下线（Codex #1543 P1）。
      res.setHeader('content-type', 'application/health+json; charset=utf-8');
      res.status(503).json({ status: 'fail', serviceId: 'cds', description: '自检本身失败', output: (err as Error).message });
    }
  });
  try {
    const outcome = ensureSelfMonitoring(stateService, config.masterPort, Date.now());
    console.log(`  [self-monitor] CDS 自身监控已就位：${outcome.url}`
      + `${outcome.createdProject ? '（内置项目刚建立）' : ''}${outcome.addedEndpoint ? '（端点刚插上）' : ''}`
      + `${outcome.retiredEndpoints.length > 0 ? `（退掉旧端口的端点：${outcome.retiredEndpoints.join('、')}）` : ''}`);
  } catch (err) {
    console.warn(`  [self-monitor] CDS 自身监控引导失败：${(err as Error).message}`);
  }
  const discoveryIntervalMs = Math.max(60_000, uptimeMonitor.config.intervalMs || 60_000);
  setInterval(() => { void runDiscovery().catch(() => undefined); }, discoveryIntervalMs).unref?.();
  void runDiscovery().catch(() => undefined);

  app.use('/api', createProjectInspectionsRouter({
    getProject: (id) => stateService.getProject(id),
    save: (id, monitoringInspections) => { stateService.updateProject(id, { monitoringInspections }); },
  }));
  app.use('/api', createMonitorOnboardingRouter(new MonitorOnboardingService({
    store: stateService,
    refreshTarget: targetId => uptimeMonitor.refreshTarget(targetId),
    forgetTarget: targetId => uptimeMonitor.forgetTarget(targetId),
    getNotifications: () => stateService.getMonitorNotifications(),
    setNotifications: settings => stateService.setMonitorNotifications(settings),
    listChannelIds: () => [...stateService.listAlarmChannels().map(c => c.id), ...(readMapSettings().config ? ['legacy-map'] : [])],
    stampPreviewBranch: monitor => {
      const hit = monitor.projectId && monitor.url ? matchPreviewHost(monitor.url, listProjectPreviewHosts(monitor.projectId)) : undefined;
      monitor.previewBranchId = hit ? hit.branchId : undefined;
    },
  })));
  app.use('/api', createUptimeRouter({
    monitor: uptimeMonitor,
    getNotifications: () => stateService.getMonitorNotifications(),
    setNotifications: (settings) => stateService.setMonitorNotifications(settings),
    listNotificationChannelIds: () => [...stateService.listAlarmChannels().map(c => c.id), ...(readMapSettings().config ? ['legacy-map'] : [])],
    recordMcpAudit: (evidence) => stateService.recordMcpMonitorAudit(evidence),
    listMcpAudits: () => stateService.listMcpMonitorAudits(),
    listProjectPreviewHosts,
    listMonitorEndpoints: (projectId: string) => stateService.listMonitorEndpoints(projectId),
    addMonitorEndpoint: (projectId: string, url: string) => stateService.addMonitorEndpoint(projectId, url),
    removeMonitorEndpoint: (projectId: string, url: string) => stateService.removeMonitorEndpoint(projectId, url),
    runDiscovery,
    lastDiscoveryRun: () => lastDiscoveryRun,
    alarmChannel: () => alarmChannel.snapshot(),
    alarmIdentity: () => stateService.getAlarmIdentity(),
    alarmChannels: () => stateService.listAlarmChannels()
      .map((c) => alarmLedger.view(c, channelConfigured(c))),
    readAlarmNotify: () => {
      const { config: cfg, source, unavailable } = readMapSettings();
      if (unavailable) return { configured: false, unavailable: true, source,
        reason: '已保存的 MAP 凭据无法解密，请恢复原密封存储密钥后重试；未使用其他身份发送' };
      if (!cfg) return { configured: false, source: null, missingEnv: missingAlarmEnvKeys() };
      return {
        configured: true, source, endpoint: cfg.endpoint, keyId: cfg.keyId, username: cfg.username,
        targetUsername: cfg.targetUsername || cfg.username,
        secretStorage: source === 'settings' ? isSealedSecret(stateService.getState().alarmNotify?.privateKey) ? 'encrypted' : 'legacy' : 'env',
        privateKeyFingerprint: createHash('sha256').update(cfg.privateKeyPem).digest('hex').slice(0, 16),
      };
    },
    writeAlarmNotify: (next) => {
      stateService.setAlarmNotify(next);
      // 换了凭据（或清掉）就是换了目的地：旧的投递证明作废，回到「没发过」，演练成功一次再算通
      alarmChannel.reset();
      return stateService.flush();
    },
    // 演练走**真实投递路径**：同一个 MapNotifier、同一条签名、同一个 source。
    // 造一条假的「发送成功」毫无意义——那正好是这条链要防的自欺。
    runAlarmDrill: async (note: string) => {
      const notifier = resolveMapNotifier();
      if (!notifier) {
        const reason = '通知通道没配齐，演练发不出去（这本身就是结论：现在出问题不会有人被通知）';
        alarmChannel.record({ ok: false, reason }, 'drill', Date.now());
        return { ok: false, reason };
      }
      const result = await sendLegacyAlarm({
        type: 'uptime.target.recovered',
        targetId: 'drill',
        targetName: '通知通道演练',
        message: note || '这是一次人工演练，用来确认「出问题时铃会响」。看到它说明通道是通的。',
        consecutiveFailures: 0,
        detectedAt: new Date().toISOString(),
      }, 'drill') ?? { ok: false, reason: '通知通道配置已变化，请重试。' };
      alarmChannel.record(result, 'drill', Date.now());
      return result;
    },
    store: {
      listUptimeMonitors: (projectId?: string) => stateService.listUptimeMonitors(projectId),
      getUptimeMonitor: (id: string) => stateService.getUptimeMonitor(id),
      upsertUptimeMonitor: (monitor) => stateService.upsertUptimeMonitor(monitor),
      removeUptimeMonitor: (id: string) => stateService.removeUptimeMonitor(id),
      getMonitorSubscriptions: () => stateService.getMonitorSubscriptions(),
      setMonitorSubscription: (targetId, subscribed, actor) => stateService.setMonitorSubscription(targetId, subscribed, actor),
      flush: () => stateService.flush(),
      getProject: (projectId: string) => stateService.getProject(projectId),
    },
  }));
  // 通知通道的读写与演练。挂在同一个 /api 前缀下，与监控摘要同一条身份闸。
  app.use('/api', (() => {
    const r = express.Router();
    registerAlarmRelayRoutes(r, alarmRelay, {
      channels: () => stateService.listAlarmChannels(),
      getNotifications: () => stateService.getMonitorNotifications(),
      acknowledged: async (item, result) => {
        if (result.merged) activeServerEventLogStore?.record({
          category: 'system', severity: 'info', source: 'alarm-delivery', action: 'alarm.suppressed', status: 'suppressed',
          operationId: item.id, projectId: item.event.projectId, message: '同源检查已归入已有事故',
          details: { kind: 'policy', targetId: item.event.targetId, targetName: item.event.targetName, reason: 'shared-incident' },
        });
        else if (!result.cancelled) alarmLedger.record(item.channelId, result, item.event.drill ? 'drill' : 'alert', Date.now());
        const channel = stateService.listAlarmChannels().find(c => c.id === item.channelId);
        if (!result.merged) await withAlarmDeliveryHistory(activeServerEventLogStore, {
          channelId: item.channelId, channelName: channel?.name ?? '已删除的通知通道', channelKind: channel?.kind ?? 'bark',
          kind: item.event.drill ? 'drill' : 'alert', eventKind: item.event.kind, projectId: item.event.projectId,
          targetId: item.event.targetId, targetName: item.event.targetName, detectedAt: item.event.detectedAt,
          reportId: item.event.reportId, eventId: item.event.eventId,
          title: renderAlarmMessage(item.event).title, body: renderAlarmMessage(item.event).body,
        }, async () => result);
        if (result.ok && item.event.kind.endsWith('-down') && item.event.targetId && !item.event.drill)
          await uptimeMonitor.markAlarmDelivered(item.event.targetId, item.channelId, item.event.detectedAt);
      },
    });
    registerAlarmChannelRoutes(r, {
      recordEvent: (event) => notificationReports.record(event),
      relay: alarmRelay,
      getIdentity: () => stateService.getAlarmIdentity(),
      setIdentity: (identity) => stateService.setAlarmIdentity(identity),
      list: () => stateService.listAlarmChannels(),
      upsert: (channel) => stateService.upsertAlarmChannel(channel),
      remove: (id: string) => stateService.removeAlarmChannel(id),
      ledger: alarmLedger,
      history: activeServerEventLogStore,
      boardUrl: alarmBoardUrl,
    });
    return r;
  })());
  // 回填给 /healthz：探活循环停摆必须在健康端点上可见（2026-09-08）。
  serverDeps.uptimeMonitor = uptimeMonitor;
  // 发布中心从这里读生产健康，不再自己打 healthcheckUrl。晚绑定是因为 createServer()
  // 在模块顶层就跑完了，而 uptimeMonitor 到这一行才存在——闭包捕获不到。
  // 没接上这一行不会报错，只会让发布中心的健康列恒为「存活监控未启用」：
  // 守卫测试 release-observability-wiring-guard 盯着它，免得被静默摘掉。
  // 监控被关掉时**不注册 source**，改传关闭原因：注册了也永远拿不到记录，
  // 发布中心会永久显示「稍后自动开始探测」这个不会兑现的承诺，而实时探测已经拿掉了
  // ——那一列就永远在骗人（Codex P2）。两个开关分开说，别把「整个监控关了」
  // 和「只是没监控发布目标」混成一句话。
  const releaseProbeDisabledReason = !uptimeMonitor.config.enabled
    ? '存活监控已按 CDS_UPTIME_ENABLED=0 关闭，发布中心没有生产健康数据来源'
    : uptimeMonitor.config.releaseTargetsEnabled === false
      ? '生产目标探测已按 CDS_UPTIME_RELEASE_ENABLED=0 关闭，状态页与发布中心都不会有该目标的健康数据'
      : '';
  if (releaseProbeDisabledReason) {
    setReleaseHealthSource(null, releaseProbeDisabledReason);
  } else {
    setReleaseHealthSource((probeTargetId) => {
      const record = uptimeMonitor.getRecord(probeTargetId);
      if (!record) return undefined;
      // 近 24h 走存活监控自己那份口径（状态页也用它），发布中心不另算一遍：
      // 两处各算各的必然漂移，用户会看到同一个目标在两个页面上可用率不一样。
      const a24 = availabilityOverRange(record, 24 * 3600 * 1000, Date.now());
      return {
        status: record.status,
        probeUrl: record.probeUrl,
        lastSample: record.lastSample,
        pausedReason: record.pausedReason,
        excluded: record.excluded,
        intervalSeconds: Math.round(uptimeMonitor.config.intervalMs / 1000),
        availability24h: a24.ratio,
        sampleCount24h: a24.upCount + a24.downCount,
        upCount24h: a24.upCount,
        avgLatencyMs24h: a24.avgLatencyMs,
        hourly24h: bucketizeSamples(record.samples, Date.now() - 24 * 3600 * 1000, Date.now(), 24)
          .map(bucket => (bucket.up + bucket.down > 0 ? bucket.up / (bucket.up + bucket.down) : null)),
        p95Ms24h: latencyPercentile(record.samples, 0.95, Date.now() - 24 * 3600 * 1000),
      };
    });
  }
  // 只有继承监听端口的主控需要先消化接管期间的请求。冷启动仍立即探测。
  const monitorQueuedAt = performance.now();
  // 首轮工程巡检会冷读各项目历史。和存活巡检一起让出首轮本机路由检查，
  // 超时仍启动。关闭存活监控不影响工程巡检的执行。
  const startBackground = (reason: 'ready' | 'deadline' | 'cold') => {
    serverDeps.onLocalDashboardReady = undefined;
    logStartupStage(`planning-start-${reason}`, monitorQueuedAt);
    startPlanningCatchUp?.();
    startPlanningCatchUp = undefined;
    if (reason !== 'cold' && uptimeMonitor.config.enabled) {
      logStartupStage(`uptime-handoff-${reason}`, monitorQueuedAt);
    }
    uptimeMonitor.start();
  };
  const pendingMonitor = listener
    ? scheduleHandoffMonitor(uptimeMonitor.config.intervalMs, startBackground)
    : undefined;
  if (pendingMonitor) serverDeps.onLocalDashboardReady = pendingMonitor.ready;
  // 停止新增探测、等在途结果，再确认历史写链；不延长既有关键保存的3秒预算。
  resourceShutdownTasks.add(async () => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      pendingMonitor?.cancel();
      await Promise.race([uptimeMonitor.stop(), new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('uptime history flush timeout')), 3000);
      })]);
    } finally { if (timer) clearTimeout(timer); }
  });
  if (!pendingMonitor) startBackground('cold');
  console.log(
    pendingMonitor && uptimeMonitor.config.enabled ? '  Uptime: 等待本机深度检查完成后启动首轮巡检（最多 6 秒）' :
    uptimeMonitor.config.enabled
      ? `  Uptime: 存活监控已启动（间隔 ${Math.round(uptimeMonitor.config.intervalMs / 1000)}s，状态页 /status）`
      : `  Uptime: 存活监控已按 CDS_UPTIME_ENABLED=0 关闭`,
  );

  // ── SPA fallback MUST be installed last ──
  //
  // The static file handler + catch-all `app.get('*', ...)` are greedy and
  // would shadow any route mounted after them (the registration order is
  // what Express honors, not the URL specificity). Both the scheduler and
  // cluster routers are mounted in this file AFTER createServer() returns,
  // so we defer the SPA fallback until here — otherwise GET requests to
  // `/api/executors/*` and `/api/cluster/*` would silently return index.html
  // and downstream clients see HTML where they expect JSON. That bug
  // masked the dashboard's new cluster panel from working in production.
  installSpaFallback(app);
}
